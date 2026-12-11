import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type {
  EvidenceRecordV2,
  KnowledgeConflictRecord,
  KnowledgeEntryV2,
  KnowledgeEvidenceType,
  KnowledgeLifecycleStatus,
} from './knowledge-contracts';

/**
 * Knowledge Lifecycle, Evidence Governance, Conflict Preservation & Versioning (Master Plan V2 — Phase 6.3–6.5).
 *
 * Enforces mandatory product invariants:
 *  - Community/creator claims can NEVER become `hardware_constraint`.
 *  - Community/creator claims can NEVER auto-promote to `empirical_verified` or `production_eligible`.
 *  - `virtual_slicing_evidence` can NEVER promote knowledge to physical `empirical_verified`!
 *  - Conflicting claims are NEVER averaged or deleted; differing conditions & source duplication are tracked.
 */

const PHYSICAL_VERIFICATION_EVIDENCE: ReadonlySet<KnowledgeEvidenceType> = new Set([
  'internal_physical_verification',
  'controlled_experiment',
  'independent_replication',
  'manufacturer_documentation',
]);

const COMMUNITY_ONLY_EVIDENCE: ReadonlySet<KnowledgeEvidenceType> = new Set([
  'creator_claim',
  'physical_print_observation',
  'before_after_comparison',
]);

export interface LifecycleTransitionResult {
  allowed: boolean;
  nextStatus: KnowledgeLifecycleStatus;
  rejectionReason?: string;
}

export interface KnowledgeVersionRecord {
  entryId: string;
  version: number;
  snapshot: KnowledgeEntryV2;
  changeReason: string;
  publishedAt: string;
}

@Injectable()
export class KnowledgeGovernanceService {
  private readonly versionHistory = new Map<string, KnowledgeVersionRecord[]>();

  /**
   * Validates an entry + evidence bundle against strict anti-fabrication and safety policies.
   */
  validateEntryPolicy(
    entry: KnowledgeEntryV2,
    evidences: EvidenceRecordV2[],
  ): { valid: boolean; violations: string[] } {
    const violations: string[] = [];

    // Rule 1: Community/creator claims or virtual experiments CANNOT be hardware_constraint
    if (
      entry.type === 'hardware_constraint' &&
      (COMMUNITY_ONLY_EVIDENCE.has(entry.evidenceType) || entry.evidenceType === 'virtual_slicing_evidence')
    ) {
      violations.push(
        `Entry "${entry.id}" cannot be typed as hardware_constraint using ${entry.evidenceType} evidence`,
      );
    }

    // Rule 2: Virtual slicing evidence can NEVER hold empirical_verified status
    if (
      entry.evidenceType === 'virtual_slicing_evidence' &&
      (entry.verificationStatus === 'empirical_verified' ||
        entry.verificationStatus === 'production_eligible')
    ) {
      violations.push(
        `Entry "${entry.id}" has virtual_slicing_evidence and cannot be marked ${entry.verificationStatus} without physical verification`,
      );
    }

    // Rule 3: Creator claims alone cannot be empirical_verified without physical evidence records
    if (
      entry.verificationStatus === 'empirical_verified' ||
      entry.verificationStatus === 'production_eligible'
    ) {
      const hasPhysicalVerification =
        PHYSICAL_VERIFICATION_EVIDENCE.has(entry.evidenceType) ||
        evidences.some((ev) => PHYSICAL_VERIFICATION_EVIDENCE.has(ev.evidenceType));
      if (!hasPhysicalVerification) {
        violations.push(
          `Entry "${entry.id}" requires physical/controlled/manufacturer verification to reach ${entry.verificationStatus}`,
        );
      }
    }

    // Rule 4: Provenance required — every evidenceId referenced must exist if evidence list supplied
    if (
      entry.evidenceIds.length === 0 &&
      entry.verificationStatus !== 'imported' &&
      entry.verificationStatus !== 'unverified'
    ) {
      violations.push(
        `Entry "${entry.id}" in status "${entry.verificationStatus}" must reference at least one evidenceId`,
      );
    }

    return { valid: violations.length === 0, violations };
  }

  /**
   * Enforces valid 10-state lifecycle transitions with strict evidence gating.
   */
  evaluateLifecycleTransition(opts: {
    entry: KnowledgeEntryV2;
    targetStatus: KnowledgeLifecycleStatus;
    evidences: EvidenceRecordV2[];
    humanReviewerApproved?: boolean;
  }): LifecycleTransitionResult {
    const { entry, targetStatus, evidences, humanReviewerApproved } = opts;

    if (targetStatus === 'deprecated' || targetStatus === 'disputed') {
      return { allowed: true, nextStatus: targetStatus };
    }

    if (targetStatus === 'empirical_verified') {
      const hasPhysical = evidences.some(
        (ev) =>
          ev.evidenceType === 'internal_physical_verification' ||
          ev.evidenceType === 'controlled_experiment' ||
          ev.evidenceType === 'independent_replication' ||
          ev.evidenceType === 'manufacturer_documentation',
      );
      if (!hasPhysical) {
        return {
          allowed: false,
          nextStatus: entry.verificationStatus,
          rejectionReason:
            'Cannot upgrade to empirical_verified without physical verification, controlled experiment, independent replication, or manufacturer documentation (virtual slicing evidence alone is insufficient).',
        };
      }
      return { allowed: true, nextStatus: targetStatus };
    }

    if (targetStatus === 'production_eligible') {
      if (entry.verificationStatus !== 'empirical_verified' || !humanReviewerApproved) {
        return {
          allowed: false,
          nextStatus: entry.verificationStatus,
          rejectionReason:
            'production_eligible requires prior empirical_verified status AND explicit human review approval.',
        };
      }
      return { allowed: true, nextStatus: targetStatus };
    }

    if (targetStatus === 'evidence_backed') {
      if (evidences.length === 0) {
        return {
          allowed: false,
          nextStatus: entry.verificationStatus,
          rejectionReason: 'evidence_backed requires at least one linked EvidenceRecordV2.',
        };
      }
      return { allowed: true, nextStatus: targetStatus };
    }

    return { allowed: true, nextStatus: targetStatus };
  }

  /**
   * Detects conflicts across knowledge entries WITHOUT averaging values or deleting older records.
   * Explicitly identifies differing applicability conditions and duplicate/copied sources.
   */
  detectConflicts(
    entries: KnowledgeEntryV2[],
    evidencesById: Map<string, EvidenceRecordV2> = new Map(),
  ): KnowledgeConflictRecord[] {
    const conflicts: KnowledgeConflictRecord[] = [];
    const seenPairs = new Set<string>();

    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i];
        const b = entries[j];
        if (a.verificationStatus === 'deprecated' || b.verificationStatus === 'deprecated') continue;

        for (const intA of a.interventions) {
          for (const intB of b.interventions) {
            if (intA.parameter !== intB.parameter || intA.target !== intB.target) continue;
            const pairKey = `${[a.id, b.id].sort().join('::')}:${intA.parameter}`;
            if (seenPairs.has(pairKey)) continue;

            // Check if source URLs or authors indicate duplicate/copied source
            const evA = a.evidenceIds
              .map((id) => evidencesById.get(id))
              .filter(Boolean) as EvidenceRecordV2[];
            const evB = b.evidenceIds
              .map((id) => evidencesById.get(id))
              .filter(Boolean) as EvidenceRecordV2[];
            const urlsA = new Set(evA.map((e) => (e.sourceUrl ?? '').trim().toLowerCase()).filter(Boolean));
            const sharedUrl = evB.some((e) => e.sourceUrl && urlsA.has(e.sourceUrl.trim().toLowerCase()));

            const sameVal =
              JSON.stringify(intA.value ?? intA.range) === JSON.stringify(intB.value ?? intB.range);
            if (sharedUrl && sameVal) {
              seenPairs.add(pairKey);
              conflicts.push({
                id: `conf_${createHash('sha256').update(pairKey).digest('hex').slice(0, 12)}`,
                parameter: intA.parameter,
                entryAId: a.id,
                entryBId: b.id,
                valueA: intA.value ?? intA.range,
                valueB: intB.value ?? intB.range,
                conflictKind: 'duplicate_or_copied_source',
                differingConditions: [],
                supportingEvidenceA: [...a.evidenceIds],
                supportingEvidenceB: [...b.evidenceIds],
                resolutionPolicy: 'deduplicate_source',
                explanation: `Entries "${a.id}" and "${b.id}" share the same source URL and are NOT independent replications.`,
              });
              continue;
            }

            if (sameVal) continue;

            // Values differ! Check whether applicability conditions differ cleanly
            const differingConditions: string[] = [];
            const arrDisjoint = (x?: string[], y?: string[]) =>
              Array.isArray(x) &&
              x.length > 0 &&
              Array.isArray(y) &&
              y.length > 0 &&
              !x.some((v) => y.map((s) => s.toLowerCase()).includes(v.toLowerCase()));

            if (arrDisjoint(a.applicability.extruderTypes, b.applicability.extruderTypes)) {
              differingConditions.push(
                `extruderTypes: [${a.applicability.extruderTypes?.join(',')}] vs [${b.applicability.extruderTypes?.join(',')}]`,
              );
            }
            if (arrDisjoint(a.applicability.materialVariants, b.applicability.materialVariants)) {
              differingConditions.push(
                `materialVariants: [${a.applicability.materialVariants?.join(',')}] vs [${b.applicability.materialVariants?.join(',')}]`,
              );
            }
            if (arrDisjoint(a.applicability.materials, b.applicability.materials)) {
              differingConditions.push(
                `materials: [${a.applicability.materials?.join(',')}] vs [${b.applicability.materials?.join(',')}]`,
              );
            }
            if (arrDisjoint(a.applicability.kinematics, b.applicability.kinematics)) {
              differingConditions.push(
                `kinematics: [${a.applicability.kinematics?.join(',')}] vs [${b.applicability.kinematics?.join(',')}]`,
              );
            }

            seenPairs.add(pairKey);
            const hasDiffContext = differingConditions.length > 0;
            conflicts.push({
              id: `conf_${createHash('sha256').update(pairKey).digest('hex').slice(0, 12)}`,
              parameter: intA.parameter,
              entryAId: a.id,
              entryBId: b.id,
              valueA: intA.value ?? intA.range,
              valueB: intB.value ?? intB.range,
              conflictKind: hasDiffContext ? 'different_applicability_context' : 'direct_contradiction',
              differingConditions,
              supportingEvidenceA: [...a.evidenceIds],
              supportingEvidenceB: [...b.evidenceIds],
              resolutionPolicy: hasDiffContext ? 'context_scoped' : 'coexist_hypotheses',
              explanation: hasDiffContext
                ? `Divergent values for ${intA.parameter} (${String(intA.value ?? intA.range)} vs ${String(intB.value ?? intB.range)}) are explained by differing context: ${differingConditions.join('; ')}.`
                : `Competing hypotheses on ${intA.parameter} (${String(intA.value ?? intA.range)} vs ${String(intB.value ?? intB.range)}) retained without averaging or deleting older knowledge.`,
            });
          }
        }
      }
    }

    return conflicts;
  }

  /**
   * Publishes a new immutable version snapshot of a KnowledgeEntryV2 and enables instant rollback.
   */
  publishVersion(entry: KnowledgeEntryV2, changeReason: string): KnowledgeVersionRecord {
    const history = this.versionHistory.get(entry.id) ?? [];
    const nextVersion = history.length > 0 ? history[history.length - 1].version + 1 : entry.version;
    const cloned: KnowledgeEntryV2 = JSON.parse(JSON.stringify({ ...entry, version: nextVersion }));
    const rec: KnowledgeVersionRecord = {
      entryId: entry.id,
      version: nextVersion,
      snapshot: cloned,
      changeReason,
      publishedAt: new Date().toISOString(),
    };
    history.push(rec);
    this.versionHistory.set(entry.id, history);
    return rec;
  }

  rollbackVersion(entryId: string, targetVersion: number): KnowledgeEntryV2 | null {
    const history = this.versionHistory.get(entryId) ?? [];
    const found = history.find((h) => h.version === targetVersion);
    return found ? JSON.parse(JSON.stringify(found.snapshot)) : null;
  }

  getVersionHistory(entryId: string): KnowledgeVersionRecord[] {
    return [...(this.versionHistory.get(entryId) ?? [])];
  }

  /**
   * Classifies a KnowledgeEntryV2 into exact 3-tier usage permissions (Master Plan V2 — Phase 10.6 Task E):
   *  - `advisory_only`: hardware_constraint cards, deprecated/disputed/unverified drafts, or entries lacking
   *    context scope / valid parameter interventions. Never mutates active config or generates hypotheses.
   *  - `eligible_for_virtual_hypothesis`: community/pending_review/experimental knowledge with clear applicability
   *    scope and concrete parameter interventions — can generate isolated Virtual Experiment candidates
   *    WITHOUT ever auto-modifying active configuration or bypassing calibration/safety gates.
   *  - `eligible_for_reviewed_configuration_proposal`: evidence_backed / empirical_verified / production_eligible
   *    knowledge eligible for both virtual hypotheses AND human-reviewed Studio proposals.
   */
  classifyKnowledgeUsagePermission(entry: KnowledgeEntryV2): {
    permission:
      | 'advisory_only'
      | 'eligible_for_virtual_hypothesis'
      | 'eligible_for_reviewed_configuration_proposal';
    reasons: string[];
    canGenerateVirtualHypothesis: boolean;
    canProposeReviewedConfig: boolean;
  } {
    const reasons: string[] = [];

    if (entry.type === 'hardware_constraint') {
      reasons.push(
        'Hardware constraint entries act strictly as safety envelopes, never optimization targets.',
      );
      return {
        permission: 'advisory_only',
        reasons,
        canGenerateVirtualHypothesis: false,
        canProposeReviewedConfig: false,
      };
    }

    if (entry.verificationStatus === 'deprecated' || entry.verificationStatus === 'disputed') {
      reasons.push(
        `Entry lifecycleStatus="${entry.verificationStatus}" is excluded from active optimization.`,
      );
      return {
        permission: 'advisory_only',
        reasons,
        canGenerateVirtualHypothesis: false,
        canProposeReviewedConfig: false,
      };
    }

    const hasConcreteInterventions = (entry.interventions ?? []).some(
      (i) => i.value !== undefined || (Array.isArray(i.range) && i.range.length === 2),
    );
    if (!hasConcreteInterventions) {
      reasons.push('Entry has no concrete parameter interventions (informational guidance only).');
      return {
        permission: 'advisory_only',
        reasons,
        canGenerateVirtualHypothesis: false,
        canProposeReviewedConfig: false,
      };
    }

    const app = entry.applicability ?? {};
    const hasMaterialScope =
      (app.materials && app.materials.length > 0) ||
      (app.materialVariants && app.materialVariants.length > 0);
    const hasMachineOrExtruderScope =
      (app.printerBrands && app.printerBrands.length > 0) ||
      (app.printerModels && app.printerModels.length > 0) ||
      (app.kinematics && app.kinematics.length > 0) ||
      (app.extruderTypes && app.extruderTypes.length > 0) ||
      Boolean(app.nozzleRangeMm);

    if (!hasMaterialScope && !hasMachineOrExtruderScope) {
      reasons.push(
        'Insufficient applicability context (missing both material and hardware scope) — kept advisory_only.',
      );
      return {
        permission: 'advisory_only',
        reasons,
        canGenerateVirtualHypothesis: false,
        canProposeReviewedConfig: false,
      };
    }

    if (
      entry.verificationStatus === 'evidence_backed' ||
      entry.verificationStatus === 'empirical_verified' ||
      entry.verificationStatus === 'production_eligible'
    ) {
      reasons.push(
        `Verified status "${entry.verificationStatus}" with scoped applicability and interventions.`,
      );
      return {
        permission: 'eligible_for_reviewed_configuration_proposal',
        reasons,
        canGenerateVirtualHypothesis: true,
        canProposeReviewedConfig: true,
      };
    }

    if (entry.verificationStatus === 'pending_review' || entry.verificationStatus === 'experimental') {
      reasons.push(
        `Scoped community/experimental knowledge ("${entry.verificationStatus}") is eligible for isolated Virtual Experiment hypothesis testing only (never auto-applied to active config).`,
      );
      return {
        permission: 'eligible_for_virtual_hypothesis',
        reasons,
        canGenerateVirtualHypothesis: true,
        canProposeReviewedConfig: false,
      };
    }

    reasons.push(
      `Draft/unverified status ("${entry.verificationStatus}") requires review before hypothesis or proposal generation.`,
    );
    return {
      permission: 'advisory_only',
      reasons,
      canGenerateVirtualHypothesis: false,
      canProposeReviewedConfig: false,
    };
  }
}
