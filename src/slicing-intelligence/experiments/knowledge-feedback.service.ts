import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type {
  EvidenceRecordV2,
  KnowledgeEntryV2,
  KnowledgeLifecycleStatus,
} from '../knowledge/knowledge-contracts';
import {
  KnowledgeGovernanceService,
  type KnowledgeVersionRecord,
} from '../knowledge/knowledge-governance.service';
import type { VirtualExperimentRecordV2 } from './experiment-contracts';

/**
 * Evidence-Based Knowledge Feedback Contract (Master Plan V2 — Phase 9.6).
 *
 * Implements ALL 7 standardized feedback interfaces:
 *   1. recordVirtualExperiment()
 *   2. recordPhysicalPrintOutcome()
 *   3. attachEvidenceToKnowledge()
 *   4. proposeKnowledgeUpdate()
 *   5. reviewKnowledgeUpdate()
 *   6. publishKnowledgeVersion()
 *   7. rollbackKnowledgeVersion()
 *
 * Strictly enforces epistemic boundaries:
 *   - Virtual experiments ONLY validate slicing, toolpath, and predicted cost claims.
 *   - Virtual experiments NEVER promote knowledge to physical `empirical_verified` or `production_eligible`.
 *   - Optimizer self-scores NEVER auto-confirm or auto-publish knowledge!
 *   - Every update goes through human review + versioned snapshot + deterministic rollback.
 */

export interface PhysicalPrintOutcomeInput {
  printJobId: string;
  experimentId?: string | null;
  printerId: string;
  printerBrand: string;
  printerModel: string;
  materialVariant: string;
  nozzleDiameterMm: number;
  qcStatus: 'PASS' | 'FAIL' | 'PARTIAL';
  inspector: string;
  actualPrintTimeSec?: number | null;
  actualMaterialGrams?: number | null;
  dimensionalErrorMm?: number | null;
  defectTagsObserved: string[];
  failureCause?: string | null;
  photoUrls?: string[];
  notes?: string | null;
  recordedAt?: string;
}

export interface StoredPhysicalPrintOutcome extends PhysicalPrintOutcomeInput {
  id: string;
  recordedAt: string;
}

export interface KnowledgeUpdateProposal {
  proposalId: string;
  knowledgeEntryId: string;
  proposedBy: string;
  evidenceTypeBasis: EvidenceRecordV2['evidenceType'];
  supportingEvidenceIds: string[];
  proposedChanges: Partial<
    Pick<
      KnowledgeEntryV2,
      'description' | 'interventions' | 'expectedEffects' | 'verificationStatus' | 'confidence'
    >
  >;
  rationale: string;
  status: 'pending_review' | 'approved' | 'rejected';
  reviewedBy: string | null;
  reviewNotes: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

@Injectable()
export class KnowledgeFeedbackService {
  private readonly virtualExperiments = new Map<string, VirtualExperimentRecordV2>();
  private readonly physicalOutcomes = new Map<string, StoredPhysicalPrintOutcome>();
  private readonly knowledgeEntries = new Map<string, KnowledgeEntryV2>();
  private readonly evidences = new Map<string, EvidenceRecordV2>();
  private readonly proposals = new Map<string, KnowledgeUpdateProposal>();
  private readonly versionSnapshots = new Map<string, KnowledgeVersionRecord[]>();

  constructor(private readonly governance: KnowledgeGovernanceService) {}

  registerKnowledgeEntry(entry: KnowledgeEntryV2): void {
    this.knowledgeEntries.set(entry.id, structuredClone(entry));
    const history = this.versionSnapshots.get(entry.id) ?? [];
    if (!history.some((h) => h.version === entry.version)) {
      const snap = this.governance.publishVersion(entry, 'Initial registration snapshot');
      history.push(snap);
      this.versionSnapshots.set(entry.id, history);
    }
  }

  getKnowledgeEntry(entryId: string): KnowledgeEntryV2 | null {
    return this.knowledgeEntries.get(entryId) ?? null;
  }

  getVersionHistory(entryId: string): KnowledgeVersionRecord[] {
    return [...(this.versionSnapshots.get(entryId) ?? [])];
  }

  /**
   * 1. Records a virtual slicing experiment strictly inside the Virtual Experiment store
   *    (NEVER writes to Physical Print store; ALWAYS preserves physicalQcStatus='UNKNOWN').
   */
  recordVirtualExperiment(record: VirtualExperimentRecordV2): {
    stored: boolean;
    experimentId: string;
    reproducibilityKey: string;
    epistemicTier: 'virtual_slicing_only';
  } {
    if (record.physicalQcStatus !== 'UNKNOWN') {
      throw new Error(
        `Virtual experiment "${record.experimentId}" cannot carry physicalQcStatus="${record.physicalQcStatus}"; physical prints must use recordPhysicalPrintOutcome()`,
      );
    }
    this.virtualExperiments.set(record.experimentId, record);
    return {
      stored: true,
      experimentId: record.experimentId,
      reproducibilityKey: record.reproducibilityKey,
      epistemicTier: 'virtual_slicing_only',
    };
  }

  /**
   * 2. Records a genuine physical print QC outcome in the separate Physical Print store.
   */
  recordPhysicalPrintOutcome(input: PhysicalPrintOutcomeInput): StoredPhysicalPrintOutcome {
    const id = `phys_${createHash('sha256')
      .update(`${input.printJobId}|${input.inspector}|${input.qcStatus}`)
      .digest('hex')
      .slice(0, 14)}`;
    const stored: StoredPhysicalPrintOutcome = {
      ...input,
      id,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    };
    this.physicalOutcomes.set(id, stored);
    return stored;
  }

  /**
   * 3. Attaches a structured EvidenceRecordV2 to an existing KnowledgeEntryV2 with strict provenance.
   *    NEVER auto-promotes verificationStatus!
   */
  attachEvidenceToKnowledge(
    knowledgeEntryId: string,
    evidence: EvidenceRecordV2,
  ): { ok: boolean; error?: string; entry?: KnowledgeEntryV2 } {
    const entry = this.knowledgeEntries.get(knowledgeEntryId);
    if (!entry) {
      return { ok: false, error: `Knowledge entry "${knowledgeEntryId}" not found` };
    }
    this.evidences.set(evidence.id, evidence);
    if (!entry.evidenceIds.includes(evidence.id)) {
      entry.evidenceIds = [...entry.evidenceIds, evidence.id];
    }
    if (!evidence.relatedKnowledgeIds.includes(knowledgeEntryId)) {
      evidence.relatedKnowledgeIds = [...evidence.relatedKnowledgeIds, knowledgeEntryId];
    }
    this.knowledgeEntries.set(knowledgeEntryId, entry);
    return { ok: true, entry };
  }

  /**
   * 4. Creates a pending_review KnowledgeUpdateProposal — BLOCKS virtual-to-physical promotion
   *    and BLOCKS optimizer self-score self-confirmation!
   */
  proposeKnowledgeUpdate(input: {
    knowledgeEntryId: string;
    proposedBy: string;
    evidenceTypeBasis: EvidenceRecordV2['evidenceType'];
    supportingEvidenceIds: string[];
    proposedChanges: KnowledgeUpdateProposal['proposedChanges'];
    rationale: string;
    /** Explicit guard against self-confirming via optimizer predicted score */
    basedSolelyOnOptimizerScore?: boolean;
  }): { ok: boolean; proposal?: KnowledgeUpdateProposal; rejectionReason?: string } {
    const entry = this.knowledgeEntries.get(input.knowledgeEntryId);
    if (!entry) {
      return { ok: false, rejectionReason: `Knowledge entry "${input.knowledgeEntryId}" not found` };
    }
    if (input.basedSolelyOnOptimizerScore) {
      return {
        ok: false,
        rejectionReason:
          'Governance block: Optimizer self-generated quality scores cannot confirm or update knowledge entries',
      };
    }
    if (input.supportingEvidenceIds.length === 0) {
      return {
        ok: false,
        rejectionReason: 'At least one supporting evidenceId is required to propose a knowledge update',
      };
    }

    // Check lifecycle transition legality BEFORE accepting proposal!
    const targetStatus: KnowledgeLifecycleStatus | undefined = input.proposedChanges.verificationStatus;
    if (targetStatus) {
      const basisEvidences: EvidenceRecordV2[] = input.supportingEvidenceIds.map(
        (id) =>
          this.evidences.get(id) ?? {
            id,
            evidenceType: input.evidenceTypeBasis,
            sourceUrl: null,
            authorCreator: input.proposedBy,
            publicationDate: null,
            timestampOrLocation: null,
            extractedClaim: input.rationale,
            originalReportedConfig: null,
            observedOutcome: null,
            missingInformation: [],
            extractionVersion: '2.0.0',
            relatedKnowledgeIds: [input.knowledgeEntryId],
            isIndependentReplication: input.evidenceTypeBasis === 'independent_replication',
          },
      );
      const transition = this.governance.evaluateLifecycleTransition({
        entry,
        targetStatus,
        evidences: basisEvidences,
        humanReviewerApproved: true, // checked for structural legality; still awaits human review below!
      });
      if (!transition.allowed) {
        return { ok: false, rejectionReason: transition.rejectionReason };
      }
    }

    const proposalId = `kprop_${createHash('sha256')
      .update(`${input.knowledgeEntryId}|${input.proposedBy}|${Date.now()}|${input.rationale}`)
      .digest('hex')
      .slice(0, 14)}`;

    const proposal: KnowledgeUpdateProposal = {
      proposalId,
      knowledgeEntryId: input.knowledgeEntryId,
      proposedBy: input.proposedBy,
      evidenceTypeBasis: input.evidenceTypeBasis,
      supportingEvidenceIds: [...new Set(input.supportingEvidenceIds)],
      proposedChanges: { ...input.proposedChanges },
      rationale: input.rationale,
      status: 'pending_review',
      reviewedBy: null,
      reviewNotes: null,
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    };
    this.proposals.set(proposalId, proposal);
    return { ok: true, proposal };
  }

  /**
   * 5. Human review gate for a pending knowledge update proposal.
   */
  reviewKnowledgeUpdate(
    proposalId: string,
    decision: { approved: boolean; reviewerId: string; reviewNotes: string },
  ): { ok: boolean; proposal?: KnowledgeUpdateProposal; error?: string } {
    const prop = this.proposals.get(proposalId);
    if (!prop) return { ok: false, error: `Proposal "${proposalId}" not found` };
    if (prop.status !== 'pending_review') {
      return { ok: false, error: `Proposal "${proposalId}" already reviewed (${prop.status})` };
    }
    prop.status = decision.approved ? 'approved' : 'rejected';
    prop.reviewedBy = decision.reviewerId;
    prop.reviewNotes = decision.reviewNotes;
    prop.reviewedAt = new Date().toISOString();
    this.proposals.set(proposalId, prop);
    return { ok: true, proposal: prop };
  }

  /**
   * 6. Publishes an approved proposal as a new immutable version snapshot.
   */
  publishKnowledgeVersion(input: { proposalId: string; authorId: string; changeReason: string }): {
    ok: boolean;
    entry?: KnowledgeEntryV2;
    snapshot?: KnowledgeVersionRecord;
    error?: string;
  } {
    const prop = this.proposals.get(input.proposalId);
    if (!prop) return { ok: false, error: `Proposal "${input.proposalId}" not found` };
    if (prop.status !== 'approved') {
      return {
        ok: false,
        error: `Cannot publish proposal "${input.proposalId}" in status "${prop.status}" — explicit reviewer approval required`,
      };
    }

    const current = this.knowledgeEntries.get(prop.knowledgeEntryId);
    if (!current) {
      return { ok: false, error: `Knowledge entry "${prop.knowledgeEntryId}" not found` };
    }

    const updated: KnowledgeEntryV2 = {
      ...structuredClone(current),
      ...prop.proposedChanges,
      evidenceIds: [...new Set([...current.evidenceIds, ...prop.supportingEvidenceIds])],
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };

    const snapshot = this.governance.publishVersion(updated, `${input.changeReason} [by ${input.authorId}]`);
    this.knowledgeEntries.set(updated.id, snapshot.snapshot);
    const history = this.versionSnapshots.get(updated.id) ?? [];
    history.push(snapshot);
    this.versionSnapshots.set(updated.id, history);

    return { ok: true, entry: snapshot.snapshot, snapshot };
  }

  /**
   * 7. Rolls back a knowledge entry deterministically to any previously published version snapshot.
   */
  rollbackKnowledgeVersion(input: {
    knowledgeEntryId: string;
    targetVersion: number;
    reason: string;
    authorId: string;
  }): {
    ok: boolean;
    restoredEntry?: KnowledgeEntryV2;
    rollbackSnapshot?: KnowledgeVersionRecord;
    error?: string;
  } {
    const history = this.versionSnapshots.get(input.knowledgeEntryId) ?? [];
    const targetSnap = history.find((s) => s.version === input.targetVersion);
    if (!targetSnap) {
      return {
        ok: false,
        error: `Version ${input.targetVersion} not found for knowledge entry "${input.knowledgeEntryId}"`,
      };
    }
    const current = this.knowledgeEntries.get(input.knowledgeEntryId);
    const nextVersion = (current?.version ?? input.targetVersion) + 1;
    const restored: KnowledgeEntryV2 = {
      ...structuredClone(targetSnap.snapshot),
      version: nextVersion,
      updatedAt: new Date().toISOString(),
    };
    const rollbackSnapshot = this.governance.publishVersion(
      restored,
      `Rollback to v${input.targetVersion}: ${input.reason} [by ${input.authorId}]`,
    );
    this.knowledgeEntries.set(restored.id, rollbackSnapshot.snapshot);
    history.push(rollbackSnapshot);
    this.versionSnapshots.set(restored.id, history);
    return { ok: true, restoredEntry: rollbackSnapshot.snapshot, rollbackSnapshot };
  }
}
