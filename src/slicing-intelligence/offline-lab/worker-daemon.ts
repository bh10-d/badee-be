import { resolveRuntimeSelection, verifyRuntimeEngine, type RuntimeSelection } from './runtime-identity';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import type { AdaptiveControllerTelemetry } from './adaptive-perf-controller';
import {
  type AutoPerfBenchmarkReport,
  AutoPerformanceTunerService,
  probeRuntimeHardware,
  type RuntimeHardwareProfile,
} from './auto-perf-tuner.service';
import type { LabPerformanceProfileMode, UnifiedCpuBudgetTelemetry } from './cpu-resource-coordinator';
import {
  ExperimentPlannerService,
  type ExperimentPlanRequest,
  type ExperimentPurposeMode,
  type ImmutablePlanSnapshot,
  type ModelSelectionMode,
  type OptimizationDepthPreset,
  probeExistingCellProgress,
  type SchedulingPolicyMode,
} from './experiment-planner.service';
import type { VpqeAnalysisMode } from './gcode-postprocess-pool';
import {
  GlobalWorkloadSchedulerService,
  type LiveWorkerSlotState,
  type OptimizerMode,
  type PauseDrainProgress,
  type RuntimeProfilingReport,
  type SchedulerControlSignal,
  type V3LiveInsightsSnapshot,
  verifyAndRecoverLegacyWorkspace,
} from './global-workload-scheduler.service';
import {
  aggregateWorkspaceLifecycleMetrics,
  type LifecycleCounterTotals,
  MultiContextMatrixService,
  type PerContextLiveSummary,
} from './multi-context-matrix.service';
import { DEFAULT_RETENTION_POLICY, OFFLINE_LAB_RUNNER_VERSION } from './offline-lab-contracts';
import {
  ControlPlaneHealthMonitor,
  captureScopedMemorySnapshot,
  type DiskPressureReport,
  type EventLoopDelayMetrics,
  evaluateDiskPressure,
  type FastWorkerHeartbeat,
  type HeartbeatHealthMetrics,
  type ScopedMemorySnapshot,
} from './runtime-health.util';
import {
  type ExperimentSessionProgress,
  type ExperimentSessionRecord,
  OfflineLabSessionManager,
} from './session-manager.service';
import {
  forceStopActiveOrcaProcesses,
  getActiveOrcaProcessCount,
  getActiveOrcaProcesses,
} from './shared-core-runtime';

/**
 * Air-Gapped Slicing Worker Daemon V2 (runs inside `slicer-worker` container with `network_mode: none`).
 *
 * Communicates strictly via atomic files in `<workspace>/.control/`:
 *  - `command.json`     : queued UI/CLI action (`scan`, `benchmark`, `start`, `resume`, `export`, `verify_workspace`)
 *  - `signal.json`      : immediate out-of-band cooperative control (`run`, `pause`, `cancel`)
 *  - `live-status.json` : non-blocking live heartbeat with per-worker stages, pause drain, export progress,
 *                         adaptive performance controller telemetry, lifecycle ledger & split breakdown
 *  - `events.ndjson`    : structured append-only log stream (auto-rotated > 10 MB for multi-day stability)
 */

export type WorkerDaemonAction = 'scan' | 'benchmark' | 'start' | 'resume' | 'export' | 'verify_workspace';

export interface WorkerCommandEnvelope {
  id: string;
  action: WorkerDaemonAction;
  requestedAt: string;
  payload?: {
    configPath?: string;
    runtimeSettings?: RuntimeSelection;
    applyRecommended?: boolean;
    exportMode?: 'MINIMAL' | 'SELECTIVE' | 'FULL';
    partial?: boolean;
    outputFilename?: string;
    baselineOnly?: boolean;
    continuationOfSessionId?: string | null;
    planRequestOverride?: Partial<ExperimentPlanRequest>;
  };
}

export interface WorkerSignalState {
  mode: SchedulerControlSignal;
  updatedAt: string;
}

export type WorkerDaemonState =
  | 'idle'
  | 'scanning'
  | 'benchmarking'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'exporting'
  | 'completed'
  | 'cancelled'
  | 'blocked'
  | 'error';

export interface ExportProgressState {
  phase: 'idle' | 'preparing' | 'collecting' | 'validating' | 'compressing' | 'verifying' | 'ready' | 'error';
  detail: string;
  updatedAt: string;
}

export interface WorkerLiveStatus {
  schemaVersion: '2.0.0';
  runnerVersion: string;
  engineVersion: string;
  registryDigest: string;
  workerState: WorkerDaemonState;
  workerPid: number;
  workerHeartbeatAt: string;
  networkIsolated: boolean;
  networkInterfaces: string[];
  gpuPassthroughRequired: false;
  hardware: RuntimeHardwareProfile;
  activeCommandId: string | null;
  activeAction: WorkerDaemonAction | null;
  lastCompletedCommandId: string | null;
  progress: {
    targetAttempts: number;
    committedAttempts: number;
    baselineCommittedAtRunStart: number;
    runNewAttempts: number;
    progressPct: number;
    startedAt: string | null;
    elapsedSec: number;
    throughputSlicesPerMin: number;
    effectivePerMin: number;
    actualOrcaPerMin: number;
    etaSec: number | null;
  };
  planProgress: {
    planId: string | null;
    purposeMode: ExperimentPurposeMode | null;
    selectedModelsTotal: number;
    completedModels: number;
    partialModels: number;
    pendingModels: number;
    completedCells: number;
    totalPlannedCells: number;
    planLocked: boolean;
  };
  workers: LiveWorkerSlotState[];
  activeWorkerCount: number;
  activeOrcaProcesses: number;
  pauseDrain: PauseDrainProgress;
  exportProgress: ExportProgressState;
  controller: AdaptiveControllerTelemetry | null;
  /** Phase 11.5.1: Unified CPU budget, active leases, tail-mode & allocation telemetry */
  cpuBudget?: UnifiedCpuBudgetTelemetry | null;
  currentSession: ExperimentSessionRecord | null;
  lifetimeWorkspace: {
    totalAccumulatedExperiments: number;
    effectiveExperiments: number;
    ragEligibleExperiences: number;
    historicalFailures: number;
    sessionsCount: number;
    workspaceStorageMb: number;
  };
  lifecycleCounters: LifecycleCounterTotals;
  perContext: PerContextLiveSummary[];
  workspaceDiskMb: number;
  tempReclaimedMb: number;
  /** Phase 11.5: Explicit-scope memory telemetry (daemon RSS, V8 heap, container cgroup, per-Orca RSS) */
  memoryTelemetry?: ScopedMemorySnapshot;
  /** Phase 11.5: Control-plane event-loop & heartbeat health metrics */
  controlPlaneHealth?: {
    eventLoop: EventLoopDelayMetrics;
    heartbeat: HeartbeatHealthMetrics;
    statusUpdatedAt: string;
    lastProgressChangeAt: string | null;
  };
  /** Phase 11.5: Host/Docker mount disk pressure report (reports UNKNOWN if unmeasurable) */
  diskPressure?: DiskPressureReport;
  /** Phase 12: Live Intelligence Engine V3 quality findings, hypotheses & decision trace */
  v3Insights?: V3LiveInsightsSnapshot | null;
  lastError: string | null;
  lastExport: {
    filename: string;
    mode: string;
    partial: boolean;
    bytesWritten: number;
    sha256: string;
    exportedAt: string;
  } | null;
}

const MAX_EVENT_LOG_BYTES = 10 * 1024 * 1024;

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomicAsync(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 10000)}`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.promises.rename(tmp, filePath);
}

export function getControlPaths(workspaceDir: string) {
  const controlDir = path.join(workspaceDir, '.control');
  return {
    controlDir,
    commandPath: path.join(controlDir, 'command.json'),
    signalPath: path.join(controlDir, 'signal.json'),
    perfModePath: path.join(controlDir, 'perf-mode.json'),
    hostDiskStatusPath: path.join(controlDir, 'host-disk-status.json'),
    heartbeatPath: path.join(controlDir, 'heartbeat.json'),
    liveStatusPath: path.join(controlDir, 'live-status.json'),
    eventsPath: path.join(controlDir, 'events.ndjson'),
  };
}

interface RawLabConfig {
  modelsDirectory?: string;
  hostContextPath?: string;
  candidateBudgetPerModel?: number;
  concurrency?: number;
  threadsPerJob?: number;
  maxMemoryMb?: number;
  sliceTimeoutMs?: number;
  retentionPolicy?: typeof DEFAULT_RETENTION_POLICY;
  defaultPurpose?: 'decorative' | 'functional' | 'precision_mechanical' | 'prototype' | 'unknown';
  datasetSplitPolicy?: Record<string, number>;
  continueOnModelFailure?: boolean;
  searchStrategy?: Record<string, unknown>;
  performanceMode?: LabPerformanceProfileMode;
  optimizerMode?: OptimizerMode;
  vpqeMode?: VpqeAnalysisMode;
  debugLogging?: boolean;
  experimentPlan?: {
    purposeMode?: ExperimentPurposeMode;
    selectionMode?: ModelSelectionMode;
    requestedModelCount?: number | null;
    manualModelHashes?: string[];
    selectionSeed?: number;
    optimizationPreset?: OptimizationDepthPreset;
    customCandidateBudget?: number;
    schedulingPolicy?: SchedulingPolicyMode;
    excludedContextIds?: string[];
    globalMaxAttemptsOverride?: number | null;
  };
  multiContextMatrix?: {
    enabled?: boolean;
    globalSplitManifestPath?: string;
    printerIds?: string[];
    nozzlesMm?: number[];
    materials?: Array<'PLA' | 'PETG'>;
    candidateBudgetPerContext?: number;
    concurrency?: number;
    threadsPerJob?: number;
    baselineOnly?: boolean;
    massBatchGuardrails?: {
      globalMaxSlicingAttempts?: number | null;
      diskQuotaMb?: number;
      cleanupTempAfterContext?: boolean;
    };
  };
}

export class OfflineLabWorkerDaemon {
  private verifiedEngine: Awaited<ReturnType<typeof verifyRuntimeEngine>> | null = null;
  private readonly workspaceDir: string;
  private readonly defaultConfigPath: string;
  private readonly resultsDir: string;
  private readonly hotDir: string | null;
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly matrixSvc: MultiContextMatrixService;
  private readonly planner: ExperimentPlannerService;
  private readonly scheduler: GlobalWorkloadSchedulerService;
  private readonly perfTuner: AutoPerformanceTunerService;
  private readonly sessionManager: OfflineLabSessionManager;
  private readonly paths: ReturnType<typeof getControlPaths>;
  private readonly slicerWorkDir: string;
  private readonly healthMonitor = new ControlPlaneHealthMonitor(1500);
  private readonly daemonStartedAtMs = Date.now();
  private activeSessionId: string | null = null;
  private activeSessionBaseProgress: ExperimentSessionProgress | null = null;
  private activeSessionBaseRuntimeSec = 0;
  private lastSessionPersistMs = 0;
  private lastProgressChangeAt: string | null = null;
  private lastCommittedAttemptsSeen = -1;
  private lastDiskPressure: DiskPressureReport | null = null;
  private lastDiskPressureCheckMs = 0;
  private heartbeatInFlight = false;
  private statusWriteInFlight = false;
  private activeSessionNewAttempts = 0;

  private state: WorkerDaemonState = 'idle';
  private activeCommandId: string | null = null;
  private activeAction: WorkerDaemonAction | null = null;
  private lastCompletedCommandId: string | null = null;
  private lastError: string | null = null;
  private lastExport: WorkerLiveStatus['lastExport'] = null;
  private runStartedAtMs: number | null = null;
  private runStartCommitted = 0;
  private runTargetAttempts = 0;
  private tempReclaimedBytesTotal = 0;
  private cachedWorkspaceDiskMb = 0;
  private lastDiskMeasureMs = 0;
  private cachedLifecycleMetrics: ReturnType<typeof aggregateWorkspaceLifecycleMetrics> | null = null;
  private cachedPlanProgress: WorkerLiveStatus['planProgress'] | null = null;
  private lastDbMetricsRefreshMs = 0;
  private liveWorkers: LiveWorkerSlotState[] = [];
  private pauseDrain: PauseDrainProgress = {
    phase: 'none',
    activeJobsRemaining: 0,
    updatedAt: new Date().toISOString(),
  };
  private exportProgress: ExportProgressState = {
    phase: 'idle',
    detail: 'Chưa xuất dữ liệu',
    updatedAt: new Date().toISOString(),
  };
  private controllerTelemetry: AdaptiveControllerTelemetry | null = null;
  private cpuBudgetTelemetry: UnifiedCpuBudgetTelemetry | null = null;
  private v3Insights: V3LiveInsightsSnapshot | null = null;
  private stopped = false;

  constructor(opts: { workspaceDir: string; configPath?: string; resultsDir?: string }) {
    this.workspaceDir = path.resolve(opts.workspaceDir);
    this.defaultConfigPath = path.resolve(opts.configPath ?? '/data/lab-config.json');
    this.resultsDir = path.resolve(opts.resultsDir ?? '/data/results');
    this.hotDir = process.env.OFFLINE_LAB_HOT_DIR?.trim() || null;
    this.registry = new AuthoritativeProfileRegistryService();
    this.matrixSvc = new MultiContextMatrixService(this.registry);
    this.planner = new ExperimentPlannerService(this.registry);
    this.scheduler = new GlobalWorkloadSchedulerService(this.registry, this.planner);
    this.perfTuner = new AutoPerformanceTunerService(this.registry);
    this.slicerWorkDir = path.resolve(process.env.SLICER_WORK_DIR || path.join(os.tmpdir(), 'slicer-jobs'));
    this.sessionManager = new OfflineLabSessionManager({
      workspaceDir: this.workspaceDir,
      hotDir: this.hotDir,
      slicerWorkDir: this.slicerWorkDir,
    });
    this.paths = getControlPaths(this.workspaceDir);
    fs.mkdirSync(this.paths.controlDir, { recursive: true });
    fs.mkdirSync(this.resultsDir, { recursive: true });
  }

  /**
   * Cleans orphaned `job_*` temporary OrcaSlicer directories left behind by a prior crash/SIGKILL.
   * Strictly ONLY runs on daemon startup when 0 OrcaSlicer processes are active; NEVER touches
   * SQLite DBs, snapshots, models, results, or other containers.
   */
  private cleanupOrphanedTempJobsOnStartup(): void {
    if (getActiveOrcaProcessCount() > 0 || !fs.existsSync(this.slicerWorkDir)) return;
    let removedDirs = 0;
    let reclaimedBytes = 0;
    try {
      for (const ent of fs.readdirSync(this.slicerWorkDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.startsWith('job_')) continue;
        const full = path.join(this.slicerWorkDir, ent.name);
        try {
          const stack = [full];
          while (stack.length > 0) {
            const d = stack.pop()!;
            for (const f of fs.readdirSync(d, { withFileTypes: true })) {
              const p = path.join(d, f.name);
              if (f.isDirectory()) stack.push(p);
              else if (f.isFile()) {
                try {
                  reclaimedBytes += fs.statSync(p).size;
                } catch {
                  /* ignore */
                }
              }
            }
          }
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs++;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    if (removedDirs > 0) {
      this.tempReclaimedBytesTotal += reclaimedBytes;
      this.logEvent(
        'info',
        'cleanup',
        `Startup orphan cleanup removed ${removedDirs} stale slicer job dir(s) (${(reclaimedBytes / 1048576).toFixed(2)} MB reclaimed) from ${this.slicerWorkDir}.`,
      );
    }
  }

  private getDiskPressureSnapshot(force = false): DiskPressureReport {
    const nowMs = Date.now();
    if (!force && this.lastDiskPressure && nowMs - this.lastDiskPressureCheckMs < 10_000) {
      return this.lastDiskPressure;
    }
    const targets: Array<{ label: string; targetPath: string }> = [
      { label: 'workspace', targetPath: this.workspaceDir },
      { label: 'slicer_tmp', targetPath: this.slicerWorkDir },
      { label: 'results', targetPath: this.resultsDir },
    ];
    if (this.hotDir) {
      targets.push({ label: 'hot_sqlite', targetPath: this.hotDir });
    }
    this.lastDiskPressure = evaluateDiskPressure(targets, {
      hostDiskStatusPath: this.paths.hostDiskStatusPath,
    });
    this.lastDiskPressureCheckMs = nowMs;
    return this.lastDiskPressure;
  }

  /**
   * Lightweight, non-blocking async heartbeat written every 1.5s to `.control/heartbeat.json`.
   * Performs ZERO SQLite opens and ZERO directory walks so heavy slicing / 9p bind-mount I/O
   * never causes false "Worker Offline" status!
   */
  private async writeFastHeartbeat(): Promise<void> {
    if (this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      this.healthMonitor.recordHeartbeatTick();
      const mem = process.memoryUsage();
      const disk = this.lastDiskPressure ?? this.getDiskPressureSnapshot(false);
      const hb: FastWorkerHeartbeat = {
        schemaVersion: '1.0.0',
        pid: process.pid,
        state: this.state,
        heartbeatAt: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - this.daemonStartedAtMs) / 1000),
        activeWorkerCount: this.liveWorkers.filter((w) => w.active).length,
        activeOrcaProcesses: getActiveOrcaProcessCount(),
        eventLoop: this.healthMonitor.getEventLoopMetrics(),
        heartbeatHealth: this.healthMonitor.getHeartbeatHealth(),
        daemonRssMb: Math.round((mem.rss / 1048576) * 10) / 10,
        v8HeapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
        containerMemoryCurrentMb: captureScopedMemorySnapshot().containerMemoryCurrentMb,
        diskPressureStatus: disk.overallStatus,
      };
      await writeJsonAtomicAsync(this.paths.heartbeatPath, hb);
    } catch {
      /* ignore transient bind-mount rename error */
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private logEvent(level: 'info' | 'warn' | 'error', source: string, message: string): void {
    try {
      if (
        fs.existsSync(this.paths.eventsPath) &&
        fs.statSync(this.paths.eventsPath).size > MAX_EVENT_LOG_BYTES
      ) {
        const archive = `${this.paths.eventsPath}.prev`;
        if (fs.existsSync(archive)) fs.unlinkSync(archive);
        fs.renameSync(this.paths.eventsPath, archive);
      }
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        source,
        message,
      });
      fs.appendFileSync(this.paths.eventsPath, `${line}\n`, 'utf8');
    } catch {
      /* ignore log I/O transient */
    }
    process.stdout.write(`[worker-daemon][${level}] ${message}\n`);
  }

  private readSignalMode(): SchedulerControlSignal {
    const sig = readJsonSafe<WorkerSignalState>(this.paths.signalPath);
    if (
      sig?.mode === 'pause' ||
      sig?.mode === 'stop_graceful' ||
      sig?.mode === 'stop_force' ||
      sig?.mode === 'cancel'
    ) {
      return sig.mode;
    }
    return 'run';
  }

  private buildPlanRequestFromConfig(
    rawCfg: RawLabConfig,
    override?: Partial<ExperimentPlanRequest>,
  ): ExperimentPlanRequest {
    const mCfg = rawCfg.multiContextMatrix ?? {};
    const ep = rawCfg.experimentPlan ?? {};
    const defaultWorkspaceSplit = path.join(this.workspaceDir, 'global-split-manifest.json');
    const splitPath =
      mCfg.globalSplitManifestPath && fs.existsSync(mCfg.globalSplitManifestPath)
        ? mCfg.globalSplitManifestPath
        : fs.existsSync(defaultWorkspaceSplit)
          ? defaultWorkspaceSplit
          : undefined;

    const legacyBudget = mCfg.candidateBudgetPerContext ?? rawCfg.candidateBudgetPerModel;
    const defaultPreset: OptimizationDepthPreset =
      ep.optimizationPreset ??
      (legacyBudget === 3
        ? 'quick'
        : legacyBudget === 20
          ? 'deep'
          : legacyBudget === 50
            ? 'extended'
            : legacyBudget && legacyBudget !== 10
              ? 'custom'
              : 'standard');

    const globalCapOverride =
      ep.globalMaxAttemptsOverride !== undefined
        ? ep.globalMaxAttemptsOverride
        : (mCfg.massBatchGuardrails?.globalMaxSlicingAttempts ?? null);

    return {
      runtimeSettings: resolveRuntimeSelection(rawCfg),
      modelsDirectory: rawCfg.modelsDirectory ?? '/data/models',
      workspaceDir: this.workspaceDir,
      globalSplitManifestPath: splitPath,
      purposeMode: ep.purposeMode ?? 'experience_collection',
      selectionMode: ep.selectionMode ?? 'smart',
      requestedModelCount: ep.requestedModelCount ?? null,
      manualModelHashes: ep.manualModelHashes,
      selectionSeed: ep.selectionSeed ?? 20261211,
      printerIds: mCfg.printerIds,
      nozzlesMm: mCfg.nozzlesMm,
      materials: mCfg.materials ?? ['PLA', 'PETG'],
      excludedContextIds: ep.excludedContextIds,
      optimizationPreset: defaultPreset,
      customCandidateBudget: ep.customCandidateBudget ?? legacyBudget,
      globalMaxAttemptsOverride: globalCapOverride,
      schedulingPolicy: ep.schedulingPolicy ?? 'baseline_first_then_refine',
      baselineOnly: Boolean(mCfg.baselineOnly),
      defaultPurpose: rawCfg.defaultPurpose ?? 'unknown',
      datasetSplitPolicy: rawCfg.datasetSplitPolicy,
      ...override,
    };
  }

  private computePlanProgressSummary(): WorkerLiveStatus['planProgress'] {
    const planSnap = readJsonSafe<ImmutablePlanSnapshot>(
      path.join(this.workspaceDir, 'active-plan-snapshot.json'),
    );
    const planLocked = ['running', 'pausing'].includes(this.state);
    if (!planSnap || planSnap.selectedModelHashes.length === 0) {
      return {
        planId: null,
        purposeMode: null,
        selectedModelsTotal: 0,
        completedModels: 0,
        partialModels: 0,
        pendingModels: 0,
        completedCells: 0,
        totalPlannedCells: 0,
        planLocked,
      };
    }

    const prog = probeExistingCellProgress(this.workspaceDir);
    let completedModels = 0;
    let partialModels = 0;
    let pendingModels = 0;
    let completedCells = 0;

    for (const mHash of planSnap.selectedModelHashes) {
      let modelCompletedCtxs = 0;
      let modelTouchedCtxs = 0;
      for (const ctxId of planSnap.selectedContextIds) {
        const info = prog.byCell.get(`${mHash}::${ctxId}`);
        if (info) {
          if (info.modelCompleted || info.committed >= planSnap.candidateBudgetCeiling) {
            modelCompletedCtxs++;
            completedCells++;
          } else if (info.committed > 0) {
            modelTouchedCtxs++;
          }
        }
      }
      const totalCtxs = Math.max(1, planSnap.selectedContextIds.length);
      if (modelCompletedCtxs >= totalCtxs) completedModels++;
      else if (modelCompletedCtxs > 0 || modelTouchedCtxs > 0) partialModels++;
      else pendingModels++;
    }

    return {
      planId: planSnap.planId,
      purposeMode: planSnap.purposeMode,
      selectedModelsTotal: planSnap.selectedModelHashes.length,
      completedModels,
      partialModels,
      pendingModels,
      completedCells,
      totalPlannedCells: planSnap.compatibleCellsCount,
      planLocked,
    };
  }

  private writeStatusSnapshot(forceRefreshMetrics = false): void {
    const hw = probeRuntimeHardware();
    const nonLoopback = Object.keys(os.networkInterfaces()).filter((n) => n !== 'lo');
    const nowMs = Date.now();
    const shouldWalkDisk = nowMs - this.lastDiskMeasureMs >= 30_000;
    const isActiveRun = this.state === 'running' || this.state === 'pausing' || this.state === 'stopping';
    // Phase 11.5 P0: Throttle synchronous 29-DB SQLite scans during active runs (every 12s instead of 3s)
    // so main event loop stays responsive while live session/progress counters update in real time!
    const dbRefreshIntervalMs = isActiveRun ? 12_000 : 3_000;
    const shouldRefreshDb =
      forceRefreshMetrics ||
      !this.cachedLifecycleMetrics ||
      !this.cachedPlanProgress ||
      shouldWalkDisk ||
      nowMs - this.lastDbMetricsRefreshMs >= dbRefreshIntervalMs;

    if (shouldRefreshDb) {
      this.cachedLifecycleMetrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
        skipDiskWalk: !shouldWalkDisk,
        hotContextsRoot: this.hotDir,
      });
      this.cachedPlanProgress = this.computePlanProgressSummary();
      this.lastDbMetricsRefreshMs = nowMs;
      if (shouldWalkDisk && this.cachedLifecycleMetrics.workspaceDiskBytes >= 0) {
        this.cachedWorkspaceDiskMb =
          Math.round((this.cachedLifecycleMetrics.workspaceDiskBytes / 1048576) * 100) / 100;
        this.lastDiskMeasureMs = nowMs;
      }
    }
    const metrics = this.cachedLifecycleMetrics!;
    const planProgress = this.cachedPlanProgress!;

    const planSnap = readJsonSafe<ImmutablePlanSnapshot>(
      path.join(this.workspaceDir, 'active-plan-snapshot.json'),
    );
    const committed = Math.max(
      metrics.totals.totalAttempts,
      isActiveRun ? this.runStartCommitted + this.activeSessionNewAttempts : 0,
    );
    if (committed !== this.lastCommittedAttemptsSeen) {
      this.lastCommittedAttemptsSeen = committed;
      this.lastProgressChangeAt = new Date().toISOString();
    }
    const effectiveTarget =
      this.runTargetAttempts > 0
        ? this.runTargetAttempts
        : planSnap
          ? this.runStartCommitted + planSnap.effectiveAttemptsLimit
          : committed;

    const elapsedSec =
      this.runStartedAtMs !== null
        ? Math.max(0, Math.round(((Date.now() - this.runStartedAtMs) / 1000) * 10) / 10)
        : 0;
    const newSinceStart = Math.max(0, committed - this.runStartCommitted);
    const fallbackSpm =
      elapsedSec >= 3 && newSinceStart > 0 ? Math.round((newSinceStart / elapsedSec) * 60 * 10) / 10 : 0;
    const throughputSlicesPerMin =
      this.controllerTelemetry && this.controllerTelemetry.rollingAttemptsPerMin > 0
        ? this.controllerTelemetry.rollingAttemptsPerMin
        : fallbackSpm;
    const effectivePerMin =
      this.controllerTelemetry && this.controllerTelemetry.rollingEffectivePerMin > 0
        ? this.controllerTelemetry.rollingEffectivePerMin
        : throughputSlicesPerMin;
    const actualOrcaPerMin =
      this.controllerTelemetry && this.controllerTelemetry.rollingActualOrcaPerMin > 0
        ? this.controllerTelemetry.rollingActualOrcaPerMin
        : throughputSlicesPerMin;

    const remaining = Math.max(0, effectiveTarget - committed);
    const etaSec =
      this.state === 'running' && throughputSlicesPerMin > 0 && remaining > 0
        ? Math.round((remaining / throughputSlicesPerMin) * 60)
        : null;
    const progressPct =
      effectiveTarget > 0 ? Math.min(100, Math.round((committed / effectiveTarget) * 1000) / 10) : 0;

    const orcaProcs = getActiveOrcaProcesses();
    const memTelemetry = captureScopedMemorySnapshot({
      orcaPids: orcaProcs.map((p) => p.pid),
    });
    const diskPressure = this.getDiskPressureSnapshot(false);
    const liveCurrentSession = this.sessionManager.getCurrentSession();
    if (
      liveCurrentSession &&
      this.activeSessionId &&
      liveCurrentSession.sessionId === this.activeSessionId &&
      isActiveRun &&
      this.runStartedAtMs !== null
    ) {
      liveCurrentSession.totalRuntimeSec =
        Math.round((this.activeSessionBaseRuntimeSec + elapsedSec) * 10) / 10;
    }

    const status: WorkerLiveStatus = {
      schemaVersion: '2.0.0',
      runnerVersion: OFFLINE_LAB_RUNNER_VERSION,
      engineVersion: this.verifiedEngine?.engineVersion ?? 'unverified',
      registryDigest: this.registry.getRegistryDigest(),
      workerState: this.state,
      workerPid: process.pid,
      workerHeartbeatAt: new Date().toISOString(),
      networkIsolated: nonLoopback.length === 0,
      networkInterfaces: Object.keys(os.networkInterfaces()),
      gpuPassthroughRequired: false,
      hardware: hw,
      activeCommandId: this.activeCommandId,
      activeAction: this.activeAction,
      lastCompletedCommandId: this.lastCompletedCommandId,
      progress: {
        targetAttempts: effectiveTarget,
        committedAttempts: committed,
        baselineCommittedAtRunStart: this.runStartCommitted,
        runNewAttempts: newSinceStart,
        progressPct,
        startedAt: this.runStartedAtMs ? new Date(this.runStartedAtMs).toISOString() : null,
        elapsedSec,
        throughputSlicesPerMin,
        effectivePerMin,
        actualOrcaPerMin,
        etaSec,
      },
      planProgress,
      workers: this.liveWorkers,
      activeWorkerCount: this.liveWorkers.filter((w) => w.active).length,
      activeOrcaProcesses: getActiveOrcaProcessCount(),
      pauseDrain: this.pauseDrain,
      exportProgress: this.exportProgress,
      controller: this.controllerTelemetry,
      cpuBudget: this.cpuBudgetTelemetry,
      currentSession: liveCurrentSession,
      lifetimeWorkspace: {
        totalAccumulatedExperiments: metrics.totals.totalAttempts,
        effectiveExperiments: metrics.totals.effective,
        ragEligibleExperiences: metrics.totals.ragEligible ?? 0,
        historicalFailures: metrics.totals.slice_failure + metrics.totals.safety_rejected,
        sessionsCount: this.sessionManager.listSessions().length,
        workspaceStorageMb: this.cachedWorkspaceDiskMb,
      },
      lifecycleCounters: metrics.totals,
      perContext: metrics.perContext,
      workspaceDiskMb: this.cachedWorkspaceDiskMb,
      tempReclaimedMb: Math.round((this.tempReclaimedBytesTotal / 1048576) * 100) / 100,
      memoryTelemetry: memTelemetry,
      controlPlaneHealth: {
        eventLoop: this.healthMonitor.getEventLoopMetrics(),
        heartbeat: this.healthMonitor.getHeartbeatHealth(),
        statusUpdatedAt: new Date().toISOString(),
        lastProgressChangeAt: this.lastProgressChangeAt,
      },
      diskPressure,
      v3Insights: this.v3Insights,
      lastError: this.lastError,
      lastExport: this.lastExport,
    };
    if (forceRefreshMetrics || !isActiveRun) {
      writeJsonAtomic(this.paths.liveStatusPath, status);
    } else if (!this.statusWriteInFlight) {
      this.statusWriteInFlight = true;
      void writeJsonAtomicAsync(this.paths.liveStatusPath, status)
        .catch(() => {})
        .finally(() => {
          this.statusWriteInFlight = false;
        });
    }
  }

  private loadExecutionConfig(overridePath?: string): RawLabConfig {
    const cfgPath = overridePath ? path.resolve(overridePath) : this.defaultConfigPath;
    if (!fs.existsSync(cfgPath)) {
      throw new Error(`Configuration file not found: ${cfgPath}`);
    }
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as RawLabConfig;
  }

  private async handleCommand(cmd: WorkerCommandEnvelope): Promise<void> {
    const ackMs = this.healthMonitor.recordCommandAck(cmd.requestedAt);
    this.activeCommandId = cmd.id;
    this.activeAction = cmd.action;
    this.lastError = null;
    this.logEvent(
      'info',
      'daemon',
      `Accepted command ${cmd.id}: action=${cmd.action} (ackLatency=${ackMs}ms)`,
    );

    try {
      if (cmd.action === 'scan') {
        this.state = 'scanning';
        this.writeStatusSnapshot();
        const rawCfg = this.loadExecutionConfig(cmd.payload?.configPath);
        this.planner.invalidateCatalogCache();
        const planReq = this.buildPlanRequestFromConfig(rawCfg, {
          baselineOnly:
            cmd.payload?.baselineOnly !== undefined ? Boolean(cmd.payload.baselineOnly) : undefined,
        });
        const built = this.planner.buildExperimentPlan(planReq, { forceRescan: true });
        fs.writeFileSync(
          path.join(this.workspaceDir, 'last-plan-preview.json'),
          JSON.stringify(built.plan, null, 2),
          'utf8',
        );
        // Also write legacy multi-context-matrix.json summary for backward compatibility
        const cat = this.planner.discoverCatalog({
          modelsDirectory: planReq.modelsDirectory,
          workspaceDir: this.workspaceDir,
          globalSplitManifestPath: planReq.globalSplitManifestPath,
        });
        fs.writeFileSync(
          path.join(this.workspaceDir, 'model-catalog-summary.json'),
          JSON.stringify(cat.catalogSummary, null, 2),
          'utf8',
        );
        this.logEvent(
          'info',
          'scan',
          `Scan complete: ${built.plan.librarySummary.validUniqueModels} valid STLs (${built.plan.librarySummary.totalFamilies} families; dev=${built.plan.librarySummary.availableBySplit.development}, val=${built.plan.librarySummary.availableBySplit.validation}, held_out=${built.plan.librarySummary.availableBySplit.held_out}) · ${built.plan.hardwareMatrixSummary.eligibleContexts.length} eligible contexts (${built.plan.hardwareMatrixSummary.blockedContexts.length} blocked) · selected ${built.plan.selectionSummary.selectedModelCount} STLs -> ${built.plan.executionBudget.compatibleCellsCount} cells (${built.plan.executionBudget.plannedNewAttempts} new attempts).`,
        );
        this.state = 'idle';
      } else if (cmd.action === 'benchmark') {
        this.state = 'benchmarking';
        this.writeStatusSnapshot();
        const rawCfg = this.loadExecutionConfig(cmd.payload?.configPath);
        const report: AutoPerfBenchmarkReport = await this.perfTuner.runAutoBenchmark({
          workspaceDir: this.workspaceDir,
          modelsDirectory: rawCfg.modelsDirectory ?? '/data/models',
          onProgress: (msg) => {
            this.logEvent('info', 'benchmark', msg);
            this.writeStatusSnapshot();
          },
        });
        this.logEvent(
          'info',
          'benchmark',
          `Full-pipeline Auto Benchmark complete: recommended concurrency=${report.recommendedProfile.concurrency}, threadsPerJob=${report.recommendedProfile.threadsPerJob} (${report.recommendedProfile.estimatedSlicesPerMinute} effective/min, mechanism=${report.orcaThreadControlMechanism}).`,
        );

        if (cmd.payload?.applyRecommended !== false) {
          const cfgPath = cmd.payload?.configPath
            ? path.resolve(cmd.payload.configPath)
            : this.defaultConfigPath;
          try {
            const existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
            existing.performanceMode = 'auto';
            existing.concurrency = report.recommendedProfile.concurrency;
            existing.maxMemoryMb = report.recommendedProfile.maxMemoryMb;
            existing.threadsPerJob = report.recommendedProfile.threadsPerJob;
            const curMx = (existing.multiContextMatrix as Record<string, unknown> | undefined) ?? {
              enabled: true,
            };
            existing.multiContextMatrix = {
              ...curMx,
              concurrency: report.recommendedProfile.concurrency,
              threadsPerJob: report.recommendedProfile.threadsPerJob,
            };
            fs.writeFileSync(cfgPath, JSON.stringify(existing, null, 2), 'utf8');
            this.logEvent(
              'info',
              'benchmark',
              `Applied AUTO profile (c=${report.recommendedProfile.concurrency}, t=${report.recommendedProfile.threadsPerJob}) to ${cfgPath}.`,
            );
          } catch (err) {
            this.logEvent(
              'warn',
              'benchmark',
              `Benchmark succeeded but could not write ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        this.state = 'idle';
      } else if (cmd.action === 'verify_workspace') {
        this.logEvent(
          'info',
          'migration',
          'Verifying workspace referential integrity & checking legacy snapshots...',
        );
        const rec = verifyAndRecoverLegacyWorkspace(this.workspaceDir, { createBackup: true });
        this.logEvent(
          'info',
          'migration',
          `Workspace verified: ${rec.contextsScanned} contexts, ${rec.experimentsScanned} experiments, recovered ${rec.cryptographicallyRecovered} verified resolvedConfig snapshots (unrecoverable=${rec.unrecoverableMissingCount}).`,
        );
        this.state = 'idle';
      } else if (cmd.action === 'start' || cmd.action === 'resume') {
        writeJsonAtomic(this.paths.signalPath, {
          mode: 'run',
          updatedAt: new Date().toISOString(),
        });
        this.state = 'running';
        this.pauseDrain = {
          phase: 'none',
          activeJobsRemaining: 0,
          updatedAt: new Date().toISOString(),
        };
        const rawCfg = this.loadExecutionConfig(cmd.payload?.configPath);
        const requested = resolveRuntimeSelection(cmd.payload?.runtimeSettings ?? rawCfg);
        const runtimeSettings = { ...requested, ...await verifyRuntimeEngine() };
        if (cmd.action === 'resume') {
          const previous = this.sessionManager.loadStore();
          const pinned = previous.sessions.find(s => s.sessionId === (this.activeSessionId ?? previous.activeSessionId))?.runtimeSettings;
          if (!pinned) throw new Error('SESSION_RUNTIME_UNVERIFIED: legacy session has no pinned runtime settings; start a new session');
          if (JSON.stringify(pinned) !== JSON.stringify(runtimeSettings)) throw new Error('SESSION_RUNTIME_MISMATCH: restore the pinned optimizer, VPQE and engine before resume');
        }
        const mCfg = rawCfg.multiContextMatrix ?? {};
        const guardrails = mCfg.massBatchGuardrails ?? {};

        // On resume, reuse pinned active-plan-snapshot.json ONLY if current session is paused (NEVER stopped!)
        let sessionRecord: ExperimentSessionRecord;
        let planReq: ExperimentPlanRequest;
        if (cmd.action === 'resume') {
          sessionRecord = this.sessionManager.resumeExistingSession(this.activeSessionId);
          const snap =
            sessionRecord.immutablePlan ??
            readJsonSafe<ImmutablePlanSnapshot>(path.join(this.workspaceDir, 'active-plan-snapshot.json'));
          planReq = this.buildPlanRequestFromConfig(
            rawCfg,
            snap
              ? {
                  purposeMode: snap.purposeMode,
                  selectionMode: 'manual',
                  manualModelHashes: snap.selectedModelHashes,
                  selectionSeed: snap.selectionSeed,
                  optimizationPreset: snap.optimizationPreset,
                  customCandidateBudget: snap.candidateBudgetCeiling,
                  schedulingPolicy: snap.schedulingPolicy,
                  baselineOnly: snap.baselineOnly,
                  globalMaxAttemptsOverride: snap.globalMaxAttemptsOverride,
                }
              : cmd.payload?.planRequestOverride,
          );
          if (snap) {
            planReq.printerIds = undefined;
            planReq.nozzlesMm = undefined;
            planReq.materials = undefined;
            planReq.excludedContextIds = this.registry.listContexts().filter(c => !snap.selectedContextIds.includes(c.contextId)).map(c => c.contextId);
            planReq.runtimeSettings = runtimeSettings;
          }
        } else {
          planReq = this.buildPlanRequestFromConfig(rawCfg, cmd.payload?.planRequestOverride);
          planReq.runtimeSettings = runtimeSettings;
          const builtForSession = this.planner.buildExperimentPlan(planReq);
          sessionRecord = this.sessionManager.createNewSession({
            immutablePlan: builtForSession.snapshot,
            runtimeSettings,
            selectedModelLabels: builtForSession.plan.selectionSummary.selectedModels.map((m) => m.filename),
            reusedExperiments: builtForSession.plan.executionBudget.reusableCommittedExperiments,
            continuationOfSessionId: cmd.payload?.continuationOfSessionId ?? null,
          });
        }
        this.activeSessionId = sessionRecord.sessionId;
        this.activeSessionBaseProgress = { ...sessionRecord.progress };
        this.activeSessionBaseRuntimeSec = sessionRecord.totalRuntimeSec ?? 0;
        this.lastSessionPersistMs = 0;
        this.activeSessionNewAttempts = 0;

        const preMetrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
          skipDiskWalk: true,
          hotContextsRoot: this.hotDir,
        });
        this.runStartCommitted = preMetrics.totals.totalAttempts;
        this.runStartedAtMs = Date.now();

        // Pre-compute target attempts for THIS session (strictly separated from lifetime workspace!)
        const previewBuilt = this.planner.buildExperimentPlan(planReq);
        this.runTargetAttempts =
          this.runStartCommitted + previewBuilt.plan.executionBudget.effectiveAttemptsLimit;

        const perfMode = rawCfg.performanceMode ?? 'auto';
        const { optimizerMode, vpqeMode } = runtimeSettings;
        this.v3Insights = null;
        const benchRep = readJsonSafe<AutoPerfBenchmarkReport>(
          path.join(this.workspaceDir, 'perf-benchmark-report.json'),
        );
        const initConcurrency =
          perfMode === 'auto' && benchRep?.recommendedProfile?.concurrency
            ? benchRep.recommendedProfile.concurrency
            : Number(mCfg.concurrency ?? rawCfg.concurrency ?? 4);
        const initThreads =
          perfMode === 'auto' && benchRep?.recommendedProfile?.threadsPerJob
            ? benchRep.recommendedProfile.threadsPerJob
            : Number(mCfg.threadsPerJob ?? rawCfg.threadsPerJob ?? (initConcurrency >= 4 ? 1 : 2));

        this.logEvent(
          'info',
          'run',
          `Starting Session ${sessionRecord.sessionId} (optimizer=${runtimeSettings.optimizerVersion}, vpqe=${vpqeMode}, engine=${runtimeSettings.engineVersion}, action=${cmd.action}, mode=${perfMode}, purpose=${planReq.purposeMode}, selectedSTLs=${previewBuilt.plan.selectionSummary.selectedModelCount}, cells=${previewBuilt.plan.executionBudget.compatibleCellsCount}, plannedNew=${previewBuilt.plan.executionBudget.effectiveAttemptsLimit}, reused=${previewBuilt.plan.executionBudget.reusableCommittedExperiments}, initConc=${initConcurrency}, threads=${initThreads}).`,
        );

        let lastTelemetryWriteMs = 0;
        const res = await this.scheduler.runScheduledBatch(
          {
            planRequest: planReq,
            hostContextPath: rawCfg.hostContextPath,
            performanceMode: perfMode,
            optimizerMode,
            vpqeMode,
            runtimeIdentity: runtimeSettings,
            initialConcurrency: initConcurrency,
            initialThreadsPerJob: initThreads,
            maxMemoryMb: rawCfg.maxMemoryMb,
            sliceTimeoutMs: rawCfg.sliceTimeoutMs,
            diskQuotaMb: guardrails.diskQuotaMb,
            retentionPolicy: rawCfg.retentionPolicy ?? {
              ...DEFAULT_RETENTION_POLICY,
              mode: 'MINIMAL',
              maxRetainedGcodesPerModel: 0,
            },
            searchStrategy: rawCfg.searchStrategy as Record<string, boolean | number> | undefined,
          },
          {
            preferDirectCli: true,
            performanceModeChecker: () => {
              const pm = readJsonSafe<{ mode?: LabPerformanceProfileMode }>(this.paths.perfModePath);
              if (
                pm?.mode === 'auto' ||
                pm?.mode === 'max_performance' ||
                pm?.mode === 'balanced' ||
                pm?.mode === 'background' ||
                pm?.mode === 'manual'
              ) {
                return pm.mode;
              }
              return null;
            },
            controlSignalChecker: () => {
              const sig = this.readSignalMode();
              if (sig === 'pause' && this.state === 'running') {
                this.state = 'pausing';
                this.sessionManager.updateSession(sessionRecord.sessionId, { status: 'pausing' });
                this.writeStatusSnapshot();
              } else if ((sig === 'stop_graceful' || sig === 'stop_force') && this.state === 'running') {
                this.state = 'stopping';
                this.sessionManager.updateSession(sessionRecord.sessionId, { status: 'stopping' });
                if (sig === 'stop_force') {
                  forceStopActiveOrcaProcesses();
                }
                this.writeStatusSnapshot();
              }
              return sig;
            },
            onLog: (level, source, msg) => {
              this.logEvent(level, source, msg);
            },
            onTelemetry: (snap) => {
              this.liveWorkers = snap.workers;
              this.pauseDrain = snap.pauseDrain;
              this.controllerTelemetry = snap.controller;
              if (snap.cpuBudget) this.cpuBudgetTelemetry = snap.cpuBudget;
              if (snap.v3Insights) this.v3Insights = snap.v3Insights;
              this.activeSessionNewAttempts = snap.attemptsThisRun;
              const now = Date.now();
              // Phase 11.5 P0: Persist live committed session counters throughout execution (NOT only at termination!)
              if (
                this.activeSessionId &&
                this.activeSessionBaseProgress &&
                this.runStartedAtMs !== null &&
                (snap.forceSessionSync || now - this.lastSessionPersistMs >= 2500)
              ) {
                this.lastSessionPersistMs = now;
                const liveElapsedSec = Math.max(
                  0,
                  Math.round(((now - this.runStartedAtMs) / 1000) * 10) / 10,
                );
                const base = this.activeSessionBaseProgress;
                this.sessionManager.updateSession(this.activeSessionId, {
                  totalRuntimeSecAbsolute:
                    Math.round((this.activeSessionBaseRuntimeSec + liveElapsedSec) * 10) / 10,
                  progressAbsolute: {
                    plannedAttempts: base.plannedAttempts,
                    newExecutions: base.newExecutions + snap.attemptsThisRun,
                    actualOrcaExecutions: base.actualOrcaExecutions + (snap.actualOrcaThisRun ?? 0),
                    reusedExperiments: base.reusedExperiments,
                    effectiveExperiments: base.effectiveExperiments + (snap.effectiveThisRun ?? 0),
                    vpqeCompleteExperiments: (base.vpqeCompleteExperiments ?? 0) + (snap.vpqeCompleteThisRun ?? 0),
                    acceptedV3Candidates: (base.acceptedV3Candidates ?? 0) + (snap.v3Insights?.acceptedCandidates ?? 0),
                    rejectedV3Candidates: (base.rejectedV3Candidates ?? 0) + (snap.v3Insights?.rejectedLocalRegressions ?? 0) + (snap.v3Insights?.rejectedNoGain ?? 0),
                    failedExperiments: base.failedExperiments + (snap.failedThisRun ?? 0),
                    cancelledExperiments: base.cancelledExperiments + (snap.cancelledThisRun ?? 0),
                    terminalCells: Math.min(
                      base.totalPlannedCells,
                      base.terminalCells + (snap.terminalCellsThisRun ?? 0),
                    ),
                    totalPlannedCells: base.totalPlannedCells,
                  },
                });
              }
              if (now - lastTelemetryWriteMs >= 1000 || snap.pauseDrain.phase !== 'none') {
                lastTelemetryWriteMs = now;
                this.writeStatusSnapshot();
              }
            },
          },
        );

        const runElapsedSec = Math.round(((Date.now() - this.runStartedAtMs) / 1000) * 10) / 10;
        const terminalCellsCount = Object.values(res.profiling.cellTerminalReasons ?? {}).reduce(
          (a, b) => a + b,
          0,
        );
        const baseProg = this.activeSessionBaseProgress ?? sessionRecord.progress;
        const finalRuntimeSecAbsolute =
          Math.round((this.activeSessionBaseRuntimeSec + runElapsedSec) * 10) / 10;
        const finalProgressAbsolute: ExperimentSessionProgress = {
          plannedAttempts: baseProg.plannedAttempts,
          newExecutions: baseProg.newExecutions + res.attemptsExecutedThisRun,
          actualOrcaExecutions: baseProg.actualOrcaExecutions + res.actualOrcaInvocationsThisRun,
          reusedExperiments: baseProg.reusedExperiments,
          effectiveExperiments: baseProg.effectiveExperiments + res.effectiveThisRun,
          vpqeCompleteExperiments: (baseProg.vpqeCompleteExperiments ?? 0) + res.vpqeCompleteThisRun,
          acceptedV3Candidates: (baseProg.acceptedV3Candidates ?? 0) + (res.v3Insights?.acceptedCandidates ?? 0),
          rejectedV3Candidates: (baseProg.rejectedV3Candidates ?? 0) + (res.v3Insights?.rejectedLocalRegressions ?? 0) + (res.v3Insights?.rejectedNoGain ?? 0),
          failedExperiments: baseProg.failedExperiments + res.failedThisRun,
          cancelledExperiments: baseProg.cancelledExperiments + res.cancelledThisRun,
          terminalCells: Math.min(baseProg.totalPlannedCells, baseProg.terminalCells + terminalCellsCount),
          totalPlannedCells: baseProg.totalPlannedCells,
        };
        this.controllerTelemetry = res.controllerTelemetry;
        this.liveWorkers = [];
        const sigFinal = this.readSignalMode();

        if (res.status === 'stopped' || sigFinal === 'stop_graceful' || sigFinal === 'stop_force') {
          this.state = 'stopped';
          this.sessionManager.updateSession(sessionRecord.sessionId, {
            status: 'stopped',
            endedAt: new Date().toISOString(),
            totalRuntimeSecAbsolute: finalRuntimeSecAbsolute,
            terminalReason: sigFinal === 'stop_force' ? 'user_force_stop' : 'user_graceful_stop',
            terminalReasonBreakdown: res.profiling.cellTerminalReasons,
            progressAbsolute: finalProgressAbsolute,
          });
          this.activeSessionId = null;
          this.activeSessionBaseProgress = null;
          this.logEvent(
            'warn',
            'run',
            `Session ${sessionRecord.sessionId} stopped (${sigFinal === 'stop_force' ? 'FORCE' : 'GRACEFUL'}): ${res.attemptsExecutedThisRun} new attempts (${res.effectiveThisRun} effective, ${res.cancelledThisRun} cancelled). Ready for New Session.`,
          );
        } else if (res.status === 'blocked') {
          this.state = 'blocked';
          this.sessionManager.updateSession(sessionRecord.sessionId, {
            status: 'blocked',
            endedAt: new Date().toISOString(),
            totalRuntimeSecAbsolute: finalRuntimeSecAbsolute,
            terminalReason: res.watchdogBlockedReason ?? 'scheduler_watchdog_blocked',
            terminalReasonBreakdown: res.profiling.cellTerminalReasons,
            progressAbsolute: finalProgressAbsolute,
          });
          this.logEvent('error', 'run', res.watchdogBlockedReason ?? 'Session blocked by watchdog.');
        } else if (res.status === 'cancelled') {
          this.state = 'cancelled';
          this.sessionManager.updateSession(sessionRecord.sessionId, {
            status: 'stopped',
            endedAt: new Date().toISOString(),
            totalRuntimeSecAbsolute: finalRuntimeSecAbsolute,
            terminalReason: 'user_cancelled',
            terminalReasonBreakdown: res.profiling.cellTerminalReasons,
            progressAbsolute: finalProgressAbsolute,
          });
          this.activeSessionId = null;
          this.activeSessionBaseProgress = null;
          this.logEvent(
            'warn',
            'run',
            `Session ${sessionRecord.sessionId} cancelled: ${res.attemptsExecutedThisRun} new attempts (${res.effectiveThisRun} effective).`,
          );
        } else if (res.status === 'paused') {
          this.state = 'paused';
          this.pauseDrain = {
            phase: 'paused',
            activeJobsRemaining: 0,
            updatedAt: new Date().toISOString(),
          };
          this.sessionManager.updateSession(sessionRecord.sessionId, {
            status: 'paused',
            totalRuntimeSecAbsolute: finalRuntimeSecAbsolute,
            terminalReason: res.stoppedByDiskPressure
              ? 'disk_pressure_guard'
              : res.stoppedByGlobalCap
                ? 'global_attempt_cap_reached'
                : res.stoppedByDiskQuota
                  ? 'disk_quota_reached'
                  : 'user_paused',
            terminalReasonBreakdown: res.profiling.cellTerminalReasons,
            progressAbsolute: finalProgressAbsolute,
          });
          this.logEvent(
            'info',
            'run',
            `Session ${sessionRecord.sessionId} paused cleanly after ${res.attemptsExecutedThisRun} new attempts (${res.profiling.attemptsPerMin} attempts/min, ${res.profiling.effectiveExperimentsPerMin} effective/min). Ready for Resume, Stop Session, or Partial Export.`,
          );
        } else {
          this.state = 'completed';
          this.sessionManager.updateSession(sessionRecord.sessionId, {
            status: 'completed',
            endedAt: new Date().toISOString(),
            totalRuntimeSecAbsolute: finalRuntimeSecAbsolute,
            terminalReason: 'all_planned_cells_completed',
            terminalReasonBreakdown: res.profiling.cellTerminalReasons,
            progressAbsolute: finalProgressAbsolute,
          });
          this.activeSessionId = null;
          this.activeSessionBaseProgress = null;
          this.logEvent(
            'info',
            'run',
            `Session ${sessionRecord.sessionId} completed: ${res.attemptsExecutedThisRun} attempts (${res.effectiveThisRun} effective, ${res.reusedCommittedCount} reused) across ${res.contextsTouched.length} contexts at ${res.profiling.effectiveExperimentsPerMin} effective/min.`,
          );
        }
        void this.activeSessionNewAttempts;
      } else if (cmd.action === 'export') {
        this.state = 'exporting';
        const setExpStage = (phase: ExportProgressState['phase'], detail: string) => {
          this.exportProgress = { phase, detail, updatedAt: new Date().toISOString() };
          this.writeStatusSnapshot();
        };
        setExpStage('preparing', 'Kiểm tra tính toàn vẹn snapshot trước khi đóng gói...');

        // Automatically recover any legacy cryptographically verifiable resolvedConfigHash snapshots before export!
        const rec = verifyAndRecoverLegacyWorkspace(this.workspaceDir, { createBackup: false });
        if (rec.cryptographicallyRecovered > 0) {
          this.logEvent(
            'info',
            'export',
            `Cryptographically recovered ${rec.cryptographicallyRecovered} legacy resolvedConfigHash snapshot(s) verified via SHA-256.`,
          );
        }

        const mode = cmd.payload?.exportMode ?? 'MINIMAL';
        const partial = cmd.payload?.partial !== false;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const safeBase = (
          cmd.payload?.outputFilename || `experiment-results-${mode.toLowerCase()}-${stamp}.zip`
        )
          .replace(/[^a-zA-Z0-9._-]/g, '_')
          .replace(/^\.+/, '');
        const outFile = safeBase.endsWith('.zip') ? safeBase : `${safeBase}.zip`;
        const outPath = path.join(this.resultsDir, outFile);

        const exp = this.matrixSvc.exportUnifiedResults(this.workspaceDir, outPath, {
          allowPartial: partial,
          retentionModeOverride: mode,
          onStage: (st, detail) => setExpStage(st, detail),
        });
        this.lastExport = {
          filename: outFile,
          mode,
          partial: exp.manifest.isPartialExport,
          bytesWritten: exp.bytesWritten,
          sha256: exp.sha256,
          exportedAt: new Date().toISOString(),
        };
        setExpStage('ready', `Sẵn sàng tải xuống: ${outFile} (${(exp.bytesWritten / 1024).toFixed(1)} KB)`);
        this.logEvent(
          'info',
          'export',
          `Exported ${outFile} (${(exp.bytesWritten / 1024).toFixed(1)} KB, mode=${mode}, partial=${exp.manifest.isPartialExport}, batchStatus=${exp.manifest.batchStatus}, contexts=${exp.contextsMerged}, refsVerified=${exp.manifest.referentialIntegrity?.verified}, sha256=${exp.sha256.slice(0, 16)}...).`,
        );
        this.state = this.readSignalMode() === 'pause' ? 'paused' : 'idle';
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (cmd.action === 'start' || cmd.action === 'resume') {
        const current = this.sessionManager.getCurrentSession();
        if (current && ['running', 'pausing'].includes(current.status)) this.sessionManager.updateSession(current.sessionId, { status: 'blocked', terminalReason: this.lastError, endedAt: new Date().toISOString() });
      }
      if (cmd.action === 'export') {
        this.exportProgress = {
          phase: 'error',
          detail: this.lastError,
          updatedAt: new Date().toISOString(),
        };
      }
      this.state = 'error';
      this.logEvent('error', cmd.action, `Command ${cmd.action} failed: ${this.lastError}`);
    } finally {
      this.lastCompletedCommandId = cmd.id;
      this.activeCommandId = null;
      this.activeAction = null;
      this.writeStatusSnapshot();
    }
  }

  async runLoop(): Promise<void> {
    try { this.verifiedEngine = await verifyRuntimeEngine(); }
    catch (error) { this.logEvent('error', 'runtime', `Engine verification failed: ${String(error)}`); }
    process.on('SIGTERM', () => {
      this.stopped = true;
    });
    process.on('SIGINT', () => {
      this.stopped = true;
    });

    // Reconcile any interrupted session from prior daemon crash; NEVER auto-resume a stopped session!
    this.sessionManager.reconcileAfterDaemonStartup();
    this.cleanupOrphanedTempJobsOnStartup();
    this.logEvent(
      'info',
      'daemon',
      `Offline Lab Worker Daemon V2 (CPU-First) started (pid=${process.pid}, workspace=${this.workspaceDir}, hotDir=${this.hotDir ?? 'direct'}, slicerWorkDir=${this.slicerWorkDir}, networkIsolated=${Object.keys(os.networkInterfaces()).filter((n) => n !== 'lo').length === 0}, GPU required=false).`,
    );
    this.writeStatusSnapshot(true);
    void this.writeFastHeartbeat();

    // Fast lightweight async heartbeat (ZERO SQLite opens, ZERO disk walks) every 1.5s
    const fastHeartbeat = setInterval(() => {
      void this.writeFastHeartbeat();
    }, 1500);

    // Rich status snapshot every 3s (throttled SQLite & async atomic write during active runs)
    const statusRefresh = setInterval(() => {
      this.writeStatusSnapshot();
    }, 3000);

    try {
      while (!this.stopped) {
        const cmd = readJsonSafe<WorkerCommandEnvelope>(this.paths.commandPath);
        if (cmd?.id && cmd.id !== this.lastCompletedCommandId) {
          try {
            fs.unlinkSync(this.paths.commandPath);
          } catch {
            /* ignore */
          }
          await this.handleCommand(cmd);
        } else {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    } finally {
      clearInterval(fastHeartbeat);
      clearInterval(statusRefresh);
      this.healthMonitor.stop();
      this.logEvent('info', 'daemon', 'Offline Lab Worker Daemon V2 shutting down cleanly.');
      this.writeStatusSnapshot(true);
    }
  }
}

export type { RuntimeProfilingReport };
