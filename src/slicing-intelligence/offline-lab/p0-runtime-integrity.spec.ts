import { describe, expect, it } from 'vitest';
import { resolveRuntimeSelection } from './runtime-identity';
import { vpqeCacheIdentity } from '../quality/vpqe-identity';
import { FULL_SURFACE_VERSION } from '../quality/full-surface-quality.service';
import { DEPOSITION_SUPPORT_ANALYZER_VERSION } from '../quality/deposition-support-analyzer.service';
import { summarizeEvidenceIdentity } from './evidence-identity';
import { SqliteLabStore } from './sqlite-lab-store';
import type { CompactExperimentRow } from './offline-lab-contracts';

describe('P0 runtime provenance and committed evidence', () => {
  it('fails closed for unknown optimizer, unknown VPQE and V3/off', () => {
    expect(() => resolveRuntimeSelection({ optimizerMode: 'v4' })).toThrow('UNAVAILABLE_OPTIMIZER');
    expect(() => resolveRuntimeSelection({ vpqeMode: 'magic' })).toThrow('UNAVAILABLE_VPQE_MODE');
    expect(() => resolveRuntimeSelection({ optimizerMode: 'v3_quality_guided', vpqeMode: 'off' })).toThrow('V3_REQUIRES_VPQE');
    expect(() => resolveRuntimeSelection({ optimizerMode: 'v4_compositional_reasoning', vpqeMode: 'off' })).toThrow('V3_REQUIRES_VPQE');
    expect(resolveRuntimeSelection({ optimizerMode: 'v3_quality_guided', vpqeMode: 'standard' }).optimizerVersion).toBe('3.1.0-progressive-quality');
    expect(resolveRuntimeSelection({ optimizerMode: 'v4_compositional_reasoning', vpqeMode: 'standard' }).optimizerVersion).toBe('4.0.0-compositional-reasoning');
    expect(vpqeCacheIdentity('standard')).not.toBe(vpqeCacheIdentity('detailed'));
    expect(vpqeCacheIdentity('standard')).toContain(`surface-${FULL_SURFACE_VERSION}/support-${DEPOSITION_SUPPORT_ANALYZER_VERSION}`);
  });

  it('does not overwrite evidence when two attempts share a reproducibility key', () => {
    const store = new SqliteLabStore(':memory:');
    const row = {
      experimentId: 'exp_original', reproducibilityKey: 'same_key', batchId: 'batch_a',
      modelHash: 'model_a', candidateId: 'candidate_a', archetype: 'baseline_replay',
      strategy: 'immutable_baseline', roundIndex: 0, lifecycleStatus: 'effective',
      resolvedConfigHash: 'config_a', normalizedToolpathHash: 'toolpath_a', gcodeArtifactHash: null,
      sliceFailureReason: null, ragEligible: true,
    } as CompactExperimentRow;
    try {
      expect(store.commitExperimentResult({ row, knowledgeLinks: [] })).toEqual({ inserted: true, experimentId: 'exp_original' });
      expect(store.commitExperimentResult({ row: { ...row, experimentId: 'exp_second', candidateId: 'candidate_b' }, knowledgeLinks: [] })).toEqual({ inserted: false, experimentId: 'exp_original' });
      expect(store.listAllExperiments()).toHaveLength(1);
      expect(store.countCommittedAttempts('batch_a', 'model_a')).toBe(2);
      expect(store.getExperimentById('exp_original')?.candidateId).toBe('candidate_a');
      store.updateExperimentRowLifecycle('exp_original', 'no_op', false, null, false, null);
      expect(store.getExperimentById('exp_original')?.ragEligible).toBe(false);
    } finally { store.close(); }
  });

  it('exports mixed identities without relabeling conflicting historical evidence', () => {
    const rows = [
      { engineVersion: 'OrcaSlicer 2.3.0', analyzerVersion: '2.0.0', optimizerVersion: '2.2.0-adaptive', measurementReport: { metadata: { slicerName: 'OrcaSlicer 2.3.0 on yesterday' } } },
      { engineVersion: 'OrcaSlicer 2.3.0', analyzerVersion: '2.0.2', optimizerVersion: '2.2.0-adaptive', measurementReport: { metadata: { slicerName: 'OrcaSlicer 2.5.3 on today' } } },
    ] as CompactExperimentRow[];
    const summary = summarizeEvidenceIdentity(rows, { engineVersion: 'old', analyzerVersion: 'old', optimizerVersion: 'old', knowledgeSnapshotVersion: 'kb', retrievalVersion: 'rag' });
    expect(summary.pinnedVersions.analyzerVersion).toBe('MIXED_PER_RECORD');
    expect(summary.identityInventory?.[1]).toMatchObject({ engineVersion: 'OrcaSlicer 2.3.0', observedEngineVersion: 'OrcaSlicer 2.5.3' });
    expect(rows[1].engineVersion).toBe('OrcaSlicer 2.3.0');
  });
});
