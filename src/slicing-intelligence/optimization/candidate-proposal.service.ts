import { Injectable, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import {
  type ResolveConfigurationInput,
  type ResolvedConfigurationSnapshot,
  resolveConfiguration,
} from '../configuration/config-resolver';
import type { PatchConflictResolution } from '../configuration/conflict-resolver';
import { createOptimizationPatch, type OptimizationPatch } from '../configuration/patch-provenance';
import { createIsolatedCandidateSnapshot } from '../configuration/state-isolation';
import type { PrintContext } from '../context/print-context';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { validateAiStructuredProposal } from '../retrieval/ai-reasoning-contract';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';
import { type CalibrationRecommendation, FunctionalAdvisorsService } from './functional-advisors.service';
import {
  getCanonicalParameterSpec,
  getOptimizableParameterKeySet,
  validateParameterProposal,
} from './parameter-registry';
import {
  RefinementStrategiesService,
  type StandardizedRefinementStrategyResult,
  toSafetyValidationSettingsDto,
} from './refinement-strategies.service';

/**
 * Candidate Proposal & Isolated Multi-Candidate Foundation (Master Plan V2 — Phase 8.6).
 *
 * Generates isolated, validated, provenance-backed CandidateProposals for future
 * Virtual Slicing without ever mutating active Studio state, calibration, or presets.
 * NOTE: Does NOT execute 20-slice batch loops in Phase 8.
 */

export interface CandidateProposal {
  id: string;
  modelHash: string;
  sceneHash: string;
  parentConfigHash: string;
  candidateConfigHash: string;
  strategy: string;
  patches: OptimizationPatch[];
  objective: PrintContext['objective'];
  rationale: string;
  evidenceIds: string[];
  expectedEffects: {
    quality?: string;
    time?: string;
    material?: string;
    reliability?: string;
  };
  uncertainty: {
    level: 'low' | 'medium' | 'high';
    reasons: string[];
    missingCalibrations: string[];
  };
  requiresPhysicalValidation: boolean;

  // Extended verifiable snapshot & governance metadata
  resolvedSnapshot: ResolvedConfigurationSnapshot;
  safetyValidationPassed: boolean;
  safetyViolations: string[];
  rejectedPatches: Array<{ patch: OptimizationPatch; reason: string }>;
  deferredConflicts: PatchConflictResolution[];
  calibrationRecommendations: CalibrationRecommendation[];
  activeRefinementStrategies: StandardizedRefinementStrategyResult[];
}

export interface ProposalBaselineDiffItem {
  target: 'process' | 'filament' | 'printer' | 'scene';
  parameter: string;
  baselineValue: unknown;
  candidateValue: unknown;
  source: string;
  evidenceIds: string[];
  reason: string;
  clampedByHardware: boolean;
}

export interface ProposalBaselineComparison {
  proposalId: string;
  strategy: string;
  parentConfigHash: string;
  candidateConfigHash: string;
  changedParameters: ProposalBaselineDiffItem[];
  preservedCalibratedParameters: string[];
  evidenceIdsUsed: string[];
  safetyValidationPassed: boolean;
}

@Injectable()
export class CandidateProposalService {
  constructor(
    private readonly advisors: FunctionalAdvisorsService,
    private readonly refinementStrategies: RefinementStrategiesService,
    private readonly safetyGate: HardwareSafetyGateService,
    @Optional() private readonly governance?: KnowledgeGovernanceService,
  ) {}

  /**
   * Builds a single isolated CandidateProposal from an explicit list of OptimizationPatches,
   * running parameter-registry checks, 9-layer conflict-resolved configuration resolution
   * (protecting hardware ceilings and verified calibrations!), and 3-tier Hardware Safety Gate.
   */
  buildIsolatedProposal(input: {
    strategy: string;
    rationale: string;
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    patches: OptimizationPatch[];
    objectiveOverride?: PrintContext['objective'];
    expectedEffects?: CandidateProposal['expectedEffects'];
    calibrationRecommendations?: CalibrationRecommendation[];
    activeRefinementStrategies?: StandardizedRefinementStrategyResult[];
    modelHash: string;
    sceneHash: string;
  }): CandidateProposal {
    const baselineSnap = resolveConfiguration(input.baselineConfigInput);
    const objective = input.objectiveOverride ?? input.context.objective;

    // 1. Filter every patch through Canonical Parameter Registry before resolving
    const registryApproved: OptimizationPatch[] = [];
    const registryRejected: Array<{ patch: OptimizationPatch; reason: string }> = [];
    for (const p of input.patches) {
      const check = validateParameterProposal({
        parameter: p.parameter,
        target: p.target,
        value: p.proposedValue,
        nozzleDiameterMm: input.context.nozzle.diameterMm,
        engineVersion: 'OrcaSlicer 2.3.0',
      });
      if (check.valid) {
        registryApproved.push(p);
      } else {
        registryRejected.push({ patch: p, reason: check.errors.join('; ') });
      }
    }

    // 2. Resolve isolated snapshot WITHOUT mutating baselineConfigInput!
    // Use model_optimization layer (not experimental override) when evaluating unverified
    // heuristics so verified calibration protection in resolveParameterConflict stays active!
    const isolatedSnap = resolveConfiguration({
      ...input.baselineConfigInput,
      modelHash: input.modelHash,
      sceneHash: input.sceneHash,
      purpose: input.context.purpose,
      factoryPreset: {
        process: { ...(input.baselineConfigInput.factoryPreset.process ?? {}) },
        filament: { ...(input.baselineConfigInput.factoryPreset.filament ?? {}) },
        printer: { ...(input.baselineConfigInput.factoryPreset.printer ?? {}) },
        scene: { ...(input.baselineConfigInput.factoryPreset.scene ?? {}) },
      },
      modelOptimizationPatches: [
        ...(input.baselineConfigInput.modelOptimizationPatches ?? []),
        ...registryApproved.filter((p) => p.scope !== 'scene' && p.scope !== 'experiment'),
      ],
      sceneOptimizationPatches: [
        ...(input.baselineConfigInput.sceneOptimizationPatches ?? []),
        ...registryApproved.filter((p) => p.scope === 'scene'),
      ],
      experimentalCandidatePatches: [
        ...(input.baselineConfigInput.experimentalCandidatePatches ?? []),
        ...registryApproved.filter((p) => p.scope === 'experiment'),
      ],
    });

    // 3. Validate resolved candidate through Hardware Safety Gate (Tier 1 & Tier 2)
    const safetyDto = toSafetyValidationSettingsDto(isolatedSnap.resolved, input.context);
    const t1 = this.safetyGate.validateParameters(safetyDto, input.baselineConfigInput.hardwareSpecs, {
      printerBrand: input.context.printer.brand,
      printerModel: input.context.printer.model,
    });
    const t2 = this.safetyGate.validateCrossParameters(safetyDto, input.baselineConfigInput.hardwareSpecs, {
      printerBrand: input.context.printer.brand,
      printerModel: input.context.printer.model,
    });
    const safetyViolations = [...t1, ...t2.findings]
      .filter((v) => v.severity === 'block')
      .map((v) => `[${v.code}] ${v.message}`);

    const acceptedPatches = isolatedSnap.acceptedPatches;
    const evidenceIds = [...new Set(acceptedPatches.flatMap((p) => p.evidenceIds))];

    const requiresPhysicalValidation =
      acceptedPatches.some((p) => getCanonicalParameterSpec(p.parameter)?.requiresPhysicalValidation) ||
      (input.activeRefinementStrategies ?? []).some((s) => s.requiresPhysicalValidation);

    const missingCalibrations: string[] = [];
    if (!input.context.calibration.hasPrinterTunedProfile) {
      missingCalibrations.push('No PrinterTunedProfile calibration for this printer/material');
    } else {
      if (input.context.calibration.calibratedFlowRatio == null)
        missingCalibrations.push('filament_flow_ratio');
      if (input.context.calibration.calibratedPressureAdvanceK == null)
        missingCalibrations.push('pressure_advance');
      if (input.context.calibration.calibratedVolumetricFlowMm3S == null) {
        missingCalibrations.push('filament_max_volumetric_speed');
      }
    }

    const uncertaintyReasons: string[] = [];
    if (!input.context.geometry) uncertaintyReasons.push('Pre-slicing STL GeometryFeatureVector missing');
    if (input.context.purpose === 'unknown') uncertaintyReasons.push('Print purpose is unknown');
    if (missingCalibrations.length > 0) uncertaintyReasons.push('Partial or missing physical calibration');
    if (isolatedSnap.deferredConflicts.length > 0) {
      uncertaintyReasons.push(
        `${isolatedSnap.deferredConflicts.length} unresolved multi-option parameter conflict(s)`,
      );
    }

    const uncertaintyLevel: 'low' | 'medium' | 'high' =
      uncertaintyReasons.length >= 3 ? 'high' : uncertaintyReasons.length >= 1 ? 'medium' : 'low';

    const id = `cand_${createHash('sha256')
      .update(`${input.modelHash}|${input.sceneHash}|${input.strategy}|${isolatedSnap.configHash}`)
      .digest('hex')
      .slice(0, 14)}`;

    return {
      id,
      modelHash: input.modelHash,
      sceneHash: input.sceneHash,
      parentConfigHash: baselineSnap.configHash,
      candidateConfigHash: isolatedSnap.configHash,
      strategy: input.strategy,
      patches: acceptedPatches,
      objective,
      rationale: input.rationale,
      evidenceIds,
      expectedEffects: input.expectedEffects ?? {},
      uncertainty: {
        level: uncertaintyLevel,
        reasons: uncertaintyReasons,
        missingCalibrations,
      },
      requiresPhysicalValidation,
      resolvedSnapshot: isolatedSnap,
      safetyValidationPassed: safetyViolations.length === 0,
      safetyViolations,
      rejectedPatches: [...registryRejected, ...isolatedSnap.rejectedPatches],
      deferredConflicts: isolatedSnap.deferredConflicts,
      calibrationRecommendations: input.calibrationRecommendations ?? [],
      activeRefinementStrategies: input.activeRefinementStrategies ?? [],
    };
  }

  /**
   * Generates a diverse set of valid, isolated CandidateProposals spanning user objective,
   * quality-focused, efficiency-focused, reliability-focused, and eligible refinement strategies.
   */
  generateCandidateProposals(input: {
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    measurement?: ToolpathFeatureVector | null;
    evaluation?: IndependentEvaluationReport | null;
    retrieval?: RetrievalResponse | null;
    modelHash: string;
    sceneHash: string;
  }): CandidateProposal[] {
    const baselineSnap = resolveConfiguration(input.baselineConfigInput);
    const allStrategies = this.refinementStrategies.evaluateAllStrategies({
      context: input.context,
      baselineConfigInput: input.baselineConfigInput,
      measurement: input.measurement,
      evaluation: input.evaluation,
    });
    const eligibleStrategies = allStrategies.filter((s) => s.eligible);

    const presets: Array<{
      strategy: string;
      rationale: string;
      objective: PrintContext['objective'];
      expectedEffects: CandidateProposal['expectedEffects'];
      extraStrategyIds?: string[];
    }> = [
      {
        strategy: 'adaptive_balanced',
        rationale:
          'Context-driven optimization aligned with active user objective, geometry features, calibration, and compatible RAG evidence.',
        objective: input.context.objective,
        expectedEffects: {
          quality: 'Balanced surface & dimensional fidelity',
          reliability: 'Maintains stability & thermal safety margins',
        },
      },
      {
        strategy: 'quality_surface_focused',
        rationale:
          'Prioritizes outer surface uniformity, fine detail resolution, and shallow-slope refinement within nozzle & machine bounds.',
        objective: {
          qualityPriority: 0.65,
          speedPriority: 0.08,
          materialPriority: 0.07,
          strengthPriority: input.context.objective.strengthPriority,
          reliabilityPriority: 0.2,
        },
        expectedEffects: {
          quality: 'Higher detail fidelity & lower stair-stepping',
          time: 'Increased print duration',
        },
        extraStrategyIds: ['local_fine_z_bands', 'adaptive_layer_height'],
      },
      {
        strategy: 'efficiency_fast_material',
        rationale:
          'Optimizes cycle time and filament consumption within nozzle volumetric bounds while protecting calibration & stability.',
        objective: {
          qualityPriority: 0.12,
          speedPriority: 0.52,
          materialPriority: 0.24,
          strengthPriority: 0.02,
          reliabilityPriority: 0.1,
        },
        expectedEffects: {
          time: 'Reduced estimated print time',
          material: 'Lower infill/shell mass where purpose permits',
        },
      },
      {
        strategy: 'reliability_conservative',
        rationale:
          'Prioritizes first-attempt print success: bed adhesion brim, tall-model stability, Z-hop collision protection, and conservative cooling.',
        objective: {
          qualityPriority: 0.2,
          speedPriority: 0.05,
          materialPriority: 0.05,
          strengthPriority: 0.15,
          reliabilityPriority: 0.55,
        },
        expectedEffects: {
          reliability: 'Lower detachment, knock-over, and thermal failure risk',
          material: 'Slightly higher brim/support margin',
        },
      },
    ];

    const proposals: CandidateProposal[] = [];

    for (const p of presets) {
      const scopedCtx: PrintContext = {
        ...input.context,
        objective: p.objective,
      };
      const advRes = this.advisors.runAllAdvisors({
        context: scopedCtx,
        currentConfig: baselineSnap.resolved,
        measurement: input.measurement,
        evaluation: input.evaluation,
        retrieval: input.retrieval,
        modelHash: input.modelHash,
        configHash: baselineSnap.configHash,
      });

      const attachedStrategies = (p.extraStrategyIds ?? [])
        .map((id) => eligibleStrategies.find((s) => s.strategyId === id))
        .filter((s): s is StandardizedRefinementStrategyResult => Boolean(s))
        .slice(0, 1);

      const strategyPatches = attachedStrategies.flatMap((s) => s.patches);
      const proposal = this.buildIsolatedProposal({
        strategy: p.strategy,
        rationale: p.rationale,
        context: scopedCtx,
        baselineConfigInput: input.baselineConfigInput,
        patches: [...advRes.allPatches, ...strategyPatches],
        objectiveOverride: p.objective,
        expectedEffects: p.expectedEffects,
        calibrationRecommendations: advRes.calibrationRecommendations,
        activeRefinementStrategies: attachedStrategies,
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      proposals.push(proposal);
    }

    // Add standalone eligible refinement strategy candidates (e.g. tilt_statue_reorient or support_strategy_alternative)
    for (const strat of eligibleStrategies) {
      if (
        strat.strategyId === 'tilt_statue_reorient' ||
        strat.strategyId === 'support_strategy_alternative'
      ) {
        const stratProp = this.buildIsolatedProposal({
          strategy: `refinement_${strat.strategyId}`,
          rationale: `Standalone opt-in refinement strategy (${strat.strategyId}): ${strat.expectedTradeoff}`,
          context: input.context,
          baselineConfigInput: input.baselineConfigInput,
          patches: strat.patches,
          expectedEffects: {
            quality: strat.expectedTradeoff,
          },
          activeRefinementStrategies: [strat],
          modelHash: input.modelHash,
          sceneHash: input.sceneHash,
        });
        proposals.push(stratProp);
      }
    }

    return proposals;
  }

  /**
   * Safely turns an AI Structured Proposal into an isolated CandidateProposal
   * ONLY after strict Zod + Grounded Citation + Canonical Parameter Registry + Safety Gate validation.
   */
  createCandidateFromAiProposal(input: {
    rawAiProposal: unknown;
    allowedEvidenceIds: ReadonlySet<string>;
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    modelHash: string;
    sceneHash: string;
  }): { proposal: CandidateProposal | null; violations: string[] } {
    const aiCheck = validateAiStructuredProposal({
      rawProposal: input.rawAiProposal,
      allowedEvidenceIds: input.allowedEvidenceIds,
      allowedCanonicalParameters: getOptimizableParameterKeySet(),
    });
    if (!aiCheck.valid || !aiCheck.proposal) {
      return { proposal: null, violations: aiCheck.violations };
    }

    const ai = aiCheck.proposal;
    const baseSnap = resolveConfiguration(input.baselineConfigInput);
    const patches: OptimizationPatch[] = [];

    for (const intv of ai.proposedInterventions) {
      // Skip suggest_range tuples from direct scalar assignment; record only concrete scalar interventions
      if (Array.isArray(intv.proposedValue)) continue;
      patches.push(
        createOptimizationPatch({
          parameter: intv.parameter,
          target: intv.target,
          operation: intv.operation,
          previousValue: baseSnap.resolved[intv.target][intv.parameter] ?? null,
          proposedValue: intv.proposedValue,
          source: 'ai_reasoning',
          scope: 'model',
          evidenceIds: [...ai.supportingEvidenceIds],
          reason: intv.rationale,
          confidence: 0.65,
          modelHash: input.modelHash,
          configHash: baseSnap.configHash,
        }),
      );
    }

    const proposal = this.buildIsolatedProposal({
      strategy: 'ai_grounded_proposal',
      rationale: `${ai.problem} | Trade-offs: ${ai.tradeOffs.join('; ')}`,
      context: input.context,
      baselineConfigInput: input.baselineConfigInput,
      patches,
      expectedEffects: ai.expectedBenefits,
      modelHash: input.modelHash,
      sceneHash: input.sceneHash,
    });

    if (!proposal.safetyValidationPassed) {
      return { proposal: null, violations: proposal.safetyViolations };
    }
    return { proposal, violations: [] };
  }

  /**
   * Produces a transparent parameter-by-parameter diff comparing a CandidateProposal
   * against its baseline snapshot, tracing provenance, evidenceIds, and preserved calibrations.
   */
  compareProposalToBaseline(
    baselineSnapshot: ResolvedConfigurationSnapshot,
    proposal: CandidateProposal,
  ): ProposalBaselineComparison {
    const changedParameters: ProposalBaselineDiffItem[] = [];
    const preservedCalibratedParameters: string[] = [];

    for (const target of ['process', 'filament', 'printer', 'scene'] as const) {
      const baseMap = baselineSnapshot.resolved[target];
      const candMap = proposal.resolvedSnapshot.resolved[target];
      const allKeys = new Set([...Object.keys(baseMap), ...Object.keys(candMap)]);

      for (const key of allKeys) {
        const bv = baseMap[key];
        const cv = candMap[key];
        const provKey = `${target}:${key}`;
        const baseProv = baselineSnapshot.provenance[provKey];
        const candProv = proposal.resolvedSnapshot.provenance[provKey];

        if (
          baseProv &&
          (baseProv.layer === 'printer_calibration' || baseProv.layer === 'filament_calibration') &&
          bv === cv
        ) {
          preservedCalibratedParameters.push(provKey);
        }

        if (bv !== cv) {
          changedParameters.push({
            target,
            parameter: key,
            baselineValue: bv ?? null,
            candidateValue: cv ?? null,
            source: candProv?.source ?? 'unknown',
            evidenceIds: candProv?.evidenceIds ?? [],
            reason: candProv?.reason ?? '',
            clampedByHardware: candProv?.clampedByHardware ?? false,
          });
        }
      }
    }

    return {
      proposalId: proposal.id,
      strategy: proposal.strategy,
      parentConfigHash: baselineSnapshot.configHash,
      candidateConfigHash: proposal.candidateConfigHash,
      changedParameters,
      preservedCalibratedParameters,
      evidenceIdsUsed: proposal.evidenceIds,
      safetyValidationPassed: proposal.safetyValidationPassed,
    };
  }

  /**
   * Generates isolated Virtual Experiment Hypothesis candidates from compatible community or
   * evidence-backed knowledge entries (Master Plan V2 — Phase 10.6 Task E).
   *
   * Guarantees:
   *  - Hardware constraints & advisory_only entries are NEVER turned into hypotheses.
   *  - Active Studio configuration is NEVER mutated.
   *  - Calibration protection, Canonical Parameter Registry, and 3-tier Safety Gate remain enforced.
   *  - Every hypothesis records knowledgeId, source, evidenceIds, expectedEffects, and requiresPhysicalValidation=true.
   */
  generateKnowledgeHypothesisCandidates(input: {
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    retrieval: RetrievalResponse;
    modelHash: string;
    sceneHash: string;
    maxHypotheses?: number;
  }): {
    hypotheses: Array<{
      knowledgeId: string;
      knowledgeTitle: string;
      permission:
        | 'advisory_only'
        | 'eligible_for_virtual_hypothesis'
        | 'eligible_for_reviewed_configuration_proposal';
      source: string;
      evidenceIds: string[];
      expectedEffects: Record<string, string | undefined>;
      proposal: CandidateProposal;
    }>;
    skippedEntries: Array<{
      knowledgeId: string;
      title: string;
      permission: string;
      reasons: string[];
    }>;
  } {
    const gov = this.governance ?? new KnowledgeGovernanceService();
    const baselineSnap = resolveConfiguration(input.baselineConfigInput);
    const maxN = input.maxHypotheses ?? 6;
    const hypotheses: Array<{
      knowledgeId: string;
      knowledgeTitle: string;
      permission:
        | 'advisory_only'
        | 'eligible_for_virtual_hypothesis'
        | 'eligible_for_reviewed_configuration_proposal';
      source: string;
      evidenceIds: string[];
      expectedEffects: Record<string, string | undefined>;
      proposal: CandidateProposal;
    }> = [];
    const skippedEntries: Array<{
      knowledgeId: string;
      title: string;
      permission: string;
      reasons: string[];
    }> = [];

    for (const hit of input.retrieval.hits) {
      const perm = gov.classifyKnowledgeUsagePermission(hit.entry);
      if (hit.compatibility !== 'exact_match' && hit.compatibility !== 'compatible_match') {
        skippedEntries.push({
          knowledgeId: hit.entry.id,
          title: hit.entry.title,
          permission: perm.permission,
          reasons: [`Context compatibility="${hit.compatibility}" is insufficient for hypothesis generation`],
        });
        continue;
      }
      if (!perm.canGenerateVirtualHypothesis) {
        skippedEntries.push({
          knowledgeId: hit.entry.id,
          title: hit.entry.title,
          permission: perm.permission,
          reasons: perm.reasons,
        });
        continue;
      }

      const patches: OptimizationPatch[] = [];
      for (const intv of hit.entry.interventions) {
        const val =
          intv.value !== undefined
            ? intv.value
            : Array.isArray(intv.range) && intv.range.length === 2
              ? Math.round(((intv.range[0] + intv.range[1]) / 2) * 1000) / 1000
              : undefined;
        if (val === undefined) continue;
        // Never allow hardware-envelope ceilings (e.g. default_acceleration > 10000 on bed-slinger)
        if (
          intv.parameter === 'default_acceleration' &&
          Number(val) > Math.min(10000, input.context.printer.maxAccelMmS2)
        ) {
          continue;
        }
        const prev = baselineSnap.resolved[intv.target]?.[intv.parameter] ?? null;
        if (prev === val) continue;

        patches.push(
          createOptimizationPatch({
            parameter: intv.parameter,
            target: intv.target,
            operation: intv.operation === 'range' ? 'suggest_range' : 'set',
            previousValue: prev,
            proposedValue: val,
            source:
              perm.permission === 'eligible_for_reviewed_configuration_proposal' &&
              (hit.entry.verificationStatus === 'empirical_verified' ||
                hit.entry.verificationStatus === 'production_eligible')
                ? 'empirical_knowledge'
                : 'community_knowledge',
            scope: 'model',
            evidenceIds: [...hit.entry.evidenceIds, hit.entry.id],
            reason: `Virtual hypothesis from knowledge [${hit.entry.title}] (${perm.permission}, ${hit.compatibility}): ${intv.tradeoffs?.join('; ') || hit.sanitizedDescription.slice(0, 120)}`,
            confidence: hit.entry.confidence,
            modelHash: input.modelHash,
            configHash: baselineSnap.configHash,
          }),
        );
      }

      if (patches.length === 0) {
        skippedEntries.push({
          knowledgeId: hit.entry.id,
          title: hit.entry.title,
          permission: perm.permission,
          reasons: ['All interventions already match baseline or were filtered by safety bounds (no-op).'],
        });
        continue;
      }

      const proposal = this.buildIsolatedProposal({
        strategy: `knowledge_hypothesis:${hit.entry.id}`,
        rationale: `Isolated virtual experiment hypothesis from [${hit.entry.title}] (${perm.permission}). Virtual outcome does NOT constitute physical quality verification.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: {
          quality: hit.entry.expectedEffects.quality,
          time: hit.entry.expectedEffects.time,
          material: hit.entry.expectedEffects.material,
          reliability: hit.entry.expectedEffects.reliability,
        },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });

      if (proposal.patches.length === 0) {
        skippedEntries.push({
          knowledgeId: hit.entry.id,
          title: hit.entry.title,
          permission: perm.permission,
          reasons: [
            `All patches rejected by Parameter Registry / Calibration protection / Safety Gate: ${proposal.rejectedPatches.map((r) => r.reason).join('; ')}`,
          ],
        });
        continue;
      }

      hypotheses.push({
        knowledgeId: hit.entry.id,
        knowledgeTitle: hit.entry.title,
        permission: perm.permission,
        source: hit.entry.sourceIds[0] ?? 'community',
        evidenceIds: [...new Set([...hit.entry.evidenceIds, hit.entry.id])],
        expectedEffects: { ...hit.entry.expectedEffects },
        proposal: {
          ...proposal,
          requiresPhysicalValidation: true,
        },
      });
      if (hypotheses.length >= maxN) break;
    }

    return { hypotheses, skippedEntries };
  }

  /**
   * Utility helper for creating a strict experimental isolated snapshot when running
   * deliberate controlled virtual-experiment sweeps (used by Phase 9).
   */
  createExperimentalOverrideSnapshot(
    baselineConfigInput: ResolveConfigurationInput,
    patches: OptimizationPatch[],
  ): ResolvedConfigurationSnapshot {
    return createIsolatedCandidateSnapshot(baselineConfigInput, patches);
  }
}
