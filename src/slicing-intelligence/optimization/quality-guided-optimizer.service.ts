import { Injectable } from '@nestjs/common';
import type { ConfigurationTargetBundle } from '../configuration/config-resolver';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { DepositionSupportReport } from '../quality/deposition-support-analyzer.service';
import type { FullSurfaceReport } from '../quality/full-surface-quality.service';
import type { CapabilityFamilyId } from './orca-capability-registry';

/**
 * Deterministic Quality-Guided Intelligence Optimizer (Phase 12 — Gate 4).
 *
 * Connects verified Gate 2 (FullSurfaceReport) & Gate 3 (DepositionSupportReport)
 * measurements directly to targeted, minimum-change corrective hypothesis generation,
 * intelligent Z Contouring inheritance, and non-compensatory local quality gating.
 *
 * Zero ML, zero Bayesian Optimization, zero blind conservatism:
 *  - Never rewards longer print time, lower layer height, more walls, or more support by assumption.
 *  - Requires measured improvement in the targeted region without introducing critical regressions.
 *  - Preserves positive, negative, and inconclusive evidence with full provenance.
 */

export type DiagnosedDefectType =
  | 'critical_unsupported_overhang'
  | 'unanchored_bridge'
  | 'inner_wall_exposure'
  | 'exposed_infill'
  | 'missing_surface_coverage'
  | 'staircase_artifact'
  | 'time_material_inefficiency';

export interface MeasuredDefectDiagnosis {
  defectType: DiagnosedDefectType;
  severity: 'critical' | 'moderate' | 'minor';
  spatialRegion: {
    zRangeMm: [number, number] | null;
    affectedAreaMm2: number;
    affectedCount: number;
  };
  evidenceSummary: string;
}

export interface CorrectiveHypothesis {
  hypothesisId: string;
  strategy: string;
  targetedDefect: DiagnosedDefectType;
  capabilityFamily: CapabilityFamilyId;
  spatialRegion: MeasuredDefectDiagnosis['spatialRegion'];
  reason: string;
  processOverrides: Record<string, string | number | boolean>;
  layerRangeOverride?: { minZMm: number; maxZMm: number; layerHeightMm: number } | null;
  expectedEffect: string;
  possibleNegativeEffects: string[];
  evidenceProvenance: string[];
}

export type DefectType = MeasuredDefectDiagnosis['defectType'];
export type OptimizationPhase =
  | 'baseline_recovery'
  | 'defect_resolution'
  | 'quality_preservation'
  | 'cost_recovery';

export interface ProgressiveParentState {
  experimentId: string;
  candidateId: string;
  strategy: string;
  roundIndex: number;
  resolvedConfigHash: string;
  resolvedConfig: ConfigurationTargetBundle;
  cumulativeProcessOverrides: Record<string, string | number | boolean>;
  surfaceReport: FullSurfaceReport | null;
  supportReport: DepositionSupportReport | null;
  measurementReport: ToolpathFeatureVector | null;
  timeAttribution: PrintTimeAttributionReport | null;
  timeSec: number;
  materialGrams: number;
  supportGrams: number;
  remainingDefects: MeasuredDefectDiagnosis[];
  correctedDefects: DefectType[];
  /** True when established via bounded deterministic baseline recovery after OEM baseline failed slicing. */
  isRecoveredReference?: boolean;
  /** Original failed OEM baseline experiment ID when this reference was recovered. */
  originalFailedBaselineExperimentId?: string | null;
  /** Failure classification that triggered baseline recovery. */
  recoveryFailureClassification?: string | null;
}

export interface ProgressiveHypothesis extends CorrectiveHypothesis {
  parentCandidateId: string;
  parentExperimentId: string;
  parentResolvedConfigHash: string;
  baselineExperimentId: string;
  optimizationPhase: OptimizationPhase;
  targetedRemainingDefects: DefectType[];
  previouslyCorrectedDefects: DefectType[];
  parameterDeltaFromParent: Record<string, string | number | boolean>;
  cumulativeOverridesFromBaseline: Record<string, string | number | boolean>;
  potentialInteractions: string[];
}

export interface ProgressiveCandidateEvaluation extends NonCompensatoryEvaluationResult {
  optimizationPhase: OptimizationPhase;
  parentCandidateId: string;
  parentExperimentId: string;
  parentResolvedConfigHash: string;
  baselineExperimentId: string;
  canBecomeParent: boolean;
  remainingDefects: DefectType[];
  correctedDefects: DefectType[];
  reintroducedDefects: DefectType[];
  vsParent: NonCompensatoryEvaluationResult;
  vsBaseline: NonCompensatoryEvaluationResult;
  supportGramsDeltaVsParent: number | null;
}

export interface NonCompensatoryEvaluationResult {
  comparable: boolean;
  accepted: boolean;
  outcome:
    | 'pareto_improvement'
    | 'targeted_defect_fixed_with_tradeoff'
    | 'rejected_local_regression'
    | 'rejected_no_measured_gain'
    | 'incomplete_evidence';
  paretoDominance?: 'strict_pareto' | 'tolerance_accepted_tradeoff' | 'quality_tradeoff' | 'none';
  targetedDefectImproved: boolean;
  newlyIntroducedDefects: string[];
  rejectionReasons: string[];
  deltas: {
    surfaceP95DeltaMm: number | null;
    surfaceP99DeltaMm: number | null;
    coverageDeltaPct: number | null;
    criticalOverhangDelta: number | null;
    unsupportedLengthDeltaMm: number | null;
    staircaseAreaDeltaMm2: number | null;
    printTimeDeltaPct: number | null;
    materialDeltaPct: number | null;
  };
  physicalValidation: 'UNKNOWN';
}

@Injectable()
export class QualityGuidedOptimizerService {
  /**
   * Diagnoses localized geometric deficiencies and bottlenecks strictly from measured reports.
   */
  diagnoseMeasuredDefects(input: {
    surfaceReport?: FullSurfaceReport | null;
    supportReport?: DepositionSupportReport | null;
    measurementReport?: ToolpathFeatureVector | null;
  }): MeasuredDefectDiagnosis[] {
    const diagnoses: MeasuredDefectDiagnosis[] = [];
    const surf = input.surfaceReport;
    const sup = input.supportReport;

    if (sup && sup.status === 'complete_for_scope') {
      if (sup.metrics.criticalOverhangCount > 0) {
        const critFindings = sup.findings.filter((f) => f.severity === 'critical');
        const zs = critFindings.map((f) => f.xyzMm[2]);
        diagnoses.push({
          defectType: 'critical_unsupported_overhang',
          severity: 'critical',
          spatialRegion: {
            zRangeMm: zs.length ? [Math.min(...zs), Math.max(...zs)] : null,
            affectedAreaMm2: sup.metrics.unsupportedFootprintAreaMm2,
            affectedCount: sup.metrics.criticalOverhangCount,
          },
          evidenceSummary: `${sup.metrics.criticalOverhangCount} critical unsupported overhang segment(s) (${sup.metrics.unsupportedExtrusionLengthMm.toFixed(1)}mm unsupported, overlap=${(sup.metrics.meanPreviousLayerOverlapRatio * 100).toFixed(1)}%).`,
        });
      }
      if (sup.metrics.unanchoredBridgeCount > 0) {
        diagnoses.push({
          defectType: 'unanchored_bridge',
          severity: 'critical',
          spatialRegion: {
            zRangeMm: null,
            affectedAreaMm2: sup.metrics.unsupportedFootprintAreaMm2,
            affectedCount: sup.metrics.unanchoredBridgeCount,
          },
          evidenceSummary: `${sup.metrics.unanchoredBridgeCount} unanchored bridge segment(s) (maxSpan=${sup.metrics.maxBridgeSpanMm.toFixed(1)}mm).`,
        });
      }
    }

    if (surf && surf.status === 'complete_for_scope') {
      const ds = surf.defectSummary;
      if (ds.exposed_infill.count > 0) {
        diagnoses.push({
          defectType: 'exposed_infill',
          severity: ds.exposed_infill.areaMm2 >= 1.0 ? 'critical' : 'moderate',
          spatialRegion: {
            zRangeMm: null,
            affectedAreaMm2: ds.exposed_infill.areaMm2,
            affectedCount: ds.exposed_infill.count,
          },
          evidenceSummary: `Exposed internal/sparse infill detected across ${ds.exposed_infill.count} sample(s) (${ds.exposed_infill.areaMm2.toFixed(2)}mm²).`,
        });
      }
      if (ds.inner_wall_exposure.count > 0) {
        diagnoses.push({
          defectType: 'inner_wall_exposure',
          severity: ds.inner_wall_exposure.areaMm2 >= 1.0 ? 'critical' : 'moderate',
          spatialRegion: {
            zRangeMm: null,
            affectedAreaMm2: ds.inner_wall_exposure.areaMm2,
            affectedCount: ds.inner_wall_exposure.count,
          },
          evidenceSummary: `Unexpected recessed inner-wall exposure on exterior surface (${ds.inner_wall_exposure.count} sample(s), ${ds.inner_wall_exposure.areaMm2.toFixed(2)}mm²).`,
        });
      }
      if (surf.metrics.coveragePercent < 98.0 && ds.missing_surface_coverage.count > 0) {
        diagnoses.push({
          defectType: 'missing_surface_coverage',
          severity: surf.metrics.coveragePercent < 92.0 ? 'critical' : 'moderate',
          spatialRegion: {
            zRangeMm: null,
            affectedAreaMm2: ds.missing_surface_coverage.areaMm2,
            affectedCount: ds.missing_surface_coverage.count,
          },
          evidenceSummary: `Surface coverage ${(surf.metrics.coveragePercent).toFixed(2)}% with ${ds.missing_surface_coverage.count} unmatched sample(s) (${ds.missing_surface_coverage.areaMm2.toFixed(2)}mm²).`,
        });
      }
      if (ds.staircase_artifact.count > 0 && surf.staircaseAnalysis.staircaseAffectedAreaMm2 > 0.5) {
        diagnoses.push({
          defectType: 'staircase_artifact',
          severity:
            (surf.staircaseAnalysis.staircaseDeviationP95Mm ?? 0) > surf.settings.toleranceMm * 1.4
              ? 'moderate'
              : 'minor',
          spatialRegion: {
            zRangeMm: surf.staircaseAnalysis.affectedZRangeMm,
            affectedAreaMm2: surf.staircaseAnalysis.staircaseAffectedAreaMm2,
            affectedCount: ds.staircase_artifact.count,
          },
          evidenceSummary: `Inclined-surface staircase deviation P95=${surf.staircaseAnalysis.staircaseDeviationP95Mm?.toFixed(4) ?? 'n/a'}mm across ${surf.staircaseAnalysis.staircaseAffectedAreaMm2.toFixed(2)}mm² (hint=${surf.staircaseAnalysis.recommendedTechniqueHint}).`,
        });
      }
    }

    // Only consider efficiency optimization if no critical geometric defects exist
    if (
      diagnoses.every((d) => d.severity !== 'critical') &&
      input.measurementReport &&
      (input.measurementReport.metadata.estimatedSec ?? 0) > 1800
    ) {
      diagnoses.push({
        defectType: 'time_material_inefficiency',
        severity: 'minor',
        spatialRegion: { zRangeMm: null, affectedAreaMm2: 0, affectedCount: 0 },
        evidenceSummary: `Baseline has no critical geometric defects and estimated time ${Math.round(input.measurementReport.metadata.estimatedSec ?? 0)}s; evaluate minimum-change efficiency candidate.`,
      });
    }

    const rank = { critical: 0, moderate: 1, minor: 2 };
    diagnoses.sort((a, b) => rank[a.severity] - rank[b.severity]);
    return diagnoses;
  }

  /**
   * Generates minimum-change, targeted corrective hypotheses using verified OrcaSlicer 2.5.3 capabilities.
   * Includes controlled Z Contouring inheritance comparison (never enables ZAA unconditionally).
   */
  generateTargetedHypotheses(input: {
    diagnoses: MeasuredDefectDiagnosis[];
    baselineConfig: ConfigurationTargetBundle;
    surfaceReport?: FullSurfaceReport | null;
    maxHypotheses?: number;
  }): CorrectiveHypothesis[] {
    const proc = input.baselineConfig.process ?? {};
    const hypotheses: CorrectiveHypothesis[] = [];
    const limit = Math.max(1, Math.min(8, input.maxHypotheses ?? 6));

    const supportEnabled =
      proc.enable_support === true || proc.enable_support === 1 || String(proc.enable_support) === 'true';
    const curWallLoops = Number(proc.wall_loops ?? 2);
    const curLayerHeight = Number(proc.layer_height ?? 0.2);

    for (const d of input.diagnoses) {
      if (hypotheses.length >= limit) break;

      if (d.defectType === 'critical_unsupported_overhang' || d.defectType === 'unanchored_bridge') {
        if (!supportEnabled) {
          hypotheses.push({
            hypothesisId: `hyp_support_tree_${d.defectType}`,
            strategy: 'targeted_tree_support_recovery',
            targetedDefect: d.defectType,
            capabilityFamily: 'support_interface',
            spatialRegion: d.spatialRegion,
            reason: `Enable tree support + inner-before-outer wall sequence to anchor ${d.spatialRegion.affectedCount} unsupported overhang/bridge segment(s).`,
            processOverrides: {
              enable_support: true,
              support_type: 'tree(auto)',
              support_interface_top_layers: 2,
              wall_sequence: 'inner wall/outer wall',
            },
            expectedEffect:
              'Eliminate or sharply reduce unsupported overhang length and floating chin/ledge extrusions.',
            possibleNegativeEffects: [
              'Increased print time and support material',
              'Potential support interface scarring',
            ],
            evidenceProvenance: [d.evidenceSummary],
          });
        } else {
          hypotheses.push({
            hypothesisId: `hyp_support_interface_refine`,
            strategy: 'targeted_support_interface_tighten',
            targetedDefect: d.defectType,
            capabilityFamily: 'support_interface',
            spatialRegion: d.spatialRegion,
            reason:
              'Support already active but unsupported segments remain; tighten interface spacing and enforce inner-before-outer walls.',
            processOverrides: {
              support_interface_top_layers: 3,
              support_interface_spacing: 0.35,
              wall_sequence: 'inner wall/outer wall',
            },
            expectedEffect:
              'Increase support interface coverage beneath overhangs without changing global layer height.',
            possibleNegativeEffects: ['Slightly harder support removal'],
            evidenceProvenance: [d.evidenceSummary],
          });
        }
      } else if (d.defectType === 'inner_wall_exposure') {
        hypotheses.push({
          hypothesisId: 'hyp_arachne_wall_continuity',
          strategy: 'targeted_arachne_outer_wall_continuity',
          targetedDefect: 'inner_wall_exposure',
          capabilityFamily: 'arachne',
          spatialRegion: d.spatialRegion,
          reason:
            'Switch wall_generator to Arachne and reinforce wall loops/sequence to restore continuous exterior outer walls across convex/concave transitions.',
          processOverrides: {
            wall_generator: 'arachne',
            wall_loops: Math.min(4, Math.max(2, curWallLoops + 1)),
            wall_sequence: 'inner wall/outer wall',
            precise_outer_wall: true,
          },
          expectedEffect: 'Eliminate recessed inner-wall exposure on curved/sloped exterior surfaces.',
          possibleNegativeEffects: ['Slight increase in wall extrusion time and material'],
          evidenceProvenance: [d.evidenceSummary],
        });
      } else if (d.defectType === 'exposed_infill' || d.defectType === 'missing_surface_coverage') {
        hypotheses.push({
          hypothesisId: `hyp_arachne_fine_feature_${d.defectType}`,
          strategy: 'targeted_arachne_thin_feature_coverage',
          targetedDefect: d.defectType,
          capabilityFamily: 'arachne',
          spatialRegion: d.spatialRegion,
          reason:
            'Enable Arachne variable bead width with smaller min_feature_size to close thin-wall gaps and prevent infill exposure without blindly adding support.',
          processOverrides: {
            wall_generator: 'arachne',
            min_feature_size: 15,
            min_bead_width: 75,
          },
          expectedEffect: 'Increase surface coverage and close missing perimeter segments on thin features.',
          possibleNegativeEffects: ['Slightly more variable extrusion flow transitions'],
          evidenceProvenance: [d.evidenceSummary],
        });
      } else if (d.defectType === 'staircase_artifact') {
        const hint =
          input.surfaceReport?.staircaseAnalysis.recommendedTechniqueHint ?? 'z_contouring_candidate';
        // Controlled comparison: Z Contouring vs Local Fine Z vs Adaptive Layer Height
        hypotheses.push({
          hypothesisId: 'hyp_zaa_contouring_trial',
          strategy: 'controlled_z_contouring_trial',
          targetedDefect: 'staircase_artifact',
          capabilityFamily: 'z_contouring',
          spatialRegion: d.spatialRegion,
          reason:
            'Test upstream OrcaSlicer 2.5.3 Z Contouring (zaa_enabled=true) against planar baseline on measured staircase regions (research/evidence-gated).',
          processOverrides: {
            zaa_enabled: true,
            zaa_min_z: 0.1,
            zaa_minimize_perimeter_height: 25,
          },
          expectedEffect:
            'Reduce inclined-surface staircase P95 deviation without globally halving layer height.',
          possibleNegativeEffects: [
            'May regress concave/wave regions or steep transitions',
            'Hardware nozzle/printhead clearance remains UNKNOWN',
          ],
          evidenceProvenance: [d.evidenceSummary, `hint=${hint}`],
        });
        if (d.spatialRegion.zRangeMm && hypotheses.length < limit) {
          const [z0, z1] = d.spatialRegion.zRangeMm;
          const fineH = Math.max(0.08, Math.round(curLayerHeight * 0.5 * 100) / 100);
          hypotheses.push({
            hypothesisId: 'hyp_local_fine_z_trial',
            strategy: 'controlled_local_fine_z_trial',
            targetedDefect: 'staircase_artifact',
            capabilityFamily: 'local_fine_z',
            spatialRegion: d.spatialRegion,
            reason: `Apply Local Fine Z (${fineH}mm) strictly to staircase band Z=[${z0.toFixed(1)}, ${z1.toFixed(1)}]mm instead of whole-model fine layers.`,
            processOverrides: {},
            layerRangeOverride: { minZMm: z0, maxZMm: z1, layerHeightMm: fineH },
            expectedEffect: 'Reduce staircase deviation locally while avoiding global print-time penalty.',
            possibleNegativeEffects: ['Moderate local print time increase inside the Z band'],
            evidenceProvenance: [d.evidenceSummary],
          });
        }
      } else if (d.defectType === 'time_material_inefficiency') {
        hypotheses.push({
          hypothesisId: 'hyp_efficiency_infill_speed',
          strategy: 'targeted_efficiency_no_quality_loss',
          targetedDefect: 'time_material_inefficiency',
          capabilityFamily: 'feature_speed',
          spatialRegion: d.spatialRegion,
          reason:
            'Baseline shows no critical geometric defects; test modest internal speed optimization while holding outer-wall and safety parameters constant.',
          processOverrides: {
            sparse_infill_speed: Math.min(270, Math.round(Number(proc.sparse_infill_speed ?? 200) * 1.15)),
            inner_wall_speed: Math.min(220, Math.round(Number(proc.inner_wall_speed ?? 160) * 1.1)),
          },
          expectedEffect: 'Reduce print time without degrading measured exterior surface quality.',
          possibleNegativeEffects: ['Must verify no new surface deviation or volumetric limit violation'],
          evidenceProvenance: [d.evidenceSummary],
        });
      }
    }

    return hypotheses.slice(0, limit);
  }

  /**
   * Non-compensatory candidate evaluation against matched baseline.
   * A better average score NEVER hides a severe localized regression or safety violation.
   */
  evaluateCandidateNonCompensatory(input: {
    targetedDefect: DiagnosedDefectType;
    baselineSafetyPassed: boolean;
    candidateSafetyPassed: boolean;
    baselineSurface?: FullSurfaceReport | null;
    candidateSurface?: FullSurfaceReport | null;
    baselineSupport?: DepositionSupportReport | null;
    candidateSupport?: DepositionSupportReport | null;
    baselineTimeSec: number | null;
    candidateTimeSec: number | null;
    baselineMaterialGrams: number | null;
    candidateMaterialGrams: number | null;
  }): NonCompensatoryEvaluationResult {
    const rejectionReasons: string[] = [];
    const newlyIntroducedDefects: string[] = [];

    if (!input.candidateSafetyPassed) {
      rejectionReasons.push('SAFETY_GATE_FAILED');
    }
    const bs = input.baselineSurface;
    const cs = input.candidateSurface;
    const bp = input.baselineSupport;
    const cp = input.candidateSupport;

    const surfaceIncompleteOrMismatched =
      Boolean(bs) !== Boolean(cs) ||
      (bs != null && bs.status !== 'complete_for_scope') ||
      (cs != null && cs.status !== 'complete_for_scope') ||
      (bs != null && cs != null && bs.analyzerVersion !== cs.analyzerVersion);
    const supportIncompleteOrMismatched =
      Boolean(bp) !== Boolean(cp) ||
      (bp != null && bp.status !== 'complete_for_scope') ||
      (cp != null && cp.status !== 'complete_for_scope') ||
      (bp != null && cp != null && bp.analyzerVersion !== cp.analyzerVersion);

    if (surfaceIncompleteOrMismatched || supportIncompleteOrMismatched) {
      return {
        comparable: false,
        accepted: false,
        outcome: 'incomplete_evidence',
        paretoDominance: 'none',
        targetedDefectImproved: false,
        newlyIntroducedDefects: [],
        rejectionReasons: ['INCOMPLETE_ANALYSIS_REPORT'],
        deltas: {
          surfaceP95DeltaMm: null,
          surfaceP99DeltaMm: null,
          coverageDeltaPct: null,
          criticalOverhangDelta: null,
          unsupportedLengthDeltaMm: null,
          staircaseAreaDeltaMm2: null,
          printTimeDeltaPct: null,
          materialDeltaPct: null,
        },
        physicalValidation: 'UNKNOWN',
      };
    }

    // Sample-domain pinning: NEVER compare mismatched sampling grids or mesh domains!
    if (bs && cs && bs.identity.sampleDomainSha256 !== cs.identity.sampleDomainSha256) {
      return {
        comparable: false,
        accepted: false,
        outcome: 'incomplete_evidence',
        targetedDefectImproved: false,
        newlyIntroducedDefects: [],
        rejectionReasons: ['SAMPLE_DOMAIN_MISMATCH'],
        deltas: {
          surfaceP95DeltaMm: null,
          surfaceP99DeltaMm: null,
          coverageDeltaPct: null,
          criticalOverhangDelta: null,
          unsupportedLengthDeltaMm: null,
          staircaseAreaDeltaMm2: null,
          printTimeDeltaPct: null,
          materialDeltaPct: null,
        },
        physicalValidation: 'UNKNOWN',
      };
    }

    const surfaceP95DeltaMm =
      bs?.metrics.absoluteDeviationP95Mm != null && cs?.metrics.absoluteDeviationP95Mm != null
        ? Math.round((cs.metrics.absoluteDeviationP95Mm - bs.metrics.absoluteDeviationP95Mm) * 10000) / 10000
        : null;
    const surfaceP99DeltaMm =
      bs?.metrics.absoluteDeviationP99Mm != null && cs?.metrics.absoluteDeviationP99Mm != null
        ? Math.round((cs.metrics.absoluteDeviationP99Mm - bs.metrics.absoluteDeviationP99Mm) * 10000) / 10000
        : null;
    const coverageDeltaPct =
      bs && cs ? Math.round((cs.metrics.coveragePercent - bs.metrics.coveragePercent) * 1000) / 1000 : null;
    const criticalOverhangDelta =
      bp && cp ? cp.metrics.criticalOverhangCount - bp.metrics.criticalOverhangCount : null;
    const unsupportedLengthDeltaMm =
      bp && cp
        ? Math.round(
            (cp.metrics.unsupportedExtrusionLengthMm - bp.metrics.unsupportedExtrusionLengthMm) * 100,
          ) / 100
        : null;
    const staircaseAreaDeltaMm2 =
      bs && cs
        ? Math.round(
            (cs.staircaseAnalysis.staircaseAffectedAreaMm2 - bs.staircaseAnalysis.staircaseAffectedAreaMm2) *
              100,
          ) / 100
        : null;
    const printTimeDeltaPct =
      input.baselineTimeSec && input.candidateTimeSec && input.baselineTimeSec > 0
        ? Math.round(((input.candidateTimeSec - input.baselineTimeSec) / input.baselineTimeSec) * 10000) / 100
        : null;
    const materialDeltaPct =
      input.baselineMaterialGrams && input.candidateMaterialGrams && input.baselineMaterialGrams > 0
        ? Math.round(
            ((input.candidateMaterialGrams - input.baselineMaterialGrams) / input.baselineMaterialGrams) *
              10000,
          ) / 100
        : null;

    // Non-compensatory local regression guards (area/length-driven, segmentation-invariant!)
    const extCritAreaDelta =
      bp && cp
        ? (cp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) -
          (bp.metrics.criticalExteriorOverhangAreaMm2 ?? 0)
        : null;
    const unanchoredBridgeAreaDelta =
      bp && cp ? (cp.metrics.unanchoredBridgeAreaMm2 ?? 0) - (bp.metrics.unanchoredBridgeAreaMm2 ?? 0) : null;
    if (
      (extCritAreaDelta !== null && extCritAreaDelta > 0.25) ||
      (unanchoredBridgeAreaDelta !== null && unanchoredBridgeAreaDelta > 0.25)
    ) {
      newlyIntroducedDefects.push(
        `NEW_EXTERIOR_CRITICAL_OVERHANG(+${(extCritAreaDelta ?? 0).toFixed(2)}mm2, unanchoredBridge=+${(unanchoredBridgeAreaDelta ?? 0).toFixed(2)}mm2)`,
      );
      rejectionReasons.push('INTRODUCED_CRITICAL_UNSUPPORTED_OVERHANG');
    }
    if (coverageDeltaPct !== null && coverageDeltaPct < -1.0) {
      newlyIntroducedDefects.push(`COVERAGE_DROP(${coverageDeltaPct.toFixed(2)}%)`);
      rejectionReasons.push('SURFACE_COVERAGE_REGRESSION');
    }
    if (surfaceP99DeltaMm !== null && surfaceP99DeltaMm > 0.025) {
      newlyIntroducedDefects.push(`LOCAL_P99_REGRESSION(+${surfaceP99DeltaMm.toFixed(4)}mm)`);
      rejectionReasons.push('NON_COMPENSATORY_LOCAL_P99_REGRESSION');
    }
    if (bs && cs && cs.defectSummary.exposed_infill.areaMm2 > bs.defectSummary.exposed_infill.areaMm2 + 0.5) {
      newlyIntroducedDefects.push('NEW_EXPOSED_INFILL');
      rejectionReasons.push('INTRODUCED_EXPOSED_INFILL');
    }

    // Check if the targeted defect actually improved!
    let targetedDefectImproved = false;
    switch (input.targetedDefect) {
      case 'critical_unsupported_overhang':
      case 'unanchored_bridge':
        targetedDefectImproved =
          (criticalOverhangDelta !== null && criticalOverhangDelta < 0) ||
          (unsupportedLengthDeltaMm !== null && unsupportedLengthDeltaMm < -0.5);
        break;
      case 'inner_wall_exposure':
        targetedDefectImproved = Boolean(
          bs &&
            cs &&
            cs.defectSummary.inner_wall_exposure.areaMm2 < bs.defectSummary.inner_wall_exposure.areaMm2 - 0.1,
        );
        break;
      case 'exposed_infill':
        targetedDefectImproved = Boolean(
          bs && cs && cs.defectSummary.exposed_infill.areaMm2 < bs.defectSummary.exposed_infill.areaMm2 - 0.1,
        );
        break;
      case 'missing_surface_coverage':
        targetedDefectImproved = coverageDeltaPct !== null && coverageDeltaPct > 0.5;
        break;
      case 'staircase_artifact':
        targetedDefectImproved =
          (surfaceP95DeltaMm !== null && surfaceP95DeltaMm < -0.003) ||
          (staircaseAreaDeltaMm2 !== null && staircaseAreaDeltaMm2 < -0.2);
        break;
      case 'time_material_inefficiency':
        targetedDefectImproved =
          (printTimeDeltaPct !== null && printTimeDeltaPct < -2.0) ||
          (materialDeltaPct !== null && materialDeltaPct < -2.0);
        break;
    }

    if (rejectionReasons.length > 0) {
      return {
        comparable: true,
        accepted: false,
        outcome: 'rejected_local_regression',
        targetedDefectImproved,
        newlyIntroducedDefects,
        rejectionReasons,
        deltas: {
          surfaceP95DeltaMm,
          surfaceP99DeltaMm,
          coverageDeltaPct,
          criticalOverhangDelta,
          unsupportedLengthDeltaMm,
          staircaseAreaDeltaMm2,
          printTimeDeltaPct,
          materialDeltaPct,
        },
        physicalValidation: 'UNKNOWN',
      };
    }

    if (!targetedDefectImproved) {
      return {
        comparable: true,
        accepted: false,
        outcome: 'rejected_no_measured_gain',
        targetedDefectImproved: false,
        newlyIntroducedDefects: [],
        rejectionReasons: ['TARGETED_DEFECT_NOT_IMPROVED'],
        deltas: {
          surfaceP95DeltaMm,
          surfaceP99DeltaMm,
          coverageDeltaPct,
          criticalOverhangDelta,
          unsupportedLengthDeltaMm,
          staircaseAreaDeltaMm2,
          printTimeDeltaPct,
          materialDeltaPct,
        },
        physicalValidation: 'UNKNOWN',
      };
    }

    const strictParetoNoCostIncrease =
      (printTimeDeltaPct === null || printTimeDeltaPct <= 0) &&
      (materialDeltaPct === null || materialDeltaPct <= 0);
    const withinCostTolerance =
      !strictParetoNoCostIncrease &&
      (printTimeDeltaPct === null || printTimeDeltaPct <= 1.0) &&
      (materialDeltaPct === null || materialDeltaPct <= 1.0);
    return {
      comparable: true,
      accepted: true,
      outcome: strictParetoNoCostIncrease ? 'pareto_improvement' : 'targeted_defect_fixed_with_tradeoff',
      paretoDominance: strictParetoNoCostIncrease
        ? 'strict_pareto'
        : withinCostTolerance
          ? 'tolerance_accepted_tradeoff'
          : 'quality_tradeoff',
      targetedDefectImproved: true,
      newlyIntroducedDefects: [],
      rejectionReasons: [],
      deltas: {
        surfaceP95DeltaMm,
        surfaceP99DeltaMm,
        coverageDeltaPct,
        criticalOverhangDelta,
        unsupportedLengthDeltaMm,
        staircaseAreaDeltaMm2,
        printTimeDeltaPct,
        materialDeltaPct,
      },
      physicalValidation: 'UNKNOWN',
    };
  }

  /**
   * Phase 12.1: Progressive, Parent-Aware Multi-Branch Hypothesis Generator.
   *
   * Generates deterministic candidates across three complementary strategies:
   *  A. Defect Resolution on accepted parents (accumulating fixes across rounds, e.g., Tree Support + Arachne!)
   *  B. Cost Recovery on accepted tradeoff parents (using actual Time Attribution & support waste evidence
   *     while preserving outer-wall & support-interface quality!)
   *  C. Controlled Single-Factor Ablation from the original baseline (preserving negative/interaction evidence).
   */
  generateProgressiveHypotheses(input: {
    baseline: ProgressiveParentState;
    acceptedParents: ProgressiveParentState[];
    maxHypotheses?: number;
  }): ProgressiveHypothesis[] {
    const limit = Math.max(1, Math.min(16, input.maxHypotheses ?? 12));
    const out: ProgressiveHypothesis[] = [];
    const seenKeys = new Set<string>();

    const pushUnique = (h: ProgressiveHypothesis) => {
      if (out.length >= limit) return;
      const sig = JSON.stringify(
        Object.keys(h.cumulativeOverridesFromBaseline)
          .sort()
          .map((k) => [k, h.cumulativeOverridesFromBaseline[k]]),
      );
      if (seenKeys.has(sig)) return;
      seenKeys.add(sig);
      out.push(h);
    };

    // 1. Progressive Defect Resolution & Quality Preservation on Accepted Parents (non-baseline parents first!)
    const nonBaseParents = input.acceptedParents.filter((p) => p.candidateId !== input.baseline.candidateId);

    for (const parent of nonBaseParents) {
      // 1A. Resolve remaining geometric defects ON TOP OF this accepted parent (inheriting parent's fixes!)
      if (parent.remainingDefects.length > 0) {
        const subHyps = this.generateTargetedHypotheses({
          diagnoses: parent.remainingDefects,
          baselineConfig: parent.resolvedConfig,
          surfaceReport: parent.surfaceReport,
          maxHypotheses: 4,
        });
        for (const sh of subHyps) {
          if (sh.targetedDefect === 'time_material_inefficiency') continue;
          const cumulative = {
            ...parent.cumulativeProcessOverrides,
            ...sh.processOverrides,
          };
          const interactions: string[] = [];
          if (cumulative.enable_support && cumulative.wall_generator === 'arachne') {
            interactions.push('tree_support+arachne: verify exterior overhang & wall continuity together');
          }
          if (cumulative.enable_support && cumulative.zaa_enabled) {
            interactions.push('support+z_contouring: verify support interface clearance on non-planar Z');
          }
          pushUnique({
            ...sh,
            hypothesisId: `prog_${parent.strategy.replace(/^v3_/, '').slice(0, 18)}__${sh.hypothesisId}`,
            strategy: `progressive_${sh.strategy}`,
            parentCandidateId: parent.candidateId,
            parentExperimentId: parent.experimentId,
            parentResolvedConfigHash: parent.resolvedConfigHash,
            baselineExperimentId: input.baseline.experimentId,
            optimizationPhase: 'defect_resolution',
            targetedRemainingDefects: [sh.targetedDefect],
            previouslyCorrectedDefects: [...parent.correctedDefects],
            parameterDeltaFromParent: { ...sh.processOverrides },
            cumulativeOverridesFromBaseline: cumulative,
            processOverrides: cumulative,
            potentialInteractions: interactions,
          });
        }
      }

      // 1B. Time-Attribution-Driven Cost Recovery on Accepted Tradeoff Parents!
      const timePenaltyPct =
        input.baseline.timeSec > 0
          ? ((parent.timeSec - input.baseline.timeSec) / input.baseline.timeSec) * 100
          : 0;
      const matPenaltyPct =
        input.baseline.materialGrams > 0
          ? ((parent.materialGrams - input.baseline.materialGrams) / input.baseline.materialGrams) * 100
          : 0;
      const hasSupportCost =
        parent.supportGrams > 0.3 || Boolean(parent.cumulativeProcessOverrides.enable_support);

      if (hasSupportCost && (timePenaltyPct > 8 || matPenaltyPct > 5)) {
        const supportDelta: Record<string, string | number | boolean> = {
          tree_support_branch_density: 15,
          support_base_pattern_spacing: 3.0,
          support_speed: 180,
          support_interface_top_layers: 2,
        };
        const cumulative = { ...parent.cumulativeProcessOverrides, ...supportDelta };
        pushUnique({
          hypothesisId: `cost_rec_support_trim_${parent.candidateId.slice(-6)}`,
          strategy: 'cost_recovery_support_trim',
          targetedDefect: 'time_material_inefficiency',
          capabilityFamily: 'support_interface',
          spatialRegion: { zRangeMm: null, affectedAreaMm2: 0, affectedCount: 0 },
          reason: `Cost recovery on accepted parent (${parent.strategy}, +${timePenaltyPct.toFixed(1)}% time, ${parent.supportGrams.toFixed(1)}g support): trim tree trunk density & speed up support extrusion while preserving 2-layer support interface and outer walls.`,
          processOverrides: cumulative,
          expectedEffect: 'Reduce support print time and support waste while preserving overhang correction.',
          possibleNegativeEffects: [
            'Thinner tree branches may slightly reduce overhang coverage if over-trimmed',
          ],
          evidenceProvenance: [
            `parent:${parent.experimentId}`,
            `support_grams:${parent.supportGrams.toFixed(2)}`,
          ],
          parentCandidateId: parent.candidateId,
          parentExperimentId: parent.experimentId,
          parentResolvedConfigHash: parent.resolvedConfigHash,
          baselineExperimentId: input.baseline.experimentId,
          optimizationPhase: 'cost_recovery',
          targetedRemainingDefects: ['time_material_inefficiency'],
          previouslyCorrectedDefects: [...parent.correctedDefects],
          parameterDeltaFromParent: supportDelta,
          cumulativeOverridesFromBaseline: cumulative,
          potentialInteractions: [
            'support_trim+overhang_preservation: guarded by non-compensatory overhang check',
          ],
        });
      }

      if (timePenaltyPct > 8 || matPenaltyPct > 5) {
        const curInfill = String(parent.resolvedConfig.process?.sparse_infill_density ?? '15%');
        const infillPct = Number.parseFloat(curInfill) || 15;
        const internalDelta: Record<string, string | number | boolean> = {
          sparse_infill_density: `${Math.max(10, Math.min(infillPct, 10))}%`,
          sparse_infill_speed: 250,
          internal_solid_infill_speed: 220,
          travel_speed: 450,
        };
        const cumulative = { ...parent.cumulativeProcessOverrides, ...internalDelta };
        pushUnique({
          hypothesisId: `cost_rec_internal_speed_${parent.candidateId.slice(-6)}`,
          strategy: 'cost_recovery_internal_speed_infill',
          targetedDefect: 'time_material_inefficiency',
          capabilityFamily: 'feature_speed',
          spatialRegion: { zRangeMm: null, affectedAreaMm2: 0, affectedCount: 0 },
          reason: `Cost recovery on accepted parent (${parent.strategy}): optimize internal infill density/speed & travel speed while keeping outer wall speed, wall loops, and support interface unchanged.`,
          processOverrides: cumulative,
          expectedEffect:
            'Recover print time and material without regressing exterior surface or overhang quality.',
          possibleNegativeEffects: ['Slightly less internal sparse support under large flat top roofs'],
          evidenceProvenance: [
            `parent:${parent.experimentId}`,
            `time_penalty_pct:${timePenaltyPct.toFixed(1)}`,
          ],
          parentCandidateId: parent.candidateId,
          parentExperimentId: parent.experimentId,
          parentResolvedConfigHash: parent.resolvedConfigHash,
          baselineExperimentId: input.baseline.experimentId,
          optimizationPhase: 'cost_recovery',
          targetedRemainingDefects: ['time_material_inefficiency'],
          previouslyCorrectedDefects: [...parent.correctedDefects],
          parameterDeltaFromParent: internalDelta,
          cumulativeOverridesFromBaseline: cumulative,
          potentialInteractions: ['internal_speed+surface_quality: outer wall speeds strictly preserved'],
        });
      }
    }

    // 2. Baseline Defect Resolution & Controlled Single-Factor Ablation (from original baseline)
    const baseHyps = this.generateTargetedHypotheses({
      diagnoses: input.baseline.remainingDefects,
      baselineConfig: input.baseline.resolvedConfig,
      surfaceReport: input.baseline.surfaceReport,
      maxHypotheses: 6,
    });
    for (const bh of baseHyps) {
      pushUnique({
        ...bh,
        parentCandidateId: input.baseline.candidateId,
        parentExperimentId: input.baseline.experimentId,
        parentResolvedConfigHash: input.baseline.resolvedConfigHash,
        baselineExperimentId: input.baseline.experimentId,
        optimizationPhase:
          bh.targetedDefect === 'time_material_inefficiency' ? 'cost_recovery' : 'defect_resolution',
        targetedRemainingDefects: [bh.targetedDefect],
        previouslyCorrectedDefects: [],
        parameterDeltaFromParent: { ...bh.processOverrides },
        cumulativeOverridesFromBaseline: { ...bh.processOverrides },
        potentialInteractions: ['single_factor_from_baseline'],
      });
    }

    return out;
  }

  /**
   * Phase 12.1: Evaluates a progressive candidate against BOTH its parent AND original baseline.
   * Rejects any candidate that reintroduces a previously corrected critical defect.
   */
  evaluateProgressiveCandidate(input: {
    hypothesis: ProgressiveHypothesis;
    baseline: ProgressiveParentState;
    parent: ProgressiveParentState;
    candidateSafetyPassed: boolean;
    candidateSurface: FullSurfaceReport | null;
    candidateSupport: DepositionSupportReport | null;
    candidateMeasurement: ToolpathFeatureVector | null;
    candidateTimeSec: number;
    candidateMaterialGrams: number;
    candidateSupportGrams: number;
  }): ProgressiveCandidateEvaluation {
    const vsParent = this.evaluateCandidateNonCompensatory({
      targetedDefect: input.hypothesis.targetedDefect,
      baselineSafetyPassed: true,
      candidateSafetyPassed: input.candidateSafetyPassed,
      baselineSurface: input.parent.surfaceReport,
      candidateSurface: input.candidateSurface,
      baselineSupport: input.parent.supportReport,
      candidateSupport: input.candidateSupport,
      baselineTimeSec: input.parent.timeSec,
      candidateTimeSec: input.candidateTimeSec,
      baselineMaterialGrams: input.parent.materialGrams,
      candidateMaterialGrams: input.candidateMaterialGrams,
    });

    const vsBaseline = this.evaluateCandidateNonCompensatory({
      targetedDefect: input.hypothesis.targetedDefect,
      baselineSafetyPassed: true,
      candidateSafetyPassed: input.candidateSafetyPassed,
      baselineSurface: input.baseline.surfaceReport,
      candidateSurface: input.candidateSurface,
      baselineSupport: input.baseline.supportReport,
      candidateSupport: input.candidateSupport,
      baselineTimeSec: input.baseline.timeSec,
      candidateTimeSec: input.candidateTimeSec,
      baselineMaterialGrams: input.baseline.materialGrams,
      candidateMaterialGrams: input.candidateMaterialGrams,
    });

    const supportGramsDeltaVsParent =
      Math.round((input.candidateSupportGrams - input.parent.supportGrams) * 100) / 100;

    // P0: If either parent or baseline comparison is incomplete/non-comparable, never claim improvement or regression!
    if (!vsParent.comparable || !vsBaseline.comparable) {
      return {
        ...vsParent,
        comparable: false,
        accepted: false,
        outcome: 'incomplete_evidence',
        paretoDominance: 'none',
        newlyIntroducedDefects: [],
        rejectionReasons: Array.from(
          new Set([
            ...vsParent.rejectionReasons,
            ...vsBaseline.rejectionReasons,
            'INCOMPLETE_ANALYSIS_REPORT',
          ]),
        ),
        optimizationPhase: input.hypothesis.optimizationPhase,
        parentCandidateId: input.parent.candidateId,
        parentExperimentId: input.parent.experimentId,
        parentResolvedConfigHash: input.parent.resolvedConfigHash,
        baselineExperimentId: input.baseline.experimentId,
        canBecomeParent: false,
        remainingDefects: [],
        correctedDefects: [],
        reintroducedDefects: [],
        vsParent,
        vsBaseline,
        supportGramsDeltaVsParent,
      };
    }

    const candDiagnoses = this.diagnoseMeasuredDefects({
      surfaceReport: input.candidateSurface,
      supportReport: input.candidateSupport,
      measurementReport: input.candidateMeasurement,
    });
    const remainingDefects = candDiagnoses.map((d) => d.defectType);
    const remainingSet = new Set(remainingDefects);

    const baselineDefectTypes = new Set(input.baseline.remainingDefects.map((d) => d.defectType));
    const correctedDefects: DefectType[] = [...baselineDefectTypes].filter((dt) => !remainingSet.has(dt));
    // Also count partial major reduction (>50% unsupported length drop) as corrected for overhang tracking
    if (
      input.baseline.supportReport &&
      input.candidateSupport &&
      input.baseline.supportReport.metrics.unsupportedExtrusionLengthMm > 10 &&
      input.candidateSupport.metrics.unsupportedExtrusionLengthMm <
        input.baseline.supportReport.metrics.unsupportedExtrusionLengthMm * 0.5 &&
      !correctedDefects.includes('critical_unsupported_overhang')
    ) {
      correctedDefects.push('critical_unsupported_overhang');
    }

    // Check if any previously corrected defect from parent was reintroduced!
    const reintroducedDefects: DefectType[] = [];
    for (const prevFixed of input.parent.correctedDefects) {
      if (
        prevFixed === 'critical_unsupported_overhang' &&
        input.parent.supportReport &&
        input.candidateSupport
      ) {
        if (
          input.candidateSupport.metrics.criticalExteriorOverhangAreaMm2 >
            input.parent.supportReport.metrics.criticalExteriorOverhangAreaMm2 + 0.1 ||
          input.candidateSupport.metrics.unsupportedExtrusionLengthMm >
            input.parent.supportReport.metrics.unsupportedExtrusionLengthMm * 1.05 + 5
        ) {
          reintroducedDefects.push(prevFixed);
        }
      } else if (
        remainingSet.has(prevFixed) &&
        !input.parent.remainingDefects.some((d) => d.defectType === prevFixed)
      ) {
        reintroducedDefects.push(prevFixed);
      }
    }

    let accepted = vsParent.accepted;
    let outcome = vsParent.outcome;
    let paretoDominance = vsParent.paretoDominance ?? 'none';
    const rejectionReasons = [...vsParent.rejectionReasons];
    const newlyIntroducedDefects = [...vsParent.newlyIntroducedDefects];

    // Phase 12.2 P1: Strict Cost Recovery quality preservation guards (never trade away local geometric quality for time/material savings!)
    const costRecoveryRegressions: string[] = [];
    if (input.hypothesis.optimizationPhase === 'cost_recovery') {
      const ps = input.parent.surfaceReport;
      const cs = input.candidateSurface;
      const pp = input.parent.supportReport;
      const cp = input.candidateSupport;
      if (pp && cp) {
        const unsupLenDelta = cp.metrics.unsupportedExtrusionLengthMm - pp.metrics.unsupportedExtrusionLengthMm;
        const unsupLenNoiseMargin = Math.max(5.0, pp.metrics.unsupportedExtrusionLengthMm * 0.03);
        if (unsupLenDelta > unsupLenNoiseMargin) {
          costRecoveryRegressions.push(`COST_RECOVERY_UNSUPPORTED_LENGTH_REGRESSION(+${unsupLenDelta.toFixed(1)}mm)`);
        }
        const unsupAreaDelta = cp.metrics.unsupportedFootprintAreaMm2 - pp.metrics.unsupportedFootprintAreaMm2;
        const unsupAreaNoiseMargin = Math.max(0.5, pp.metrics.unsupportedFootprintAreaMm2 * 0.03);
        if (unsupAreaDelta > unsupAreaNoiseMargin) {
          costRecoveryRegressions.push(`COST_RECOVERY_UNSUPPORTED_AREA_REGRESSION(+${unsupAreaDelta.toFixed(2)}mm2)`);
        }
        if (
          cp.metrics.criticalOverhangCount > pp.metrics.criticalOverhangCount ||
          (cp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) > (pp.metrics.criticalExteriorOverhangAreaMm2 ?? 0) + 0.1 ||
          (cp.metrics.unanchoredBridgeAreaMm2 ?? 0) > (pp.metrics.unanchoredBridgeAreaMm2 ?? 0) + 0.1
        ) {
          costRecoveryRegressions.push('COST_RECOVERY_CRITICAL_OVERHANG_REGRESSION');
        }
      }
      if (ps && cs) {
        if (vsParent.deltas.surfaceP95DeltaMm !== null && vsParent.deltas.surfaceP95DeltaMm > 0.005) {
          costRecoveryRegressions.push(`COST_RECOVERY_SURFACE_P95_REGRESSION(+${vsParent.deltas.surfaceP95DeltaMm.toFixed(4)}mm)`);
        }
        if (vsParent.deltas.coverageDeltaPct !== null && vsParent.deltas.coverageDeltaPct < -0.25) {
          costRecoveryRegressions.push(`COST_RECOVERY_COVERAGE_REGRESSION(${vsParent.deltas.coverageDeltaPct.toFixed(2)}%)`);
        }
        if (vsParent.deltas.staircaseAreaDeltaMm2 !== null && vsParent.deltas.staircaseAreaDeltaMm2 > 0.5) {
          costRecoveryRegressions.push(`COST_RECOVERY_STAIRCASE_REGRESSION(+${vsParent.deltas.staircaseAreaDeltaMm2.toFixed(2)}mm2)`);
        }
        if (cs.defectSummary.inner_wall_exposure.areaMm2 > ps.defectSummary.inner_wall_exposure.areaMm2 + 0.25) {
          costRecoveryRegressions.push('COST_RECOVERY_INNER_WALL_EXPOSURE_REGRESSION');
        }
      }
      if (costRecoveryRegressions.length > 0) {
        accepted = false;
        outcome = 'rejected_local_regression';
        paretoDominance = 'none';
        newlyIntroducedDefects.push(...costRecoveryRegressions);
        if (!rejectionReasons.includes('COST_RECOVERY_QUALITY_REGRESSION')) {
          rejectionReasons.push('COST_RECOVERY_QUALITY_REGRESSION');
        }
      }
    }

    // Special check for cost_recovery: also accept if support waste dropped >= 10% with ZERO quality regressions!
    if (
      input.hypothesis.optimizationPhase === 'cost_recovery' &&
      vsParent.comparable &&
      costRecoveryRegressions.length === 0 &&
      !accepted &&
      rejectionReasons.length === 1 &&
      rejectionReasons[0] === 'TARGETED_DEFECT_NOT_IMPROVED' &&
      input.parent.supportGrams > 0.3 &&
      supportGramsDeltaVsParent < -input.parent.supportGrams * 0.1
    ) {
      accepted = true;
      const strictCostWin =
        (vsParent.deltas.printTimeDeltaPct === null || vsParent.deltas.printTimeDeltaPct <= 0) &&
        (vsParent.deltas.materialDeltaPct === null || vsParent.deltas.materialDeltaPct <= 0);
      outcome = strictCostWin ? 'pareto_improvement' : 'targeted_defect_fixed_with_tradeoff';
      paretoDominance = strictCostWin ? 'strict_pareto' : 'quality_tradeoff';
      rejectionReasons.length = 0;
    }

    if (reintroducedDefects.length > 0) {
      accepted = false;
      outcome = 'rejected_local_regression';
      paretoDominance = 'none';
      newlyIntroducedDefects.push(`REINTRODUCED(${reintroducedDefects.join(',')})`);
      if (!rejectionReasons.includes('REINTRODUCED_PREVIOUSLY_CORRECTED_DEFECT')) {
        rejectionReasons.push('REINTRODUCED_PREVIOUSLY_CORRECTED_DEFECT');
      }
    }

    const canBecomeParent =
      accepted && vsParent.comparable && vsBaseline.comparable && input.candidateSafetyPassed;

    return {
      ...vsParent,
      accepted,
      outcome,
      paretoDominance,
      newlyIntroducedDefects,
      rejectionReasons,
      optimizationPhase: input.hypothesis.optimizationPhase,
      parentCandidateId: input.parent.candidateId,
      parentExperimentId: input.parent.experimentId,
      parentResolvedConfigHash: input.parent.resolvedConfigHash,
      baselineExperimentId: input.baseline.experimentId,
      canBecomeParent,
      remainingDefects,
      correctedDefects,
      reintroducedDefects,
      vsParent,
      vsBaseline,
      supportGramsDeltaVsParent,
    };
  }

  /**
   * Phase 12.2 P1: Bounded deterministic V3 baseline recovery when OEM baseline fails slicing.
   * Preserves the original failed OEM baseline untouched and proposes at most 2 minimal,
   * justified recovery configurations. Never fabricates percentage improvements against failed baselines.
   */
  generateBaselineRecoveryHypotheses(input: {
    failedBaselineExperimentId: string;
    failedBaselineCandidateId: string;
    failedBaselineConfigHash: string;
    failureReason: string;
    maxCandidates?: number;
  }): ProgressiveHypothesis[] {
    const maxCands = Math.min(2, Math.max(1, input.maxCandidates ?? 2));
    const reasonLower = (input.failureReason || '').toLowerCase();
    const failureClass = reasonLower.includes('incorrect slicing parameters')
      ? 'parameter_validation_error'
      : reasonLower.includes('empty') || reasonLower.includes('failed slicing')
        ? 'empty_layer_or_thin_feature'
        : 'generic_slice_failure';

    const candidates: ProgressiveHypothesis[] = [
      {
        hypothesisId: 'baseline_recovery_thin_feature',
        targetedDefect: 'missing_surface_coverage',
        capabilityFamily: 'arachne',
        spatialRegion: { zRangeMm: null, affectedAreaMm2: 0, affectedCount: 0 },
        strategy: 'v3_baseline_recovery_thin_feature',
        reason: `OEM baseline failed slicing (${failureClass}); attempt minimal Arachne thin-feature recovery without support waste.`,
        processOverrides: {
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        expectedEffect: 'Recover sliceability of thin lattice/first-layer features using Arachne variable bead width.',
        possibleNegativeEffects: ['Slightly thinner minimum extrusion beads on fine details'],
        evidenceProvenance: [
          `failed_oem_baseline:${input.failedBaselineExperimentId}`,
          `failure_class:${failureClass}`,
        ],
        parentCandidateId: input.failedBaselineCandidateId,
        parentExperimentId: input.failedBaselineExperimentId,
        parentResolvedConfigHash: input.failedBaselineConfigHash,
        baselineExperimentId: input.failedBaselineExperimentId,
        optimizationPhase: 'baseline_recovery',
        targetedRemainingDefects: [],
        previouslyCorrectedDefects: [],
        parameterDeltaFromParent: {
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        cumulativeOverridesFromBaseline: {
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        potentialInteractions: ['Establishes a distinct recovered-reference identity (not original OEM baseline)'],
      },
      {
        hypothesisId: 'baseline_recovery_tree_support',
        targetedDefect: 'critical_unsupported_overhang',
        capabilityFamily: 'support_interface',
        spatialRegion: { zRangeMm: null, affectedAreaMm2: 0, affectedCount: 0 },
        strategy: 'v3_baseline_recovery_tree_support',
        reason: `OEM baseline failed slicing (${failureClass}); attempt structural tree support + Arachne recovery for floating/thin geometry.`,
        processOverrides: {
          enable_support: true,
          support_type: 'tree(auto)',
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        expectedEffect: 'Recover sliceability for unsupported or wide-nozzle thin geometry with nozzle-safe tree support.',
        possibleNegativeEffects: ['Added support material and print time'],
        evidenceProvenance: [
          `failed_oem_baseline:${input.failedBaselineExperimentId}`,
          `failure_class:${failureClass}`,
        ],
        parentCandidateId: input.failedBaselineCandidateId,
        parentExperimentId: input.failedBaselineExperimentId,
        parentResolvedConfigHash: input.failedBaselineConfigHash,
        baselineExperimentId: input.failedBaselineExperimentId,
        optimizationPhase: 'baseline_recovery',
        targetedRemainingDefects: [],
        previouslyCorrectedDefects: [],
        parameterDeltaFromParent: {
          enable_support: true,
          support_type: 'tree(auto)',
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        cumulativeOverridesFromBaseline: {
          enable_support: true,
          support_type: 'tree(auto)',
          wall_generator: 'arachne',
          min_feature_size: '10%',
          min_bead_width: '50%',
        },
        potentialInteractions: ['Establishes a distinct recovered-reference identity (not original OEM baseline)'],
      },
    ];
    return candidates.slice(0, maxCands);
  }
}
