import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { ConfigurationTargetBundle, ResolveConfigurationInput, ScalarParamValue } from '../configuration/config-resolver';
import { resolveConfiguration } from '../configuration/config-resolver';
import type { PatchTarget } from '../configuration/patch-provenance';
import { createOptimizationPatch } from '../configuration/patch-provenance';
import type { PrintContext } from '../context/print-context';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { ProcessPhysicsAssessment, PhysicsEvidenceClass } from '../physics/process-physics-model.service';
import { ProcessPhysicsModelService } from '../physics/process-physics-model.service';
import type { DepositionSupportReport } from '../quality/deposition-support-analyzer.service';
import type { FullSurfaceReport } from '../quality/full-surface-quality.service';
import type { RetrievalResponse, VirtualExperimentReferenceRecord } from '../retrieval/advanced-rag.service';
import {
  type BackwardMechanismPath,
  canonicalizeScalarValue,
  canonicalResolvedBundleHash,
  canonicalValuesEqual,
  type ForwardEffectPrediction,
  type MechanismNodeId,
  ParameterKnowledgeGraph,
} from './parameter-knowledge-graph';

/**
 * Intelligence Engine V4 — Compositional Parameter Reasoning, Autonomous Multi-Objective Search,
 * Minimal Intervention Simplification, Localized Spatial Optimization, and RAG-Driven Adaptation
 * (Phase 13).
 *
 * Strictly deterministic, CPU-only, zero ML/NN/LLM, zero hardcoded model-filename rules.
 */

export const V4_OPTIMIZER_VERSION = '4.0.0-compositional-reasoning';

export type V4SearchFamily =
  | 'baseline_recovery'
  | 'support_free'
  | 'supported_underside'
  | 'thermal_flow'
  | 'stringing_control'
  | 'localized_spatial'
  | 'interaction_pair'
  | 'cost_efficiency'
  | 'minimal_simplification';

export type V4ProblemCategory =
  | 'overhang_and_anchoring'
  | 'bridge_droop'
  | 'thin_feature_or_coverage'
  | 'inner_wall_or_infill_exposure'
  | 'staircase_discretization'
  | 'stringing_and_ooze'
  | 'heat_accumulation'
  | 'flow_saturation'
  | 'support_interface_burden'
  | 'cost_time_material';

export interface V4SpatialZCluster {
  zMinMm: number;
  zMaxMm: number;
  affectedAreaMm2: number;
  affectedCount: number;
  localizationFraction: number;
}

export interface V4DiagnosedProblem {
  problemId: V4ProblemCategory;
  severity: 'critical' | 'moderate' | 'minor';
  status: 'measured_geometry' | 'analytical_prediction' | 'cost_opportunity';
  evidenceClass: PhysicsEvidenceClass;
  mechanisms: MechanismNodeId[];
  spatialCluster: V4SpatialZCluster | null;
  affectedRoles: string[];
  evidenceSummary: string;
  uncertainty: 'low' | 'medium' | 'high';
}

export interface V4ScopedOverride {
  target: PatchTarget;
  parameter: string;
  value: ScalarParamValue;
}

export interface V4LayerRangeOverride {
  minZMm: number;
  maxZMm: number;
  overrides: Record<string, ScalarParamValue>;
  rationale: string;
}

export interface V4RagDecisionImpact {
  experienceEnabled: boolean;
  eligibleReferenceCount: number;
  applied: boolean;
  affectedParameters: string[];
  referenceIds: string[];
  priorityBefore: Record<string, number>;
  priorityAfter: Record<string, number>;
  negativeAvoidedParameters: string[];
  reason: string;
}

export interface V4ReasoningTrace {
  optimizerVersion: string;
  targetProblem: V4ProblemCategory;
  mechanismsAddressed: MechanismNodeId[];
  relevantParameters: string[];
  valueSelectionRationale: string;
  combinationRationale: string;
  alternativesConsidered: string[];
  constraintsApplied: string[];
  ragDecisionImpact: V4RagDecisionImpact;
  expectedDirectEffects: string[];
  expectedSideEffects: string[];
  forwardPredictions: ForwardEffectPrediction[];
  measurableOutcomes: string[];
  predictedOnlyOutcomes: string[];
  searchFamily: V4SearchFamily;
  interactionPairMeta?: {
    pairKey: string;
    role: 'factor_a' | 'factor_b' | 'combined_ab';
    paramA: string;
    paramB: string;
  } | null;
  simplificationMeta?: {
    removedParameter: string;
    originalParentCandidateId: string;
  } | null;
}

export interface V4SynthesizedCandidate {
  candidateKey: string;
  canonicalResolvedHash?: string;
  strategy: string;
  searchFamily: V4SearchFamily;
  parentCandidateId: string;
  parentExperimentId: string;
  baselineExperimentId: string;
  targetedProblem: V4ProblemCategory;
  parameterOverrides: V4ScopedOverride[];
  cumulativeOverridesFromBaseline: V4ScopedOverride[];
  layerRanges: V4LayerRangeOverride[];
  resolvedSnapshot: ReturnType<typeof resolveConfiguration>;
  budgetReason: string;
  priorityScore: number;
  trace: V4ReasoningTrace;
}

export interface V4ParentState {
  experimentId: string;
  candidateId: string;
  strategy: string;
  roundIndex: number;
  resolvedConfigHash: string;
  resolvedConfig: ConfigurationTargetBundle;
  cumulativeOverridesFromBaseline: V4ScopedOverride[];
  layerRanges: V4LayerRangeOverride[];
  surfaceReport: FullSurfaceReport | null;
  supportReport: DepositionSupportReport | null;
  measurementReport: ToolpathFeatureVector;
  timeAttribution: PrintTimeAttributionReport | null;
  physicsAssessment: ProcessPhysicsAssessment;
  timeSec: number;
  materialGrams: number;
  supportGrams: number;
  diagnosedProblems: V4DiagnosedProblem[];
  correctedProblems: V4ProblemCategory[];
  searchFamily: V4SearchFamily | 'baseline';
  outcomeClass?: V4OutcomeClass;
  isRecoveredReference?: boolean;
  originalFailedBaselineExperimentId?: string | null;
}

export type V4OutcomeClass =
  | 'strict_pareto'
  | 'tolerance_accepted_tradeoff'
  | 'quality_with_cost_tradeoff'
  | 'cost_saved_quality_preserved'
  | 'minimal_intervention_equivalent'
  | 'process_risk_improved_geometry_unchanged'
  | 'no_measured_gain'
  | 'geometric_regression'
  | 'physical_risk_regression'
  | 'incomplete_evidence'
  | 'invalid_configuration'
  | 'slice_failure';

export interface V4CandidateEvaluation {
  optimizerVersion: string;
  comparableGeometry: boolean;
  accepted: boolean;
  canBecomeParent: boolean;
  outcomeClass: V4OutcomeClass;
  nominalGeometryUnchangedProcessDiffers: boolean;
  targetedProblemImproved: boolean;
  correctedProblems: V4ProblemCategory[];
  remainingProblems: V4ProblemCategory[];
  reintroducedProblems: V4ProblemCategory[];
  rejectionReasons: string[];
  geometricDeltas: {
    surfaceP95DeltaMm: number | null;
    surfaceP99DeltaMm: number | null;
    coverageDeltaPct: number | null;
    criticalOverhangDelta: number | null;
    unsupportedLengthDeltaMm: number | null;
    staircaseAreaDeltaMm2: number | null;
  };
  physicalRiskDeltas: {
    overhangSagRiskDelta: number;
    bridgeDroopRiskDelta: number;
    heatAccumulationRiskDelta: number;
    stringingOozeRiskDelta: number;
    overallRiskDelta: number;
  };
  costDeltas: {
    printTimeDeltaPct: number | null;
    materialDeltaPct: number | null;
    supportGramsDelta: number | null;
  };
  postSliceExplanation: string;
}

export interface V4SynthesisBatchResult {
  candidates: V4SynthesizedCandidate[];
  preventedInvalidCount: number;
  preventedInvalidReasons: string[];
  ragDecisionImpact: V4RagDecisionImpact;
  terminationDiagnostics?: {
    unresolvedProblems: V4ProblemCategory[];
    remainingApplicableFamilies: V4SearchFamily[];
    simplificationBudgetUsed: number;
    simplificationBudgetCap: number;
    triedCanonicalCount: number;
  };
}

export interface V4SessionExperienceMemory {
  positiveParamCounts: Map<string, number>;
  negativeParamCounts: Map<string, number>;
  exploredFamilyCounts: Map<V4SearchFamily, number>;
  simplificationBudgetUsed: number;
  testedSimplificationKeys: Set<string>;
  triedCanonicalHashes: Set<string>;
  measuredParamEffects: Array<{
    parameter: string;
    metricDelta: Record<string, number>;
  }>;
  interactionObservations: Array<{
    pairKey: string;
    role: 'factor_a' | 'factor_b' | 'combined_ab';
    targetDelta: number;
  }>;
}

export function createEmptyV4SessionMemory(): V4SessionExperienceMemory {
  return {
    positiveParamCounts: new Map(),
    negativeParamCounts: new Map(),
    exploredFamilyCounts: new Map(),
    simplificationBudgetUsed: 0,
    testedSimplificationKeys: new Set(),
    triedCanonicalHashes: new Set(),
    measuredParamEffects: [],
    interactionObservations: [],
  };
}

function stableOverridesHash(
  overrides: V4ScopedOverride[],
  layerRanges: V4LayerRangeOverride[],
  graph?: ParameterKnowledgeGraph,
): string {
  const normOv = [...overrides]
    .sort((a, b) => `${a.target}:${a.parameter}`.localeCompare(`${b.target}:${b.parameter}`))
    .map((o) => {
      const node = graph?.getNode(o.parameter);
      const canon = canonicalizeScalarValue(o.parameter, o.value, node);
      return `${o.target}:${o.parameter}=${String(canon ?? o.value)}`;
    });
  const normLr = [...layerRanges]
    .sort((a, b) => a.minZMm - b.minZMm || a.maxZMm - b.maxZMm)
    .map((r) => `${r.minZMm.toFixed(2)}-${r.maxZMm.toFixed(2)}:${JSON.stringify(r.overrides)}`);
  return createHash('sha256').update(JSON.stringify({ normOv, normLr })).digest('hex').slice(0, 16);
}

function numVal(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/%/g, '').trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

@Injectable()
export class CompositionalReasoningV4Service {
  readonly graph = new ParameterKnowledgeGraph();
  readonly physics = new ProcessPhysicsModelService();

  diagnoseProblemsWithMechanisms(input: {
    context: PrintContext;
    surfaceReport: FullSurfaceReport | null;
    supportReport: DepositionSupportReport | null;
    measurementReport: ToolpathFeatureVector;
    physicsAssessment: ProcessPhysicsAssessment;
    timeSec: number;
    materialGrams: number;
  }): V4DiagnosedProblem[] {
    const problems: V4DiagnosedProblem[] = [];
    const surf = input.surfaceReport;
    const sup = input.supportReport;
    const phys = input.physicsAssessment;
    const objBounds = input.measurementReport.boundingBoxes.object;
    const totalHeightMm = objBounds.valid ? Math.max(1, objBounds.maxZ - objBounds.minZ) : 20;

    // Helper to cluster localized findings along Z
    const clusterZ = (zs: number[], areaMm2: number, count: number): V4SpatialZCluster | null => {
      if (zs.length === 0) return null;
      const minZ = Math.max(0, Math.min(...zs) - 0.3);
      const maxZ = Math.max(...zs) + 0.3;
      return {
        zMinMm: Math.round(minZ * 100) / 100,
        zMaxMm: Math.round(maxZ * 100) / 100,
        affectedAreaMm2: Math.round(areaMm2 * 100) / 100,
        affectedCount: count,
        localizationFraction: Math.round(Math.min(1, (maxZ - minZ) / totalHeightMm) * 1000) / 1000,
      };
    };

    // 1. Overhang, anchoring & physical overhang sagging risk
    const extCritCount = sup?.status === 'complete_for_scope' ? sup.metrics.criticalOverhangCount : 0;
    const extUnsupLen = sup?.status === 'complete_for_scope' ? sup.metrics.exteriorUnsupportedLengthMm : 0;
    if (extCritCount > 0 || extUnsupLen > 25 || phys.overhangSaggingAndBridge.overhangSagRisk.score > 0.35) {
      const extFindings =
        sup?.findings.filter((f) => f.isExterior && f.category === 'exterior_unsupported_overhang') ?? [];
      problems.push({
        problemId: 'overhang_and_anchoring',
        severity: extCritCount >= 2 || extUnsupLen > 120 || phys.overhangSaggingAndBridge.overhangSagRisk.score > 0.55 ? 'critical' : 'moderate',
        status: sup?.status === 'complete_for_scope' ? 'measured_geometry' : 'analytical_prediction',
        evidenceClass: sup?.status === 'complete_for_scope' ? 'NOMINAL_GEOMETRIC_MEASUREMENT' : 'ANALYTICAL_PREDICTION',
        mechanisms: ['mech_geometric_overlap', 'mech_lateral_anchoring', 'mech_overhang_sagging', 'mech_thermal_cooling_opportunity'],
        spatialCluster: clusterZ(
          extFindings.map((f) => f.xyzMm[2]),
          sup?.metrics.criticalExteriorOverhangAreaMm2 ?? 0,
          extCritCount || extFindings.length,
        ),
        affectedRoles: ['overhang wall', 'outer wall'],
        evidenceSummary: `extCritOverhang=${extCritCount}, extUnsupLen=${extUnsupLen.toFixed(1)}mm, sagRisk=${phys.overhangSaggingAndBridge.overhangSagRisk.score.toFixed(2)}`,
        uncertainty: sup?.status === 'complete_for_scope' ? 'low' : 'high',
      });
    }

    // 2. Bridge droop & unanchored bridges
    const unanchBridge = sup?.status === 'complete_for_scope' ? sup.metrics.unanchoredBridgeCount : 0;
    const anchBridge =
      sup?.status === 'complete_for_scope'
        ? Math.max(0, sup.metrics.bridgeSegmentCount - sup.metrics.unanchoredBridgeCount)
        : 0;
    if (unanchBridge > 0 || (anchBridge > 0 && phys.overhangSaggingAndBridge.bridgeDroopRisk.score > 0.3)) {
      const brFindings = sup?.findings.filter((f) => f.category.includes('bridge')) ?? [];
      problems.push({
        problemId: 'bridge_droop',
        severity: unanchBridge > 0 ? 'critical' : 'moderate',
        status: sup?.status === 'complete_for_scope' ? 'measured_geometry' : 'analytical_prediction',
        evidenceClass: sup?.status === 'complete_for_scope' ? 'NOMINAL_GEOMETRIC_MEASUREMENT' : 'ANALYTICAL_PREDICTION',
        mechanisms: ['mech_bridge_droop', 'mech_thermal_cooling_opportunity', 'mech_geometric_overlap'],
        spatialCluster: clusterZ(brFindings.map((f) => f.xyzMm[2]), sup?.metrics.unanchoredBridgeAreaMm2 ?? 0, unanchBridge + anchBridge),
        affectedRoles: ['bridge'],
        evidenceSummary: `unanchoredBridge=${unanchBridge}, anchoredBridge=${anchBridge}, droopRisk=${phys.overhangSaggingAndBridge.bridgeDroopRisk.score.toFixed(2)}`,
        uncertainty: 'medium',
      });
    }

    // 3. Stringing & ooze risk (process-observed even when VPQE nominal geometry is clean!)
    if (phys.stringingAndOoze.stringingOozeRisk.score >= 0.25 && phys.stringingAndOoze.perimeterCrossingTravelCount > 0) {
      problems.push({
        problemId: 'stringing_and_ooze',
        severity: phys.stringingAndOoze.stringingOozeRisk.score >= 0.5 ? 'critical' : 'moderate',
        status: 'analytical_prediction',
        evidenceClass: phys.stringingAndOoze.stringingOozeRisk.evidenceClass,
        mechanisms: ['mech_stringing_ooze', 'mech_extrusion_pressure_transient'],
        spatialCluster: null,
        affectedRoles: ['travel', 'outer wall'],
        evidenceSummary: `crossings=${phys.stringingAndOoze.perimeterCrossingTravelCount}, travel=${phys.stringingAndOoze.travelDistanceMm.toFixed(1)}mm, nozzleT=${phys.thermalAndCooling.commandedNozzleTempC}°C, risk=${phys.stringingAndOoze.stringingOozeRisk.score.toFixed(2)}`,
        uncertainty: phys.stringingAndOoze.stringingOozeRisk.uncertaintyLevel,
      });
    }

    // 4. Inner-wall / exposed infill exposure
    if (surf?.status === 'complete_for_scope') {
      const innerA = surf.defectSummary.inner_wall_exposure.areaMm2;
      const infillA = surf.defectSummary.exposed_infill.areaMm2;
      if (innerA > 0.3 || infillA > 0.3) {
        const expFindings = surf.findings.filter(
          (f) => f.defectClass === 'inner_wall_exposure' || f.defectClass === 'exposed_infill',
        );
        problems.push({
          problemId: 'inner_wall_or_infill_exposure',
          severity: infillA > 2.0 || innerA > 2.0 ? 'critical' : 'moderate',
          status: 'measured_geometry',
          evidenceClass: 'NOMINAL_GEOMETRIC_MEASUREMENT',
          mechanisms: ['mech_wall_exposure_cavity', 'mech_thin_feature_continuity', 'mech_lateral_anchoring'],
          spatialCluster: clusterZ(expFindings.map((f) => f.xyzMm[2]), innerA + infillA, expFindings.length),
          affectedRoles: ['outer wall', 'inner wall', 'sparse infill'],
          evidenceSummary: `innerWallExposed=${innerA.toFixed(2)}mm2, exposedInfill=${infillA.toFixed(2)}mm2`,
          uncertainty: 'low',
        });
      }

      if (surf.metrics.coveragePercent < 98.5) {
        const missFindings = surf.findings.filter((f) => f.defectClass === 'missing_surface_coverage');
        problems.push({
          problemId: 'thin_feature_or_coverage',
          severity: surf.metrics.coveragePercent < 95 ? 'critical' : 'moderate',
          status: 'measured_geometry',
          evidenceClass: 'NOMINAL_GEOMETRIC_MEASUREMENT',
          mechanisms: ['mech_thin_feature_continuity', 'mech_geometric_overlap'],
          spatialCluster: clusterZ(missFindings.map((f) => f.xyzMm[2]), surf.defectSummary.missing_surface_coverage.areaMm2, missFindings.length),
          affectedRoles: ['outer wall', 'thin wall'],
          evidenceSummary: `coverage=${surf.metrics.coveragePercent.toFixed(2)}%`,
          uncertainty: 'low',
        });
      }

      if (surf.staircaseAnalysis.staircaseAffectedAreaMm2 > 2.0) {
        const zR = surf.staircaseAnalysis.affectedZRangeMm;
        problems.push({
          problemId: 'staircase_discretization',
          severity: surf.staircaseAnalysis.staircaseAffectedAreaMm2 > 25 ? 'moderate' : 'minor',
          status: 'measured_geometry',
          evidenceClass: 'NOMINAL_GEOMETRIC_MEASUREMENT',
          mechanisms: ['mech_staircase_discretization', 'mech_localized_z_resolution'],
          spatialCluster: zR
            ? {
                zMinMm: zR[0],
                zMaxMm: zR[1],
                affectedAreaMm2: surf.staircaseAnalysis.staircaseAffectedAreaMm2,
                affectedCount: surf.defectSummary.staircase_artifact.count,
                localizationFraction: Math.min(1, (zR[1] - zR[0]) / totalHeightMm),
              }
            : null,
          affectedRoles: ['outer wall', 'top surface'],
          evidenceSummary: `staircaseArea=${surf.staircaseAnalysis.staircaseAffectedAreaMm2.toFixed(2)}mm2, devP95=${(surf.staircaseAnalysis.staircaseDeviationP95Mm ?? 0).toFixed(3)}mm`,
          uncertainty: 'low',
        });
      }
    }

    // 5. Heat accumulation & short layer cooling risk
    if (phys.thermalAndCooling.heatAccumulationRisk.score >= 0.45) {
      problems.push({
        problemId: 'heat_accumulation',
        severity: phys.thermalAndCooling.heatAccumulationRisk.score >= 0.65 ? 'critical' : 'moderate',
        status: 'analytical_prediction',
        evidenceClass: phys.thermalAndCooling.heatAccumulationRisk.evidenceClass,
        mechanisms: ['mech_heat_accumulation', 'mech_thermal_cooling_opportunity'],
        spatialCluster: null,
        affectedRoles: ['all_model'],
        evidenceSummary: `heatAccumRisk=${phys.thermalAndCooling.heatAccumulationRisk.score.toFixed(2)}, shortLayerRatio=${phys.thermalAndCooling.shortLayerUnder6SecRatio.toFixed(2)}`,
        uncertainty: phys.thermalAndCooling.heatAccumulationRisk.uncertaintyLevel,
      });
    }

    // 6. Support burden optimization (when support already active)
    if (input.measurementReport.support.supportTotalMassGrams > 0.5) {
      problems.push({
        problemId: 'support_interface_burden',
        severity: 'minor',
        status: 'measured_geometry',
        evidenceClass: 'DIRECT_GCODE_MEASUREMENT',
        mechanisms: ['mech_support_interface_separation', 'mech_material_waste_cost'],
        spatialCluster: null,
        affectedRoles: ['support', 'support interface'],
        evidenceSummary: `supportMass=${input.measurementReport.support.supportTotalMassGrams.toFixed(2)}g`,
        uncertainty: 'low',
      });
    }

    // 7. Always evaluate cost efficiency when purpose permits
    problems.push({
      problemId: 'cost_time_material',
      severity: 'minor',
      status: 'cost_opportunity',
      evidenceClass: 'DIRECT_GCODE_MEASUREMENT',
      mechanisms: ['mech_print_time_cost', 'mech_material_waste_cost'],
      spatialCluster: null,
      affectedRoles: ['sparse infill', 'inner wall'],
      evidenceSummary: `time=${Math.round(input.timeSec)}s, material=${input.materialGrams.toFixed(1)}g`,
      uncertainty: 'low',
    });

    const sevRank = { critical: 0, moderate: 1, minor: 2 };
    problems.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
    return problems;
  }

  /**
   * Computes operational Experience RAG priors strictly from compatible development evidence
   * and within-session observations, quantifying how retrieval shifts parameter priority.
   */
  computeRagDecisionImpact(input: {
    context: PrintContext;
    enableExperienceRag: boolean;
    retrieval?: RetrievalResponse | null;
    compatibleVirtualRecords?: VirtualExperimentReferenceRecord[];
    sessionMemory: V4SessionExperienceMemory;
    basePriorities: Record<string, number>;
  }): {
    impact: V4RagDecisionImpact;
    adjustedPriorities: Record<string, number>;
    preferredValuesByParam: Map<string, ScalarParamValue[]>;
    avoidParamValues: Set<string>;
  } {
    const adjustedPriorities: Record<string, number> = { ...input.basePriorities };
    const preferredValuesByParam = new Map<string, ScalarParamValue[]>();
    const avoidParamValues = new Set<string>();
    const affectedSet = new Set<string>();
    const refIds: string[] = [];
    const negativeAvoidedParameters: string[] = [];

    if (!input.enableExperienceRag) {
      return {
        impact: {
          experienceEnabled: false,
          eligibleReferenceCount: 0,
          applied: false,
          affectedParameters: [],
          referenceIds: [],
          priorityBefore: { ...input.basePriorities },
          priorityAfter: { ...adjustedPriorities },
          negativeAvoidedParameters: [],
          reason: 'Experience RAG disabled for matched ablation / clean search.',
        },
        adjustedPriorities,
        preferredValuesByParam,
        avoidParamValues,
      };
    }

    // 1. Within-session adaptive feedback
    for (const [paramKey, posCnt] of input.sessionMemory.positiveParamCounts.entries()) {
      if (posCnt > 0 && adjustedPriorities[paramKey] !== undefined) {
        adjustedPriorities[paramKey] = Math.round((adjustedPriorities[paramKey] + Math.min(0.4, posCnt * 0.2)) * 1000) / 1000;
        affectedSet.add(paramKey);
      }
    }
    for (const [paramKey, negCnt] of input.sessionMemory.negativeParamCounts.entries()) {
      if (negCnt > 0 && adjustedPriorities[paramKey] !== undefined) {
        adjustedPriorities[paramKey] = Math.round(Math.max(0.05, adjustedPriorities[paramKey] - Math.min(0.45, negCnt * 0.22)) * 1000) / 1000;
        affectedSet.add(paramKey);
        negativeAvoidedParameters.push(paramKey);
      }
    }

    // 2. Compatible Knowledge Hits from AdvancedRagService
    for (const hit of input.retrieval?.hits ?? []) {
      if (hit.compatibility === 'incompatible_match') continue;
      refIds.push(hit.entry.id);
      for (const rec of hit.entry.interventions ?? []) {
        const key = rec.parameter;
        if (adjustedPriorities[key] !== undefined) {
          const boost = hit.compatibility === 'exact_match' ? 0.28 : 0.16;
          adjustedPriorities[key] = Math.round((adjustedPriorities[key] + boost) * 1000) / 1000;
          affectedSet.add(key);
        }
        if (rec.value !== undefined && rec.value !== null && typeof rec.value !== 'object') {
          const arr = preferredValuesByParam.get(key) ?? [];
          arr.push(rec.value as ScalarParamValue);
          preferredValuesByParam.set(key, arr);
        }
      }
    }

    // 3. Compatible Development Virtual Experiment Records (strictly development + ragEligible!)
    let compatVirtCount = 0;
    for (const vr of input.compatibleVirtualRecords ?? []) {
      if (vr.datasetSplit !== 'development' || vr.ragEligible === false) continue;
      if (
        vr.printerBrand.toLowerCase() !== input.context.printer.brand.toLowerCase() ||
        vr.materialFamily.toLowerCase() !== input.context.filament.family.toLowerCase() ||
        Math.abs(vr.nozzleMm - input.context.nozzle.diameterMm) > 0.05
      ) {
        continue;
      }
      compatVirtCount++;
      refIds.push(vr.id);
      const outcome = String(vr.evaluationSummary?.outcome ?? vr.lifecycleStatus ?? '').toLowerCase();
      const isPositive = outcome.includes('pareto') || outcome.includes('fixed') || outcome.includes('accepted');
      const isNegative = outcome.includes('rejected') || outcome.includes('regression');
      for (const [paramKey, val] of Object.entries(vr.configSummary ?? {})) {
        if (adjustedPriorities[paramKey] === undefined) continue;
        if (isPositive) {
          adjustedPriorities[paramKey] = Math.round((adjustedPriorities[paramKey] + 0.22) * 1000) / 1000;
          affectedSet.add(paramKey);
          if (val !== undefined && val !== null && typeof val !== 'object') {
            const arr = preferredValuesByParam.get(paramKey) ?? [];
            arr.push(val as ScalarParamValue);
            preferredValuesByParam.set(paramKey, arr);
          }
        } else if (isNegative) {
          adjustedPriorities[paramKey] = Math.round(Math.max(0.05, adjustedPriorities[paramKey] - 0.18) * 1000) / 1000;
          affectedSet.add(paramKey);
          avoidParamValues.add(`${paramKey}=${String(val)}`);
          negativeAvoidedParameters.push(paramKey);
        }
      }
    }

    const totalEligible = (input.retrieval?.hits.filter((h) => h.compatibility !== 'incompatible_match').length ?? 0) + compatVirtCount;
    const applied = affectedSet.size > 0;

    return {
      impact: {
        experienceEnabled: true,
        eligibleReferenceCount: totalEligible,
        applied,
        affectedParameters: [...affectedSet],
        referenceIds: [...new Set(refIds)].slice(0, 12),
        priorityBefore: { ...input.basePriorities },
        priorityAfter: { ...adjustedPriorities },
        negativeAvoidedParameters: [...new Set(negativeAvoidedParameters)],
        reason: applied
          ? `RAG & session memory adjusted priorities for ${affectedSet.size} parameter(s) across ${totalEligible} compatible reference(s).`
          : 'No compatible prior evidence altered baseline graph priorities.',
      },
      adjustedPriorities,
      preferredValuesByParam,
      avoidParamValues,
    };
  }

  /**
   * Generates compositional, physics-informed candidates dynamically from:
   *  - Parameter Knowledge Graph backward/forward mechanism traversal & multi-level domains
   *  - Generic operators: atomic probes, cross-mechanism compositions, magnitude refinement, swaps
   *  - Context-sensitive per-candidate RAG attribution & canonical pre-slice deduplication
   *  - Bounded, phase-separated minimal-intervention simplification
   */
  synthesizeNextCandidates(input: {
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    baselineState: V4ParentState;
    acceptedParents: V4ParentState[];
    alreadyTriedKeys: Set<string>;
    enableExperienceRag?: boolean;
    retrieval?: RetrievalResponse | null;
    compatibleVirtualRecords?: VirtualExperimentReferenceRecord[];
    sessionMemory: V4SessionExperienceMemory;
    maxCandidates?: number;
    totalBudget?: number;
    currentRoundIndex?: number;
  }): V4SynthesisBatchResult {
    const {
      context,
      baselineConfigInput,
      baselineState,
      acceptedParents,
      alreadyTriedKeys,
      sessionMemory,
    } = input;
    const maxCands = Math.max(1, Math.min(25, input.maxCandidates ?? 14));
    const totalBudget = Math.max(8, input.totalBudget ?? 30);
    const currentRound = Math.max(1, input.currentRoundIndex ?? acceptedParents.length);
    const enableRag = input.enableExperienceRag !== false;

    const exploredFamilyCounts = sessionMemory.exploredFamilyCounts ?? new Map<V4SearchFamily, number>();
    const testedSimplificationKeys = sessionMemory.testedSimplificationKeys ?? new Set<string>();
    const triedCanonicalHashes = sessionMemory.triedCanonicalHashes ?? new Set<string>();
    const simplificationCap = Math.max(1, Math.min(5, Math.floor(totalBudget * 0.16)));
    const simplificationUsed = sessionMemory.simplificationBudgetUsed ?? 0;

    const nozzleMm = context.nozzle.diameterMm;
    const baseLh = numVal(baselineState.resolvedConfig.process.layer_height, nozzleMm * 0.5);

    // Multi-parent pool: always keep baseline alongside diverse accepted non-baseline parents
    const nonBaselineParents = acceptedParents.filter((p) => p.candidateId !== baselineState.candidateId);
    const frontierParents: V4ParentState[] = [baselineState];
    if (nonBaselineParents.length > 0) {
      const latestParent = nonBaselineParents[nonBaselineParents.length - 1];
      const bestQualityParent = [...nonBaselineParents].sort(
        (a, b) =>
          (a.supportReport?.metrics.exteriorUnsupportedLengthMm ?? 9e9) +
          (a.surfaceReport?.metrics.absoluteDeviationP95Mm ?? 1) * 200 -
          ((b.supportReport?.metrics.exteriorUnsupportedLengthMm ?? 9e9) +
            (b.surfaceReport?.metrics.absoluteDeviationP95Mm ?? 1) * 200),
      )[0];
      const bestCostParent = [...nonBaselineParents].sort((a, b) => a.timeSec - b.timeSec)[0];
      for (const p of [bestQualityParent, bestCostParent, latestParent]) {
        if (p && !frontierParents.some((x) => x.candidateId === p.candidateId)) {
          frontierParents.push(p);
        }
      }
    }
    const primaryParent =
      nonBaselineParents.length > 0 ? nonBaselineParents[nonBaselineParents.length - 1] : baselineState;
    const allProblems = primaryParent.diagnosedProblems;
    const activeProblems = allProblems.filter((p) => p.problemId !== 'cost_time_material');

    // Collect baseline graph mechanism priorities before RAG adjustment
    const basePriorities: Record<string, number> = {};
    const mechPaths = new Map<MechanismNodeId, BackwardMechanismPath>();
    for (const prob of allProblems) {
      for (const mechId of prob.mechanisms) {
        if (!mechPaths.has(mechId)) {
          const mp = this.graph.traverseBackwardFromMechanism(mechId, context, baselineState.resolvedConfig);
          mechPaths.set(mechId, mp);
          for (const cp of mp.controllableParameters) {
            basePriorities[cp.parameterKey] = Math.max(basePriorities[cp.parameterKey] ?? 0, cp.strength);
          }
        }
      }
    }

    const ragAdjust = this.computeRagDecisionImpact({
      context,
      enableExperienceRag: enableRag,
      retrieval: input.retrieval,
      compatibleVirtualRecords: input.compatibleVirtualRecords,
      sessionMemory,
      basePriorities,
    });

    // Context-sensitive per-candidate RAG attribution: filter retrieval + dev records specifically to candidate params & defect
    const buildCandidateRagImpact = (
      targetedProblem: V4ProblemCategory,
      mechanisms: MechanismNodeId[],
      candParams: string[],
    ): V4RagDecisionImpact => {
      if (!enableRag) return ragAdjust.impact;
      const paramSet = new Set(candParams);
      const matchedIds: string[] = [];
      const matchedAffected: string[] = [];
      let unverifiedRefs = 0;

      const problemTags = new Set<string>([targetedProblem, ...mechanisms.map((m) => m.replace(/^mech_/, ''))]);
      for (const hit of input.retrieval?.hits ?? []) {
        if (hit.compatibility === 'incompatible_match') continue;
        const hitParams = (hit.entry.interventions ?? []).map((iv) => iv.parameter);
        const paramOverlap = hitParams.some((p) => paramSet.has(p));
        const tagOverlap = (hit.entry.defectTags ?? []).some(
          (t) => problemTags.has(t) || [...problemTags].some((pt) => pt.includes(t) || t.includes(pt.split('_')[0])),
        );
        if (paramOverlap || (tagOverlap && paramSet.size > 0 && hitParams.length === 0)) {
          matchedIds.push(hit.entry.id);
          if (hit.entry.verificationStatus === 'unverified' || hit.entry.verificationStatus === 'experimental') {
            unverifiedRefs++;
          }
          for (const p of hitParams) if (paramSet.has(p)) matchedAffected.push(p);
        }
      }
      for (const vr of input.compatibleVirtualRecords ?? []) {
        if (vr.datasetSplit !== 'development' || vr.ragEligible === false) continue;
        if (
          vr.printerBrand.toLowerCase() !== context.printer.brand.toLowerCase() ||
          vr.materialFamily.toLowerCase() !== context.filament.family.toLowerCase() ||
          Math.abs(vr.nozzleMm - context.nozzle.diameterMm) > 0.05
        ) {
          continue;
        }
        const cfgKeys = Object.keys(vr.configSummary ?? {});
        if (cfgKeys.some((k) => paramSet.has(k))) {
          matchedIds.push(vr.id);
          for (const k of cfgKeys) if (paramSet.has(k)) matchedAffected.push(k);
        }
      }
      const uniqueIds = [...new Set(matchedIds)].slice(0, 6);
      const uniqueAffected = [...new Set(matchedAffected)];
      return {
        ...ragAdjust.impact,
        applied: uniqueIds.length > 0 || ragAdjust.impact.negativeAvoidedParameters.some((p) => paramSet.has(p)),
        eligibleReferenceCount: uniqueIds.length,
        affectedParameters: uniqueAffected,
        referenceIds: uniqueIds,
        reason:
          uniqueIds.length > 0
            ? `Context/mechanism-matched ${uniqueIds.length} reference(s) (${unverifiedRefs} qualified unverified hypothesis ref(s)) for ${[...paramSet].join(', ')}.`
            : `No parameter-specific prior evidence matched [${[...paramSet].join(', ')}]; driven by parameter graph physics.`,
      };
    };

    // Measured experimental sensitivity signal per parameter from prior attempts in this cell
    const paramSensitivityBonus = (paramKey: string): number => {
      let score = 0;
      for (const eff of sessionMemory.measuredParamEffects) {
        if (eff.parameter !== paramKey) continue;
        if ((eff.metricDelta.extUnsupLenMm ?? 0) < -5) score += 0.12;
        if ((eff.metricDelta.p95Mm ?? 0) < -0.002) score += 0.12;
        if ((eff.metricDelta.timeSec ?? 0) < -15) score += 0.06;
        if ((eff.metricDelta.overallRisk ?? 0) < -0.06) score += 0.05;
      }
      const pos = sessionMemory.positiveParamCounts.get(paramKey) ?? 0;
      const neg = sessionMemory.negativeParamCounts.get(paramKey) ?? 0;
      score += Math.min(0.14, pos * 0.06) - Math.min(0.24, neg * 0.09);
      return Math.round(score * 1000) / 1000;
    };

    const familyDiversityBonus = (fam: V4SearchFamily): number => {
      const cnt = exploredFamilyCounts.get(fam) ?? 0;
      return Math.round((0.42 / (1 + cnt * 0.85)) * 1000) / 1000;
    };

    const problemPriorityWeight = (prob: V4DiagnosedProblem): number => {
      if (prob.status === 'measured_geometry') {
        return prob.severity === 'critical' ? 0.44 : prob.severity === 'moderate' ? 0.30 : 0.18;
      }
      if (prob.status === 'analytical_prediction') {
        return prob.severity === 'critical' ? 0.28 : 0.14;
      }
      return nonBaselineParents.length > 0 ? 0.24 : 0.14;
    };

    const preventedInvalidReasons: string[] = [];
    let preventedInvalidCount = 0;
    const candidates: V4SynthesizedCandidate[] = [];
    const seenKeys = new Set<string>(alreadyTriedKeys);
    for (const h of triedCanonicalHashes) seenKeys.add(`res:${h}`);

    const buildMergedAndValidate = (params: {
      parent: V4ParentState;
      deltaOverrides: V4ScopedOverride[];
      layerRanges: V4LayerRangeOverride[];
      searchFamily: V4SearchFamily;
      targetedProblem: V4ProblemCategory;
      mechanisms: MechanismNodeId[];
      strategyLabel: string;
      valueRationale: string;
      combinationRationale: string;
      alternativesConsidered: string[];
      budgetReason: string;
      priorityScore: number;
      replaceAllOverrides?: V4ScopedOverride[];
      interactionPairMeta?: V4ReasoningTrace['interactionPairMeta'];
      simplificationMeta?: V4ReasoningTrace['simplificationMeta'];
    }): void => {
      if (candidates.length >= maxCands * 4) return;

      // Merge & strip any parameter canonically identical to baseline (prevents wipe=true vs wipe=1 no-ops!)
      const cumMap = new Map<string, V4ScopedOverride>();
      const sourceCum = params.replaceAllOverrides ?? [
        ...params.parent.cumulativeOverridesFromBaseline,
        ...params.deltaOverrides,
      ];
      for (const o of sourceCum) {
        const node = this.graph.getNode(o.parameter);
        const canonVal = canonicalizeScalarValue(o.parameter, o.value, node);
        const baseVal = baselineState.resolvedConfig[o.target]?.[o.parameter];
        if (canonicalValuesEqual(o.parameter, canonVal, baseVal, node)) {
          continue; // Canonically equal to OEM baseline -> omit phantom override!
        }
        cumMap.set(`${o.target}:${o.parameter}`, {
          target: o.target,
          parameter: o.parameter,
          value: (canonVal ?? o.value) as ScalarParamValue,
        });
      }
      const cumulative = [...cumMap.values()];
      const effectiveDeltas = params.deltaOverrides.filter((o) => {
        const node = this.graph.getNode(o.parameter);
        const parentVal = params.parent.resolvedConfig[o.target]?.[o.parameter];
        return params.simplificationMeta ? true : !canonicalValuesEqual(o.parameter, o.value, parentVal, node);
      });
      const mergedLr = params.layerRanges.length > 0 ? params.layerRanges : params.parent.layerRanges;
      if (cumulative.length === 0 && mergedLr.length === 0) return;

      const candKey = stableOverridesHash(cumulative, mergedLr, this.graph);
      if (seenKeys.has(candKey)) return;

      if (
        enableRag &&
        effectiveDeltas.length === 1 &&
        !params.simplificationMeta &&
        ragAdjust.avoidParamValues.has(`${effectiveDeltas[0].parameter}=${String(effectiveDeltas[0].value)}`)
      ) {
        return;
      }

      const patches = cumulative.map((ov) =>
        createOptimizationPatch({
          parameter: ov.parameter,
          target: ov.target,
          operation: 'set',
          previousValue: (baselineState.resolvedConfig[ov.target]?.[ov.parameter] ?? null) as ScalarParamValue | null,
          proposedValue: ov.value,
          source: 'virtual_experiment',
          scope: 'experiment',
          evidenceIds: [`v4:${params.searchFamily}`],
          reason: params.valueRationale,
          confidence: 0.82,
          printerId: context.printer.printerId ?? undefined,
          filamentId: context.filament.filamentId ?? undefined,
        }),
      );
      void patches.map((p, idx) => {
        p.id = `v4_${candKey}_${idx}`;
        return p;
      });

      const resolvedSnap = resolveConfiguration({
        ...baselineConfigInput,
        experimentalCandidatePatches: patches,
      });

      const constraintCheck = this.graph.propagateAndValidateConstraints(
        resolvedSnap.resolved,
        context,
        mergedLr.map((r) => ({ minZMm: r.minZMm, maxZMm: r.maxZMm, overrides: r.overrides })),
      );
      if (!constraintCheck.valid) {
        preventedInvalidCount++;
        for (const v of constraintCheck.violations) {
          preventedInvalidReasons.push(`${params.strategyLabel}: ${v.code} (${v.message})`);
        }
        return;
      }

      // Canonical pre-slice deduplication across true/1, "2"/2, and equivalent effective configs!
      const canonHash = canonicalResolvedBundleHash(
        resolvedSnap.resolved,
        mergedLr,
        (key) => this.graph.getNode(key),
      );
      if (seenKeys.has(`res:${canonHash}`) || triedCanonicalHashes.has(canonHash)) return;
      if (params.simplificationMeta && testedSimplificationKeys.has(canonHash)) return;
      seenKeys.add(candKey);
      seenKeys.add(`res:${canonHash}`);

      const forwardPreds = effectiveDeltas.map((d) =>
        this.graph.traverseForwardFromPatch(d.target, d.parameter, d.value, resolvedSnap.resolved, context),
      );
      const directEffects = forwardPreds.flatMap((fp) => fp.directEffects);
      const secondaryEffects = forwardPreds.flatMap((fp) => fp.secondaryEffects);
      const constraintsApplied = [
        ...resolvedSnap.clampedPatches.map((c) => `${c.parameter}->${String(c.clampedValue)} (${c.reason})`),
        ...constraintCheck.autoClamps.map((c) => `${c.parameter}: ${c.reason}`),
      ];
      const relevantParams = [...new Set([...cumulative.map((c) => c.parameter), ...mergedLr.flatMap((r) => Object.keys(r.overrides))])];
      const candRagImpact = buildCandidateRagImpact(params.targetedProblem, params.mechanisms, relevantParams);
      const sensBonus = relevantParams.reduce((acc, p) => acc + paramSensitivityBonus(p), 0);
      const famBonus = familyDiversityBonus(params.searchFamily);
      const adjustedScore = Math.round((params.priorityScore + famBonus + sensBonus) * 1000) / 1000;

      candidates.push({
        candidateKey: candKey,
        canonicalResolvedHash: canonHash,
        strategy: `v4_${params.strategyLabel}_${candKey.slice(0, 6)}`,
        searchFamily: params.searchFamily,
        parentCandidateId: params.parent.candidateId,
        parentExperimentId: params.parent.experimentId,
        baselineExperimentId: baselineState.experimentId,
        targetedProblem: params.targetedProblem,
        parameterOverrides: effectiveDeltas,
        cumulativeOverridesFromBaseline: cumulative,
        layerRanges: mergedLr,
        resolvedSnapshot: resolvedSnap,
        budgetReason: params.budgetReason,
        priorityScore: adjustedScore,
        trace: {
          optimizerVersion: V4_OPTIMIZER_VERSION,
          targetProblem: params.targetedProblem,
          mechanismsAddressed: params.mechanisms,
          relevantParameters: relevantParams,
          valueSelectionRationale: params.valueRationale,
          combinationRationale: params.combinationRationale,
          alternativesConsidered: params.alternativesConsidered,
          constraintsApplied,
          ragDecisionImpact: candRagImpact,
          expectedDirectEffects: directEffects,
          expectedSideEffects: secondaryEffects,
          forwardPredictions: forwardPreds,
          measurableOutcomes: ['canonical_time_material', 'vpqe_surface_support', 'gcode_process_state'],
          predictedOnlyOutcomes: [
            'overhang_sag_risk',
            'bridge_droop_risk',
            'stringing_ooze_risk',
            'heat_accumulation_risk',
            'interlayer_bonding_opportunity',
          ],
          searchFamily: params.searchFamily,
          interactionPairMeta: params.interactionPairMeta ?? null,
          simplificationMeta: params.simplificationMeta ?? null,
        },
      });
    };

    const proposeValuesForParam = (
      paramKey: string,
      direction: 'increase' | 'decrease' | 'set' | 'localize' | 'explore',
      currentCfg: ConfigurationTargetBundle,
    ) =>
      this.graph.getCandidateValuesForParameter(
        paramKey,
        direction,
        currentCfg,
        context,
        ragAdjust.preferredValuesByParam.get(paramKey) ?? [],
      );

    // -------------------------------------------------------------------------
    // OPERATOR 1: Graph Backward Mechanism Discovery (Atomic Single-Factor & Multi-Level)
    // Generates atomic parameter interventions directly from backward mechanism traversal
    // across active unresolved problems before blindly stacking multi-parameter bundles.
    // -------------------------------------------------------------------------
    const mapProblemToDefaultFamily = (probId: V4ProblemCategory, paramKey: string): V4SearchFamily => {
      if (paramKey.includes('support') || paramKey.includes('tree')) return 'supported_underside';
      if (paramKey.includes('retract') || paramKey === 'wipe' || paramKey === 'reduce_crossing_wall') return 'stringing_control';
      if (paramKey === 'zaa_enabled' || paramKey === 'adaptive_layer_height') return 'localized_spatial';
      if (probId === 'overhang_and_anchoring' || probId === 'bridge_droop') return 'support_free';
      if (probId === 'cost_time_material') return 'cost_efficiency';
      return 'thermal_flow';
    };

    for (const parent of frontierParents) {
      for (const prob of parent.diagnosedProblems) {
        const pWeight = problemPriorityWeight(prob);
        for (const mechId of prob.mechanisms) {
          const mp = mechPaths.get(mechId) ?? this.graph.traverseBackwardFromMechanism(mechId, context, parent.resolvedConfig);
          for (const cp of mp.controllableParameters.slice(0, 5)) {
            if (cp.parameterKey === 'enable_support') continue; // Paired cleanly below with architecture & interface params
            const vals = proposeValuesForParam(cp.parameterKey, cp.recommendedDirection, parent.resolvedConfig);
            const fam = mapProblemToDefaultFamily(prob.problemId, cp.parameterKey);
            for (const v of vals.slice(0, parent.candidateId === baselineState.candidateId ? 2 : 1)) {
              const deltas: V4ScopedOverride[] = [{ target: v.target, parameter: cp.parameterKey, value: v.value }];
              for (const compKey of cp.companionParams.slice(0, 1)) {
                const cNode = this.graph.getNode(compKey);
                if (
                  cNode &&
                  (cNode.dataType === 'boolean' ||
                    compKey === 'enable_overhang_speed' ||
                    compKey === 'wipe' ||
                    compKey === 'zaa_enabled' ||
                    compKey === 'reduce_crossing_wall' ||
                    compKey === 'enable_support')
                ) {
                  if (!canonicalValuesEqual(compKey, true, parent.resolvedConfig[cNode.targetScope]?.[compKey], cNode)) {
                    deltas.push({ target: cNode.targetScope, parameter: compKey, value: true });
                  }
                }
              }
              buildMergedAndValidate({
                parent,
                deltaOverrides: deltas,
                layerRanges: [],
                searchFamily: fam,
                targetedProblem: prob.problemId,
                mechanisms: [mechId],
                strategyLabel: `atom_${cp.parameterKey}`,
                valueRationale: `${v.note} via ${mechId} (${cp.conditionNote})`,
                combinationRationale: `Single-factor graph intervention on ${mechId} before assuming combined bundle`,
                alternativesConsidered: mp.controllableParameters
                  .filter((x) => x.parameterKey !== cp.parameterKey)
                  .slice(0, 3)
                  .map((x) => x.parameterKey),
                budgetReason: `Atomic mechanism probe (${prob.problemId} -> ${mechId})`,
                priorityScore: 0.42 + pWeight + cp.strength * 0.16,
              });
            }
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // OPERATOR 2: Compositional Multi-Mechanism & Continuous Domain Synthesis
    // -------------------------------------------------------------------------
    for (const parent of frontierParents.slice(0, 3)) {
      for (const prob of parent.diagnosedProblems.filter((p) => p.problemId !== 'cost_time_material')) {
        const pWeight = problemPriorityWeight(prob);
        const supportActive = canonicalValuesEqual('enable_support', true, parent.resolvedConfig.process.enable_support);

        // 2A. Overhang & Bridge: Competing Support-Free & Supported Underside Compositional Branches
        if (prob.problemId === 'overhang_and_anchoring' || prob.problemId === 'bridge_droop') {
          if (!supportActive && parent.physicsAssessment.contactAndAnchoring.geometrySupportsSupportFreeIntervention) {
            const wOpts = proposeValuesForParam('outer_wall_line_width', 'increase', parent.resolvedConfig);
            const spd2Opts = proposeValuesForParam('overhang_2_4_speed', 'decrease', parent.resolvedConfig);
            const spd3Opts = proposeValuesForParam('overhang_3_4_speed', 'decrease', parent.resolvedConfig);
            const fanOpts = proposeValuesForParam('overhang_fan_speed', 'increase', parent.resolvedConfig);
            const lhOpts = proposeValuesForParam('layer_height', 'decrease', parent.resolvedConfig);
            const brFlowOpts = proposeValuesForParam('bridge_flow', 'decrease', parent.resolvedConfig);
            const brSpdOpts = proposeValuesForParam('bridge_speed', 'decrease', parent.resolvedConfig);

            // Compose multi-level overlap + overhang speed + cooling compositions dynamically from available domain deltas
            for (let level = 0; level < 2; level++) {
              const compSf: V4ScopedOverride[] = [];
              if (wOpts[level] ?? wOpts[0]) compSf.push({ target: 'process', parameter: 'outer_wall_line_width', value: (wOpts[level] ?? wOpts[0]).value });
              const s2 = spd2Opts[level] ?? spd2Opts[0];
              if (s2) compSf.push({ target: 'process', parameter: 'overhang_2_4_speed', value: s2.value });
              const s3 = spd3Opts[level] ?? spd3Opts[0];
              if (s3) compSf.push({ target: 'process', parameter: 'overhang_3_4_speed', value: s3.value });
              if (fanOpts[0]) compSf.push({ target: fanOpts[0].target, parameter: 'overhang_fan_speed', value: fanOpts[0].value });
              if (prob.problemId === 'bridge_droop' && (brFlowOpts[0] || brSpdOpts[0])) {
                if (brFlowOpts[0]) compSf.push({ target: 'process', parameter: 'bridge_flow', value: brFlowOpts[0].value });
                if (brSpdOpts[0]) compSf.push({ target: 'process', parameter: 'bridge_speed', value: brSpdOpts[0].value });
              }
              if (compSf.length >= 2) {
                buildMergedAndValidate({
                  parent,
                  deltaOverrides: compSf,
                  layerRanges: [],
                  searchFamily: 'support_free',
                  targetedProblem: prob.problemId,
                  mechanisms: ['mech_geometric_overlap', 'mech_overhang_sagging', 'mech_thermal_cooling_opportunity'],
                  strategyLabel: `comp_sf_overlap_lvl${level + 1}`,
                  valueRationale: `Multi-mechanism support-free level ${level + 1}: ${compSf.map((x) => `${x.parameter}=${x.value}`).join(', ')}`,
                  combinationRationale: 'Combines wider outer wall bead overlap with reduced overhang momentum & airflow residence time',
                  alternativesConsidered: ['Tree support', 'Finer global layer height', 'Localized fine Z band'],
                  budgetReason: 'Support-free compositional exploration alongside support',
                  priorityScore: 0.48 + pWeight + (level === 0 ? 0.08 : 0.03),
                });
              }
            }

            for (const lhOpt of lhOpts.slice(0, 2)) {
              const stepOv: V4ScopedOverride[] = [{ target: 'process', parameter: 'layer_height', value: lhOpt.value }];
              if (spd3Opts[0]) stepOv.push({ target: 'process', parameter: 'overhang_3_4_speed', value: spd3Opts[0].value });
              buildMergedAndValidate({
                parent,
                deltaOverrides: stepOv,
                layerRanges: [],
                searchFamily: 'support_free',
                targetedProblem: prob.problemId,
                mechanisms: ['mech_geometric_overlap', 'mech_staircase_discretization'],
                strategyLabel: 'comp_sf_stepover',
                valueRationale: `${lhOpt.note} + overhang slowdown to cut cantilever step-out`,
                combinationRationale: 'Reduces dx = h * cot(theta) geometric step-out while cooling curved overhangs',
                alternativesConsidered: ['Outer wall widening only', 'Tree support'],
                budgetReason: 'Step-over geometric overhang exploration',
                priorityScore: 0.44 + pWeight,
              });
            }

            if (
              prob.spatialCluster &&
              prob.spatialCluster.localizationFraction <= 0.65 &&
              !canonicalValuesEqual('adaptive_layer_height', true, parent.resolvedConfig.process.adaptive_layer_height)
            ) {
              const initLh = numVal(parent.resolvedConfig.process.initial_layer_print_height, baseLh);
              const parentLh = numVal(parent.resolvedConfig.process.layer_height, baseLh);
              const objMaxZ = baselineState.measurementReport.boundingBoxes.object.valid
                ? baselineState.measurementReport.boundingBoxes.object.maxZ
                : prob.spatialCluster.zMaxMm + 2;
              const centerZ = (prob.spatialCluster.zMinMm + prob.spatialCluster.zMaxMm) / 2;
              const halfSpan = Math.max(1.2, (prob.spatialCluster.zMaxMm - prob.spatialCluster.zMinMm) / 2);
              const safeMinZ = Math.round(Math.max(initLh + 0.6, Math.min(centerZ - halfSpan, objMaxZ - 2.6)) * 100) / 100;
              const safeMaxZ = Math.round(Math.min(objMaxZ - 0.45, Math.max(safeMinZ + 2.3, centerZ + halfSpan)) * 100) / 100;
              const fineLocalLh = Math.max(0.08, Math.round(parentLh * 0.6 * 100) / 100);
              const widerLocalLw = Math.round(nozzleMm * 1.25 * 100) / 100;
              const hasValidFineBand =
                safeMaxZ - safeMinZ >= 2.2 &&
                safeMinZ >= initLh + 0.6 &&
                parentLh - fineLocalLh >= 0.04;
              const bandOverrides: Record<string, ScalarParamValue> = hasValidFineBand
                ? { layer_height: fineLocalLh, outer_wall_line_width: widerLocalLw }
                : { outer_wall_line_width: widerLocalLw, wall_loops: Math.min(4, numVal(parent.resolvedConfig.process.wall_loops, 2) + 1) };
              buildMergedAndValidate({
                parent,
                deltaOverrides: [],
                layerRanges: [
                  {
                    minZMm: safeMinZ,
                    maxZMm: safeMaxZ,
                    overrides: bandOverrides,
                    rationale: `Localized overhang refinement Z=[${safeMinZ}, ${safeMaxZ}]mm`,
                  },
                ],
                searchFamily: 'localized_spatial',
                targetedProblem: prob.problemId,
                mechanisms: ['mech_localized_z_resolution', 'mech_geometric_overlap'],
                strategyLabel: 'spatial_local_overhang_zband',
                valueRationale: hasValidFineBand
                  ? `Restrict fine Z=${fineLocalLh}mm & line width ${widerLocalLw}mm strictly inside [${safeMinZ}, ${safeMaxZ}]mm`
                  : `Reinforce localized Z=[${safeMinZ}, ${safeMaxZ}]mm perimeter continuity`,
                combinationRationale: 'Preserves full speed outside localized overhang zone',
                alternativesConsidered: ['Global layer reduction', 'Global tree support'],
                budgetReason: 'Spatial Z-band overhang optimization',
                priorityScore: 0.45 + pWeight,
              });
            }
          }

          if (!supportActive) {
            buildMergedAndValidate({
              parent,
              deltaOverrides: [
                { target: 'process', parameter: 'enable_support', value: true },
                { target: 'process', parameter: 'support_type', value: 'tree(auto)' },
                { target: 'process', parameter: 'support_interface_top_layers', value: 2 },
                { target: 'process', parameter: 'support_top_z_distance', value: 0.2 },
              ],
              layerRanges: [],
              searchFamily: 'supported_underside',
              targetedProblem: prob.problemId,
              mechanisms: ['mech_geometric_overlap', 'mech_support_interface_separation'],
              strategyLabel: 'supported_tree_interface',
              valueRationale: 'Tree support + 2 interface layers (z=0.20mm) for underside anchoring',
              combinationRationale: 'Physical backing branch compared cleanly against support-free alternatives',
              alternativesConsidered: ['Support-free overlap + cooling', 'Normal grid support'],
              budgetReason: 'Supported solution family comparison branch',
              priorityScore: 0.36 + pWeight + (parent.physicsAssessment.contactAndAnchoring.isolatedIslandCount > 0 ? 0.08 : 0),
            });
          } else {
            for (const zGap of [0.16, 0.24]) {
              buildMergedAndValidate({
                parent,
                deltaOverrides: [
                  { target: 'process', parameter: 'support_top_z_distance', value: zGap },
                  { target: 'process', parameter: 'support_interface_top_layers', value: zGap < 0.2 ? 3 : 2 },
                  { target: 'process', parameter: 'support_interface_spacing', value: zGap < 0.2 ? 0.2 : 0.35 },
                  { target: 'process', parameter: 'bridge_flow', value: 0.9 },
                  { target: 'process', parameter: 'bridge_speed', value: 30 },
                ],
                layerRanges: [],
                searchFamily: 'supported_underside',
                targetedProblem: prob.problemId,
                mechanisms: ['mech_support_interface_separation', 'mech_bridge_droop'],
                strategyLabel: `comp_underside_z${Math.round(zGap * 100)}`,
                valueRationale: `Optimize underside contact gap z=${zGap}mm + interface density + bridge tension`,
                combinationRationale: 'Explores tight underside quality vs easy support breakaway tradeoff',
                alternativesConsidered: ['Default 0.20mm gap', 'Swap support_type normal(auto)'],
                budgetReason: 'Supported underside refinement',
                priorityScore: 0.44 + pWeight,
              });
            }
          }
        }

        // 2B. Stringing & Ooze: Pairwise Interaction Factors + Travel Routing Composition
        if (prob.problemId === 'stringing_and_ooze') {
          const retOpts = proposeValuesForParam('retraction_length', 'explore', parent.resolvedConfig);
          const tempOpts = proposeValuesForParam('nozzle_temperature', 'decrease', parent.resolvedConfig);
          const detourOpts = proposeValuesForParam('reduce_crossing_wall', 'set', parent.resolvedConfig);

          if (retOpts[0] && tempOpts[0]) {
            const retTempComb: V4ScopedOverride[] = [
              { target: retOpts[0].target, parameter: 'retraction_length', value: retOpts[0].value },
              { target: tempOpts[0].target, parameter: 'nozzle_temperature', value: tempOpts[0].value },
            ];
            if (detourOpts[0]) {
              retTempComb.push({ target: 'process', parameter: 'reduce_crossing_wall', value: true });
            }
            buildMergedAndValidate({
              parent,
              deltaOverrides: retTempComb,
              layerRanges: [],
              searchFamily: 'stringing_control',
              targetedProblem: 'stringing_and_ooze',
              mechanisms: ['mech_stringing_ooze', 'mech_extrusion_pressure_transient'],
              strategyLabel: 'comp_retract_temp_ab',
              valueRationale: `Compose ${retOpts[0].note} + ${tempOpts[0].note}${detourOpts[0] ? ' + reduce_crossing_wall=true' : ''}`,
              combinationRationale: 'Combines lower melt fluidity with negative chamber pressure relief without redundant OEM defaults',
              alternativesConsidered: ['Retraction only', 'Temperature drop only', 'Travel detour only'],
              budgetReason: 'Pairwise thermal x retraction anti-stringing composition',
              priorityScore: 0.34 + pWeight + (prob.severity === 'critical' ? 0.14 : 0),
              interactionPairMeta: {
                pairKey: 'retraction_length__nozzle_temperature',
                role: 'combined_ab',
                paramA: 'retraction_length',
                paramB: 'nozzle_temperature',
              },
            });
          }
        }

        // 2C. Shell Exposure / Thin Feature Continuity
        if (prob.problemId === 'inner_wall_or_infill_exposure' || prob.problemId === 'thin_feature_or_coverage') {
          const genOpts = proposeValuesForParam('wall_generator', 'set', parent.resolvedConfig);
          const loopOpts = proposeValuesForParam('wall_loops', 'increase', parent.resolvedConfig);
          const wallComp: V4ScopedOverride[] = [];
          if (genOpts.some((g) => g.value === 'arachne')) {
            wallComp.push({ target: 'process', parameter: 'wall_generator', value: 'arachne' });
            wallComp.push({ target: 'process', parameter: 'min_feature_size', value: '15%' });
          }
          if (loopOpts[0]) wallComp.push({ target: 'process', parameter: 'wall_loops', value: loopOpts[0].value });
          if (wallComp.length > 0) {
            buildMergedAndValidate({
              parent,
              deltaOverrides: wallComp,
              layerRanges: [],
              searchFamily: 'thermal_flow',
              targetedProblem: prob.problemId,
              mechanisms: ['mech_wall_exposure_cavity', 'mech_thin_feature_continuity'],
              strategyLabel: 'comp_shell_closure',
              valueRationale: `Composed perimeter closure: ${wallComp.map((x) => `${x.parameter}=${x.value}`).join(', ')}`,
              combinationRationale: 'Combines variable bead fill with added perimeter thickness to seal exposed inner walls/infill',
              alternativesConsidered: ['Arachne alone', 'Localized wall_loops slab', 'Inner-wall line width increase'],
              budgetReason: 'Shell exposure & thin feature closure',
              priorityScore: 0.44 + pWeight,
            });
          }
          if (prob.spatialCluster && prob.spatialCluster.localizationFraction <= 0.65) {
            buildMergedAndValidate({
              parent,
              deltaOverrides: [],
              layerRanges: [
                {
                  minZMm: prob.spatialCluster.zMinMm,
                  maxZMm: prob.spatialCluster.zMaxMm,
                  overrides: { wall_loops: Math.min(5, numVal(parent.resolvedConfig.process.wall_loops, 2) + 2) },
                  rationale: `Localized extra walls strictly in Z=[${prob.spatialCluster.zMinMm}, ${prob.spatialCluster.zMaxMm}]mm`,
                },
              ],
              searchFamily: 'localized_spatial',
              targetedProblem: prob.problemId,
              mechanisms: ['mech_wall_exposure_cavity', 'mech_localized_z_resolution'],
              strategyLabel: 'spatial_local_wall_closure',
              valueRationale: `Add wall_loops strictly inside exposure Z=[${prob.spatialCluster.zMinMm}, ${prob.spatialCluster.zMaxMm}]mm`,
              combinationRationale: 'Targeted local sealing without inflating total part material',
              alternativesConsidered: ['Global wall_loops +1', 'Arachne'],
              budgetReason: 'Spatially localized shell exposure fix',
              priorityScore: 0.45 + pWeight,
            });
          }
        }

        // 2D. Staircase / Surface Quality: Explore Adaptive Layer, Z Contouring (when no tree support), & Ironing / Local Fine Z
        if (prob.problemId === 'staircase_discretization') {
          buildMergedAndValidate({
            parent,
            deltaOverrides: [{ target: 'process', parameter: 'adaptive_layer_height', value: true }],
            layerRanges: [],
            searchFamily: 'localized_spatial',
            targetedProblem: 'staircase_discretization',
            mechanisms: ['mech_staircase_discretization', 'mech_localized_z_resolution'],
            strategyLabel: 'adaptive_planar_staircase',
            valueRationale: 'Adaptive planar variable layer height on shallow sloped roofs',
            combinationRationale: 'Smooths staircase artifacts while preserving clearance',
            alternativesConsidered: ['Z Contouring (zaa_enabled)', 'Localized Z-band', 'Top ironing'],
            budgetReason: 'Planar adaptive staircase exploration',
            priorityScore: 0.42 + pWeight,
          });
          if (!supportActive || !String(parent.resolvedConfig.process.support_type ?? '').startsWith('tree')) {
            buildMergedAndValidate({
              parent,
              deltaOverrides: [
                { target: 'process', parameter: 'zaa_enabled', value: 1 },
                { target: 'process', parameter: 'zaa_min_z', value: 0.08 },
                { target: 'process', parameter: 'zaa_minimize_perimeter_height', value: 35 },
              ],
              layerRanges: [],
              searchFamily: 'localized_spatial',
              targetedProblem: 'staircase_discretization',
              mechanisms: ['mech_staircase_discretization'],
              strategyLabel: 'comp_zaa_surface_contour',
              valueRationale: 'Test Orca 2.5.3 Z Contouring (zaa_enabled=1, zaa_min_z=0.08) for curved roof staircase mitigation',
              combinationRationale: 'Evaluates non-planar slope smoothing subject to VPQE overhang & P99 verification',
              alternativesConsidered: ['Adaptive planar layer height', 'Fine Z-range modifier'],
              budgetReason: 'Controlled Z-contouring surface exploration',
              priorityScore: 0.41 + pWeight,
            });
          }
          if (
            prob.spatialCluster &&
            prob.spatialCluster.localizationFraction <= 0.7 &&
            !canonicalValuesEqual('adaptive_layer_height', true, parent.resolvedConfig.process.adaptive_layer_height)
          ) {
            const initLh = numVal(parent.resolvedConfig.process.initial_layer_print_height, baseLh);
            const parentLh = numVal(parent.resolvedConfig.process.layer_height, baseLh);
            const objMaxZ = baselineState.measurementReport.boundingBoxes.object.valid
              ? baselineState.measurementReport.boundingBoxes.object.maxZ
              : prob.spatialCluster.zMaxMm + 2;
            const centerZ = (prob.spatialCluster.zMinMm + prob.spatialCluster.zMaxMm) / 2;
            const halfSpan = Math.max(1.2, (prob.spatialCluster.zMaxMm - prob.spatialCluster.zMinMm) / 2);
            const safeMinZ = Math.round(Math.max(initLh + 0.6, Math.min(centerZ - halfSpan, objMaxZ - 2.6)) * 100) / 100;
            const safeMaxZ = Math.round(Math.min(objMaxZ - 0.45, Math.max(safeMinZ + 2.3, centerZ + halfSpan)) * 100) / 100;
            const fineLocalLh = Math.max(0.08, Math.round(parentLh * 0.55 * 100) / 100);
            if (safeMaxZ - safeMinZ >= 2.2 && safeMinZ >= initLh + 0.6 && parentLh - fineLocalLh >= 0.04) {
              buildMergedAndValidate({
                parent,
                deltaOverrides: [],
                layerRanges: [
                  {
                    minZMm: safeMinZ,
                    maxZMm: safeMaxZ,
                    overrides: { layer_height: fineLocalLh },
                    rationale: `Local fine Z=${fineLocalLh}mm on staircase zone [${safeMinZ}, ${safeMaxZ}]mm`,
                  },
                ],
                searchFamily: 'localized_spatial',
                targetedProblem: 'staircase_discretization',
                mechanisms: ['mech_staircase_discretization', 'mech_localized_z_resolution'],
                strategyLabel: 'spatial_local_fine_z_staircase',
                valueRationale: `Localize layer_height=${fineLocalLh}mm strictly inside [${safeMinZ}, ${safeMaxZ}]mm`,
                combinationRationale: 'Halves Z step in curved zone while keeping vertical walls fast',
                alternativesConsidered: ['Global fine layer', 'Z Contouring'],
                budgetReason: 'Localized 3MF Z-band staircase refinement',
                priorityScore: 0.44 + pWeight,
              });
            }
          }
        }
      }

      // -----------------------------------------------------------------------
      // OPERATOR 3: Continuous Magnitude Refinement & Cost Recovery on Parent
      // -----------------------------------------------------------------------
      if (parent.candidateId !== baselineState.candidateId) {
        for (const activeOv of parent.cumulativeOverridesFromBaseline.slice(0, 3)) {
          const altVals = proposeValuesForParam(activeOv.parameter, 'explore', parent.resolvedConfig);
          for (const alt of altVals.slice(0, 1)) {
            buildMergedAndValidate({
              parent,
              deltaOverrides: [{ target: alt.target, parameter: activeOv.parameter, value: alt.value }],
              layerRanges: [],
              searchFamily: parent.searchFamily === 'baseline' ? 'thermal_flow' : parent.searchFamily,
              targetedProblem: parent.diagnosedProblems[0]?.problemId ?? 'cost_time_material',
              mechanisms: parent.diagnosedProblems[0]?.mechanisms ?? ['mech_print_time_cost'],
              strategyLabel: `refine_${activeOv.parameter}`,
              valueRationale: `Magnitude refinement along ${activeOv.parameter}: ${alt.note}`,
              combinationRationale: 'Continuous numeric step exploration around an accepted parent',
              alternativesConsidered: ['Keep current magnitude', 'Add orthogonal cost recovery'],
              budgetReason: 'Accepted-parent continuous magnitude refinement',
              priorityScore: 0.56,
            });
          }
        }
      }

      // Cost Efficiency (Infill + Internal/Travel Speed + Faster Layer Height where non-critical)
      const infillOpts = proposeValuesForParam('sparse_infill_density', 'decrease', parent.resolvedConfig);
      const speedOpts = proposeValuesForParam('inner_wall_speed', 'increase', parent.resolvedConfig);
      const travelOpts = proposeValuesForParam('travel_speed', 'increase', parent.resolvedConfig);
      const lhFasterOpts = proposeValuesForParam('layer_height', 'increase', parent.resolvedConfig);

      const effPairs: V4ScopedOverride[] = [];
      if (infillOpts[0]) effPairs.push({ target: 'process', parameter: 'sparse_infill_density', value: infillOpts[0].value });
      if (speedOpts[0]) effPairs.push({ target: 'process', parameter: 'inner_wall_speed', value: speedOpts[0].value });
      if (travelOpts[0]) effPairs.push({ target: 'process', parameter: 'travel_speed', value: travelOpts[0].value });
      if (effPairs.length > 0) {
        buildMergedAndValidate({
          parent,
          deltaOverrides: effPairs,
          layerRanges: [],
          searchFamily: 'cost_efficiency',
          targetedProblem: 'cost_time_material',
          mechanisms: ['mech_print_time_cost', 'mech_material_waste_cost'],
          strategyLabel: 'cost_speed_infill',
          valueRationale: `Efficiency composition: ${effPairs.map((x) => `${x.parameter}=${x.value}`).join(', ')}`,
          combinationRationale: 'Lowers print time and interior material within hotend volumetric flow cap while preserving exterior shells',
          alternativesConsidered: ['Layer height coarsening', 'Support trimming'],
          budgetReason: 'Multi-objective efficiency & cost recovery',
          priorityScore: 0.52 + (parent.candidateId !== baselineState.candidateId ? 0.1 : 0),
        });
      }
      if (lhFasterOpts[0] && activeProblems.every((p) => p.severity !== 'critical')) {
        buildMergedAndValidate({
          parent,
          deltaOverrides: [{ target: 'process', parameter: 'layer_height', value: lhFasterOpts[0].value }],
          layerRanges: [],
          searchFamily: 'cost_efficiency',
          targetedProblem: 'cost_time_material',
          mechanisms: ['mech_print_time_cost'],
          strategyLabel: 'cost_coarse_lh',
          valueRationale: lhFasterOpts[0].note,
          combinationRationale: 'Evaluates whether slightly thicker layers cut print time without violating tolerance',
          alternativesConsidered: ['Speed-only optimization'],
          budgetReason: 'Time-savings layer-height tradeoff probe',
          priorityScore: 0.48,
        });
      }
    }

    // -------------------------------------------------------------------------
    // OPERATOR 4: Mechanism Substitution (Swap costly or competing families)
    // -------------------------------------------------------------------------
    for (const parent of nonBaselineParents.slice(0, 2)) {
      const supActive = canonicalValuesEqual('enable_support', true, parent.resolvedConfig.process.enable_support);
      if (supActive) {
        const swappedWithoutSupport = parent.cumulativeOverridesFromBaseline.filter(
          (o) => !o.parameter.includes('support') && !o.parameter.includes('tree'),
        );
        const wOpts = proposeValuesForParam('outer_wall_line_width', 'increase', baselineState.resolvedConfig);
        const spdOpts = proposeValuesForParam('overhang_3_4_speed', 'decrease', baselineState.resolvedConfig);
        const altSupFree = [...swappedWithoutSupport];
        if (wOpts[0]) altSupFree.push({ target: 'process', parameter: 'outer_wall_line_width', value: wOpts[0].value });
        if (spdOpts[0]) altSupFree.push({ target: 'process', parameter: 'overhang_3_4_speed', value: spdOpts[0].value });
        buildMergedAndValidate({
          parent,
          deltaOverrides: [{ target: 'process', parameter: 'enable_support', value: false }],
          replaceAllOverrides: altSupFree,
          layerRanges: parent.layerRanges,
          searchFamily: 'support_free',
          targetedProblem: 'overhang_and_anchoring',
          mechanisms: ['mech_geometric_overlap', 'mech_material_waste_cost'],
          strategyLabel: 'swap_support_to_sf',
          valueRationale: 'Mechanism substitution: replace sacrificial tree support with geometric overlap + overhang cooling',
          combinationRationale: 'Tests whether support-free mechanism achieves acceptable overhang without support waste',
          alternativesConsidered: ['Keep tree support', 'Optimize support interface'],
          budgetReason: 'Mechanism substitution (supported -> support_free)',
          priorityScore: 0.57,
        });
      }
    }

    // -------------------------------------------------------------------------
    // OPERATOR 5: Bounded, Deferred Minimal-Intervention Simplification (§11 / Sec 5)
    // Only triggers after primary defect mechanisms are explored (round >= 3 or >= 2 families),
    // strictly bounded by simplificationCap, and deduplicated by canonical effective subset!
    // -------------------------------------------------------------------------
    const canSimplifyNow =
      simplificationUsed < simplificationCap &&
      (currentRound >= 3 || exploredFamilyCounts.size >= 2);
    if (canSimplifyNow) {
      for (const parent of nonBaselineParents) {
        if (parent.cumulativeOverridesFromBaseline.length < 2) continue;
        // Skip trivial process-only simplification unless geometric quality or cost substantially improved
        const substantiveGain =
          parent.correctedProblems.length > 0 ||
          (parent.searchFamily !== 'stringing_control' && parent.searchFamily !== 'interaction_pair') ||
          parent.timeSec < baselineState.timeSec * 0.98;
        if (!substantiveGain) continue;

        for (let removeIdx = 0; removeIdx < parent.cumulativeOverridesFromBaseline.length; removeIdx++) {
          const removed = parent.cumulativeOverridesFromBaseline[removeIdx];
          const remaining = parent.cumulativeOverridesFromBaseline.filter((_, idx) => idx !== removeIdx);
          if (remaining.length === 0) continue;
          buildMergedAndValidate({
            parent,
            deltaOverrides: [
              {
                target: removed.target,
                parameter: removed.parameter,
                value: (baselineState.resolvedConfig[removed.target]?.[removed.parameter] ?? removed.value) as ScalarParamValue,
              },
            ],
            replaceAllOverrides: remaining,
            layerRanges: parent.layerRanges,
            searchFamily: 'minimal_simplification',
            targetedProblem: parent.correctedProblems[0] ?? 'cost_time_material',
            mechanisms: ['mech_print_time_cost'],
            strategyLabel: `simplify_drop_${removed.parameter}`,
            valueRationale: `Counterfactual ablation: remove "${removed.parameter}" from accepted ${parent.cumulativeOverridesFromBaseline.length}-intervention configuration`,
            combinationRationale: 'Verify whether simpler subset preserves measured geometric quality and cost',
            alternativesConsidered: ['Keep full parameter combination'],
            budgetReason: `Bounded simplification (${simplificationUsed + 1}/${simplificationCap})`,
            priorityScore: 0.58 + (exploredFamilyCounts.size >= 3 ? 0.14 : 0),
            simplificationMeta: {
              removedParameter: removed.parameter,
              originalParentCandidateId: parent.candidateId,
            },
          });
        }
      }
    }

    // Deterministic ranking by priorityScore (severity + family diversity + sensitivity), tie-broken by candidateKey
    candidates.sort((a, b) => b.priorityScore - a.priorityScore || a.candidateKey.localeCompare(b.candidateKey));
    const selected = candidates.slice(0, maxCands);

    const candidateApplicableFamilies = [...new Set(candidates.map((c) => c.searchFamily))];
    const unresolvedProblems = activeProblems.map((p) => p.problemId);

    return {
      candidates: selected,
      preventedInvalidCount,
      preventedInvalidReasons,
      ragDecisionImpact: ragAdjust.impact,
      terminationDiagnostics: {
        unresolvedProblems,
        remainingApplicableFamilies: candidateApplicableFamilies,
        simplificationBudgetUsed: simplificationUsed,
        simplificationBudgetCap: simplificationCap,
        triedCanonicalCount: triedCanonicalHashes.size,
      },
    };
  }

  evaluateCandidate(input: {
    candidate: V4SynthesizedCandidate;
    baseline: V4ParentState;
    parent: V4ParentState;
    candidateSafetyPassed: boolean;
    candidateSurface: FullSurfaceReport | null;
    candidateSupport: DepositionSupportReport | null;
    candidateMeasurement: ToolpathFeatureVector;
    candidateTimeSec: number;
    candidateMaterialGrams: number;
    candidateSupportGrams: number;
    candidatePhysics: ProcessPhysicsAssessment;
    diagnosedProblems: V4DiagnosedProblem[];
  }): V4CandidateEvaluation {
    const { baseline, parent, candidate } = input;
    const bs = parent.surfaceReport;
    const cs = input.candidateSurface;
    const bp = parent.supportReport;
    const cp = input.candidateSupport;

    const surfaceIncomplete =
      Boolean(bs) !== Boolean(cs) ||
      (bs != null && bs.status !== 'complete_for_scope') ||
      (cs != null && cs.status !== 'complete_for_scope');
    const supportIncomplete =
      Boolean(bp) !== Boolean(cp) ||
      (bp != null && bp.status !== 'complete_for_scope') ||
      (cp != null && cp.status !== 'complete_for_scope');

    // Physical risk deltas (ALWAYS computed from G-code process state + physics models!)
    const physicalRiskDeltas = {
      overhangSagRiskDelta: Math.round((input.candidatePhysics.overhangSaggingAndBridge.overhangSagRisk.score - parent.physicsAssessment.overhangSaggingAndBridge.overhangSagRisk.score) * 1000) / 1000,
      bridgeDroopRiskDelta: Math.round((input.candidatePhysics.overhangSaggingAndBridge.bridgeDroopRisk.score - parent.physicsAssessment.overhangSaggingAndBridge.bridgeDroopRisk.score) * 1000) / 1000,
      heatAccumulationRiskDelta: Math.round((input.candidatePhysics.thermalAndCooling.heatAccumulationRisk.score - parent.physicsAssessment.thermalAndCooling.heatAccumulationRisk.score) * 1000) / 1000,
      stringingOozeRiskDelta: Math.round((input.candidatePhysics.stringingAndOoze.stringingOozeRisk.score - parent.physicsAssessment.stringingAndOoze.stringingOozeRisk.score) * 1000) / 1000,
      overallRiskDelta: Math.round((input.candidatePhysics.overallPhysicalRiskIndex - parent.physicsAssessment.overallPhysicalRiskIndex) * 1000) / 1000,
    };

    const printTimeDeltaPct =
      parent.timeSec > 0 ? Math.round(((input.candidateTimeSec - parent.timeSec) / parent.timeSec) * 10000) / 100 : null;
    const materialDeltaPct =
      parent.materialGrams > 0
        ? Math.round(((input.candidateMaterialGrams - parent.materialGrams) / parent.materialGrams) * 10000) / 100
        : null;
    const supportGramsDelta = Math.round((input.candidateSupportGrams - parent.supportGrams) * 100) / 100;

    if (!input.candidateSafetyPassed) {
      return {
        optimizerVersion: V4_OPTIMIZER_VERSION,
        comparableGeometry: false,
        accepted: false,
        canBecomeParent: false,
        outcomeClass: 'invalid_configuration',
        nominalGeometryUnchangedProcessDiffers: false,
        targetedProblemImproved: false,
        correctedProblems: [],
        remainingProblems: input.diagnosedProblems.map((p) => p.problemId),
        reintroducedProblems: [],
        rejectionReasons: ['SAFETY_GATE_FAILED'],
        geometricDeltas: {
          surfaceP95DeltaMm: null,
          surfaceP99DeltaMm: null,
          coverageDeltaPct: null,
          criticalOverhangDelta: null,
          unsupportedLengthDeltaMm: null,
          staircaseAreaDeltaMm2: null,
        },
        physicalRiskDeltas,
        costDeltas: { printTimeDeltaPct, materialDeltaPct, supportGramsDelta },
        postSliceExplanation: 'Rejected by hardware/G-code safety gate.',
      };
    }

    if (surfaceIncomplete || supportIncomplete) {
      return {
        optimizerVersion: V4_OPTIMIZER_VERSION,
        comparableGeometry: false,
        accepted: false,
        canBecomeParent: false,
        outcomeClass: 'incomplete_evidence',
        nominalGeometryUnchangedProcessDiffers: false,
        targetedProblemImproved: false,
        correctedProblems: [],
        remainingProblems: [],
        reintroducedProblems: [],
        rejectionReasons: ['INCOMPLETE_VPQE_EVIDENCE'],
        geometricDeltas: {
          surfaceP95DeltaMm: null,
          surfaceP99DeltaMm: null,
          coverageDeltaPct: null,
          criticalOverhangDelta: null,
          unsupportedLengthDeltaMm: null,
          staircaseAreaDeltaMm2: null,
        },
        physicalRiskDeltas,
        costDeltas: { printTimeDeltaPct, materialDeltaPct, supportGramsDelta },
        postSliceExplanation: 'VPQE analysis incomplete; fail-closed for quality claims.',
      };
    }

    // Check §7 Critical Identity separation: identical nominal XYZ geometry + differing process commands!
    const parentIds = parent.measurementReport.identities;
    const candIds = input.candidateMeasurement.identities;
    const nominalSame =
      Boolean(parentIds && candIds) &&
      parentIds!.nominalDepositionGeometryHash === candIds!.nominalDepositionGeometryHash;
    const processDiffers =
      Boolean(parentIds && candIds) &&
      (parentIds!.thermalAndCoolingHash !== candIds!.thermalAndCoolingHash ||
        parentIds!.extrusionPressureRetractionHash !== candIds!.extrusionPressureRetractionHash ||
        parentIds!.fullExecutableToolpathHash !== candIds!.fullExecutableToolpathHash);
    const nominalGeometryUnchangedProcessDiffers = nominalSame && processDiffers;

    const surfaceP95DeltaMm =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bs && cs && bs.metrics.absoluteDeviationP95Mm != null && cs.metrics.absoluteDeviationP95Mm != null
          ? Math.round((cs.metrics.absoluteDeviationP95Mm - bs.metrics.absoluteDeviationP95Mm) * 10000) / 10000
          : null;
    const surfaceP99DeltaMm =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bs && cs && bs.metrics.absoluteDeviationP99Mm != null && cs.metrics.absoluteDeviationP99Mm != null
          ? Math.round((cs.metrics.absoluteDeviationP99Mm - bs.metrics.absoluteDeviationP99Mm) * 10000) / 10000
          : null;
    const coverageDeltaPct =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bs && cs
          ? Math.round((cs.metrics.coveragePercent - bs.metrics.coveragePercent) * 1000) / 1000
          : null;
    const criticalOverhangDelta =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bp && cp
          ? cp.metrics.criticalOverhangCount - bp.metrics.criticalOverhangCount
          : null;
    const unsupportedLengthDeltaMm =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bp && cp
          ? Math.round((cp.metrics.unsupportedExtrusionLengthMm - bp.metrics.unsupportedExtrusionLengthMm) * 100) / 100
          : null;
    const staircaseAreaDeltaMm2 =
      nominalGeometryUnchangedProcessDiffers
        ? 0
        : bs && cs
          ? Math.round((cs.staircaseAnalysis.staircaseAffectedAreaMm2 - bs.staircaseAnalysis.staircaseAffectedAreaMm2) * 100) / 100
          : null;

    // Non-compensatory regression guards
    const rejectionReasons: string[] = [];
    if (!nominalGeometryUnchangedProcessDiffers && bp && cp) {
      const extAreaTol = Math.max(1.5, (bp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) * 0.08);
      if (
        cp.metrics.criticalOverhangCount > bp.metrics.criticalOverhangCount ||
        (cp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) > (bp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) + extAreaTol
      ) {
        rejectionReasons.push('INTRODUCED_CRITICAL_EXTERIOR_OVERHANG');
      }
      if ((cp.metrics.unanchoredBridgeAreaMm2 ?? 0) > (bp.metrics.unanchoredBridgeAreaMm2 ?? 0) + Math.max(0.8, (bp.metrics.unanchoredBridgeAreaMm2 ?? 0) * 0.08)) {
        rejectionReasons.push('INTRODUCED_UNANCHORED_BRIDGE');
      }
      // Guard unsupported length regressions against parent unless a structural improvement compensated with zero critical increase
      const unsupNoise = Math.max(5.0, bp.metrics.unsupportedExtrusionLengthMm * 0.04);
      if (
        (candidate.searchFamily === 'cost_efficiency' || candidate.searchFamily === 'minimal_simplification') &&
        unsupportedLengthDeltaMm !== null &&
        unsupportedLengthDeltaMm > unsupNoise
      ) {
        rejectionReasons.push('LOST_UNSUPPORTED_LENGTH_PROTECTION');
      }
    }
    if (!nominalGeometryUnchangedProcessDiffers && bs && cs) {
      if (coverageDeltaPct !== null && coverageDeltaPct < -1.2) {
        rejectionReasons.push('SURFACE_COVERAGE_REGRESSION');
      }
      if (surfaceP99DeltaMm !== null && surfaceP99DeltaMm > 0.06) {
        rejectionReasons.push('LOCAL_P99_DEVIATION_REGRESSION');
      }
      if (cs.defectSummary.exposed_infill.areaMm2 > bs.defectSummary.exposed_infill.areaMm2 + 1.0) {
        rejectionReasons.push('INTRODUCED_EXPOSED_INFILL');
      }
    }

    // Check reintroduced baseline defects
    const remainingIds = new Set(input.diagnosedProblems.map((d) => d.problemId));
    const baseIds = new Set(baseline.diagnosedProblems.map((d) => d.problemId));
    const correctedProblems: V4ProblemCategory[] = [...baseIds].filter((id) => !remainingIds.has(id));
    if (
      baseline.supportReport &&
      cp &&
      baseline.supportReport.metrics.unsupportedExtrusionLengthMm > 10 &&
      cp.metrics.unsupportedExtrusionLengthMm < baseline.supportReport.metrics.unsupportedExtrusionLengthMm * 0.5 &&
      !correctedProblems.includes('overhang_and_anchoring')
    ) {
      correctedProblems.push('overhang_and_anchoring');
    }
    const reintroducedProblems: V4ProblemCategory[] = [];
    for (const prevFixed of parent.correctedProblems) {
      if (
        prevFixed === 'overhang_and_anchoring' &&
        bp &&
        cp &&
        (cp.metrics.criticalExteriorOverhangAreaMm2 > bp.metrics.criticalExteriorOverhangAreaMm2 + 0.1 ||
          cp.metrics.unsupportedExtrusionLengthMm > bp.metrics.unsupportedExtrusionLengthMm * 1.05 + 5)
      ) {
        reintroducedProblems.push(prevFixed);
      } else if (remainingIds.has(prevFixed)) {
        reintroducedProblems.push(prevFixed);
      }
    }
    if (reintroducedProblems.length > 0) {
      rejectionReasons.push('REINTRODUCED_PREVIOUSLY_CORRECTED_PROBLEM');
    }

    // Physical risk regression check
    const physicalRegression =
      physicalRiskDeltas.stringingOozeRiskDelta > 0.15 ||
      physicalRiskDeltas.overhangSagRiskDelta > 0.15 ||
      input.candidatePhysics.extrusionAndFlow.extrusionRestartDefectRisk.score > 0.75;
    if (physicalRegression) {
      rejectionReasons.push('PHYSICAL_RISK_REGRESSION');
    }

    // Targeted improvement check (geometry OR physical risk OR cost OR equivalence under simplification)
    let targetedProblemImproved = false;
    if (candidate.searchFamily === 'minimal_simplification') {
      const noGeoLoss =
        (surfaceP95DeltaMm === null || surfaceP95DeltaMm <= 0.004) &&
        (unsupportedLengthDeltaMm === null || unsupportedLengthDeltaMm <= 5.0) &&
        (criticalOverhangDelta === null || criticalOverhangDelta <= 0);
      const noRiskLoss = physicalRiskDeltas.overallRiskDelta <= 0.04;
      targetedProblemImproved = rejectionReasons.length === 0 && noGeoLoss && noRiskLoss;
    } else if (nominalGeometryUnchangedProcessDiffers) {
      targetedProblemImproved =
        physicalRiskDeltas.stringingOozeRiskDelta < -0.04 ||
        physicalRiskDeltas.overhangSagRiskDelta < -0.04 ||
        physicalRiskDeltas.heatAccumulationRiskDelta < -0.04 ||
        physicalRiskDeltas.overallRiskDelta < -0.04;
    } else {
      switch (candidate.targetedProblem) {
        case 'overhang_and_anchoring':
          targetedProblemImproved =
            (criticalOverhangDelta !== null && criticalOverhangDelta < 0) ||
            (unsupportedLengthDeltaMm !== null && unsupportedLengthDeltaMm < -1.0) ||
            physicalRiskDeltas.overhangSagRiskDelta < -0.06;
          break;
        case 'bridge_droop':
          targetedProblemImproved = physicalRiskDeltas.bridgeDroopRiskDelta < -0.05;
          break;
        case 'stringing_and_ooze':
          targetedProblemImproved = physicalRiskDeltas.stringingOozeRiskDelta < -0.05;
          break;
        case 'inner_wall_or_infill_exposure':
          targetedProblemImproved = Boolean(
            bs &&
              cs &&
              (cs.defectSummary.inner_wall_exposure.areaMm2 < bs.defectSummary.inner_wall_exposure.areaMm2 - 0.1 ||
                cs.defectSummary.exposed_infill.areaMm2 < bs.defectSummary.exposed_infill.areaMm2 - 0.1),
          );
          break;
        case 'thin_feature_or_coverage':
          targetedProblemImproved = coverageDeltaPct !== null && coverageDeltaPct > 0.3;
          break;
        case 'staircase_discretization':
          targetedProblemImproved =
            (staircaseAreaDeltaMm2 !== null && staircaseAreaDeltaMm2 < -0.2) ||
            (surfaceP95DeltaMm !== null && surfaceP95DeltaMm < -0.002);
          break;
        case 'cost_time_material':
        case 'support_interface_burden':
          targetedProblemImproved =
            (printTimeDeltaPct !== null && printTimeDeltaPct < -2.0) ||
            (materialDeltaPct !== null && materialDeltaPct < -2.0) ||
            (supportGramsDelta < -0.3);
          break;
        default:
          targetedProblemImproved = physicalRiskDeltas.overallRiskDelta < -0.05;
      }
    }

    if (rejectionReasons.length > 0) {
      const onlyPhys = rejectionReasons.every((r) => r === 'PHYSICAL_RISK_REGRESSION');
      return {
        optimizerVersion: V4_OPTIMIZER_VERSION,
        comparableGeometry: !nominalGeometryUnchangedProcessDiffers,
        accepted: false,
        canBecomeParent: false,
        outcomeClass: onlyPhys ? 'physical_risk_regression' : 'geometric_regression',
        nominalGeometryUnchangedProcessDiffers,
        targetedProblemImproved,
        correctedProblems,
        remainingProblems: input.diagnosedProblems.map((p) => p.problemId),
        reintroducedProblems,
        rejectionReasons,
        geometricDeltas: {
          surfaceP95DeltaMm,
          surfaceP99DeltaMm,
          coverageDeltaPct,
          criticalOverhangDelta,
          unsupportedLengthDeltaMm,
          staircaseAreaDeltaMm2,
        },
        physicalRiskDeltas,
        costDeltas: { printTimeDeltaPct, materialDeltaPct, supportGramsDelta },
        postSliceExplanation: `Rejected: ${rejectionReasons.join(', ')}`,
      };
    }

    if (!targetedProblemImproved) {
      return {
        optimizerVersion: V4_OPTIMIZER_VERSION,
        comparableGeometry: true,
        accepted: false,
        canBecomeParent: false,
        outcomeClass: 'no_measured_gain',
        nominalGeometryUnchangedProcessDiffers,
        targetedProblemImproved: false,
        correctedProblems,
        remainingProblems: input.diagnosedProblems.map((p) => p.problemId),
        reintroducedProblems: [],
        rejectionReasons: ['NO_MEASURED_OR_ANALYTICAL_IMPROVEMENT'],
        geometricDeltas: {
          surfaceP95DeltaMm,
          surfaceP99DeltaMm,
          coverageDeltaPct,
          criticalOverhangDelta,
          unsupportedLengthDeltaMm,
          staircaseAreaDeltaMm2,
        },
        physicalRiskDeltas,
        costDeltas: { printTimeDeltaPct, materialDeltaPct, supportGramsDelta },
        postSliceExplanation: 'No measurable improvement over parent.',
      };
    }

    const strictNoCost =
      (printTimeDeltaPct === null || printTimeDeltaPct <= 0) &&
      (materialDeltaPct === null || materialDeltaPct <= 0);
    const withinTol =
      !strictNoCost &&
      (printTimeDeltaPct === null || printTimeDeltaPct <= 1.0) &&
      (materialDeltaPct === null || materialDeltaPct <= 1.0);

    let outcomeClass: V4OutcomeClass;
    if (candidate.searchFamily === 'minimal_simplification') {
      outcomeClass = 'minimal_intervention_equivalent';
    } else if (nominalGeometryUnchangedProcessDiffers) {
      outcomeClass = 'process_risk_improved_geometry_unchanged';
    } else if (candidate.searchFamily === 'cost_efficiency') {
      outcomeClass = 'cost_saved_quality_preserved';
    } else if (strictNoCost) {
      outcomeClass = 'strict_pareto';
    } else if (withinTol) {
      outcomeClass = 'tolerance_accepted_tradeoff';
    } else {
      outcomeClass = 'quality_with_cost_tradeoff';
    }

    return {
      optimizerVersion: V4_OPTIMIZER_VERSION,
      comparableGeometry: true,
      accepted: true,
      canBecomeParent: true,
      outcomeClass,
      nominalGeometryUnchangedProcessDiffers,
      targetedProblemImproved: true,
      correctedProblems,
      remainingProblems: input.diagnosedProblems.map((p) => p.problemId),
      reintroducedProblems: [],
      rejectionReasons: [],
      geometricDeltas: {
        surfaceP95DeltaMm,
        surfaceP99DeltaMm,
        coverageDeltaPct,
        criticalOverhangDelta,
        unsupportedLengthDeltaMm,
        staircaseAreaDeltaMm2,
      },
      physicalRiskDeltas,
      costDeltas: { printTimeDeltaPct, materialDeltaPct, supportGramsDelta },
      postSliceExplanation: `Accepted (${outcomeClass}) via ${candidate.searchFamily}.`,
    };
  }
}
