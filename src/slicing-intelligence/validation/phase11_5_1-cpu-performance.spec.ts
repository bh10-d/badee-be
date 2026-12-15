import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdaptivePerformanceController } from '../offline-lab/adaptive-perf-controller';
import {
  computeHardwareFingerprint,
  detectCpuTopology,
  loadOrInitHardwareScalingProfile,
  UnifiedCpuResourceCoordinator,
} from '../offline-lab/cpu-resource-coordinator';
import { createOfflineLabDashboardServer } from '../offline-lab/dashboard-server';
import {
  DynamicDiskReservationTracker,
  evaluateDiskPressure,
} from '../offline-lab/runtime-health.util';
import { getControlPaths } from '../offline-lab/worker-daemon';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Phase 11.5.1 — Maximum CPU Slicing Performance & End-to-End Resource Optimization', () => {
  it('Workload-Aware Tail Execution Policy shifts dynamically from throughput (1-2c) to latency tail (up to diminishing-returns cap)', () => {
    const ws = makeTempDir('p11_5_1_coord_');
    const coord = new UnifiedCpuResourceCoordinator({
      workspaceDir: ws,
      performanceMode: 'auto',
      allowedCpusOverride: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], // 12 logical CPUs (core 0 reserved for control)
    });

    // 1. Saturated queue (20 runnable jobs) -> throughput_oriented (1 CPU for light, 2 CPUs for heavy)
    const dLightSat = coord.acquireOrcaJobLease({
      workerSlotIndex: 0,
      jobId: 'light_1',
      complexityTier: 'light',
      runnableJobsRemaining: 20,
      queuedJobsCount: 19,
      activeOrcaJobs: 0,
      pendingPostProcessJobs: 0,
      ramPressurePct: 30,
      diskPressureStatus: 'OK',
    });
    expect(dLightSat.strategyMode).toBe('throughput_oriented');
    expect(dLightSat.allocatedCpus).toBe(1);
    expect(dLightSat.cpus.includes(0)).toBe(false); // Control core 0 protected!
    dLightSat.lease.release();

    // 2. Final tail job (1 runnable, 0 active, heavy with support) -> latency_tail with max useful CPUs!
    const dTail1 = coord.acquireOrcaJobLease({
      workerSlotIndex: 0,
      jobId: 'heavy_tail_1',
      complexityTier: 'heavy',
      candidateHasSupport: true,
      runnableJobsRemaining: 1,
      queuedJobsCount: 0,
      activeOrcaJobs: 0,
      pendingPostProcessJobs: 0,
      ramPressurePct: 30,
      diskPressureStatus: 'OK',
    });
    expect(dTail1.strategyMode).toBe('latency_tail');
    expect(dTail1.reasonCode).toBe('tail_single_job_max_useful');
    expect(dTail1.allocatedCpus).toBeGreaterThanOrEqual(4);
    expect(dTail1.allocatedCpus).toBeLessThanOrEqual(6);
    expect(dTail1.cpus.includes(0)).toBe(false);

    const tel = coord.getTelemetry();
    expect(tel.allocatedOrcaCpus).toBe(dTail1.allocatedCpus);
    expect(tel.reservedControlCpus).toBe(1);
    expect(tel.tailModeActivations).toBeGreaterThanOrEqual(1);

    // 3. Lease release immediately returns CPUs to unallocated pool (never stranded!)
    dTail1.lease.release();
    expect(coord.getAllocatedOrcaCpus()).toBe(0);
  });

  it('Live performance mode switching updates CPU budget cleanly without resetting state', () => {
    const ws = makeTempDir('p11_5_1_modes_');
    const coord = new UnifiedCpuResourceCoordinator({
      workspaceDir: ws,
      performanceMode: 'auto',
      allowedCpusOverride: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    });
    const fullBudget = coord.getBudgetedSlicingCapacity();
    expect(fullBudget).toBe(11);

    coord.setPerformanceMode('balanced');
    expect(coord.getBudgetedSlicingCapacity()).toBe(Math.floor(11 * 0.75));

    coord.setPerformanceMode('background');
    const bgBudget = coord.getBudgetedSlicingCapacity();
    expect(bgBudget).toBe(Math.floor(11 * 0.4));

    const dBg = coord.acquireOrcaJobLease({
      workerSlotIndex: 0,
      jobId: 'bg_1',
      complexityTier: 'heavy',
      runnableJobsRemaining: 1,
      queuedJobsCount: 0,
      activeOrcaJobs: 0,
      pendingPostProcessJobs: 0,
      ramPressurePct: 25,
      diskPressureStatus: 'OK',
    });
    expect(dBg.strategyMode).toBe('background_low_impact');
    expect(dBg.allocatedCpus).toBeLessThanOrEqual(2);
    dBg.lease.release();
  });

  it('Hardware scaling profile persists keyed by hardware fingerprint and invalidates on version mismatch', () => {
    const ws = makeTempDir('p11_5_1_hw_');
    const p1 = loadOrInitHardwareScalingProfile(ws, 'OrcaSlicer 2.3.0');
    expect(p1.oneTbbDynamicAffinityExpandsThreads).toBe(false);
    expect(p1.maxUsefulCpusPerHeavyJob).toBeGreaterThanOrEqual(1);
    expect(p1.maxUsefulCpusPerHeavyJob).toBeLessThanOrEqual(6);

    const p2 = loadOrInitHardwareScalingProfile(ws, 'OrcaSlicer 2.3.0');
    expect(p2.generatedAt).toBe(p1.generatedAt); // reused from disk!

    const p3 = loadOrInitHardwareScalingProfile(ws, 'OrcaSlicer 2.4.0');
    expect(p3.hardwareFingerprint).not.toBe(p1.hardwareFingerprint); // invalidated on engine change!
    expect(computeHardwareFingerprint(detectCpuTopology(), 'OrcaSlicer 2.4.0')).toBe(p3.hardwareFingerprint);
  });

  it('AdaptivePerformanceController distinguishes insufficient_runnable_work from contention during batch tail', () => {
    const ctrl = new AdaptivePerformanceController(
      {
        mode: 'auto',
        initialConcurrency: 4,
        initialThreadsPerJob: 2,
        warmupMinSamples: 2,
        warmupMinSec: 0,
        cooldownSec: 0,
        cooldownMinSamples: 1,
        loadAvg1mProvider: () => 2.0,
      },
      {
        detectedAt: new Date().toISOString(),
        hostname: 'test',
        platform: 'linux',
        arch: 'x64',
        cpuModel: 'TestCPU',
        osLogicalCores: 12,
        cgroupCpuQuotaCores: 12,
        effectiveCpuCores: 12,
        osTotalRamMb: 16384,
        osFreeRamMb: 12000,
        cgroupMemLimitMb: 16384,
        effectiveRamMb: 16384,
        gpuPassthroughRequired: false,
        cudaRequired: false,
        orcaExecutionMode: 'cpu_only_headless',
        networkModeNote: 'none',
      },
    );

    const now = Date.now();
    // During batch tail (only 2 runnable jobs remaining < 4 workers), controller MUST NOT scale up idle slots!
    ctrl.recordCompletion(
      {
        completedAtMs: now + 1000,
        endToEndMs: 10000,
        orcaSliceMs: 9000,
        orcaInvoked: true,
        effective: true,
        isBaseline: false,
        rssMb: 200,
        systemRamUsedPct: 30,
        complexityTier: 'light',
        runnableJobsRemaining: 2,
      },
      now + 30_000,
    );
    const adj = ctrl.recordCompletion(
      {
        completedAtMs: now + 2000,
        endToEndMs: 10000,
        orcaSliceMs: 9000,
        orcaInvoked: true,
        effective: true,
        isBaseline: false,
        rssMb: 200,
        systemRamUsedPct: 30,
        complexityTier: 'light',
        runnableJobsRemaining: 1,
      },
      now + 60_000,
    );
    expect(adj).toBeNull();
    expect(ctrl.getTelemetry().diagnosticCategory).toBe('insufficient_runnable_work');
  });

  it('Dashboard POST /api/actions/performance-mode allows live mode switch without locking during running session', async () => {
    const ws = makeTempDir('p11_5_1_dash_');
    const modelsDir = makeTempDir('p11_5_1_models_');
    const resultsDir = makeTempDir('p11_5_1_results_');
    const configPath = path.join(ws, 'lab-config.json');
    fs.writeFileSync(configPath, JSON.stringify({ performanceMode: 'auto' }), 'utf8');

    const srv = createOfflineLabDashboardServer({
      workspaceDir: ws,
      modelsDir,
      resultsDir,
      configPath,
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const resp = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/actions/performance-mode',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          },
        );
        req.on('error', reject);
        req.write(JSON.stringify({ mode: 'background' }));
        req.end();
      });

      expect(resp.ok).toBe(true);
      expect(resp.performanceMode).toBe('background');
      const control = getControlPaths(ws);
      const pm = JSON.parse(fs.readFileSync(control.perfModePath, 'utf8'));
      expect(pm.mode).toBe('background');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('Strict CPU budget invariant: 12-core cpuset with 6-CPU cgroup quota reserves 1 control + 5 slicing CPUs with ZERO oversubscription or overlap', () => {
    const ws = makeTempDir('p11_5_1_strict_cpu_');
    const coord = new UnifiedCpuResourceCoordinator({
      workspaceDir: ws,
      performanceMode: 'auto',
      allowedCpusOverride: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      effectiveCpuCapacityOverride: 6, // simulates --cpus=6.0 on 12-core host!
    });

    expect(coord.getBudgetedSlicingCapacity()).toBe(5);
    expect(coord.getTelemetry().reservedControlCpus).toBe(1);

    // Job 1 in tail mode (2 remaining)
    const j1 = coord.acquireOrcaJobLease({
      workerSlotIndex: 0,
      jobId: 'j1',
      complexityTier: 'heavy',
      candidateHasSupport: true,
      runnableJobsRemaining: 1,
      queuedJobsCount: 0,
      activeOrcaJobs: 0,
      pendingPostProcessJobs: 0,
      ramPressurePct: 25,
      diskPressureStatus: 'OK',
    });
    expect(j1.allocatedCpus).toBe(5); // max 5 slicing CPUs (never 6!)
    expect(j1.cpus.includes(0)).toBe(false);
    expect(coord.hasAvailableOrcaCpuCapacity()).toBe(false); // 5/5 allocated -> gate blocks oversubscription!
    j1.lease.release();

    // Two concurrent jobs: verify disjoint CPUs & sum <= 5
    const a = coord.acquireOrcaJobLease({
      workerSlotIndex: 0,
      jobId: 'a',
      complexityTier: 'heavy',
      candidateHasSupport: true,
      runnableJobsRemaining: 2,
      queuedJobsCount: 1,
      activeOrcaJobs: 0,
      pendingPostProcessJobs: 0,
      ramPressurePct: 25,
      diskPressureStatus: 'OK',
    });
    const b = coord.acquireOrcaJobLease({
      workerSlotIndex: 1,
      jobId: 'b',
      complexityTier: 'heavy',
      candidateHasSupport: true,
      runnableJobsRemaining: 1,
      queuedJobsCount: 0,
      activeOrcaJobs: 1,
      pendingPostProcessJobs: 0,
      ramPressurePct: 25,
      diskPressureStatus: 'OK',
    });
    expect(a.allocatedCpus + b.allocatedCpus).toBeLessThanOrEqual(5);
    const overlap = a.cpus.filter((c) => b.cpus.includes(c));
    expect(overlap).toEqual([]);
    expect(a.cpus.includes(0) || b.cpus.includes(0)).toBe(false);

    // Live switch to background while jobs are active -> gate immediately blocks new dispatch until below background budget!
    coord.setPerformanceMode('background');
    expect(coord.getBudgetedSlicingCapacity()).toBe(2);
    expect(coord.hasAvailableOrcaCpuCapacity()).toBe(false);
    a.lease.release();
    b.lease.release();
    expect(coord.getAllocatedOrcaCpus()).toBe(0);
    expect(coord.hasAvailableOrcaCpuCapacity()).toBe(true);
  });

  it('Windows host disk probe + dynamic per-job temp reservation triggers CRITICAL pause and recovers cleanly', () => {
    const ws = makeTempDir('p11_5_1_host_disk_');
    const hostDiskPath = path.join(ws, 'host-disk-status.json');
    const tracker = new DynamicDiskReservationTracker();

    const estSmall = DynamicDiskReservationTracker.estimateJobTempReserveMb(2 * 1048576);
    expect(estSmall).toBe(64);
    const estHuge = DynamicDiskReservationTracker.estimateJobTempReserveMb(40 * 1048576);
    expect(estHuge).toBe(512);

    const rel1 = tracker.reserve('job_1', 256);
    const rel2 = tracker.reserve('job_2', 128);
    expect(tracker.getTotalReservedMb()).toBe(384);

    // Simulate Windows host C: (Docker VHDX drive) with 700 MB free < 512 checkpoint + 384 active jobs (896 MB)
    fs.writeFileSync(
      hostDiskPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        probedAt: new Date().toISOString(),
        drives: [
          { label: 'windows_data_root_drive', driveLetter: 'E:', targetPath: 'E:/workspace', totalMb: 500000, freeMb: 200000 },
          { label: 'windows_docker_vhdx_drive', driveLetter: 'C:', targetPath: 'C:/Docker', totalMb: 250000, freeMb: 700 },
        ],
      }),
      'utf8',
    );

    const lowRep = evaluateDiskPressure([{ label: 'workspace', targetPath: ws }], {
      minFreeReserveMb: 512,
      activeJobTempReservedMb: tracker.getTotalReservedMb(),
      hostDiskStatusPath: hostDiskPath,
    });
    expect(lowRep.overallStatus).toBe('CRITICAL');
    expect(lowRep.shouldBlockDispatch).toBe(true);
    expect(lowRep.activeJobTempReservedMb).toBe(384);

    // Release active jobs & simulate host drive recovery -> transitions back to OK
    rel1();
    rel2();
    expect(tracker.getTotalReservedMb()).toBe(0);
    fs.writeFileSync(
      hostDiskPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        probedAt: new Date().toISOString(),
        drives: [
          { label: 'windows_data_root_drive', driveLetter: 'E:', targetPath: 'E:/workspace', totalMb: 500000, freeMb: 200000 },
          { label: 'windows_docker_vhdx_drive', driveLetter: 'C:', targetPath: 'C:/Docker', totalMb: 250000, freeMb: 12000 },
        ],
      }),
      'utf8',
    );
    const okRep = evaluateDiskPressure([{ label: 'workspace', targetPath: ws }], {
      minFreeReserveMb: 512,
      activeJobTempReservedMb: tracker.getTotalReservedMb(),
      hostDiskStatusPath: hostDiskPath,
    });
    expect(okRep.shouldBlockDispatch).toBe(false);
    expect(okRep.overallStatus).toBe('OK');
  });
});
