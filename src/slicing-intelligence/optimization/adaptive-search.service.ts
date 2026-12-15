import { Injectable } from '@nestjs/common';
import {
  type ResolveConfigurationInput,
  type ResolvedConfigurationSnapshot,
  resolveConfiguration,
} from '../configuration/config-resolver';
import { createOptimizationPatch, type OptimizationPatch } from '../configuration/patch-provenance';
import type { PrintContext } from '../context/print-context';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { CandidateArchetype } from '../experiments/candidate-evaluation.service';
import type { ImmutableSceneSnapshot } from '../experiments/headless-slicing.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { type CandidateProposal, CandidateProposalService } from './candidate-proposal.service';

/**
 * Shared Local Adaptive Search Engine (Phase 11 — Section 2 & 4).
 *
 * Reuses the EXACT V2 `CandidateProposalService`, `resolveConfiguration`, `ParameterRegistry`,
 * `HardwareSafetyGateService`, and `CandidateEvaluationService` — NEVER writes a separate optimizer!
 *
 * Operates 100% locally in deterministic mode (zero LLM or network required), inspecting already-sliced
 * measurements, time attributions, and the current local Pareto frontier to synthesize targeted
 * follow-up candidates within the per-model candidate budget.
 */

export interface AdaptiveSearchCandidateSpec {
  candidateId: string;
  archetype: CandidateArchetype;
  strategy: string;
  roundIndex: number;
  parentCandidateId: string | null;
  resolvedSnapshot: ResolvedConfigurationSnapshot;
  sceneSnapshot: ImmutableSceneSnapshot;
  proposal: CandidateProposal | null;
  rationale: string;
  knowledgeIds: string[];
  evidenceIds: string[];
}

export interface AdaptiveSearchObservedCandidate {
  candidateId: string;
  archetype: CandidateArchetype;
  strategy: string;
  roundIndex: number;
  configHash: string;
  isParetoOptimal: boolean;
  lifecycleStatus: string;
  resolvedSnapshot: ResolvedConfigurationSnapshot;
  measurement: ToolpathFeatureVector | null;
  timeAttribution: PrintTimeAttributionReport | null;
  evaluation: IndependentEvaluationReport | null;
}

export interface AdaptiveSearchRoundInput {
  modelHash: string;
  sceneHash: string;
  context: PrintContext;
  baselineConfigInput: ResolveConfigurationInput;
  retrieval: RetrievalResponse;
  observed: AdaptiveSearchObservedCandidate[];
  roundIndex: number;
  remainingBudget: number;
  options: {
    enableAdvisorCandidates: boolean;
    enableCommunityHypothesisCandidates: boolean;
    enableAdaptiveParetoMutation: boolean;
    enableLocalFineZCandidates: boolean;
    maxCommunityHypothesesPerModel: number;
    randomSeed: number;
  };
}

function numVal(map: Record<string, unknown>, key: string, fallback: number): number {
  const v = map[key];
  if (v === undefined || v === null || typeof v === 'boolean') return fallback;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function makeAdaptivePatch(
  id: string,
  target: 'process' | 'filament' | 'printer' | 'scene',
  parameter: string,
  previousValue: unknown,
  proposedValue: unknown,
  reason: string,
  evidenceIds: string[],
  modelHash: string,
): OptimizationPatch {
  return createOptimizationPatch({
    id,
    parameter,
    target,
    operation: 'set',
    previousValue,
    proposedValue,
    source: 'virtual_experiment',
    scope: 'experiment',
    evidenceIds,
    reason,
    confidence: 0.65,
    modelHash,
  });
}

export interface ContextAwareSearchDimensionPriority {
  dimension:
    | 'support_strategy'
    | 'thin_wall_fidelity'
    | 'tall_stability_motion'
    | 'surface_layer_quality'
    | 'bridge_cooling'
    | 'speed_infill_efficiency';
  priority: 'high' | 'medium' | 'low' | 'skip';
  reason: string;
}

export interface ContextAwareExperimentPlan {
  modelHash: string;
  defaultPurpose: PrintContext['purpose'];
  dimensions: ContextAwareSearchDimensionPriority[];
  prioritizeSupportStrategy: boolean;
  skipSupportExperiments: boolean;
  prioritizeThinWallFidelity: boolean;
  prioritizeTallStabilityMotion: boolean;
  prioritizeSurfaceLayerQuality: boolean;
  prioritizeBridgeCooling: boolean;
  recommendedLocalFineZBandMm: { minZMm: number; maxZMm: number } | null;
  plannedStrategyOrder: string[];
  skippedDimensions: string[];
}

/**
 * Context-aware Experiment Planner (Phase 11.1 — Section 6).
 *
 * Uses continuous `GeometryFeatureVector` metrics, machine, material, and calibration
 * to allocate candidate budget intelligently instead of running fixed uniform trials
 * (e.g. skips support-strategy experiments when model has minimal/no overhangs!).
 */
export function buildContextAwareSearchPlan(
  context: PrintContext,
  modelHash = 'unknown',
): ContextAwareExperimentPlan {
  const geom = context.geometry;
  const nozzle = context.nozzle.diameterMm;
  const dimensions: ContextAwareSearchDimensionPriority[] = [];
  const skippedDimensions: string[] = [];

  const overhangArea = geom?.printability.overhangAreaTotalMm2 ?? 0;
  const severeOverhang = geom?.printability.severeOverhangAreaMm2 ?? 0;
  const floatingIslands = geom?.printability.floatingIslandsCount ?? 0;
  const bridgeCount = geom?.printability.bridgeCandidates.count ?? 0;
  const bridgeSpan = geom?.printability.bridgeCandidates.maxEstimatedSpanMm ?? 0;
  const thinWalls = geom?.printability.thinWallRegionsCount ?? 0;
  const minThickness = geom?.shape.estimatedLocalThicknessMm.min ?? null;
  const slenderness = geom?.shape.slendernessRatio ?? 1;
  const baseRatio = geom?.shape.baseFootprintRatio ?? 0.5;
  const tippingRisk = geom?.printability.stabilityIndicators.tippingRisk ?? 'low';
  const shallowRatio = geom?.printability.shallowSlopeAreaRatio ?? 0;
  const stairSens = geom?.printability.stairSteppingSensitivity ?? 'low';
  const highCurv = geom?.shape.curvatureDistribution.highCurvatureRatio ?? 0;
  const zHeight = geom?.fundamentals.boundingBoxMm.z ?? 0;

  // 1. Support strategy — SKIP when model has minimal/zero overhang!
  const needsSupportFocus = overhangArea >= 40 || severeOverhang >= 15 || floatingIslands > 0;
  const skipSupportExperiments =
    geom !== null && overhangArea < 10 && severeOverhang < 4 && floatingIslands === 0 && bridgeCount === 0;
  if (skipSupportExperiments) {
    dimensions.push({
      dimension: 'support_strategy',
      priority: 'skip',
      reason: `Minimal/zero overhangs (${overhangArea.toFixed(1)}mm², 0 floating islands) — do not waste candidate budget on support strategy trials.`,
    });
    skippedDimensions.push('support_strategy');
  } else if (needsSupportFocus) {
    dimensions.push({
      dimension: 'support_strategy',
      priority: 'high',
      reason: `Significant overhangs (${overhangArea.toFixed(1)}mm², severe=${severeOverhang.toFixed(1)}mm², islands=${floatingIslands}) — prioritize Tree vs Normal/Snug support & overhang speeds.`,
    });
  } else {
    dimensions.push({
      dimension: 'support_strategy',
      priority: 'low',
      reason: `Moderate local overhang (${overhangArea.toFixed(1)}mm²) — keep support trials secondary.`,
    });
  }

  // 2. Thin-wall & geometry fidelity (explicitly distinguishes direct thin-wall regions vs 2V/A proxy!)
  const proxyThick = geom?.shape.equivalentThicknessProxyMm ?? null;
  const directThinWall = thinWalls > 0 || (minThickness !== null && minThickness <= nozzle * 3.5);
  const proxyThinWall =
    !directThinWall &&
    proxyThick !== null &&
    proxyThick.valueMm !== null &&
    proxyThick.valueMm > 0 &&
    proxyThick.valueMm < Math.max(2.0, nozzle * 4.5);
  const prioritizeThinWallFidelity = directThinWall || proxyThinWall;
  dimensions.push({
    dimension: 'thin_wall_fidelity',
    priority: directThinWall ? 'high' : proxyThinWall ? 'medium' : 'low',
    reason: directThinWall
      ? `Thin walls detected (regions=${thinWalls}, minThickness=${minThickness ?? 'est'}mm vs nozzle=${nozzle}mm) — prioritize Arachne wall generator & precise outer wall.`
      : proxyThinWall
        ? `Thin-shell proxy triggered via equivalentThicknessProxy(2V/A)=${proxyThick?.valueMm}mm (reliability=${proxyThick?.reliability}; heuristic proxy only, NOT exact local thickness) — schedule Arachne fidelity trial.`
        : 'No thin-wall regions detected.',
  });

  // 3. Tall / slender motion & stability
  const prioritizeTallStabilityMotion =
    tippingRisk !== 'low' || slenderness >= 2.0 || (baseRatio < 0.22 && zHeight >= 25);
  dimensions.push({
    dimension: 'tall_stability_motion',
    priority: prioritizeTallStabilityMotion ? 'high' : 'low',
    reason: prioritizeTallStabilityMotion
      ? `Stability-sensitive geometry (slenderness=${slenderness.toFixed(2)}, tippingRisk=${tippingRisk}, baseFootprintRatio=${baseRatio.toFixed(2)}) — prioritize brim, controlled accel & Z-hop.`
      : 'Stable footprint-to-height ratio.',
  });

  // 4. Curved / shallow-slope surface & Local Fine Z
  const prioritizeSurfaceLayerQuality = shallowRatio >= 0.08 || stairSens !== 'low' || highCurv >= 0.22;
  let recommendedLocalFineZBandMm: { minZMm: number; maxZMm: number } | null = null;
  if (geom && zHeight >= 20 && prioritizeSurfaceLayerQuality) {
    const zMax = Math.round(zHeight * 10) / 10;
    recommendedLocalFineZBandMm = {
      minZMm: Math.round(zMax * 0.6 * 10) / 10,
      maxZMm: zMax,
    };
  }
  dimensions.push({
    dimension: 'surface_layer_quality',
    priority: prioritizeSurfaceLayerQuality ? 'high' : 'medium',
    reason: prioritizeSurfaceLayerQuality
      ? `Curved/shallow-slope surface (shallowSlope=${shallowRatio.toFixed(2)}, stairStepping=${stairSens}, highCurv=${highCurv.toFixed(2)}) — prioritize layer height, outer wall finish & Local Fine Z.`
      : 'Mostly planar geometry — prioritize crisp walls & speed efficiency over fine Z.',
  });

  // 5. Bridge & cooling
  const prioritizeBridgeCooling = bridgeCount > 0 && bridgeSpan >= 6;
  dimensions.push({
    dimension: 'bridge_cooling',
    priority: prioritizeBridgeCooling ? 'high' : 'low',
    reason: prioritizeBridgeCooling
      ? `Bridge spans detected (count=${bridgeCount}, maxSpan=${bridgeSpan.toFixed(1)}mm) — prioritize bridge speed & overhang fan cooling.`
      : 'No significant free-air bridges detected.',
  });

  // 6. Speed / infill efficiency (always active as baseline trade-off axis)
  dimensions.push({
    dimension: 'speed_infill_efficiency',
    priority: 'medium',
    reason: `Evaluate time/material Pareto trade-offs within ${context.printer.brand} ${context.printer.model} hardware envelope (${context.printer.maxAccelMmS2} mm/s²).`,
  });

  const plannedStrategyOrder = [
    'immutable_baseline',
    'adaptive_balanced',
    ...(prioritizeSurfaceLayerQuality ? ['quality_surface_focused'] : []),
    'efficiency_fast_material',
    ...(prioritizeTallStabilityMotion ? ['reliability_conservative'] : []),
    ...(prioritizeThinWallFidelity ? ['adaptive_thin_wall_arachne'] : []),
    ...(prioritizeTallStabilityMotion ? ['adaptive_tall_stability_motion'] : []),
    ...(prioritizeBridgeCooling ? ['adaptive_bridge_cooling'] : []),
    ...(!skipSupportExperiments ? ['adaptive_support_strategy_alt'] : []),
    'adaptive_infill_motion_relief',
    'adaptive_surface_precision_refine',
    ...(recommendedLocalFineZBandMm ? ['adaptive_local_fine_z_band'] : []),
    'adaptive_pareto_crossover',
  ];

  return {
    modelHash,
    defaultPurpose: context.purpose,
    dimensions,
    prioritizeSupportStrategy: needsSupportFocus,
    skipSupportExperiments,
    prioritizeThinWallFidelity,
    prioritizeTallStabilityMotion,
    prioritizeSurfaceLayerQuality,
    prioritizeBridgeCooling,
    recommendedLocalFineZBandMm,
    plannedStrategyOrder,
    skippedDimensions,
  };
}

@Injectable()
export class AdaptiveSearchService {
  constructor(private readonly proposalService: CandidateProposalService) {}

  buildSearchPlan(context: PrintContext, modelHash?: string): ContextAwareExperimentPlan {
    return buildContextAwareSearchPlan(context, modelHash);
  }

  /**
   * Produces the next deterministic batch of candidate specs for `roundIndex`:
   *  - Round 0: Immutable baseline seed.
   *  - Round 1: Context-aware V2 advisor proposals + scoped Community Knowledge hypotheses.
   *  - Round 2+: Local Pareto-guided adaptive search based on measured time attribution,
   *              material/support bottlenecks, surface curvature Z-bands, and Pareto crossover.
   */
  planNextCandidates(input: AdaptiveSearchRoundInput): AdaptiveSearchCandidateSpec[] {
    if (input.remainingBudget <= 0) return [];
    const seenConfigHashes = new Set(input.observed.map((o) => o.configHash));
    const seenStrategies = new Set(input.observed.map((o) => o.strategy));
    const planned: AdaptiveSearchCandidateSpec[] = [];

    const pushIfNovel = (spec: AdaptiveSearchCandidateSpec) => {
      if (planned.length >= input.remainingBudget) return;
      const key = `${spec.resolvedSnapshot.configHash}:${JSON.stringify(spec.sceneSnapshot.layerRanges ?? [])}`;
      if (seenConfigHashes.has(key) && spec.archetype !== 'local_refinement') return;
      if (seenStrategies.has(spec.strategy)) return;
      seenConfigHashes.add(key);
      seenStrategies.add(spec.strategy);
      planned.push(spec);
    };

    const baselineSnap = resolveConfiguration(input.baselineConfigInput);
    const baselineObs = input.observed.find((o) => o.archetype === 'baseline_replay') ?? null;

    // -----------------------------------------------------------------------
    // ROUND 0 — Immutable Baseline Seed
    // -----------------------------------------------------------------------
    if (input.roundIndex === 0) {
      if (!baselineObs) {
        pushIfNovel({
          candidateId: `r0_baseline_${input.modelHash.slice(0, 8)}`,
          archetype: 'baseline_replay',
          strategy: 'immutable_baseline',
          roundIndex: 0,
          parentCandidateId: null,
          resolvedSnapshot: baselineSnap,
          sceneSnapshot: {},
          proposal: null,
          rationale: 'Immutable baseline reference replay prior to adaptive search',
          knowledgeIds: [],
          evidenceIds: [],
        });
      }
      return planned;
    }

    // -----------------------------------------------------------------------
    // ROUND 1 — Shared V2 Functional Advisors + Community Knowledge Hypotheses
    // -----------------------------------------------------------------------
    if (input.roundIndex === 1) {
      const baseMeas = baselineObs?.measurement ?? null;
      const baseEval = baselineObs?.evaluation ?? null;

      if (input.options.enableAdvisorCandidates) {
        const proposals = this.proposalService.generateCandidateProposals({
          context: input.context,
          baselineConfigInput: input.baselineConfigInput,
          measurement: baseMeas,
          evaluation: baseEval,
          retrieval: input.retrieval,
          modelHash: input.modelHash,
          sceneHash: input.sceneHash,
        });

        const archetypeMap: Record<string, CandidateArchetype> = {
          adaptive_balanced: 'context_aware_advisor',
          quality_surface_focused: 'quality',
          efficiency_fast_material: 'efficiency',
          reliability_conservative: 'reliability',
        };

        for (const p of proposals) {
          if (p.strategy === 'local_fine_z') continue; // handled explicitly with support compatibility below
          const arch = archetypeMap[p.strategy] ?? 'context_aware_advisor';
          pushIfNovel({
            candidateId: `r1_${p.strategy}_${input.modelHash.slice(0, 8)}`,
            archetype: arch,
            strategy: p.strategy,
            roundIndex: 1,
            parentCandidateId: baselineObs?.candidateId ?? null,
            resolvedSnapshot: p.resolvedSnapshot,
            sceneSnapshot: {},
            proposal: p,
            rationale: p.rationale,
            knowledgeIds: input.retrieval.hits.slice(0, 6).map((h) => h.entry.id),
            evidenceIds: p.evidenceIds,
          });
        }
      }

      if (
        input.options.enableCommunityHypothesisCandidates &&
        input.options.maxCommunityHypothesesPerModel > 0
      ) {
        const hypRes = this.proposalService.generateKnowledgeHypothesisCandidates({
          context: input.context,
          baselineConfigInput: input.baselineConfigInput,
          retrieval: input.retrieval,
          modelHash: input.modelHash,
          sceneHash: input.sceneHash,
          maxHypotheses: input.options.maxCommunityHypothesesPerModel,
        });
        for (const h of hypRes.hypotheses) {
          pushIfNovel({
            candidateId: `r1_hyp_${h.knowledgeId.slice(-8)}_${input.modelHash.slice(0, 8)}`,
            archetype: 'knowledge_hypothesis',
            strategy: `knowledge_hypothesis:${h.knowledgeId}`,
            roundIndex: 1,
            parentCandidateId: baselineObs?.candidateId ?? null,
            resolvedSnapshot: h.proposal.resolvedSnapshot,
            sceneSnapshot: {},
            proposal: h.proposal,
            rationale: h.proposal.rationale,
            knowledgeIds: [h.knowledgeId],
            evidenceIds: h.evidenceIds,
          });
        }
      }

      return planned;
    }

    // -----------------------------------------------------------------------
    // ROUND 2+ — Local Pareto-Guided Adaptive Search (Driven by Measured Evidence!)
    // -----------------------------------------------------------------------
    if (!input.options.enableAdaptiveParetoMutation) return [];

    const effectiveObserved = input.observed.filter(
      (o) => o.lifecycleStatus === 'effective' && o.measurement && o.evaluation,
    );
    if (effectiveObserved.length === 0) return [];

    const paretoObserved = effectiveObserved.filter((o) => o.isParetoOptimal);
    const parentPool = paretoObserved.length > 0 ? paretoObserved : effectiveObserved;

    // Pick key Pareto anchors: fastest, highest-quality, highest-reliability
    const fastestParent = [...parentPool].sort(
      (a, b) =>
        (a.evaluation?.cost.estimatedPrintTimeSec ?? Number.MAX_SAFE_INTEGER) -
        (b.evaluation?.cost.estimatedPrintTimeSec ?? Number.MAX_SAFE_INTEGER),
    )[0];
    const qualityParent = [...parentPool].sort(
      (a, b) =>
        (b.evaluation?.predictedQuality.compositeQualityIndex ?? 0) -
        (a.evaluation?.predictedQuality.compositeQualityIndex ?? 0),
    )[0];
    const reliableParent = [...parentPool].sort(
      (a, b) =>
        (b.evaluation?.reliabilityRisk.compositeReliabilityIndex ?? 0) -
        (a.evaluation?.reliabilityRisk.compositeReliabilityIndex ?? 0),
    )[0];

    const baseProc = baselineSnap.resolved.process;
    const basePrinter = baselineSnap.resolved.printer;
    const geom = input.context.geometry;
    const evidenceAnchor = [baselineObs?.candidateId ?? fastestParent.candidateId];
    const searchPlan = buildContextAwareSearchPlan(input.context, input.modelHash);

    // Context-Aware Hypothesis 1: Thin-Wall Arachne & Geometry Fidelity (when thin_wall prioritized!)
    if (searchPlan.prioritizeThinWallFidelity && !seenStrategies.has('adaptive_thin_wall_arachne')) {
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_tw_generator',
          'process',
          'wall_generator',
          baseProc.wall_generator ?? 'classic',
          'arachne',
          'Thin-wall geometry detected; switch wall_generator to Arachne for variable extrusion width fidelity.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_tw_detect',
          'process',
          'detect_thin_wall',
          baseProc.detect_thin_wall ?? false,
          true,
          'Enable thin-wall detection to prevent dropped sub-perimeter features.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_tw_precise',
          'process',
          'precise_outer_wall',
          baseProc.precise_outer_wall ?? false,
          true,
          'Enable precise outer wall overlap for dimensional fidelity on thin ribs/shells.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_thin_wall_arachne',
        rationale: `Context-Aware Adaptive Round ${input.roundIndex}: thin-wall geometry prioritized Arachne + precise outer wall fidelity.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: { quality: 'Improved thin-wall & fine feature fidelity' },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_thin_wall_${input.modelHash.slice(0, 8)}`,
        archetype: 'quality',
        strategy: 'adaptive_thin_wall_arachne',
        roundIndex: input.roundIndex,
        parentCandidateId: qualityParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Context-Aware Hypothesis 2: Tall/Slender Motion & Stability Protection
    if (searchPlan.prioritizeTallStabilityMotion && !seenStrategies.has('adaptive_tall_stability_motion')) {
      const curOuterAcc = numVal(baseProc, 'outer_wall_acceleration', 4000);
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_stab_brim',
          'process',
          'brim_width',
          baseProc.brim_width ?? 0,
          Math.max(6, numVal(baseProc, 'brim_width', 0)),
          'Tall/slender or low bed-contact footprint: widen outer brim to prevent tipping knockover.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_stab_acc',
          'process',
          'outer_wall_acceleration',
          curOuterAcc,
          Math.min(curOuterAcc, 2200),
          'Cap outer wall acceleration to reduce resonant wobble on tall/slender geometry.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_stab_zhop',
          'printer',
          'z_hop',
          basePrinter.z_hop ?? 0.4,
          0.3,
          'Maintain 0.3mm Z-hop clearance during travel over tall slender tips.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_tall_stability_motion',
        rationale: `Context-Aware Adaptive Round ${input.roundIndex}: stability-sensitive geometry prioritized brim + dampened acceleration + Z-hop.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: { reliability: 'Reduced tipping/wobble failure risk on tall/slender part' },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_tall_stab_${input.modelHash.slice(0, 8)}`,
        archetype: 'reliability',
        strategy: 'adaptive_tall_stability_motion',
        roundIndex: input.roundIndex,
        parentCandidateId: reliableParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Context-Aware Hypothesis 3: Bridge Speed & Cooling
    if (searchPlan.prioritizeBridgeCooling && !seenStrategies.has('adaptive_bridge_cooling')) {
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_brg_spd',
          'process',
          'bridge_speed',
          baseProc.bridge_speed ?? 50,
          30,
          'Bridge spans detected; lower bridge speed to 30mm/s for taut horizontal extrusion.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_brg_overhang',
          'process',
          'overhang_3_4_speed',
          baseProc.overhang_3_4_speed ?? 35,
          25,
          'Slow steep perimeter edges flanking bridge anchors.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_bridge_cooling',
        rationale: `Context-Aware Adaptive Round ${input.roundIndex}: bridge-sensitive geometry prioritized lower bridge & anchor overhang speed.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: { quality: 'Reduced bridge sagging on horizontal air spans' },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_bridge_${input.modelHash.slice(0, 8)}`,
        archetype: 'quality',
        strategy: 'adaptive_bridge_cooling',
        roundIndex: input.roundIndex,
        parentCandidateId: qualityParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Context-Aware Hypothesis 4: Priority Local Fine Z-Band when curved/shallow-slope geometry is detected!
    if (
      input.options.enableLocalFineZCandidates &&
      searchPlan.prioritizeSurfaceLayerQuality &&
      searchPlan.recommendedLocalFineZBandMm &&
      !seenStrategies.has('adaptive_local_fine_z_band')
    ) {
      const band = searchPlan.recommendedLocalFineZBandMm;
      const baseLh = numVal(baseProc, 'layer_height', 0.2);
      const fineLh = Math.max(0.08, Math.round(baseLh * 0.6 * 100) / 100);
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_lfz_sup_type',
          'process',
          'support_type',
          baseProc.support_type,
          'normal(auto)',
          'Switch to OrcaSlicer-compatible normal(auto)+snug support so Metadata/layer_config_ranges.xml executes validly.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_lfz_sup_style',
          'process',
          'support_style',
          baseProc.support_style ?? 'default',
          'snug',
          'Snug support preserves compatibility with variable local Z-band.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_local_fine_z_band',
        rationale: `Context-Aware Adaptive Round ${input.roundIndex}: shallow-slope/curved geometry prioritized local fine Z-band [${band.minZMm}..${band.maxZMm}mm -> ${fineLh}mm] while keeping ${baseLh}mm base.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: {
          quality: 'Reduced stair-stepping on upper dome/detail band',
          time: 'Much faster than global fine layer height',
        },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_local_fine_z_${input.modelHash.slice(0, 8)}`,
        archetype: 'local_refinement',
        strategy: 'adaptive_local_fine_z_band',
        roundIndex: input.roundIndex,
        parentCandidateId: qualityParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {
          layerRanges: [{ minZMm: band.minZMm, maxZMm: band.maxZMm, overrides: { layer_height: fineLh } }],
        },
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Adaptive Hypothesis A: Time-Attribution Bottleneck Relief (Infill / Inner Wall / Retraction)
    const baseAttr = baselineObs?.timeAttribution ?? fastestParent.timeAttribution;
    const infillShare = baseAttr?.categories.sparseInfill.shareOfMotionModelPct ?? 0;
    const travelShare = baseAttr?.categories.travel.shareOfMotionModelPct ?? 0;
    const zHopShare = baseAttr?.categories.zHop.shareOfMotionModelPct ?? 0;

    if (
      !seenStrategies.has('adaptive_infill_motion_relief') &&
      (infillShare >= 18 || travelShare >= 8 || input.roundIndex >= 2)
    ) {
      const patches: OptimizationPatch[] = [];
      const curInfill = String(baseProc.sparse_infill_density ?? '15%');
      const curPattern = String(baseProc.sparse_infill_pattern ?? 'gyroid');
      const targetDensity =
        input.context.purpose === 'precision_mechanical' || input.context.purpose === 'functional'
          ? '15%'
          : '12%';
      if (curInfill !== targetDensity) {
        patches.push(
          makeAdaptivePatch(
            'adp_infill_density',
            'process',
            'sparse_infill_density',
            curInfill,
            targetDensity,
            `Local time attribution shows sparseInfill=${infillShare.toFixed(1)}% of motion time; test ${targetDensity} infill for faster cycle.`,
            evidenceAnchor,
            input.modelHash,
          ),
        );
      }
      if (curPattern === 'gyroid' && input.context.purpose !== 'precision_mechanical') {
        patches.push(
          makeAdaptivePatch(
            'adp_infill_pattern',
            'process',
            'sparse_infill_pattern',
            curPattern,
            'grid',
            'Test lower-curvature grid infill to reduce acceleration-limited short segment count.',
            evidenceAnchor,
            input.modelHash,
          ),
        );
      }
      const curInnerSpd = numVal(baseProc, 'inner_wall_speed', 200);
      if (curInnerSpd < 240) {
        patches.push(
          makeAdaptivePatch(
            'adp_inner_wall_speed',
            'process',
            'inner_wall_speed',
            curInnerSpd,
            240,
            'Raise inner wall speed while keeping outer wall speed controlled for surface finish.',
            evidenceAnchor,
            input.modelHash,
          ),
        );
      }
      if (zHopShare >= 6 && numVal(basePrinter, 'z_hop', 0.4) > 0.2) {
        patches.push(
          makeAdaptivePatch(
            'adp_zhop_trim',
            'printer',
            'z_hop',
            basePrinter.z_hop,
            0.2,
            `Local time attribution shows zHop=${zHopShare.toFixed(1)}% of motion time; trim z_hop to 0.2mm without disabling lift.`,
            evidenceAnchor,
            input.modelHash,
          ),
        );
      }
      if (patches.length > 0) {
        const prop = this.proposalService.buildIsolatedProposal({
          strategy: 'adaptive_infill_motion_relief',
          rationale: `Adaptive Search Round ${input.roundIndex}: relieves measured sparseInfill (${infillShare.toFixed(1)}%) & zHop (${zHopShare.toFixed(1)}%) motion overhead while keeping outer wall finish protected.`,
          context: input.context,
          baselineConfigInput: input.baselineConfigInput,
          patches,
          expectedEffects: { time: 'Reduced print time', material: 'Slightly lower infill mass' },
          modelHash: input.modelHash,
          sceneHash: input.sceneHash,
        });
        pushIfNovel({
          candidateId: `r${input.roundIndex}_adp_infill_motion_${input.modelHash.slice(0, 8)}`,
          archetype: 'efficiency',
          strategy: 'adaptive_infill_motion_relief',
          roundIndex: input.roundIndex,
          parentCandidateId: fastestParent.candidateId,
          resolvedSnapshot: prop.resolvedSnapshot,
          sceneSnapshot: {},
          proposal: prop,
          rationale: prop.rationale,
          knowledgeIds: [],
          evidenceIds: prop.evidenceIds,
        });
      }
    }

    // Adaptive Hypothesis B: Support Strategy Contrast — SKIPPED when model has minimal/zero overhangs!
    const measuredSupRatio = baselineObs?.measurement?.support.supportMassRatio ?? 0;
    const baseSupType = String(baseProc.support_type ?? 'tree(auto)');
    if (
      !searchPlan.skipSupportExperiments &&
      !seenStrategies.has('adaptive_support_strategy_alt') &&
      (measuredSupRatio >= 0.08 || (geom?.printability.overhangAreaTotalMm2 ?? 0) > 40)
    ) {
      const altIsNormal = !baseSupType.toLowerCase().startsWith('normal');
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_sup_enable',
          'process',
          'enable_support',
          baseProc.enable_support,
          true,
          'Ensure support active for controlled support strategy contrast.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_sup_type',
          'process',
          'support_type',
          baseSupType,
          altIsNormal ? 'normal(auto)' : 'tree(auto)',
          `Measured supportMassRatio=${(measuredSupRatio * 100).toFixed(1)}%; contrast ${altIsNormal ? 'normal(auto)+snug' : 'tree(auto)'} support time/mass trade-off.`,
          evidenceAnchor,
          input.modelHash,
        ),
        ...(altIsNormal
          ? [
              makeAdaptivePatch(
                'adp_sup_style',
                'process',
                'support_style',
                baseProc.support_style ?? 'default',
                'snug',
                'Use snug style to minimize normal support footprint and material waste.',
                evidenceAnchor,
                input.modelHash,
              ),
            ]
          : []),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_support_strategy_alt',
        rationale: `Adaptive Search Round ${input.roundIndex}: contrasts ${altIsNormal ? 'normal(auto)/snug' : 'tree(auto)'} support against measured baseline support ratio ${(measuredSupRatio * 100).toFixed(1)}%.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: {
          time: 'Tests faster/slower support toolpath',
          material: 'Tests support mass delta',
        },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_support_alt_${input.modelHash.slice(0, 8)}`,
        archetype: 'controlled_ablation',
        strategy: 'adaptive_support_strategy_alt',
        roundIndex: input.roundIndex,
        parentCandidateId: baselineObs?.candidateId ?? fastestParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Adaptive Hypothesis C: Surface Quality & Precision Outer Wall Refinement
    if (!seenStrategies.has('adaptive_surface_precision_refine')) {
      const curOuterSpd = numVal(baseProc, 'outer_wall_speed', 140);
      const curOuterAcc = numVal(baseProc, 'outer_wall_acceleration', 4000);
      const targetOuterSpd = Math.max(60, Math.round(curOuterSpd * 0.7));
      const targetOuterAcc = Math.max(1500, Math.round(curOuterAcc * 0.6));
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_outer_spd',
          'process',
          'outer_wall_speed',
          curOuterSpd,
          targetOuterSpd,
          'Reduce outer wall speed for uniform gloss & sharper detail while keeping inner/infill fast.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_outer_acc',
          'process',
          'outer_wall_acceleration',
          curOuterAcc,
          targetOuterAcc,
          'Reduce outer wall acceleration to dampen ringing/ghosting without slowing full print.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_overhang_34',
          'process',
          'overhang_3_4_speed',
          baseProc.overhang_3_4_speed ?? 35,
          25,
          'Conservative steep-overhang perimeter speed to test underside surface improvement.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_surface_precision_refine',
        rationale: `Adaptive Search Round ${input.roundIndex}: targets outer wall gloss/ringing & steep overhang finish without global fine layer height penalty.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: { quality: 'Improved surface uniformity and overhang fidelity' },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_surface_refine_${input.modelHash.slice(0, 8)}`,
        archetype: 'quality',
        strategy: 'adaptive_surface_precision_refine',
        roundIndex: input.roundIndex,
        parentCandidateId: qualityParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Adaptive Hypothesis D: Local Fine Z-Band (ONLY when geometry height >= 20mm & compatible normal(auto)/no-support!)
    if (
      input.options.enableLocalFineZCandidates &&
      !seenStrategies.has('adaptive_local_fine_z_band') &&
      geom &&
      geom.fundamentals.boundingBoxMm.z >= 20
    ) {
      const zMax = Math.round(geom.fundamentals.boundingBoxMm.z * 10) / 10;
      const bandMinZ = Math.round(zMax * 0.65 * 10) / 10;
      const baseLh = numVal(baseProc, 'layer_height', 0.2);
      const fineLh = Math.max(0.08, Math.round(baseLh * 0.6 * 100) / 100);
      const patches: OptimizationPatch[] = [
        makeAdaptivePatch(
          'adp_lfz_sup_type',
          'process',
          'support_type',
          baseProc.support_type,
          'normal(auto)',
          'Switch to OrcaSlicer-compatible normal(auto)+snug support so Metadata/layer_config_ranges.xml executes validly.',
          evidenceAnchor,
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_lfz_sup_style',
          'process',
          'support_style',
          baseProc.support_style ?? 'default',
          'snug',
          'Snug support preserves compatibility with variable local Z-band.',
          evidenceAnchor,
          input.modelHash,
        ),
      ];
      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_local_fine_z_band',
        rationale: `Adaptive Search Round ${input.roundIndex}: applies targeted local fine Z-band [${bandMinZ}..${zMax}mm -> ${fineLh}mm] on upper curved/detail zone while keeping ${baseLh}mm base.`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: {
          quality: 'Reduced stair-stepping on upper dome/detail band',
          time: 'Much faster than global fine layer height',
        },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });
      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_local_fine_z_${input.modelHash.slice(0, 8)}`,
        archetype: 'local_refinement',
        strategy: 'adaptive_local_fine_z_band',
        roundIndex: input.roundIndex,
        parentCandidateId: qualityParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {
          layerRanges: [{ minZMm: bandMinZ, maxZMm: zMax, overrides: { layer_height: fineLh } }],
        },
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    // Adaptive Hypothesis E: Pareto Midpoint Crossover (combines Fastest + Most Reliable Pareto parents)
    if (
      !seenStrategies.has('adaptive_pareto_crossover') &&
      fastestParent.candidateId !== reliableParent.candidateId
    ) {
      const fProc = fastestParent.resolvedSnapshot.resolved.process;
      const rProc = reliableParent.resolvedSnapshot.resolved.process;
      const rFil = reliableParent.resolvedSnapshot.resolved.filament;
      const patches: OptimizationPatch[] = [];

      const midOuterSpd = Math.round(
        (numVal(fProc, 'outer_wall_speed', 140) + numVal(rProc, 'outer_wall_speed', 100)) / 2,
      );
      const midOuterAcc = Math.round(
        (numVal(fProc, 'outer_wall_acceleration', 4000) + numVal(rProc, 'outer_wall_acceleration', 2500)) / 2,
      );
      const safeBrim = Math.max(numVal(fProc, 'brim_width', 0), numVal(rProc, 'brim_width', 5));
      const safeSlowTime = Math.max(
        numVal(baselineSnap.resolved.filament, 'slow_down_layer_time', 5),
        numVal(rFil, 'slow_down_layer_time', 8),
      );

      patches.push(
        makeAdaptivePatch(
          'adp_xover_outer_spd',
          'process',
          'outer_wall_speed',
          baseProc.outer_wall_speed,
          midOuterSpd,
          `Pareto crossover midpoint between fastest (${fastestParent.candidateId}) and most reliable (${reliableParent.candidateId}).`,
          [fastestParent.candidateId, reliableParent.candidateId],
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_xover_outer_acc',
          'process',
          'outer_wall_acceleration',
          baseProc.outer_wall_acceleration,
          midOuterAcc,
          'Balanced outer wall acceleration from Pareto parent midpoint.',
          [fastestParent.candidateId, reliableParent.candidateId],
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_xover_brim',
          'process',
          'brim_width',
          baseProc.brim_width ?? 0,
          safeBrim,
          'Preserve bed adhesion reliability from reliable Pareto parent.',
          [reliableParent.candidateId],
          input.modelHash,
        ),
        makeAdaptivePatch(
          'adp_xover_cooling',
          'filament',
          'slow_down_layer_time',
          baselineSnap.resolved.filament.slow_down_layer_time ?? 5,
          safeSlowTime,
          'Preserve short-layer thermal margin from reliable Pareto parent.',
          [reliableParent.candidateId],
          input.modelHash,
        ),
      );

      const prop = this.proposalService.buildIsolatedProposal({
        strategy: 'adaptive_pareto_crossover',
        rationale: `Adaptive Search Round ${input.roundIndex}: Pareto crossover combining speed of "${fastestParent.candidateId}" with reliability of "${reliableParent.candidateId}".`,
        context: input.context,
        baselineConfigInput: input.baselineConfigInput,
        patches,
        expectedEffects: {
          time: 'Near fastest Pareto parent',
          reliability: 'Retains adhesion & thermal safety of reliable Pareto parent',
        },
        modelHash: input.modelHash,
        sceneHash: input.sceneHash,
      });

      pushIfNovel({
        candidateId: `r${input.roundIndex}_adp_pareto_xover_${input.modelHash.slice(0, 8)}`,
        archetype: 'context_aware_advisor',
        strategy: 'adaptive_pareto_crossover',
        roundIndex: input.roundIndex,
        parentCandidateId: fastestParent.candidateId,
        resolvedSnapshot: prop.resolvedSnapshot,
        sceneSnapshot: {},
        proposal: prop,
        rationale: prop.rationale,
        knowledgeIds: [],
        evidenceIds: prop.evidenceIds,
      });
    }

    return planned;
  }
}
