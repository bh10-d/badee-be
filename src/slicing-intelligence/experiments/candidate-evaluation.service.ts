import { Injectable, Optional } from '@nestjs/common';
import {
  type IndependentEvaluationReport,
  IndependentEvaluationService,
  type ParetoComparisonResult,
} from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { VirtualExperimentRecordV2 } from './experiment-contracts';

/**
 * Virtual Experiment Candidate Readiness & Effective Local Refinement Verifier
 * (Master Plan V2 — Phase 10.6 Task D & Task F).
 *
 * Explicitly classifies EVERY candidate into canonical lifecycle states:
 *   requested | resolved | effective | no_op | duplicate | unsupported | safety_rejected | slice_failure
 *
 * Guarantees:
 *  - Duplicate and no-op candidates are NEVER counted as valid unique experiments.
 *  - Local Fine Z strategies are verified strictly against actual object-extrusion Z-levels
 *    (base height outside band, fine height inside band, zero leakage, monotonic transitions, support compatibility).
 *  - Pareto frontier preserves ALL non-dominated candidates across all 7 axes rather than collapsing
 *    to a single highest composite quality index.
 *  - Physical QC `UNKNOWN` is never treated as physically passed.
 */

export type CandidateArchetype =
  | 'baseline_replay'
  | 'context_aware_advisor'
  | 'knowledge_hypothesis'
  | 'controlled_ablation'
  | 'efficiency'
  | 'quality'
  | 'reliability'
  | 'local_refinement';

export type CandidateLifecycleStatus =
  | 'requested'
  | 'resolved'
  | 'effective'
  | 'no_op'
  | 'duplicate'
  | 'unsupported'
  | 'safety_rejected'
  | 'slice_failure';

export interface LocalFineZVerificationResult {
  requested: boolean;
  supportedByEngine: boolean;
  effective: boolean;
  status: 'effective' | 'no_op' | 'unsupported';
  baseLayerHeightRequestedMm: number;
  bandsChecked: Array<{
    minZMm: number;
    maxZMm: number;
    requestedLocalLayerHeightMm: number;
    observedInBandHeightsMm: number[];
    observedOutsideBandHeightsMm: number[];
    inBandMatchesRequested: boolean;
    outsideBandPreservesBase: boolean;
    noGlobalLeakage: boolean;
    monotonicTransitions: boolean;
  }>;
  supportCompatibility: {
    supportEnabled: boolean;
    supportType: string;
    compatible: boolean;
    reason: string;
  };
  failureReasons: string[];
}

export interface EvaluatedCandidateEntry {
  candidateId: string;
  archetype: CandidateArchetype;
  strategy: string;
  lifecycleStatus: CandidateLifecycleStatus;
  countsAsUniqueExperiment: boolean;
  duplicateOfCandidateId: string | null;
  statusReason: string;
  reproducibilityKey: string;
  normalizedToolpathHash: string | null;
  localRefinementVerification: LocalFineZVerificationResult | null;
  evaluation: IndependentEvaluationReport | null;
  measurement: ToolpathFeatureVector | null;
  physicalQcStatus: 'PASS' | 'FAIL' | 'PARTIAL' | 'UNKNOWN';
  paretoRank: number | null;
  dominatedByCandidateIds: string[];
}

export interface CandidateSetEvaluationSummary {
  totalCandidatesSubmitted: number;
  countsByLifecycleStatus: Record<CandidateLifecycleStatus, number>;
  validUniqueEffectiveCount: number;
  excludedDuplicateCount: number;
  excludedNoOpCount: number;
  excludedUnsupportedCount: number;
  excludedSafetyRejectedCount: number;
  excludedSliceFailureCount: number;
  paretoFrontierCandidateIds: string[];
  allPhysicalQcUnknownWarning: boolean;
  entries: EvaluatedCandidateEntry[];
}

/**
 * Checks whether a Local Fine Z configuration is supported by OrcaSlicer 2.3.0 BEFORE slicing.
 * Empirically verified in Phase 10.6 Task D:
 *  - OrcaSlicer 2.3.0 supports `Metadata/layer_config_ranges.xml` with `enable_support=0` or `normal(auto)/normal(manual)`.
 *  - OrcaSlicer 2.3.0 explicitly rejects `tree(auto)/tree(manual)` (Organic supports) with variable layer height.
 */
export function checkLocalFineZEngineSupport(input: {
  layerRanges: Array<{
    minZMm: number;
    maxZMm: number;
    overrides: Record<string, string | number | boolean>;
  }>;
  supportEnabled: boolean;
  supportType: string;
}): { supported: boolean; reason: string } {
  const hasLocalLh = input.layerRanges.some((r) => r.overrides?.layer_height !== undefined);
  if (!hasLocalLh) {
    return { supported: true, reason: 'No variable layer_height override requested.' };
  }
  const supLower = String(input.supportType || '').toLowerCase();
  if (input.supportEnabled && (supLower.includes('tree') || supLower.includes('organic'))) {
    return {
      supported: false,
      reason: `ORCA_UNSUPPORTED_VARIABLE_LAYER_WITH_TREE_SUPPORT: OrcaSlicer 2.3.0 rejects variable layer height ranges when support_type="${input.supportType}" (Organic/Tree supports). Switch to normal(auto)+snug or exclude candidate from search space.`,
    };
  }
  return {
    supported: true,
    reason: input.supportEnabled
      ? `Supported with support_type="${input.supportType}" via Metadata/layer_config_ranges.xml (1-based object id).`
      : 'Supported (no supports enabled) via Metadata/layer_config_ranges.xml (1-based object id).',
  };
}

/**
 * Verifies ACTUAL sliced G-code object-extrusion Z-levels against a Local Fine Z proposal.
 * NEVER trusts XML creation alone — parses executable object extrusion Z layers directly from G-code!
 */
export function verifyEffectiveLocalFineZFromGcode(input: {
  gcodeText: string;
  baseLayerHeightMm: number;
  initialLayerHeightMm?: number;
  layerRanges: Array<{
    minZMm: number;
    maxZMm: number;
    overrides: Record<string, string | number | boolean>;
  }>;
  supportEnabled: boolean;
  supportType: string;
}): LocalFineZVerificationResult {
  const lhBands = input.layerRanges.filter((r) => r.overrides?.layer_height !== undefined);
  const supCheck = checkLocalFineZEngineSupport({
    layerRanges: lhBands,
    supportEnabled: input.supportEnabled,
    supportType: input.supportType,
  });

  if (lhBands.length === 0) {
    return {
      requested: false,
      supportedByEngine: true,
      effective: false,
      status: 'no_op',
      baseLayerHeightRequestedMm: input.baseLayerHeightMm,
      bandsChecked: [],
      supportCompatibility: {
        supportEnabled: input.supportEnabled,
        supportType: input.supportType,
        compatible: supCheck.supported,
        reason: supCheck.reason,
      },
      failureReasons: ['No layer_height override found in layerRanges'],
    };
  }

  if (!supCheck.supported) {
    return {
      requested: true,
      supportedByEngine: false,
      effective: false,
      status: 'unsupported',
      baseLayerHeightRequestedMm: input.baseLayerHeightMm,
      bandsChecked: [],
      supportCompatibility: {
        supportEnabled: input.supportEnabled,
        supportType: input.supportType,
        compatible: false,
        reason: supCheck.reason,
      },
      failureReasons: [supCheck.reason],
    };
  }

  // Extract strictly OBJECT-extrusion Z heights (ignoring support-only layers & purge Z moves!)
  const objectZLevels: number[] = [];
  let curZ: number | null = null;
  let curLayerHasObjectExtrusion = false;
  let curIsObjectType = false;
  const flushLayer = () => {
    if (curZ !== null && curZ > 0 && curLayerHasObjectExtrusion) {
      objectZLevels.push(curZ);
    }
  };

  let start = 0;
  const len = input.gcodeText.length;
  while (start < len) {
    let end = input.gcodeText.indexOf('\n', start);
    if (end === -1) end = len;
    const raw =
      end > start && input.gcodeText.charCodeAt(end - 1) === 13
        ? input.gcodeText.slice(start, end - 1)
        : input.gcodeText.slice(start, end);
    start = end + 1;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith(';Z:')) {
      flushLayer();
      const val = Number(trimmed.slice(3).trim());
      curZ = Number.isFinite(val) ? val : null;
      curLayerHasObjectExtrusion = false;
      curIsObjectType = false;
      continue;
    }
    if (trimmed.startsWith(';TYPE:') || trimmed.startsWith(';FEATURE:')) {
      const t = trimmed
        .slice(trimmed.indexOf(':') + 1)
        .trim()
        .toLowerCase();
      curIsObjectType =
        !t.includes('support') &&
        !t.includes('skirt') &&
        !t.includes('brim') &&
        !t.includes('prime') &&
        !t.includes('purge') &&
        !t.includes('custom');
      continue;
    }
    if (
      curIsObjectType &&
      (trimmed.startsWith('G1 ') || trimmed.startsWith('G2 ') || trimmed.startsWith('G3 ')) &&
      /\bE[+]?0*[1-9]|\bE\d*\.\d*[1-9]/.test(trimmed)
    ) {
      curLayerHasObjectExtrusion = true;
    }
  }
  flushLayer();

  const failureReasons: string[] = [];
  let monotonicTransitions = true;
  const deltas: Array<{ zMm: number; dhMm: number }> = [];
  for (let i = 1; i < objectZLevels.length; i++) {
    const dh = Math.round((objectZLevels[i] - objectZLevels[i - 1]) * 1000) / 1000;
    if (dh <= 0) monotonicTransitions = false;
    deltas.push({ zMm: objectZLevels[i], dhMm: dh });
  }

  const initLh = input.initialLayerHeightMm ?? input.baseLayerHeightMm;
  const bandsChecked = lhBands.map((band) => {
    const reqLocal = Number(band.overrides.layer_height);
    const inBandDh: number[] = [];
    const outBandDh: number[] = [];
    for (const d of deltas) {
      // Exclude 1-layer boundary transition (0.25mm margin) and initial layer from strict checks
      if (d.zMm <= initLh + 0.05) continue;
      if (d.zMm >= band.minZMm + 0.25 && d.zMm <= band.maxZMm - 0.05) {
        inBandDh.push(d.dhMm);
      } else if (d.zMm < band.minZMm - 0.25 || d.zMm > band.maxZMm + 0.25) {
        outBandDh.push(d.dhMm);
      }
    }

    const uniqueIn = [...new Set(inBandDh.map((h) => Math.round(h * 100) / 100))].sort((a, b) => a - b);
    const uniqueOut = [...new Set(outBandDh.map((h) => Math.round(h * 100) / 100))].sort((a, b) => a - b);

    const inBandMatchRatio =
      inBandDh.length > 0
        ? inBandDh.filter((h) => Math.abs(h - reqLocal) <= 0.025).length / inBandDh.length
        : 0;
    const outBandMatchRatio =
      outBandDh.length > 0
        ? outBandDh.filter((h) => Math.abs(h - input.baseLayerHeightMm) <= 0.025).length / outBandDh.length
        : 1;

    const inBandMatchesRequested = inBandDh.length > 0 && inBandMatchRatio >= 0.85;
    const outsideBandPreservesBase = outBandMatchRatio >= 0.85;
    const noGlobalLeakage =
      outBandDh.length === 0 ||
      Math.abs(reqLocal - input.baseLayerHeightMm) < 0.015 ||
      outBandDh.filter((h) => Math.abs(h - reqLocal) <= 0.015).length / outBandDh.length < 0.15;

    if (!inBandMatchesRequested) {
      failureReasons.push(
        `Band [${band.minZMm}..${band.maxZMm}mm] expected local layer_height=${reqLocal}mm but observed [${uniqueIn.join(', ')}mm]`,
      );
    }
    if (!outsideBandPreservesBase || !noGlobalLeakage) {
      failureReasons.push(
        `Band [${band.minZMm}..${band.maxZMm}mm] leaked outside Z-range: outside observed [${uniqueOut.join(', ')}mm] vs base=${input.baseLayerHeightMm}mm`,
      );
    }
    if (!monotonicTransitions) {
      failureReasons.push('Non-monotonic object Z-layer transition detected');
    }

    return {
      minZMm: band.minZMm,
      maxZMm: band.maxZMm,
      requestedLocalLayerHeightMm: reqLocal,
      observedInBandHeightsMm: uniqueIn,
      observedOutsideBandHeightsMm: uniqueOut,
      inBandMatchesRequested,
      outsideBandPreservesBase,
      noGlobalLeakage,
      monotonicTransitions,
    };
  });

  const effective = failureReasons.length === 0 && bandsChecked.length > 0;
  return {
    requested: true,
    supportedByEngine: true,
    effective,
    status: effective ? 'effective' : 'no_op',
    baseLayerHeightRequestedMm: input.baseLayerHeightMm,
    bandsChecked,
    supportCompatibility: {
      supportEnabled: input.supportEnabled,
      supportType: input.supportType,
      compatible: true,
      reason: supCheck.reason,
    },
    failureReasons,
  };
}

@Injectable()
export class CandidateEvaluationService {
  constructor(@Optional() private readonly evaluator?: IndependentEvaluationService) {}

  /**
   * Classifies a batch of candidate experiment records into canonical lifecycle states,
   * filters out duplicates / no-ops / unsupported / safety-rejected / failed runs from unique
   * experiment counts, and computes the full multi-objective Pareto frontier.
   */
  evaluateCandidateSet(input: {
    baselineNormalizedToolpathHash?: string | null;
    baselineConfigHash?: string | null;
    candidates: Array<{
      candidateId: string;
      archetype: CandidateArchetype;
      strategy: string;
      record?: VirtualExperimentRecordV2 | null;
      unsupportedReason?: string | null;
      localRefinementVerification?: LocalFineZVerificationResult | null;
      explicitState?: 'requested' | 'resolved';
    }>;
  }): CandidateSetEvaluationSummary {
    const countsByLifecycleStatus: Record<CandidateLifecycleStatus, number> = {
      requested: 0,
      resolved: 0,
      effective: 0,
      no_op: 0,
      duplicate: 0,
      unsupported: 0,
      safety_rejected: 0,
      slice_failure: 0,
    };

    const seenReproKeyOwner = new Map<string, string>();
    const seenToolpathHashOwner = new Map<string, string>();
    let observedBaselineExecHash: string | null = null;
    const entries: EvaluatedCandidateEntry[] = [];

    for (const c of input.candidates) {
      const rec = c.record ?? null;

      if (c.unsupportedReason || c.localRefinementVerification?.status === 'unsupported') {
        const reason =
          c.unsupportedReason ??
          c.localRefinementVerification?.failureReasons.join('; ') ??
          'Unsupported engine/strategy combination';
        countsByLifecycleStatus.unsupported++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: 'unsupported',
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason: reason,
          reproducibilityKey: rec?.reproducibilityKey ?? '',
          normalizedToolpathHash: rec?.measurementReport?.normalizedToolpathHash ?? null,
          localRefinementVerification: c.localRefinementVerification ?? null,
          evaluation: null,
          measurement: null,
          physicalQcStatus: 'UNKNOWN',
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      if (!rec) {
        const st: CandidateLifecycleStatus = c.explicitState ?? 'requested';
        countsByLifecycleStatus[st]++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: st,
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason: `Candidate is in pre-execution state "${st}"`,
          reproducibilityKey: '',
          normalizedToolpathHash: null,
          localRefinementVerification: null,
          evaluation: null,
          measurement: null,
          physicalQcStatus: 'UNKNOWN',
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      const normHash = rec.measurementReport?.normalizedToolpathHash ?? null;
      const execHash = rec.measurementReport?.identities?.fullExecutableToolpathHash ?? normHash;
      if (c.archetype === 'baseline_replay' && execHash && !observedBaselineExecHash) {
        observedBaselineExecHash = execHash;
      }
      const baselineCompareHash =
        observedBaselineExecHash ?? input.baselineNormalizedToolpathHash ?? null;
      const physQc = rec.physicalQcStatus;

      // 1. True Safety Rejection (pre-slice Tier 1/2 block, explicit safety blocking issues, or post-slice Tier-3 fail)
      // IMPORTANT: An OrcaSlicer runtime crash/parameter error (tier12Passed=true, safetyBlockingIssues=[], non-safety
      // sliceFailureReason) where Tier 3 never ran MUST be classified as `slice_failure`, NEVER `safety_rejected`!
      const isSafetyFailureReason = Boolean(
        rec.sliceFailureReason?.startsWith('PRE_SLICE_SAFETY_BLOCK:') ||
          rec.sliceFailureReason?.startsWith('Blocked by Pre-Slicing Hardware Safety Gate:'),
      );
      const isSafetyRejected =
        !rec.validationResult.tier12Passed ||
        rec.validationResult.safetyBlockingIssues.length > 0 ||
        isSafetyFailureReason ||
        (!rec.sliceFailureReason && !rec.validationResult.tier3Passed);
      if (isSafetyRejected) {
        countsByLifecycleStatus.safety_rejected++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: 'safety_rejected',
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason:
            rec.sliceFailureReason ??
            rec.validationResult.safetyBlockingIssues.join('; ') ??
            'Blocked by Hardware Safety Gate',
          reproducibilityKey: rec.reproducibilityKey,
          normalizedToolpathHash: normHash,
          localRefinementVerification: c.localRefinementVerification ?? null,
          evaluation: rec.evaluationReport,
          measurement: rec.measurementReport,
          physicalQcStatus: physQc,
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      // 2. Slice failure (worker error, timeout, or engine crash)
      if (rec.sliceFailureReason || !rec.measurementReport || !rec.evaluationReport) {
        countsByLifecycleStatus.slice_failure++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: 'slice_failure',
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason: rec.sliceFailureReason ?? 'Missing measurement/evaluation output',
          reproducibilityKey: rec.reproducibilityKey,
          normalizedToolpathHash: normHash,
          localRefinementVerification: c.localRefinementVerification ?? null,
          evaluation: rec.evaluationReport,
          measurement: rec.measurementReport,
          physicalQcStatus: physQc,
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      // 3. Local refinement requested but effective G-code Z-levels did NOT change -> NO-OP (NEVER success!)
      if (c.localRefinementVerification?.requested && !c.localRefinementVerification.effective) {
        countsByLifecycleStatus.no_op++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: 'no_op',
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason: `Local refinement ineffective: ${c.localRefinementVerification.failureReasons.join('; ')}`,
          reproducibilityKey: rec.reproducibilityKey,
          normalizedToolpathHash: normHash,
          localRefinementVerification: c.localRefinementVerification,
          evaluation: rec.evaluationReport,
          measurement: rec.measurementReport,
          physicalQcStatus: physQc,
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      // 4. Duplicate detection (same reproducibilityKey OR identical executable toolpath identity to an earlier candidate)
      const dupRepro = seenReproKeyOwner.get(rec.reproducibilityKey) ?? null;
      const dupHash = execHash ? (seenToolpathHashOwner.get(execHash) ?? null) : null;
      if (dupRepro || dupHash) {
        const owner = dupRepro ?? dupHash!;
        // If a non-baseline candidate produced the EXACT same executable G-code as baseline, distinguish no_op vs duplicate
        const isBaselineNoOp =
          c.archetype !== 'baseline_replay' &&
          baselineCompareHash &&
          execHash === baselineCompareHash;
        if (isBaselineNoOp) {
          countsByLifecycleStatus.no_op++;
          entries.push({
            candidateId: c.candidateId,
            archetype: c.archetype,
            strategy: c.strategy,
            lifecycleStatus: 'no_op',
            countsAsUniqueExperiment: false,
            duplicateOfCandidateId: owner,
            statusReason: `Requested patches produced identical executable G-code (${execHash?.slice(0, 12)}) to baseline "${owner}"`,
            reproducibilityKey: rec.reproducibilityKey,
            normalizedToolpathHash: normHash,
            localRefinementVerification: c.localRefinementVerification ?? null,
            evaluation: rec.evaluationReport,
            measurement: rec.measurementReport,
            physicalQcStatus: physQc,
            paretoRank: null,
            dominatedByCandidateIds: [],
          });
        } else {
          countsByLifecycleStatus.duplicate++;
          entries.push({
            candidateId: c.candidateId,
            archetype: c.archetype,
            strategy: c.strategy,
            lifecycleStatus: 'duplicate',
            countsAsUniqueExperiment: false,
            duplicateOfCandidateId: owner,
            statusReason: dupRepro
              ? `Exact duplicate reproducibilityKey of "${owner}"`
              : `Identical normalizedToolpathHash (${normHash?.slice(0, 12)}) to "${owner}"`,
            reproducibilityKey: rec.reproducibilityKey,
            normalizedToolpathHash: normHash,
            localRefinementVerification: c.localRefinementVerification ?? null,
            evaluation: rec.evaluationReport,
            measurement: rec.measurementReport,
            physicalQcStatus: physQc,
            paretoRank: null,
            dominatedByCandidateIds: [],
          });
        }
        continue;
      }

      // 5. Non-baseline candidate with zero executable G-code delta vs baseline -> no_op
      if (
        c.archetype !== 'baseline_replay' &&
        baselineCompareHash &&
        execHash &&
        execHash === baselineCompareHash
      ) {
        countsByLifecycleStatus.no_op++;
        entries.push({
          candidateId: c.candidateId,
          archetype: c.archetype,
          strategy: c.strategy,
          lifecycleStatus: 'no_op',
          countsAsUniqueExperiment: false,
          duplicateOfCandidateId: null,
          statusReason: `Executable toolpath identity matches baseline (${execHash.slice(0, 12)}); zero effective G-code change`,
          reproducibilityKey: rec.reproducibilityKey,
          normalizedToolpathHash: normHash,
          localRefinementVerification: c.localRefinementVerification ?? null,
          evaluation: rec.evaluationReport,
          measurement: rec.measurementReport,
          physicalQcStatus: physQc,
          paretoRank: null,
          dominatedByCandidateIds: [],
        });
        continue;
      }

      // 6. Valid, distinct, effective candidate!
      seenReproKeyOwner.set(rec.reproducibilityKey, c.candidateId);
      if (execHash) seenToolpathHashOwner.set(execHash, c.candidateId);
      countsByLifecycleStatus.effective++;
      entries.push({
        candidateId: c.candidateId,
        archetype: c.archetype,
        strategy: c.strategy,
        lifecycleStatus: 'effective',
        countsAsUniqueExperiment: true,
        duplicateOfCandidateId: null,
        statusReason: 'Distinct, safety-verified effective candidate',
        reproducibilityKey: rec.reproducibilityKey,
        normalizedToolpathHash: normHash,
        localRefinementVerification: c.localRefinementVerification ?? null,
        evaluation: rec.evaluationReport,
        measurement: rec.measurementReport,
        physicalQcStatus: physQc,
        paretoRank: null,
        dominatedByCandidateIds: [],
      });
    }

    // Multi-objective Pareto frontier over ALL distinct effective candidates (preserves ALL non-dominated trade-offs!)
    const evalSvc = this.evaluator ?? new IndependentEvaluationService();
    const effectiveEntries = entries.filter((e) => e.countsAsUniqueExperiment && e.evaluation);
    for (let i = 0; i < effectiveEntries.length; i++) {
      const a = effectiveEntries[i];
      for (let j = 0; j < effectiveEntries.length; j++) {
        if (i === j) continue;
        const b = effectiveEntries[j];
        const cmp: ParetoComparisonResult = evalSvc.compareCandidatesPareto(b.evaluation!, a.evaluation!);
        if (cmp.dominance === 'candidate_a_dominates') {
          a.dominatedByCandidateIds.push(b.candidateId);
        }
      }
      a.paretoRank = a.dominatedByCandidateIds.length === 0 ? 1 : 2;
    }

    const paretoFrontierCandidateIds = effectiveEntries
      .filter((e) => e.paretoRank === 1)
      .map((e) => e.candidateId);

    return {
      totalCandidatesSubmitted: input.candidates.length,
      countsByLifecycleStatus,
      validUniqueEffectiveCount: effectiveEntries.length,
      excludedDuplicateCount: countsByLifecycleStatus.duplicate,
      excludedNoOpCount: countsByLifecycleStatus.no_op,
      excludedUnsupportedCount: countsByLifecycleStatus.unsupported,
      excludedSafetyRejectedCount: countsByLifecycleStatus.safety_rejected,
      excludedSliceFailureCount: countsByLifecycleStatus.slice_failure,
      paretoFrontierCandidateIds,
      allPhysicalQcUnknownWarning: effectiveEntries.every((e) => e.physicalQcStatus === 'UNKNOWN'),
      entries,
    };
  }
}
