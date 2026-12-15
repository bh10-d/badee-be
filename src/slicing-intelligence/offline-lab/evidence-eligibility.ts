import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import { hasCompatibleVpqeEvidence } from '../quality/vpqe-identity';
import type { CompactExperimentRow } from './offline-lab-contracts';

export function evidenceEligibility(
  row: CompactExperimentRow,
  vpqeSummary: unknown = row.vpqeSummary,
  v3Evaluation: unknown = row.v3Evaluation,
  referenceComplete = true,
) {
  const report = validateMeasurementCompleteness({
    lifecycleStatus: row.lifecycleStatus, sliceFailureReason: row.sliceFailureReason,
    datasetSplit: row.datasetSplit, physicalQcStatus: row.physicalQcStatus,
    safetyPassed: row.validationResult?.tier12Passed !== false && row.validationResult?.tier3Passed !== false,
    measurementReport: row.measurementReport, timeAttribution: row.timeAttribution, evaluationReport: row.evaluationReport,
  });
  const observed = row.measurementReport?.metadata.slicerName?.match(/^OrcaSlicer \d+\.\d+\.\d+/)?.[0];
  if (!observed || observed !== row.engineVersion) report.ragIneligibilityReasons.push('Unverified or conflicting engine provenance');
  if (!row.countsAsUniqueExperiment) report.ragIneligibilityReasons.push('Not unique effective evidence');
  if (!hasCompatibleVpqeEvidence(row.optimizerVersion, vpqeSummary)) report.ragIneligibilityReasons.push('Incompatible or incomplete optimizer/VPQE evidence');
  if (row.optimizerVersion.startsWith('3.') || row.optimizerVersion.startsWith('4.')) {
    if (!referenceComplete) {
      report.ragIneligibilityReasons.push('Referenced baseline or parent has incomplete VPQE evidence');
    }
    if (v3Evaluation && typeof v3Evaluation === 'object') {
      const ev = v3Evaluation as Record<string, any>;
      if (
        ev.comparable === false ||
        ev.outcome === 'incomplete_evidence' ||
        ev.vsParent?.comparable === false ||
        ev.vsBaseline?.comparable === false
      ) {
        report.ragIneligibilityReasons.push('Incomplete or non-comparable V3/V4 quality comparison');
      }
    }
  }
  report.ragEligible = report.ragEligible && report.ragIneligibilityReasons.length === 0;
  return report;
}
