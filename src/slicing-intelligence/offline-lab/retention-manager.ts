import * as fs from 'fs';
import * as path from 'path';
import type { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import type { ArtifactRetentionPolicy } from './offline-lab-contracts';
import type { SqliteLabStore } from './sqlite-lab-store';

/**
 * Artifact Retention Policy Engine (Phase 11 Addendum — Section 6).
 *
 * Enforces `MINIMAL`, `SELECTIVE` (default), and `FULL` retention modes with strict safety guards:
 *  - NEVER deletes any artifact currently in `analyzing` status.
 *  - NEVER deletes any artifact belonging to an uncommitted experiment.
 *  - NEVER deletes an artifact pinned for an unresolved failure (`failure_debug`).
 *  - Always retains full metadata, hashes, config snapshots, measurements & evaluations in SQLite
 *    so any pruned candidate can still be re-sliced / replayed deterministically from its snapshot!
 */

export interface RetentionEnforcementSummary {
  mode: ArtifactRetentionPolicy['mode'];
  modelHash: string;
  retainedHashes: string[];
  prunedHashes: string[];
  skippedUnsafeToPruneHashes: string[];
  bytesFreed: number;
}

export class ArtifactRetentionManager {
  constructor(
    private readonly store: SqliteLabStore,
    private readonly artifactStorage: ExperimentArtifactStorageService,
  ) {}

  /**
   * Re-evaluates retained vs pruned `.gcode.gz` artifacts for a single model after a round commits.
   */
  applyPolicyForModel(
    batchId: string,
    modelHash: string,
    policy: ArtifactRetentionPolicy,
  ): RetentionEnforcementSummary {
    const experiments = this.store.listExperimentsByModel(modelHash);
    const paretoRows = this.store.listParetoArchive(batchId, modelHash);
    const paretoCandidateSet = new Set(
      paretoRows.filter((p) => p.paretoRank === 1).map((p) => p.candidateId),
    );
    const failures = this.store.listFailures(batchId).filter((f) => f.modelHash === modelHash);
    const failureDebugHashes = new Set(
      failures.map((f) => f.debugArtifactHash).filter((h): h is string => Boolean(h)),
    );

    const committedByGcodeHash = new Map<string, typeof experiments>();
    for (const exp of experiments) {
      if (!exp.gcodeArtifactHash) continue;
      const list = committedByGcodeHash.get(exp.gcodeArtifactHash) ?? [];
      list.push(exp);
      committedByGcodeHash.set(exp.gcodeArtifactHash, list);
    }

    const gcodeRefs = this.store.listArtifactRefs(modelHash).filter((r) => r.kind === 'gcode_gz');

    // Decide which G-code hashes to RETAIN under active policy
    const desiredRetainReasonByHash = new Map<string, string>();

    if (policy.mode === 'FULL') {
      for (const ref of gcodeRefs) {
        desiredRetainReasonByHash.set(ref.artifactHash, 'policy_full_retain_all');
      }
    } else if (policy.mode === 'MINIMAL') {
      // MINIMAL deletes all committed G-codes EXCEPT unresolved failure debug artifacts if configured
      for (const h of failureDebugHashes) {
        if (policy.retainFailureDebug) {
          desiredRetainReasonByHash.set(h, 'failure_debug');
        }
      }
    } else {
      // SELECTIVE (default): retain baseline + Pareto candidates + control sample + failure debug
      // bounded by `policy.maxRetainedGcodesPerModel` (failure_debug never dropped if unresolved)
      const cap = Math.max(0, policy.maxRetainedGcodesPerModel);

      // Priority 1: Unresolved failure debug artifacts (safety pin)
      if (policy.retainFailureDebug) {
        for (const h of failureDebugHashes) {
          desiredRetainReasonByHash.set(h, 'failure_debug');
        }
      }

      // Priority 2: Baseline replay
      if (policy.retainBaseline) {
        const baselineExp = experiments.find((e) => e.archetype === 'baseline_replay' && e.gcodeArtifactHash);
        if (baselineExp?.gcodeArtifactHash && desiredRetainReasonByHash.size < Math.max(cap, 1)) {
          desiredRetainReasonByHash.set(baselineExp.gcodeArtifactHash, 'selective_baseline');
        }
      }

      // Priority 3: Pareto frontier candidates (ordered deterministically by quality/speed diversity)
      if (policy.retainPareto) {
        const paretoExps = experiments.filter(
          (e) => paretoCandidateSet.has(e.candidateId) && e.gcodeArtifactHash,
        );
        for (const pe of paretoExps) {
          if (desiredRetainReasonByHash.size >= cap) break;
          if (pe.gcodeArtifactHash && !desiredRetainReasonByHash.has(pe.gcodeArtifactHash)) {
            desiredRetainReasonByHash.set(pe.gcodeArtifactHash, 'selective_pareto');
          }
        }
      }

      // Priority 4: 1 control/knowledge-hypothesis reference sample if room remains
      if (policy.retainControlSamples && desiredRetainReasonByHash.size < cap) {
        const ctrl = experiments.find(
          (e) =>
            (e.archetype === 'knowledge_hypothesis' || e.archetype === 'controlled_ablation') &&
            e.gcodeArtifactHash &&
            !desiredRetainReasonByHash.has(e.gcodeArtifactHash),
        );
        if (ctrl?.gcodeArtifactHash) {
          desiredRetainReasonByHash.set(ctrl.gcodeArtifactHash, 'selective_control_sample');
        }
      }
    }

    const retainedHashes: string[] = [];
    const prunedHashes: string[] = [];
    const skippedUnsafeToPruneHashes: string[] = [];
    let bytesFreed = 0;

    for (const ref of gcodeRefs) {
      // HARD GUARD #1: Never touch artifact actively being analyzed!
      if (ref.status === 'analyzing') {
        skippedUnsafeToPruneHashes.push(ref.artifactHash);
        continue;
      }

      // HARD GUARD #2: Never delete artifact that does not yet have a committed experiment record!
      const owningExps = committedByGcodeHash.get(ref.artifactHash) ?? [];
      if (owningExps.length === 0) {
        skippedUnsafeToPruneHashes.push(ref.artifactHash);
        continue;
      }

      // Check if ANY other model also still references this content-addressed hash
      const reason = desiredRetainReasonByHash.get(ref.artifactHash);
      if (reason) {
        retainedHashes.push(ref.artifactHash);
        if (ref.status !== 'retained' || ref.retentionReason !== reason) {
          this.store.markArtifactStatus(ref.artifactHash, 'retained', reason, null);
        }
        for (const exp of owningExps) {
          this.store.updateExperimentRowLifecycle(
            exp.experimentId,
            exp.lifecycleStatus,
            exp.countsAsUniqueExperiment,
            exp.duplicateOfCandidateId,
            true,
            `selected-gcodes/${ref.artifactHash}.gcode.gz`,
          );
        }
        continue;
      }

      // Safe to prune physical `.gcode.gz` from local disk while keeping full SQLite snapshot/hashes!
      const absPath = path.join(this.artifactStorage.getRootDir(), ref.relativePath);
      if (fs.existsSync(absPath)) {
        try {
          const st = fs.statSync(absPath);
          fs.unlinkSync(absPath);
          bytesFreed += st.size;
          this.artifactStorage.notifyBytesFreed(st.size);
        } catch {
          skippedUnsafeToPruneHashes.push(ref.artifactHash);
          continue;
        }
      }

      prunedHashes.push(ref.artifactHash);
      this.store.markArtifactStatus(
        ref.artifactHash,
        'pruned',
        `pruned_by_${policy.mode.toLowerCase()}_policy`,
        new Date().toISOString(),
      );
      for (const exp of owningExps) {
        this.store.updateExperimentRowLifecycle(
          exp.experimentId,
          exp.lifecycleStatus,
          exp.countsAsUniqueExperiment,
          exp.duplicateOfCandidateId,
          false,
          null,
        );
      }
    }

    return {
      mode: policy.mode,
      modelHash,
      retainedHashes,
      prunedHashes,
      skippedUnsafeToPruneHashes,
      bytesFreed,
    };
  }
}
