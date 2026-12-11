import { Injectable } from '@nestjs/common';
import type { ConfigurationTargetBundle } from '../configuration/config-resolver';
import {
  createOptimizationPatch,
  type OptimizationPatch,
  type PatchTarget,
} from '../configuration/patch-provenance';
import type { PrintContext } from '../context/print-context';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { validateParameterProposal } from './parameter-registry';

/**
 * 10 Domain-Grouped Functional Advisors (Master Plan V2 — Phase 8.1, 8.2, 8.3).
 *
 * Strict architectural invariants:
 *  - Pure advisory producers: emit OptimizationPatch[], CalibrationRecommendation[],
 *    and StrategyHint[] — NEVER mutate active configuration or Studio state.
 *  - Zero blind context-free heuristics (NO "height>70 => 0.16mm", NO "all PLA => flow 0.98",
 *    NO "all direct-drive => retract 45mm/s", NO "always z_hop=0", NO "always infill_combination",
 *    NO "fixed tree branch diameter").
 *  - Every emitted patch is validated against Canonical Parameter Registry before leaving.
 *  - When evidence or calibration is missing, emits CalibrationRecommendation instead of imposing guesses.
 */

export type FunctionalAdvisorName =
  | 'LayerHeightAdvisor'
  | 'WallAndInfillAdvisor'
  | 'SpeedAndMotionAdvisor'
  | 'SupportAdvisor'
  | 'CoolingAdvisor'
  | 'ThermalAdvisor'
  | 'RetractionAdvisor'
  | 'BedAdhesionAdvisor'
  | 'OrientationAdvisor'
  | 'LocalRefinementAdvisor';

export interface CalibrationRecommendation {
  advisor: FunctionalAdvisorName;
  calibrationType:
    | 'flow_rate'
    | 'pressure_advance'
    | 'temperature_tower'
    | 'retraction_tower'
    | 'max_volumetric_flow'
    | 'filament_drying';
  parametersAffected: string[];
  reason: string;
  priority: 'high' | 'medium' | 'low';
}

export interface AdvisorOutput {
  advisor: FunctionalAdvisorName;
  patches: OptimizationPatch[];
  calibrationRecommendations: CalibrationRecommendation[];
  notes: string[];
}

export interface FunctionalAdvisorsInput {
  context: PrintContext;
  currentConfig: ConfigurationTargetBundle;
  measurement?: ToolpathFeatureVector | null;
  evaluation?: IndependentEvaluationReport | null;
  retrieval?: RetrievalResponse | null;
  modelHash?: string;
  configHash?: string;
}

export interface FunctionalAdvisorsAggregateResult {
  byAdvisor: Record<FunctionalAdvisorName, AdvisorOutput>;
  allPatches: OptimizationPatch[];
  calibrationRecommendations: CalibrationRecommendation[];
  droppedInvalidPatches: Array<{ advisor: FunctionalAdvisorName; parameter: string; errors: string[] }>;
}

function numVal(
  bundle: ConfigurationTargetBundle,
  target: PatchTarget,
  key: string,
  fallback: number,
): number {
  const raw = bundle[target]?.[key];
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback;
  const n = Number(String(raw).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function strVal(bundle: ConfigurationTargetBundle, target: PatchTarget, key: string, fallback = ''): string {
  const raw = bundle[target]?.[key];
  return raw === undefined || raw === null ? fallback : String(raw);
}

function boolVal(
  bundle: ConfigurationTargetBundle,
  target: PatchTarget,
  key: string,
  fallback = false,
): boolean {
  const raw = bundle[target]?.[key];
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') return raw === '1' || raw.toLowerCase() === 'true';
  if (typeof raw === 'number') return raw !== 0;
  return fallback;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function collectKnowledgeEvidenceForParam(
  retrieval: RetrievalResponse | null | undefined,
  parameter: string,
): { evidenceIds: string[]; suggestedValues: unknown[]; hitTitles: string[] } {
  if (!retrieval) return { evidenceIds: [], suggestedValues: [], hitTitles: [] };
  const evidenceIds: string[] = [];
  const suggestedValues: unknown[] = [];
  const hitTitles: string[] = [];
  for (const hit of retrieval.hits) {
    if (hit.compatibility === 'incompatible_match') continue;
    for (const intv of hit.entry.interventions) {
      if (intv.parameter === parameter) {
        evidenceIds.push(...hit.entry.evidenceIds, hit.entry.id);
        if (intv.value !== undefined) suggestedValues.push(intv.value);
        hitTitles.push(hit.entry.title);
      }
    }
  }
  return {
    evidenceIds: [...new Set(evidenceIds)],
    suggestedValues,
    hitTitles: [...new Set(hitTitles)],
  };
}

@Injectable()
export class FunctionalAdvisorsService {
  runAllAdvisors(input: FunctionalAdvisorsInput): FunctionalAdvisorsAggregateResult {
    const rawOutputs: AdvisorOutput[] = [
      this.runLayerHeightAdvisor(input),
      this.runWallAndInfillAdvisor(input),
      this.runSpeedAndMotionAdvisor(input),
      this.runSupportAdvisor(input),
      this.runCoolingAdvisor(input),
      this.runThermalAdvisor(input),
      this.runRetractionAdvisor(input),
      this.runBedAdhesionAdvisor(input),
      this.runOrientationAdvisor(input),
      this.runLocalRefinementAdvisor(input),
    ];

    const byAdvisor = {} as Record<FunctionalAdvisorName, AdvisorOutput>;
    const allPatches: OptimizationPatch[] = [];
    const calibrationRecommendations: CalibrationRecommendation[] = [];
    const droppedInvalidPatches: FunctionalAdvisorsAggregateResult['droppedInvalidPatches'] = [];

    for (const out of rawOutputs) {
      const validPatches: OptimizationPatch[] = [];
      for (const patch of out.patches) {
        const check = validateParameterProposal({
          parameter: patch.parameter,
          target: patch.target,
          value: patch.proposedValue,
          nozzleDiameterMm: input.context.nozzle.diameterMm,
          engineVersion: 'OrcaSlicer 2.3.0',
        });
        if (check.valid) {
          validPatches.push(patch);
          allPatches.push(patch);
        } else {
          droppedInvalidPatches.push({
            advisor: out.advisor,
            parameter: patch.parameter,
            errors: check.errors,
          });
        }
      }
      byAdvisor[out.advisor] = {
        ...out,
        patches: validPatches,
      };
      calibrationRecommendations.push(...out.calibrationRecommendations);
    }

    return {
      byAdvisor,
      allPatches,
      calibrationRecommendations,
      droppedInvalidPatches,
    };
  }

  /**
   * 1. LayerHeightAdvisor — nozzle-proportional, curvature/detail & objective-driven.
   * NEVER hardcodes "height > 70mm => 0.16mm".
   */
  runLayerHeightAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg, evaluation } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];
    const nozzle = ctx.nozzle.diameterMm;
    const minLh = ctx.nozzle.minRecommendedLayerHeightMm;
    const maxLh = ctx.nozzle.maxRecommendedLayerHeightMm;
    const currentLh = numVal(cfg, 'process', 'layer_height', round2(nozzle * 0.5));

    const stairSens = ctx.geometry?.printability.stairSteppingSensitivity ?? 'unknown';
    const smallFeatureMm = ctx.geometry?.shape.smallFeatureScaleMm ?? null;
    const speedBias = ctx.objective.speedPriority - ctx.objective.qualityPriority;

    // Start from nozzle-proportional baseline (0.50 * nozzle)
    let targetRatio = 0.5;
    if (ctx.purpose === 'prototype' || speedBias >= 0.25) {
      targetRatio = 0.65;
    } else if (
      (ctx.purpose === 'decorative' || ctx.purpose === 'precision_mechanical') &&
      ctx.objective.qualityPriority >= 0.45
    ) {
      targetRatio =
        stairSens === 'high' || (smallFeatureMm !== null && smallFeatureMm < nozzle * 1.2) ? 0.32 : 0.4;
    } else if (stairSens === 'high' && (evaluation?.predictedQuality.stairSteppingRisk ?? 0) >= 65) {
      targetRatio = 0.4;
    } else if (ctx.purpose === 'unknown' && Math.abs(speedBias) < 0.2) {
      // Unknown purpose + neutral weights: keep current layer height if within nozzle bounds!
      if (currentLh >= minLh && currentLh <= maxLh) {
        notes.push(
          `Kept current layer_height=${currentLh}mm (purpose=unknown, balanced objectives, within ${nozzle}mm nozzle envelope).`,
        );
        return { advisor: 'LayerHeightAdvisor', patches, calibrationRecommendations: [], notes };
      }
    }

    // Check max print time constraint: avoid making layers finer if already exceeding user time budget
    if (
      ctx.requirements.maximumPrintTimeSec != null &&
      evaluation?.cost.estimatedPrintTimeSec != null &&
      evaluation.cost.estimatedPrintTimeSec > ctx.requirements.maximumPrintTimeSec
    ) {
      targetRatio = Math.max(targetRatio, 0.6);
      notes.push('Time budget exceeded — biasing layer_height coarser within nozzle limits.');
    }

    const proposedLh = round2(clamp(Math.round((nozzle * targetRatio) / 0.02) * 0.02, minLh, maxLh));
    if (Math.abs(proposedLh - currentLh) >= 0.02) {
      const kEv = collectKnowledgeEvidenceForParam(input.retrieval, 'layer_height');
      patches.push(
        createOptimizationPatch({
          parameter: 'layer_height',
          target: 'process',
          operation: proposedLh < currentLh ? 'decrease' : 'increase',
          previousValue: currentLh,
          proposedValue: proposedLh,
          source: kEv.evidenceIds.length > 0 ? 'empirical_knowledge' : 'physics',
          scope: 'model',
          evidenceIds: [...kEv.evidenceIds, `geo:stair=${stairSens}`, `nozzle:${nozzle}mm`],
          reason: `Nozzle-proportional layer height (${Math.round((proposedLh / nozzle) * 100)}% of ${nozzle}mm nozzle) for purpose=${ctx.purpose}, stairSensitivity=${stairSens}, speedBias=${round2(speedBias)}`,
          confidence: ctx.geometry ? 0.78 : 0.55,
          modelHash: input.modelHash,
          configHash: input.configHash,
        }),
      );
    }

    return { advisor: 'LayerHeightAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 2. WallAndInfillAdvisor — purpose, strength requirement, nozzle wall thickness & material budget driven.
   * NEVER blindly mandates 3-4 walls for all statues or unconditional infill_combination.
   */
  runWallAndInfillAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];
    const nozzle = ctx.nozzle.diameterMm;
    const currentWalls = Math.round(numVal(cfg, 'process', 'wall_loops', 2));
    const currentInfillPct = numVal(cfg, 'process', 'sparse_infill_density', 15);
    const currentPattern = strVal(cfg, 'process', 'sparse_infill_pattern', 'gyroid');
    const currentLh = numVal(cfg, 'process', 'layer_height', round2(nozzle * 0.5));

    // Target physical shell thickness scales with purpose & strength, divided by nozzle width!
    let targetShellThicknessMm: number | null = null;
    if (
      ctx.purpose === 'functional' ||
      (ctx.requirements.minimumStrength ?? 0) >= 0.7 ||
      ctx.objective.strengthPriority >= 0.45
    ) {
      targetShellThicknessMm = 1.6;
    } else if (ctx.purpose === 'precision_mechanical') {
      targetShellThicknessMm = 1.2;
    } else if (ctx.purpose === 'decorative' && ctx.objective.materialPriority >= 0.45) {
      targetShellThicknessMm = 0.85;
    } else if (ctx.purpose === 'prototype') {
      targetShellThicknessMm = 0.85;
    }

    if (targetShellThicknessMm !== null) {
      const targetWalls = clamp(Math.ceil(targetShellThicknessMm / Math.max(0.25, nozzle * 1.05)), 2, 6);
      if (targetWalls !== currentWalls) {
        patches.push(
          createOptimizationPatch({
            parameter: 'wall_loops',
            target: 'process',
            operation: targetWalls > currentWalls ? 'increase' : 'decrease',
            previousValue: currentWalls,
            proposedValue: targetWalls,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`purpose:${ctx.purpose}`, `nozzle:${nozzle}mm`],
            reason: `Target ~${targetShellThicknessMm}mm shell thickness on ${nozzle}mm nozzle -> ${targetWalls} wall loops (purpose=${ctx.purpose})`,
            confidence: 0.76,
            modelHash: input.modelHash,
            configHash: input.configHash,
          }),
        );
      }
    }

    // Infill density respects purpose, strength, and material budget
    let targetInfillPct = currentInfillPct;
    if (ctx.purpose === 'functional' || (ctx.requirements.minimumStrength ?? 0) >= 0.7) {
      targetInfillPct = Math.max(currentInfillPct, 25);
    } else if (
      ctx.purpose === 'decorative' &&
      ctx.objective.materialPriority >= 0.35 &&
      currentInfillPct > 12
    ) {
      targetInfillPct = 10;
    }
    if (Math.abs(targetInfillPct - currentInfillPct) >= 5) {
      patches.push(
        createOptimizationPatch({
          parameter: 'sparse_infill_density',
          target: 'process',
          operation: targetInfillPct > currentInfillPct ? 'increase' : 'decrease',
          previousValue: `${currentInfillPct}%`,
          proposedValue: `${targetInfillPct}%`,
          source: 'physics',
          scope: 'model',
          evidenceIds: [`purpose:${ctx.purpose}`],
          reason: `Align sparse infill density (${targetInfillPct}%) with purpose=${ctx.purpose} and material/strength priority`,
          confidence: 0.72,
          modelHash: input.modelHash,
          configHash: input.configHash,
        }),
      );
    }

    // Avoid crossing infill patterns (grid/triangles) on tall/slender parts to reduce collision risk
    const slenderness = ctx.geometry?.shape.slendernessRatio ?? 1;
    if (
      (currentPattern === 'grid' || currentPattern === 'triangles') &&
      (slenderness >= 2.0 || (input.evaluation?.reliabilityRisk.collisionRisk ?? 0) >= 30)
    ) {
      patches.push(
        createOptimizationPatch({
          parameter: 'sparse_infill_pattern',
          target: 'process',
          operation: 'set',
          previousValue: currentPattern,
          proposedValue: 'gyroid',
          source: 'physics',
          scope: 'model',
          evidenceIds: [`geo:slenderness=${round2(slenderness)}`],
          reason:
            'Switch from crossing infill pattern to non-crossing gyroid to avoid nozzle knock on tall/slender geometry',
          confidence: 0.82,
          modelHash: input.modelHash,
          configHash: input.configHash,
        }),
      );
    }

    // Conditional infill_combination ONLY when physically safe AND speed prioritized AND not load-bearing!
    const currentCombo = boolVal(cfg, 'process', 'infill_combination', false);
    const canCombinePhysically = currentLh * 2 <= nozzle * 0.72;
    const wantsSpeedOverStrength =
      ctx.objective.speedPriority >= 0.45 &&
      ctx.purpose !== 'functional' &&
      ctx.requirements.minimumStrength == null;
    if (wantsSpeedOverStrength && canCombinePhysically && !currentCombo) {
      patches.push(
        createOptimizationPatch({
          parameter: 'infill_combination',
          target: 'process',
          operation: 'set',
          previousValue: false,
          proposedValue: true,
          source: 'physics',
          scope: 'model',
          evidenceIds: [`nozzle:${nozzle}mm`, `lh:${currentLh}mm`],
          reason: `Combined infill (2×${currentLh}mm <= ${round2(nozzle * 0.72)}mm) safely saves cycle time under high speedPriority`,
          confidence: 0.68,
          modelHash: input.modelHash,
          configHash: input.configHash,
        }),
      );
    } else if (currentCombo && (!canCombinePhysically || ctx.purpose === 'functional')) {
      patches.push(
        createOptimizationPatch({
          parameter: 'infill_combination',
          target: 'process',
          operation: 'set',
          previousValue: true,
          proposedValue: false,
          source: 'physics',
          scope: 'model',
          evidenceIds: [`nozzle:${nozzle}mm`, `purpose:${ctx.purpose}`],
          reason:
            'Disable infill_combination where doubled extrusion height exceeds nozzle limit or structural bonding is required',
          confidence: 0.8,
          modelHash: input.modelHash,
          configHash: input.configHash,
        }),
      );
    }

    return { advisor: 'WallAndInfillAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 3. SpeedAndMotionAdvisor — kinematics, slenderness, material variant (PLA SILK, TPU), and flow capacity aware.
   */
  runSpeedAndMotionAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg, evaluation } = input;
    const patches: OptimizationPatch[] = [];
    const calibrationRecommendations: CalibrationRecommendation[] = [];
    const notes: string[] = [];

    const currentOuter = numVal(cfg, 'process', 'outer_wall_speed', 120);
    const currentAccel = numVal(cfg, 'process', 'default_acceleration', 5000);
    const currentOuterAccel = numVal(cfg, 'process', 'outer_wall_acceleration', 3500);
    const slenderness = ctx.geometry?.shape.slendernessRatio ?? 1;

    // Flexible filament (TPU): cap speeds & acceleration
    if (ctx.filament.isFlexible) {
      if (currentOuter > 45) {
        patches.push(
          createOptimizationPatch({
            parameter: 'outer_wall_speed',
            target: 'process',
            operation: 'decrease',
            previousValue: currentOuter,
            proposedValue: 40,
            source: 'physics',
            scope: 'printer_material',
            evidenceIds: [`material:${ctx.filament.variant}`],
            reason:
              'Flexible TPU requires slow steady extrusion to prevent extruder buckling and pressure spikes',
            confidence: 0.86,
            modelHash: input.modelHash,
          }),
        );
      }
      return { advisor: 'SpeedAndMotionAdvisor', patches, calibrationRecommendations, notes };
    }

    // PLA SILK gloss consistency: moderate steady outer wall speed
    if (ctx.filament.variant === 'PLA SILK' && currentOuter > 75) {
      const kEv = collectKnowledgeEvidenceForParam(input.retrieval, 'outer_wall_speed');
      patches.push(
        createOptimizationPatch({
          parameter: 'outer_wall_speed',
          target: 'process',
          operation: 'decrease',
          previousValue: currentOuter,
          proposedValue: 60,
          source: kEv.evidenceIds.length > 0 ? 'empirical_knowledge' : 'physics',
          scope: 'model',
          evidenceIds: [...kEv.evidenceIds, 'material:PLA SILK'],
          reason:
            'PLA Silk luster shifts strongly with extrusion speed; steady ~60mm/s outer wall preserves uniform sheen',
          confidence: 0.8,
          modelHash: input.modelHash,
        }),
      );
    } else if (
      ctx.objective.qualityPriority >= 0.5 &&
      ctx.printer.kinematics === 'bed_slinger' &&
      currentOuter > 110
    ) {
      patches.push(
        createOptimizationPatch({
          parameter: 'outer_wall_speed',
          target: 'process',
          operation: 'decrease',
          previousValue: currentOuter,
          proposedValue: 90,
          source: 'physics',
          scope: 'model',
          evidenceIds: ['kinematics:bed_slinger'],
          reason:
            'Moderate outer wall speed on bed-slinger to improve surface uniformity under high quality priority',
          confidence: 0.72,
          modelHash: input.modelHash,
        }),
      );
    }

    // Reliability-conservative mode: explicitly cap outer wall speed & acceleration for print-success margin
    if (ctx.objective.reliabilityPriority >= 0.45) {
      if (currentOuter > 95) {
        patches.push(
          createOptimizationPatch({
            parameter: 'outer_wall_speed',
            target: 'process',
            operation: 'decrease',
            previousValue: currentOuter,
            proposedValue: 95,
            source: 'physics',
            scope: 'model',
            evidenceIds: ['objective:reliability_conservative', `kinematics:${ctx.printer.kinematics}`],
            reason:
              'Reduce outer wall speed under reliability_conservative objective to minimize layer shifts and overhang curl',
            confidence: 0.82,
            modelHash: input.modelHash,
          }),
        );
      }
      const conservativeAccel = Math.min(ctx.printer.maxAccelMmS2, 3000);
      if (currentAccel > conservativeAccel) {
        patches.push(
          createOptimizationPatch({
            parameter: 'default_acceleration',
            target: 'process',
            operation: 'decrease',
            previousValue: currentAccel,
            proposedValue: conservativeAccel,
            source: 'physics',
            scope: 'model',
            evidenceIds: ['objective:reliability_conservative'],
            reason: 'Conservative default acceleration ceiling for maximum first-attempt reliability',
            confidence: 0.84,
            modelHash: input.modelHash,
          }),
        );
      }
      const conservativeOuterAccel = Math.min(conservativeAccel, 2000);
      if (currentOuterAccel > conservativeOuterAccel) {
        patches.push(
          createOptimizationPatch({
            parameter: 'outer_wall_acceleration',
            target: 'process',
            operation: 'decrease',
            previousValue: currentOuterAccel,
            proposedValue: conservativeOuterAccel,
            source: 'physics',
            scope: 'model',
            evidenceIds: ['objective:reliability_conservative'],
            reason: 'Conservative outer wall acceleration to protect bed adhesion and tall feature stability',
            confidence: 0.84,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    // Bed-slinger tall/slender stability acceleration limit (respects hardware maxAccelMmS2)
    if (
      ctx.printer.kinematics === 'bed_slinger' &&
      slenderness >= 2.2 &&
      ctx.objective.reliabilityPriority < 0.45
    ) {
      const safeTallAccel = Math.min(ctx.printer.maxAccelMmS2, slenderness >= 3.0 ? 3000 : 4000);
      if (currentAccel > safeTallAccel) {
        patches.push(
          createOptimizationPatch({
            parameter: 'default_acceleration',
            target: 'process',
            operation: 'decrease',
            previousValue: currentAccel,
            proposedValue: safeTallAccel,
            source: 'physics',
            scope: 'model',
            evidenceIds: ['kinematics:bed_slinger', `geo:slenderness=${round2(slenderness)}`],
            reason: `Reduce Y-bed inertia oscillation on tall slender model (slenderness=${round2(slenderness)}) on bed-slinger`,
            confidence: 0.82,
            modelHash: input.modelHash,
          }),
        );
      }
      const safeOuterAccel = Math.min(safeTallAccel, 2500);
      if (currentOuterAccel > safeOuterAccel) {
        patches.push(
          createOptimizationPatch({
            parameter: 'outer_wall_acceleration',
            target: 'process',
            operation: 'decrease',
            previousValue: currentOuterAccel,
            proposedValue: safeOuterAccel,
            source: 'physics',
            scope: 'model',
            evidenceIds: ['kinematics:bed_slinger', `geo:slenderness=${round2(slenderness)}`],
            reason: 'Reduce outer-wall ringing on tall bed-slinger part',
            confidence: 0.78,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    // Volumetric flow pressure: recommend calibration if P95 approaches uncalibrated limit
    if (
      !ctx.calibration.calibratedVolumetricFlowMm3S &&
      (evaluation?.reliabilityRisk.extrusionRisk ?? 0) >= 35
    ) {
      calibrationRecommendations.push({
        advisor: 'SpeedAndMotionAdvisor',
        calibrationType: 'max_volumetric_flow',
        parametersAffected: ['filament_max_volumetric_speed'],
        reason:
          'Measured P95 volumetric flow approaches uncalibrated hotend limit; run Max Volumetric Speed test.',
        priority: 'high',
      });
    }

    return { advisor: 'SpeedAndMotionAdvisor', patches, calibrationRecommendations, notes };
  }

  /**
   * 4. SupportAdvisor — geometry-necessity driven & proportional tree branch sizing.
   * NEVER uses a fixed branch diameter across all models/nozzles/kinematics!
   */
  runSupportAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];

    const geo = ctx.geometry;
    const enableSupport = boolVal(cfg, 'process', 'enable_support', false);
    const supportType = strVal(cfg, 'process', 'support_type', 'tree(auto)');
    const currentBranchDia = numVal(cfg, 'process', 'tree_support_branch_diameter', 2.0);
    const currentTopZ = numVal(cfg, 'process', 'support_top_z_distance', 0.2);
    const currentLh = numVal(cfg, 'process', 'layer_height', round2(ctx.nozzle.diameterMm * 0.5));

    if (!geo) {
      notes.push('GeometryFeatureVector unavailable — skipping geometry-based support sizing.');
      return { advisor: 'SupportAdvisor', patches, calibrationRecommendations: [], notes };
    }

    const needsSupport =
      geo.printability.floatingIslandsCount > 0 ||
      geo.printability.overhangAreaTotalMm2 > 180 ||
      geo.printability.unsupportedRegionsCount >= 3;

    if (needsSupport && !enableSupport) {
      patches.push(
        createOptimizationPatch({
          parameter: 'enable_support',
          target: 'process',
          operation: 'set',
          previousValue: false,
          proposedValue: true,
          source: 'physics',
          scope: 'model',
          evidenceIds: [
            `geo:overhangArea=${Math.round(geo.printability.overhangAreaTotalMm2)}mm2`,
            `geo:floatingIslands=${geo.printability.floatingIslandsCount}`,
          ],
          reason: 'Geometry contains significant overhangs or floating islands requiring support structures',
          confidence: 0.85,
          modelHash: input.modelHash,
        }),
      );
    }

    if (needsSupport || enableSupport) {
      // Dynamic tree branch diameter based on model height, nozzle diameter, and bed-slinger kinematics!
      if (supportType.includes('tree')) {
        const heightMm = geo.fundamentals.boundingBoxMm.z;
        const nozzleFactor = ctx.nozzle.diameterMm / 0.4;
        const heightFactor = heightMm >= 140 ? 2.0 : heightMm >= 90 ? 1.5 : 1.0;
        const kinematicsFactor = ctx.printer.kinematics === 'bed_slinger' && heightMm >= 90 ? 1.25 : 1.0;
        const targetBranchDia = round2(clamp(2.0 * nozzleFactor * heightFactor * kinematicsFactor, 1.5, 6.0));

        if (Math.abs(targetBranchDia - currentBranchDia) >= 0.5) {
          patches.push(
            createOptimizationPatch({
              parameter: 'tree_support_branch_diameter',
              target: 'process',
              operation: targetBranchDia > currentBranchDia ? 'increase' : 'decrease',
              previousValue: currentBranchDia,
              proposedValue: targetBranchDia,
              source: 'physics',
              scope: 'model',
              evidenceIds: [
                `geo:height=${Math.round(heightMm)}mm`,
                `kinematics:${ctx.printer.kinematics}`,
                `nozzle:${ctx.nozzle.diameterMm}mm`,
              ],
              reason: `Scale tree branch trunk diameter to ${targetBranchDia}mm for ${Math.round(heightMm)}mm height on ${ctx.printer.kinematics} (${ctx.nozzle.diameterMm}mm nozzle)`,
              confidence: 0.78,
              modelHash: input.modelHash,
            }),
          );
        }

        // OrcaSlicer 2.3.0 C++ Print::validate() rejects tree supports when tree_support_tip_diameter (default 0.8mm)
        // is strictly smaller than support_line_width (e.g., 0.82mm on 0.8mm nozzles!). Scale proportionally when needed.
        const supportLineWidth = numVal(
          cfg,
          'process',
          'support_line_width',
          numVal(cfg, 'process', 'line_width', round2(ctx.nozzle.diameterMm * 1.05)),
        );
        const currentTipDia = numVal(cfg, 'process', 'tree_support_tip_diameter', 0.8);
        const minSafeTipDia = round2(Math.max(0.8, supportLineWidth + 0.08, ctx.nozzle.diameterMm * 1.15));
        if (currentTipDia < minSafeTipDia - 0.01) {
          patches.push(
            createOptimizationPatch({
              parameter: 'tree_support_tip_diameter',
              target: 'process',
              operation: 'increase',
              previousValue: currentTipDia,
              proposedValue: minSafeTipDia,
              source: 'physics',
              scope: 'model',
              evidenceIds: [`nozzle:${ctx.nozzle.diameterMm}mm`, `support_line_width:${supportLineWidth}mm`],
              reason: `Scale tree_support_tip_diameter to ${minSafeTipDia}mm (>= support_line_width ${supportLineWidth}mm) so OrcaSlicer tree support generation remains valid on ${ctx.nozzle.diameterMm}mm nozzle`,
              confidence: 0.9,
              modelHash: input.modelHash,
            }),
          );
        }
      }

      // Layer-height and material-aware breakaway top Z distance (PETG sticks harder than PLA)
      const materialMultiplier = ctx.filament.family === 'PETG' ? 1.25 : 1.05;
      const targetTopZ = round2(clamp(currentLh * materialMultiplier, 0.14, 0.3));
      if (Math.abs(targetTopZ - currentTopZ) >= 0.04) {
        patches.push(
          createOptimizationPatch({
            parameter: 'support_top_z_distance',
            target: 'process',
            operation: targetTopZ > currentTopZ ? 'increase' : 'decrease',
            previousValue: currentTopZ,
            proposedValue: targetTopZ,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`material:${ctx.filament.family}`, `lh:${currentLh}mm`],
            reason: `Set breakaway support_top_z_distance=${targetTopZ}mm proportional to layer_height=${currentLh}mm and ${ctx.filament.family} interlayer adhesion`,
            confidence: 0.75,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    return { advisor: 'SupportAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 5. CoolingAdvisor — material family, enclosure, overhang exposure, and short-layer streak aware.
   */
  runCoolingAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg, measurement, evaluation } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];

    const currentSlowTime = numVal(cfg, 'filament', 'slow_down_layer_time', 6);
    const currentOverhangFan = numVal(cfg, 'filament', 'overhang_fan_speed', 80);

    // Short layer heat accumulation (from full-resolution measurement)
    if (
      (measurement?.layers.shortLayerStreakUnder6Sec ?? 0) >= 10 ||
      (evaluation?.reliabilityRisk.thermalRisk ?? 0) >= 40
    ) {
      const targetSlowTime = ctx.filament.family === 'PLA' ? 8 : ctx.filament.family === 'PETG' ? 10 : 9;
      if (currentSlowTime < targetSlowTime) {
        patches.push(
          createOptimizationPatch({
            parameter: 'slow_down_layer_time',
            target: 'filament',
            operation: 'increase',
            previousValue: currentSlowTime,
            proposedValue: targetSlowTime,
            source: 'physics',
            scope: 'model',
            evidenceIds: [
              `meas:shortLayerStreak=${measurement?.layers.shortLayerStreakUnder6Sec ?? 'eval'}`,
              `material:${ctx.filament.family}`,
            ],
            reason: `Increase minimum layer cooling time to ${targetSlowTime}s to prevent heat curling on consecutive narrow layers`,
            confidence: 0.8,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    // Overhang fan boost for PLA/PETG (NEVER blast 100% fan on ABS/ASA/PC which causes delamination!)
    const hasHeavyOverhangs =
      (ctx.geometry?.printability.overhangAreaTotalMm2 ?? 0) > 250 ||
      (evaluation?.predictedQuality.overhangQualityRisk ?? 0) >= 45;
    if (hasHeavyOverhangs) {
      const maxSafeOverhangFan =
        ctx.filament.family === 'PLA'
          ? 100
          : ctx.filament.family === 'PETG'
            ? 75
            : ctx.filament.requiresEnclosure
              ? 35
              : 80;
      if (currentOverhangFan < maxSafeOverhangFan - 10) {
        patches.push(
          createOptimizationPatch({
            parameter: 'overhang_fan_speed',
            target: 'filament',
            operation: 'increase',
            previousValue: currentOverhangFan,
            proposedValue: maxSafeOverhangFan,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`material:${ctx.filament.family}`],
            reason: `Boost overhang cooling to ${maxSafeOverhangFan}% within safe delamination limit for ${ctx.filament.family}`,
            confidence: 0.78,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    return { advisor: 'CoolingAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 6. ThermalAdvisor — respects calibrated PrinterTunedProfile; NEVER forces blind PLA flow=0.98!
   * Emits calibration recommendations when thermal/flow tuning is absent.
   */
  runThermalAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg } = input;
    const patches: OptimizationPatch[] = [];
    const calibrationRecommendations: CalibrationRecommendation[] = [];
    const notes: string[] = [];

    const currentTemp = numVal(cfg, 'filament', 'nozzle_temperature', 210);
    const currentFlow = numVal(cfg, 'filament', 'filament_flow_ratio', 0.98);

    // Protect & apply verified calibration ONLY when genuinely present
    if (ctx.calibration.calibratedNozzleTempC != null) {
      if (Math.abs(ctx.calibration.calibratedNozzleTempC - currentTemp) >= 2) {
        patches.push(
          createOptimizationPatch({
            parameter: 'nozzle_temperature',
            target: 'filament',
            operation: 'set',
            previousValue: currentTemp,
            proposedValue: ctx.calibration.calibratedNozzleTempC,
            source: 'calibration',
            scope: 'printer_material',
            evidenceIds: [`cal:${ctx.printer.printerId ?? 'printer'}:nozzle_temperature`],
            reason: 'Apply verified PrinterTunedProfile nozzle temperature',
            confidence: 0.95,
            printerId: ctx.printer.printerId ?? undefined,
            filamentId: ctx.filament.filamentId ?? undefined,
          }),
        );
      }
    } else {
      calibrationRecommendations.push({
        advisor: 'ThermalAdvisor',
        calibrationType: 'temperature_tower',
        parametersAffected: ['nozzle_temperature', 'nozzle_temperature_initial_layer'],
        reason: `No verified temperature calibration for ${ctx.filament.variant} on ${ctx.printer.model}; avoid overriding preset blindly.`,
        priority: 'medium',
      });
    }

    if (ctx.calibration.calibratedFlowRatio != null) {
      if (Math.abs(ctx.calibration.calibratedFlowRatio - currentFlow) >= 0.005) {
        patches.push(
          createOptimizationPatch({
            parameter: 'filament_flow_ratio',
            target: 'filament',
            operation: 'set',
            previousValue: currentFlow,
            proposedValue: round3(ctx.calibration.calibratedFlowRatio),
            source: 'calibration',
            scope: 'printer_material',
            evidenceIds: [`cal:${ctx.printer.printerId ?? 'printer'}:filament_flow_ratio`],
            reason:
              'Apply verified PrinterTunedProfile flow ratio (never overwritten by generic PLA heuristic)',
            confidence: 0.95,
            printerId: ctx.printer.printerId ?? undefined,
            filamentId: ctx.filament.filamentId ?? undefined,
          }),
        );
      }
    } else {
      calibrationRecommendations.push({
        advisor: 'ThermalAdvisor',
        calibrationType: 'flow_rate',
        parametersAffected: ['filament_flow_ratio'],
        reason: `No verified flow calibration for ${ctx.filament.variant}; keeping existing flow_ratio=${currentFlow} instead of imposing generic 0.98.`,
        priority: 'medium',
      });
    }

    return { advisor: 'ThermalAdvisor', patches, calibrationRecommendations, notes };
  }

  /**
   * 7. RetractionAdvisor — extruder/material/slenderness-aware.
   * NEVER forces retract_speed=45 for all direct-drive or z_hop=0 on tall slender models!
   */
  runRetractionAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg, evaluation } = input;
    const patches: OptimizationPatch[] = [];
    const calibrationRecommendations: CalibrationRecommendation[] = [];
    const notes: string[] = [];

    const currentRetractLen = numVal(cfg, 'filament', 'filament_retraction_length', 0.8);
    const currentRetractSpeed = numVal(cfg, 'filament', 'filament_retraction_speed', 30);
    const currentZHop = numVal(cfg, 'filament', 'filament_z_hop', 0);
    const currentZHopType = strVal(cfg, 'filament', 'filament_z_hop_types', 'Normal Lift');
    const slenderness = ctx.geometry?.shape.slendernessRatio ?? 1;

    // 1. Apply verified calibration if available
    if (ctx.calibration.calibratedRetractLengthMm != null) {
      if (Math.abs(ctx.calibration.calibratedRetractLengthMm - currentRetractLen) >= 0.1) {
        patches.push(
          createOptimizationPatch({
            parameter: 'filament_retraction_length',
            target: 'filament',
            operation: 'set',
            previousValue: currentRetractLen,
            proposedValue: round2(ctx.calibration.calibratedRetractLengthMm),
            source: 'calibration',
            scope: 'printer_material',
            evidenceIds: [`cal:${ctx.printer.printerId ?? 'printer'}:retraction_length`],
            reason: 'Apply verified PrinterTunedProfile retraction length',
            confidence: 0.95,
          }),
        );
      }
    } else if (ctx.filament.isFlexible && currentRetractSpeed > 25) {
      patches.push(
        createOptimizationPatch({
          parameter: 'filament_retraction_speed',
          target: 'filament',
          operation: 'decrease',
          previousValue: currentRetractSpeed,
          proposedValue: 20,
          source: 'physics',
          scope: 'printer_material',
          evidenceIds: [`material:${ctx.filament.variant}`],
          reason:
            'Flexible TPU requires slow retraction (20mm/s) to avoid filament kinking in extruder gears',
          confidence: 0.85,
        }),
      );
    } else if ((evaluation?.predictedQuality.stringingRisk ?? 0) >= 50) {
      // Multi-cause stringing awareness: recommend calibration + drying instead of blindly jacking up retraction!
      calibrationRecommendations.push(
        {
          advisor: 'RetractionAdvisor',
          calibrationType: 'retraction_tower',
          parametersAffected: ['filament_retraction_length', 'filament_retraction_speed'],
          reason:
            'Elevated stringing risk without verified retraction calibration; run retraction tower rather than guessing retract speed.',
          priority: 'high',
        },
        {
          advisor: 'RetractionAdvisor',
          calibrationType: 'filament_drying',
          parametersAffected: [],
          reason:
            'Moisture is a primary physical driver of stringing (especially on PETG/TPU/PLA Silk); verify spool dryness before excessive retraction.',
          priority: 'medium',
        },
      );
    }

    if (ctx.calibration.calibratedPressureAdvanceK != null) {
      const curPa = numVal(cfg, 'filament', 'pressure_advance', 0);
      if (Math.abs(ctx.calibration.calibratedPressureAdvanceK - curPa) >= 0.004) {
        patches.push(
          createOptimizationPatch({
            parameter: 'pressure_advance',
            target: 'filament',
            operation: 'set',
            previousValue: curPa,
            proposedValue: round3(ctx.calibration.calibratedPressureAdvanceK),
            source: 'calibration',
            scope: 'printer_material',
            evidenceIds: [`cal:${ctx.printer.printerId ?? 'printer'}:pressure_advance`],
            reason: 'Apply verified Pressure Advance K-factor',
            confidence: 0.95,
          }),
        );
      }
    } else if ((evaluation?.predictedQuality.stringingRisk ?? 0) >= 50) {
      calibrationRecommendations.push({
        advisor: 'RetractionAdvisor',
        calibrationType: 'pressure_advance',
        parametersAffected: ['pressure_advance'],
        reason: 'Uncalibrated Pressure Advance contributes to corner bulging and oozing/stringing.',
        priority: 'medium',
      });
    }

    // 2. Context-aware Z-hop: PROTECT tall/slender parts with Spiral Lift instead of blindly setting z_hop=0!
    if (slenderness >= 2.3 || (evaluation?.reliabilityRisk.collisionRisk ?? 0) >= 35) {
      if (currentZHop < 0.2) {
        patches.push(
          createOptimizationPatch({
            parameter: 'filament_z_hop',
            target: 'filament',
            operation: 'increase',
            previousValue: currentZHop,
            proposedValue: 0.4,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`geo:slenderness=${round2(slenderness)}`],
            reason: 'Enable 0.4mm Z-hop to protect tall slender geometry from nozzle travel collisions',
            confidence: 0.8,
            modelHash: input.modelHash,
          }),
        );
      }
      if (currentZHopType !== 'Spiral Lift') {
        patches.push(
          createOptimizationPatch({
            parameter: 'filament_z_hop_types',
            target: 'filament',
            operation: 'set',
            previousValue: currentZHopType,
            proposedValue: 'Spiral Lift',
            source: 'physics',
            scope: 'model',
            evidenceIds: [`geo:slenderness=${round2(slenderness)}`],
            reason:
              'Pair active Z-hop with Spiral Lift trajectory to shear ooze cleanly during vertical lift',
            confidence: 0.78,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    return { advisor: 'RetractionAdvisor', patches, calibrationRecommendations, notes };
  }

  /**
   * 8. BedAdhesionAdvisor — driven by base footprint ratio, slenderness, kinematics, and warp-prone polymers.
   */
  runBedAdhesionAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];

    const currentBrimType = strVal(cfg, 'process', 'brim_type', 'auto_brim');
    const currentBrimWidth = numVal(cfg, 'process', 'brim_width', 0);
    const geo = ctx.geometry;
    const footprintRatio = geo?.shape.baseFootprintRatio ?? null;
    const slenderness = geo?.shape.slendernessRatio ?? 1;

    const needsStrongBrim =
      (footprintRatio !== null && footprintRatio < 0.3) ||
      slenderness >= 2.4 ||
      (ctx.filament.requiresEnclosure && ctx.printer.enclosure === 'open_frame');

    if (needsStrongBrim) {
      const targetWidth =
        slenderness >= 3.0 || ctx.filament.requiresEnclosure || ctx.objective.reliabilityPriority >= 0.45
          ? 8
          : 5;
      if (currentBrimType === 'no_brim' || currentBrimType === 'auto_brim') {
        patches.push(
          createOptimizationPatch({
            parameter: 'brim_type',
            target: 'process',
            operation: 'set',
            previousValue: currentBrimType,
            proposedValue: 'outer_only',
            source: 'physics',
            scope: 'model',
            evidenceIds: [
              `geo:slenderness=${round2(slenderness)}`,
              `geo:footprint=${footprintRatio ?? 'unknown'}`,
            ],
            reason: 'Add outer_only brim to anchor small base footprint / tall slender or warp-prone print',
            confidence: 0.84,
            modelHash: input.modelHash,
          }),
        );
      }
      if (currentBrimWidth < targetWidth) {
        patches.push(
          createOptimizationPatch({
            parameter: 'brim_width',
            target: 'process',
            operation: 'increase',
            previousValue: currentBrimWidth,
            proposedValue: targetWidth,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`geo:slenderness=${round2(slenderness)}`],
            reason: `Set ${targetWidth}mm brim width proportional to model slenderness/warping risk`,
            confidence: 0.82,
            modelHash: input.modelHash,
          }),
        );
      }
    }

    return { advisor: 'BedAdhesionAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 9. OrientationAdvisor — checks pre-sliced GeometryFeatureVector cardinal orientation candidates.
   * NEVER assumes tilting 30° is always beneficial; only proposes orientation changes backed by
   * quantitative overhang/contact improvements and build-volume fit.
   */
  runOrientationAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];
    const geo = ctx.geometry;

    if (!geo || geo.orientation.candidates.length < 2) {
      notes.push('No multi-orientation geometry candidates available.');
      return { advisor: 'OrientationAdvisor', patches, calibrationRecommendations: [], notes };
    }

    const current = geo.orientation.candidates[0];
    const bv = ctx.printer.buildVolumeMm;
    const bestAlt = geo.orientation.candidates
      .slice(1)
      .filter(
        (c) =>
          c.fitsBuildVolume &&
          c.transformedBuildVolumeMm.x <= bv.x - 4 &&
          c.transformedBuildVolumeMm.y <= bv.y - 4 &&
          c.transformedBuildVolumeMm.z <= bv.z - 4,
      )
      .sort((a, b) => a.overhangAreaMm2 - b.overhangAreaMm2)[0];

    const axisToRot: Record<string, { x: number; y: number }> = {
      '+Z': { x: 0, y: 0 },
      '-Z': { x: 180, y: 0 },
      '+X': { x: 0, y: -90 },
      '-X': { x: 0, y: 90 },
      '+Y': { x: 90, y: 0 },
      '-Y': { x: -90, y: 0 },
    };

    if (
      bestAlt &&
      bestAlt.overhangDeltaVsCurrentPct <= -12 &&
      bestAlt.bedContactAreaMm2 >= current.bedContactAreaMm2 * 0.85
    ) {
      const rot = axisToRot[bestAlt.axis] ?? { x: 0, y: 0 };
      if (rot.x !== 0) {
        patches.push(
          createOptimizationPatch({
            parameter: 'scene_rotation_x_deg',
            target: 'scene',
            operation: 'set',
            previousValue: 0,
            proposedValue: rot.x,
            source: 'physics',
            scope: 'scene',
            evidenceIds: [`geo:overhangDeltaPct=${round2(bestAlt.overhangDeltaVsCurrentPct)}%`],
            reason: `Candidate orientation "${bestAlt.label}" cuts overhang area by ${Math.abs(round2(bestAlt.overhangDeltaVsCurrentPct))}% while preserving bed contact`,
            confidence: 0.74,
            modelHash: input.modelHash,
          }),
        );
      }
      if (rot.y !== 0) {
        patches.push(
          createOptimizationPatch({
            parameter: 'scene_rotation_y_deg',
            target: 'scene',
            operation: 'set',
            previousValue: 0,
            proposedValue: rot.y,
            source: 'physics',
            scope: 'scene',
            evidenceIds: [`geo:overhangDeltaPct=${round2(bestAlt.overhangDeltaVsCurrentPct)}%`],
            reason: `Candidate orientation "${bestAlt.label}" reduces overhang area while fitting build volume`,
            confidence: 0.74,
            modelHash: input.modelHash,
          }),
        );
      }
    } else {
      notes.push(
        'Current upright orientation is already near-optimal or alternatives do not safely improve overhang/contact.',
      );
    }

    return { advisor: 'OrientationAdvisor', patches, calibrationRecommendations: [], notes };
  }

  /**
   * 10. LocalRefinementAdvisor — shallow-slope top sealing, dimensional precision, and seam placement.
   * Respects functional/mechanical vs organic decorative differences!
   */
  runLocalRefinementAdvisor(input: FunctionalAdvisorsInput): AdvisorOutput {
    const { context: ctx, currentConfig: cfg, evaluation } = input;
    const patches: OptimizationPatch[] = [];
    const notes: string[] = [];

    const shallowRatio = ctx.geometry?.printability.shallowSlopeAreaRatio ?? 0;
    const stairRisk = evaluation?.predictedQuality.stairSteppingRisk ?? 0;
    const onlyOneWall = boolVal(cfg, 'process', 'only_one_wall_top', false);
    const preciseOuter = boolVal(cfg, 'process', 'precise_outer_wall', false);

    if (ctx.purpose === 'precision_mechanical' || ctx.requirements.dimensionalToleranceMm != null) {
      if (!preciseOuter) {
        patches.push(
          createOptimizationPatch({
            parameter: 'precise_outer_wall',
            target: 'process',
            operation: 'set',
            previousValue: false,
            proposedValue: true,
            source: 'physics',
            scope: 'model',
            evidenceIds: [`purpose:${ctx.purpose}`],
            reason:
              'Enable precise_outer_wall to tighten XY dimensional tolerance on mechanical/tolerance-critical parts',
            confidence: 0.8,
            modelHash: input.modelHash,
          }),
        );
      }
    } else if ((shallowRatio >= 0.08 || stairRisk >= 60) && onlyOneWall) {
      patches.push(
        createOptimizationPatch({
          parameter: 'only_one_wall_top',
          target: 'process',
          operation: 'set',
          previousValue: true,
          proposedValue: false,
          source: 'physics',
          scope: 'model',
          evidenceIds: [`geo:shallowSlope=${round2(shallowRatio)}`],
          reason:
            'Disable only_one_wall_top on exposed shallow curved slopes to prevent thin-shell pitting and stair-step gaps',
          confidence: 0.76,
          modelHash: input.modelHash,
        }),
      );
    }

    // Apply compatible retrieved RAG knowledge interventions under strict governance:
    //  - NEVER turn unverified/community claims into automatic overrides for core geometry, calibration, or hardware limits!
    //  - NEVER inject hardware_constraint ceiling specs (e.g. max machine accel = 20000) as optimization targets!
    const PROTECTED_RAG_CORE_KEYS = new Set([
      'layer_height',
      'default_acceleration',
      'outer_wall_acceleration',
      'pressure_advance',
      'filament_flow_ratio',
      'wall_loops',
      'top_shell_layers',
      'bottom_shell_layers',
      'nozzle_temperature',
      'nozzle_temperature_initial_layer',
      'hot_plate_temp',
      'textured_plate_temp',
      'sparse_infill_density',
      'sparse_infill_pattern',
      'wall_generator',
    ]);
    if (input.retrieval) {
      for (const hit of input.retrieval.hits) {
        if (hit.compatibility !== 'exact_match' && hit.compatibility !== 'compatible_match') {
          continue;
        }
        // Machine/hardware profile cards record physical ceilings, not active slicing targets!
        if (hit.entry.type === 'hardware_constraint') {
          notes.push(
            `RAG hardware constraint reference [${hit.entry.title}] observed (not applied as active override).`,
          );
          continue;
        }
        const isEvidenceBackedOrVerified =
          hit.entry.verificationStatus === 'evidence_backed' ||
          hit.entry.verificationStatus === 'empirical_verified' ||
          hit.entry.verificationStatus === 'production_eligible';
        if (!isEvidenceBackedOrVerified) {
          notes.push(
            `RAG community/unverified reference [${hit.entry.title}] (${hit.entry.verificationStatus}) kept advisory only (not auto-applied).`,
          );
          continue;
        }
        for (const intv of hit.entry.interventions) {
          if (intv.value === undefined) continue;
          // Protect core geometry/calibration/speed parameters from broad profile-card leakage across objectives
          if (
            PROTECTED_RAG_CORE_KEYS.has(intv.parameter) &&
            hit.entry.verificationStatus !== 'empirical_verified' &&
            hit.entry.verificationStatus !== 'production_eligible'
          ) {
            notes.push(
              `Skipped non-empirical RAG override ${intv.parameter}=${String(intv.value)} from [${hit.entry.title}] (requires empirical verification or user opt-in).`,
            );
            continue;
          }
          if (intv.parameter === 'default_acceleration' && Number(intv.value) > 10000) {
            continue;
          }
          const target: PatchTarget = intv.target;
          const prev = cfg[target]?.[intv.parameter] ?? null;
          if (prev === intv.value) continue;
          const src =
            hit.entry.verificationStatus === 'empirical_verified' ||
            hit.entry.verificationStatus === 'production_eligible'
              ? 'empirical_knowledge'
              : 'community_knowledge';
          patches.push(
            createOptimizationPatch({
              parameter: intv.parameter,
              target,
              operation: intv.operation === 'range' ? 'suggest_range' : 'set',
              previousValue: prev,
              proposedValue: intv.value,
              source: src,
              scope: 'model',
              evidenceIds: [...hit.entry.evidenceIds, hit.entry.id],
              reason: `RAG knowledge [${hit.entry.title}] (${hit.compatibility}, ${hit.entry.verificationStatus}): ${intv.tradeoffs?.join('; ') || hit.entry.description.slice(0, 120)}`,
              confidence: hit.entry.confidence,
              modelHash: input.modelHash,
              configHash: input.configHash,
            }),
          );
        }
      }
    }

    return { advisor: 'LocalRefinementAdvisor', patches, calibrationRecommendations: [], notes };
  }
}
