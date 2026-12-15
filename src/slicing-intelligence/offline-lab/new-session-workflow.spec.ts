import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOfflineLabDashboardServer } from './dashboard-server';
import { aggregateWorkspaceLifecycleMetrics } from './multi-context-matrix.service';
import { SqliteLabStore } from './sqlite-lab-store';
import { presentSessionProgress } from './session-presentation';
import { getControlPaths } from './worker-daemon';

describe('New Session preparation and historical evidence', () => {
  const roots: string[] = [];
  const temp = () => { const p = fs.mkdtempSync(path.join(os.tmpdir(), 'new-session-')); roots.push(p); return p; };
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

  it('counts historical records even when a new active batch is empty', () => {
    const root = temp();
    const store = new SqliteLabStore(path.join(root, 'contexts', 'test', 'lab-state.sqlite'));
    store.commitExperimentResult({ row: { experimentId: 'old', reproducibilityKey: 'old', batchId: 'old', modelHash: 'model', candidateId: 'candidate', archetype: 'baseline_replay', strategy: 'immutable_baseline', roundIndex: 0, lifecycleStatus: 'effective', ragEligible: false, resolvedConfigHash: 'cfg', normalizedToolpathHash: null, gcodeArtifactHash: null, sliceFailureReason: null } as any, knowledgeLinks: [] });
    store.upsertBatch({ batchId: 'new', packageId: 'new', status: 'running', manifest: {} as any, retentionPolicy: {} as any, inputPackageBytes: 0, runnerMachineId: 'test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    store.close();
    const reader = new SqliteLabStore(path.join(root, 'contexts', 'test', 'lab-state.sqlite'), { readOnly: true });
    try {
      expect(reader.getFastLifecycleSummary().totalAttempts).toBe(1);
      expect(() => reader.setBatchStatus('new', 'paused')).toThrow(/readonly/i);
    } finally { reader.close(); }
    const metrics = aggregateWorkspaceLifecycleMetrics(root, { skipDiskWalk: true });
    expect(metrics.totals.totalAttempts).toBe(1);
    expect(metrics.perContext[0].counters.totalAttempts).toBe(1);
  });

  it('does not combine historical progress with the current session, and clears preparation progress', () => {
    const live = { progress: { committedAttempts: 421, targetAttempts: 261, baselineCommittedAtRunStart: 474, runNewAttempts: 2 }, planProgress: { completedCells: 78, totalPlannedCells: 87 } } as any;
    const session = { selectedModels: ['m'], progress: { plannedAttempts: 6, newExecutions: 2, reusedExperiments: 0, terminalCells: 0, totalPlannedCells: 1 } } as any;
    expect(presentSessionProgress(live, session)?.progress).toMatchObject({ committedAttempts: 2, targetAttempts: 6 });
    expect(presentSessionProgress(live, session)?.planProgress.completedCells).toBe(0);
    expect(presentSessionProgress(live, null)?.progress).toMatchObject({ committedAttempts: 0, targetAttempts: 0, runNewAttempts: 0, baselineCommittedAtRunStart: 0 });
  });

  it('prepares without enqueuing Start; rejects active sessions, missing previews and invalid V3/off', async () => {
    const root = temp();
    const configPath = path.join(root, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ optimizerMode: 'v2_legacy', vpqeMode: 'off' }));
    const control = getControlPaths(root);
    fs.mkdirSync(path.dirname(control.liveStatusPath), { recursive: true });
    const server = createOfflineLabDashboardServer({ workspaceDir: root, modelsDir: path.join(root, 'models'), configPath });
    await new Promise<void>(resolve => server.listen(6419, '127.0.0.1', resolve));
    const post = (route: string, body = {}) => fetch('http://127.0.0.1:6419' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      fs.writeFileSync(control.liveStatusPath, JSON.stringify({ workerState: 'running', activeOrcaProcesses: 1 }));
      expect((await post('/api/actions/new-session')).ok).toBe(false);
      fs.writeFileSync(control.liveStatusPath, JSON.stringify({ workerState: 'idle', activeOrcaProcesses: 0 }));
      expect((await post('/api/actions/new-session')).ok).toBe(true);
      expect(fs.existsSync(control.commandPath)).toBe(false);
      expect((await post('/api/actions/start')).status).toBe(409);
      expect((await post('/api/actions/resume')).status).toBe(409);
      expect((await post('/api/plan/preview', { optimizerMode: 'v3_quality_guided', vpqeMode: 'off' })).ok).toBe(false);
      fs.mkdirSync(path.join(root, 'models'), { recursive: true });
      const preview = await (await post('/api/plan/preview', { optimizerMode: 'v3_quality_guided', vpqeMode: 'standard' })).json() as any;
      expect(preview.previewToken).toBeTruthy();
      expect((await post('/api/actions/start', { previewToken: preview.previewToken, planRequest: { optimizerMode: 'v2_legacy', vpqeMode: 'off' } })).status).toBe(409);
      expect(fs.existsSync(control.commandPath)).toBe(false);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
