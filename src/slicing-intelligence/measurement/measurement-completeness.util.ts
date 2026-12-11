import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from './canonical-gcode-measurement.service';
import type { PrintTimeAttributionReport } from './print-time-attribution.service';

/**
 * Canonical Measurement Completeness & Experience-RAG Eligibility Gate
 * (Phase 11.2 Final Data Integrity Gate — Section 1).
 *
 * Enforces strict end-to-end schema completeness across:
 *   Raw G-code -> Canonical Measurement -> Evaluation -> SQLite -> Compact Export -> PostgreSQL Import
 *
 * Rules:
 *  - NEVER backfills `0` or synthetic placeholders for missing/null metrics.
 *  - Every non-applicable metric carries an explicit `notApplicableReason` and `provenance`.
 *  - An `effective` experiment missing ANY critical metric is marked `complete = false`
 *    and `ragEligible = false` (HARD-BLOCKED from Experience RAG!).
 *  - `MINIMAL`/`FULL` archive equivalence NEVER substitutes for schema completeness validation.
 */

export type CriticalMeasurementMetricKey =
  | 'estimatedPrintTimeSec'
  | 'totalMaterialGrams'
  | 'materialDistributionByFeature'
  | 'supportMaterial'
  | 'objectAndSupportLayerCounts'
  | 'commandedVolumetricFlowStats'
  | 'travelAndExtrusionDistances'
  | 'timeAttribution'
  | 'qualityReliabilityConfidenceReports';

export interface CheckedMetricCompleteness {
  present: boolean;
  provenance: string;
  notApplicableReason: string | null;
  detail: string;
}

export interface MeasurementCompletenessReport {
  schemaVersion: '1.0.0';
  applicable: boolean;
  nonApplicableExperimentReason: string | null;
  complete: boolean;
  ragEligible: boolean;
  ragIneligibilityReasons: string[];
  checkedMetrics: Record<CriticalMeasurementMetricKey, CheckedMetricCompleteness>;
  missingCriticalMetrics: CriticalMeasurementMetricKey[];
  invariantsFailed: string[];
}

function isPosFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function validateMeasurementCompleteness(input: {
  lifecycleStatus?: string | null;
  sliceFailureReason?: string | null;
  datasetSplit?: string | null;
  physicalQcStatus?: string | null;
  safetyPassed?: boolean;
  measurementReport: ToolpathFeatureVector | null | undefined;
  timeAttribution?: PrintTimeAttributionReport | null;
  evaluationReport: IndependentEvaluationReport | null | undefined;
}): MeasurementCompletenessReport {
  const isEffective =
    !input.sliceFailureReason && (!input.lifecycleStatus || input.lifecycleStatus === 'effective');

  const m = input.measurementReport ?? null;
  const ta = input.timeAttribution ?? null;
  const ev = input.evaluationReport ?? null;

  const emptyChecked = (reason: string): Record<CriticalMeasurementMetricKey, CheckedMetricCompleteness> => ({
    estimatedPrintTimeSec: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    totalMaterialGrams: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    materialDistributionByFeature: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    supportMaterial: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    objectAndSupportLayerCounts: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    commandedVolumetricFlowStats: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    travelAndExtrusionDistances: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    timeAttribution: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
    qualityReliabilityConfidenceReports: {
      present: false,
      provenance: 'not_applicable',
      notApplicableReason: reason,
      detail: reason,
    },
  });

  if (!isEffective) {
    const reason = input.sliceFailureReason
      ? `Non-effective experiment (${input.lifecycleStatus ?? 'failed'}): ${input.sliceFailureReason}`
      : `Non-effective lifecycleStatus="${input.lifecycleStatus ?? 'unknown'}"`;
    return {
      schemaVersion: '1.0.0',
      applicable: false,
      nonApplicableExperimentReason: reason,
      complete: false,
      ragEligible: false,
      ragIneligibilityReasons: [reason],
      checkedMetrics: emptyChecked(reason),
      missingCriticalMetrics: [],
      invariantsFailed: [],
    };
  }

  const missing: CriticalMeasurementMetricKey[] = [];
  const invariantsFailed: string[] = [];

  // 1. Estimated print time (Orca metadata OR valid trapezoidal motion model when Orca header absent on synthetic G-code)
  const orcaTime = m?.metadata?.estimatedSec ?? null;
  const motionTime = ta?.timeEstimates?.trapezoidalMotionModelSec ?? null;
  const timePresent = isPosFinite(orcaTime);
  if (!timePresent) missing.push('estimatedPrintTimeSec');
  const timeCheck: CheckedMetricCompleteness = {
    present: timePresent,
    provenance: timePresent
      ? 'read_from_orca_metadata'
      : isPosFinite(motionTime)
        ? 'missing_orca_metadata_time_only_motion_model_present'
        : 'missing',
    notApplicableReason: null,
    detail: timePresent
      ? `orcaEstimatedSec=${orcaTime}s`
      : 'metadata.estimatedSec missing or non-positive (never substituted with 0)',
  };

  // 2. Total material grams
  const totalGrams = m?.material?.totalMaterialGrams ?? null;
  const gramsPresent = isPosFinite(totalGrams);
  if (!gramsPresent) missing.push('totalMaterialGrams');
  const gramsCheck: CheckedMetricCompleteness = {
    present: gramsPresent,
    provenance: m?.material?.densitySource
      ? `computed_from_gcode(density:${m.material.densitySource})`
      : 'missing',
    notApplicableReason: null,
    detail: gramsPresent
      ? `totalMaterialGrams=${totalGrams}g (${m?.material?.totalFilamentLengthMm ?? '?'}mm)`
      : 'material.totalMaterialGrams missing or non-positive',
  };

  // 3. Material distribution by feature
  const ratioMap = m?.material?.materialRatioByFeature ?? null;
  const ratioEntries = ratioMap ? Object.entries(ratioMap).filter(([, v]) => isNonNegFinite(v)) : [];
  const ratioSum = ratioEntries.reduce((s, [, v]) => s + v, 0);
  const distPresent = ratioEntries.length > 0 && ratioSum > 0.5;
  if (!distPresent) missing.push('materialDistributionByFeature');
  const distCheck: CheckedMetricCompleteness = {
    present: distPresent,
    provenance: distPresent ? 'computed_from_gcode' : 'missing',
    notApplicableReason: null,
    detail: distPresent
      ? `${ratioEntries.length} feature buckets (ratioSum=${ratioSum.toFixed(3)})`
      : 'material.materialRatioByFeature empty or invalid',
  };

  // 4. Support material (0g is valid ONLY with explicit provenance/reason when no support segments exist!)
  const supTotal = m?.support?.supportTotalMassGrams ?? null;
  const supDenom = m?.support?.supportMassRatioDenominator ?? null;
  const supPresent = isNonNegFinite(supTotal) && supDenom === 'total_material_grams';
  if (!supPresent) missing.push('supportMaterial');
  const supNotApplicableReason =
    supPresent && supTotal === 0
      ? 'No support extrusion segments emitted in sliced G-code (support disabled or no overhanging regions required support).'
      : null;
  const supCheck: CheckedMetricCompleteness = {
    present: supPresent,
    provenance: supPresent ? 'computed_from_gcode(denominator:total_material_grams)' : 'missing',
    notApplicableReason: supNotApplicableReason,
    detail: supPresent
      ? `supportTotalMassGrams=${supTotal}g (ratio=${m?.support?.supportMassRatio ?? 0})`
      : 'support.supportTotalMassGrams or canonical denominator missing',
  };

  // 5. Object & support-only layer counts + exact total layer invariant
  const objLayers = m?.layers?.objectLayerCount ?? null;
  const supOnlyLayers = m?.layers?.supportOnlyLayerCount ?? null;
  const nonObjNonSup = m?.layers?.nonObjectNonSupportLayerCount ?? 0;
  const totalLayers = m?.layers?.totalLayerCount ?? null;
  const layersPresent = isPosFinite(objLayers) && isNonNegFinite(supOnlyLayers) && isPosFinite(totalLayers);
  if (!layersPresent) {
    missing.push('objectAndSupportLayerCounts');
  } else if (totalLayers !== objLayers + supOnlyLayers + nonObjNonSup) {
    invariantsFailed.push(
      `Layer invariant mismatch: totalLayerCount(${totalLayers}) !== object(${objLayers}) + supportOnly(${supOnlyLayers}) + nonObjNonSup(${nonObjNonSup})`,
    );
  }
  const layersCheck: CheckedMetricCompleteness = {
    present: layersPresent,
    provenance: layersPresent ? 'computed_from_gcode' : 'missing',
    notApplicableReason: null,
    detail: layersPresent
      ? `object=${objLayers}, supportOnly=${supOnlyLayers}, total=${totalLayers}`
      : 'layers.objectLayerCount / supportOnlyLayerCount / totalLayerCount missing',
  };

  // 6. Commanded volumetric flow statistics (P50/P90/P95/P99/max)
  const flow = m?.extrusion?.commandedVolumetricFlowMm3S ?? null;
  const flowPresent =
    Boolean(flow) &&
    isPosFinite(flow!.p50) &&
    isPosFinite(flow!.p90) &&
    isPosFinite(flow!.p95) &&
    isPosFinite(flow!.p99) &&
    isPosFinite(flow!.max);
  if (!flowPresent) {
    missing.push('commandedVolumetricFlowStats');
  } else if (flow!.p50 > flow!.max + 0.05 || flow!.p95 > flow!.max + 0.05) {
    invariantsFailed.push(
      `Volumetric flow quantile ordering violated: p50=${flow!.p50}, p95=${flow!.p95}, max=${flow!.max}`,
    );
  }
  const flowCheck: CheckedMetricCompleteness = {
    present: flowPresent,
    provenance: flowPresent ? 'computed_from_gcode(commanded_not_physical)' : 'missing',
    notApplicableReason: null,
    detail: flowPresent
      ? `p50=${flow!.p50}, p90=${flow!.p90}, p95=${flow!.p95}, p99=${flow!.p99}, max=${flow!.max} mm3/s`
      : 'extrusion.commandedVolumetricFlowMm3S incomplete',
  };

  // 7. Travel & extrusion distances
  const travelMm = m?.motion?.travelDistanceMm ?? null;
  const extrudeMm = m?.motion?.extrusionDistanceMm ?? null;
  const distMotionPresent = isNonNegFinite(travelMm) && isPosFinite(extrudeMm);
  if (!distMotionPresent) missing.push('travelAndExtrusionDistances');
  const distMotionCheck: CheckedMetricCompleteness = {
    present: distMotionPresent,
    provenance: distMotionPresent ? 'computed_from_gcode' : 'missing',
    notApplicableReason: null,
    detail: distMotionPresent
      ? `travel=${travelMm}mm, extrusion=${extrudeMm}mm`
      : 'motion.travelDistanceMm or motion.extrusionDistanceMm missing',
  };

  // 8. Print Time Attribution (14 categories + separated physicalPrintTimeSec === null)
  const taCats = ta?.categories ? Object.keys(ta.categories) : [];
  const taPresent =
    Boolean(ta) &&
    isPosFinite(ta!.timeEstimates?.trapezoidalMotionModelSec) &&
    isPosFinite(ta!.timeEstimates?.naiveKinematicDFSec) &&
    ta!.timeEstimates?.physicalPrintTimeSec === null &&
    taCats.length >= 10;
  if (!taPresent) {
    missing.push('timeAttribution');
  } else if (ta!.timeEstimates.physicalPrintTimeSec !== null) {
    invariantsFailed.push(
      'timeAttribution.timeEstimates.physicalPrintTimeSec must remain null without physical telemetry',
    );
  }
  const taCheck: CheckedMetricCompleteness = {
    present: taPresent,
    provenance: taPresent
      ? 'estimated_trapezoidal_motion_model+read_from_orca_metadata(physical:unknown_no_physical_telemetry)'
      : 'missing',
    notApplicableReason: null,
    detail: taPresent
      ? `orca=${ta!.timeEstimates.orcaMetadataEstimatedSec ?? 'null'}s, motion=${ta!.timeEstimates.trapezoidalMotionModelSec}s, categories=${taCats.length}`
      : 'timeAttribution report missing or incomplete',
  };

  // 9. Quality / Reliability / Confidence reports (+ physicalQc === UNKNOWN guard)
  const evalPresent =
    Boolean(ev) &&
    Boolean(ev!.predictedQuality) &&
    Boolean(ev!.reliabilityRisk) &&
    Boolean(ev!.confidence) &&
    ev!.physicalQc?.status === 'UNKNOWN';
  if (!evalPresent) {
    missing.push('qualityReliabilityConfidenceReports');
  }
  if (ev && ev.physicalQc?.status !== 'UNKNOWN') {
    invariantsFailed.push(
      `evaluationReport.physicalQc.status must be UNKNOWN, got "${String(ev.physicalQc?.status)}"`,
    );
  }
  const evalCheck: CheckedMetricCompleteness = {
    present: evalPresent,
    provenance: evalPresent ? 'independent_evaluator_v2(physical_qc:UNKNOWN)' : 'missing',
    notApplicableReason: null,
    detail: evalPresent
      ? `qualityIdx=${ev!.predictedQuality.compositeQualityIndex}, reliabilityIdx=${ev!.reliabilityRisk.compositeReliabilityIndex}, confidence=${ev!.confidence.overallConfidence}`
      : 'evaluationReport predictedQuality/reliabilityRisk/confidence missing or non-UNKNOWN physicalQc',
  };

  const complete = missing.length === 0 && invariantsFailed.length === 0;
  const ragIneligibilityReasons: string[] = [];
  if (!complete) {
    if (missing.length > 0) ragIneligibilityReasons.push(`Missing critical metrics: ${missing.join(', ')}`);
    if (invariantsFailed.length > 0)
      ragIneligibilityReasons.push(`Invariants failed: ${invariantsFailed.join('; ')}`);
  }
  if (input.safetyPassed === false) {
    ragIneligibilityReasons.push('Safety gate did not pass');
  }
  if (input.physicalQcStatus && input.physicalQcStatus !== 'UNKNOWN') {
    ragIneligibilityReasons.push(`Invalid virtual physicalQcStatus="${input.physicalQcStatus}"`);
  }
  if (input.datasetSplit && input.datasetSplit !== 'development') {
    ragIneligibilityReasons.push(
      `Non-development datasetSplit="${input.datasetSplit}" excluded from Experience RAG`,
    );
  }

  return {
    schemaVersion: '1.0.0',
    applicable: true,
    nonApplicableExperimentReason: null,
    complete,
    ragEligible: ragIneligibilityReasons.length === 0,
    ragIneligibilityReasons,
    checkedMetrics: {
      estimatedPrintTimeSec: timeCheck,
      totalMaterialGrams: gramsCheck,
      materialDistributionByFeature: distCheck,
      supportMaterial: supCheck,
      objectAndSupportLayerCounts: layersCheck,
      commandedVolumetricFlowStats: flowCheck,
      travelAndExtrusionDistances: distMotionCheck,
      timeAttribution: taCheck,
      qualityReliabilityConfidenceReports: evalCheck,
    },
    missingCriticalMetrics: missing,
    invariantsFailed,
  };
}
