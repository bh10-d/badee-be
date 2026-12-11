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
import {
  GlobalWorkloadSchedulerService,
  type LiveWorkerSlotState,
  type PauseDrainProgress,
  type RuntimeProfilingReport,
  verifyAndRecoverLegacyWorkspace,
} from './global-workload-scheduler.service';
import {
  aggregateWorkspaceLifecycleMetrics,
  type LifecycleCounterTotals,
  MultiContextMatrixService,
  type PerContextLiveSummary,
} from './multi-context-matrix.service';
import { DEFAULT_RETENTION_POLICY, OFFLINE_LAB_RUNNER_VERSION } from './offline-lab-contracts';
import { getActiveOrcaProcessCount } from './shared-core-runtime';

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
    applyRecommended?: boolean;
    exportMode?: 'MINIMAL' | 'SELECTIVE' | 'FULL';
    partial?: boolean;
    outputFilename?: string;
    baselineOnly?: boolean;
    planRequestOverride?: Partial<ExperimentPlanRequest>;
  };
}

export interface WorkerSignalState {
  mode: 'run' | 'pause' | 'cancel';
  updatedAt: string;
}

export type WorkerDaemonState =
  | 'idle'
  | 'scanning'
  | 'benchmarking'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'exporting'
  | 'completed'
  | 'cancelled'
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
  lifecycleCounters: LifecycleCounterTotals;
  perContext: PerContextLiveSummary[];
  workspaceDiskMb: number;
  tempReclaimedMb: number;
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

export function getControlPaths(workspaceDir: string) {
  const controlDir = path.join(workspaceDir, '.control');
  return {
    controlDir,
    commandPath: path.join(controlDir, 'command.json'),
    signalPath: path.join(controlDir, 'signal.json'),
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
  performanceMode?: 'auto' | 'manual';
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
  private readonly workspaceDir: string;
  private readonly defaultConfigPath: string;
  private readonly resultsDir: string;
  private readonly hotDir: string | null;
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly matrixSvc: MultiContextMatrixService;
  private readonly planner: ExperimentPlannerService;
  private readonly scheduler: GlobalWorkloadSchedulerService;
  private readonly perfTuner: AutoPerformanceTunerService;
  private readonly paths: ReturnType<typeof getControlPaths>;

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
    this.paths = getControlPaths(this.workspaceDir);
    fs.mkdirSync(this.paths.controlDir, { recursive: true });
    fs.mkdirSync(this.resultsDir, { recursive: true });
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

  private readSignalMode(): 'run' | 'pause' | 'cancel' {
    const sig = readJsonSafe<WorkerSignalState>(this.paths.signalPath);
    if (sig?.mode === 'pause' || sig?.mode === 'cancel') return sig.mode;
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

  private writeStatusSnapshot(): void {
    const hw = probeRuntimeHardware();
    const nonLoopback = Object.keys(os.networkInterfaces()).filter((n) => n !== 'lo');
    const shouldWalkDisk = Date.now() - this.lastDiskMeasureMs >= 30_000;
    const metrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
      skipDiskWalk: !shouldWalkDisk,
      hotContextsRoot: this.hotDir,
    });
    if (shouldWalkDisk && metrics.workspaceDiskBytes >= 0) {
      this.cachedWorkspaceDiskMb = Math.round((metrics.workspaceDiskBytes / 1048576) * 100) / 100;
      this.lastDiskMeasureMs = Date.now();
    }

    const planSnap = readJsonSafe<ImmutablePlanSnapshot>(
      path.join(this.workspaceDir, 'active-plan-snapshot.json'),
    );
    const committed = metrics.totals.totalAttempts;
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

    const status: WorkerLiveStatus = {
      schemaVersion: '2.0.0',
      runnerVersion: OFFLINE_LAB_RUNNER_VERSION,
      engineVersion: 'OrcaSlicer 2.3.0',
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
      planProgress: this.computePlanProgressSummary(),
      workers: this.liveWorkers,
      activeWorkerCount: this.liveWorkers.filter((w) => w.active).length,
      activeOrcaProcesses: getActiveOrcaProcessCount(),
      pauseDrain: this.pauseDrain,
      exportProgress: this.exportProgress,
      controller: this.controllerTelemetry,
      lifecycleCounters: metrics.totals,
      perContext: metrics.perContext,
      workspaceDiskMb: this.cachedWorkspaceDiskMb,
      tempReclaimedMb: Math.round((this.tempReclaimedBytesTotal / 1048576) * 100) / 100,
      lastError: this.lastError,
      lastExport: this.lastExport,
    };
    writeJsonAtomic(this.paths.liveStatusPath, status);
  }

  private loadExecutionConfig(overridePath?: string): RawLabConfig {
    const cfgPath = overridePath ? path.resolve(overridePath) : this.defaultConfigPath;
    if (!fs.existsSync(cfgPath)) {
      throw new Error(`Configuration file not found: ${cfgPath}`);
    }
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as RawLabConfig;
  }

  private async handleCommand(cmd: WorkerCommandEnvelope): Promise<void> {
    this.activeCommandId = cmd.id;
    this.activeAction = cmd.action;
    this.lastError = null;
    this.logEvent('info', 'daemon', `Accepted command ${cmd.id}: action=${cmd.action}`);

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
        const mCfg = rawCfg.multiContextMatrix ?? {};
        const guardrails = mCfg.massBatchGuardrails ?? {};

        // On resume, reuse pinned active-plan-snapshot.json if present so batch remains 100% reproducible!
        const existingSnap =
          cmd.action === 'resume'
            ? readJsonSafe<ImmutablePlanSnapshot>(path.join(this.workspaceDir, 'active-plan-snapshot.json'))
            : null;
        const planReq = this.buildPlanRequestFromConfig(
          rawCfg,
          existingSnap
            ? {
                purposeMode: existingSnap.purposeMode,
                selectionMode: 'manual',
                manualModelHashes: existingSnap.selectedModelHashes,
                selectionSeed: existingSnap.selectionSeed,
                optimizationPreset: existingSnap.optimizationPreset,
                customCandidateBudget: existingSnap.candidateBudgetCeiling,
                schedulingPolicy: existingSnap.schedulingPolicy,
                baselineOnly: existingSnap.baselineOnly,
                globalMaxAttemptsOverride: existingSnap.globalMaxAttemptsOverride,
              }
            : cmd.payload?.planRequestOverride,
        );

        const preMetrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
          skipDiskWalk: true,
          hotContextsRoot: this.hotDir,
        });
        this.runStartCommitted = preMetrics.totals.totalAttempts;
        this.runStartedAtMs = Date.now();

        // Pre-compute target attempts so live progress bar is accurate from t=0s!
        const previewBuilt = this.planner.buildExperimentPlan(planReq);
        this.runTargetAttempts =
          this.runStartCommitted + previewBuilt.plan.executionBudget.effectiveAttemptsLimit;

        const perfMode = rawCfg.performanceMode ?? 'auto';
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
          `Starting V2 Global Scheduler (action=${cmd.action}, mode=${perfMode}, purpose=${planReq.purposeMode}, selectedSTLs=${previewBuilt.plan.selectionSummary.selectedModelCount}, cells=${previewBuilt.plan.executionBudget.compatibleCellsCount}, newAttempts=${previewBuilt.plan.executionBudget.effectiveAttemptsLimit}, initConc=${initConcurrency}, threads=${initThreads}).`,
        );

        let lastTelemetryWriteMs = 0;
        const res = await this.scheduler.runScheduledBatch(
          {
            planRequest: planReq,
            hostContextPath: rawCfg.hostContextPath,
            performanceMode: perfMode,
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
            controlSignalChecker: () => {
              const sig = this.readSignalMode();
              if (sig === 'pause' && this.state === 'running') {
                this.state = 'pausing';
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
              const now = Date.now();
              if (now - lastTelemetryWriteMs >= 600 || snap.pauseDrain.phase !== 'none') {
                lastTelemetryWriteMs = now;
                this.writeStatusSnapshot();
              }
            },
          },
        );

        this.controllerTelemetry = res.controllerTelemetry;
        this.liveWorkers = [];
        if (res.status === 'cancelled') {
          this.state = 'cancelled';
          this.logEvent(
            'warn',
            'run',
            `Run stopped safely: ${res.attemptsExecutedThisRun} new attempts committed (${res.effectiveThisRun} effective) across ${res.contextsTouched.length} contexts.`,
          );
        } else if (res.status === 'paused') {
          this.state = 'paused';
          this.pauseDrain = {
            phase: 'paused',
            activeJobsRemaining: 0,
            updatedAt: new Date().toISOString(),
          };
          this.logEvent(
            'info',
            'run',
            `Run paused cleanly after ${res.attemptsExecutedThisRun} new attempts (${res.profiling.attemptsPerMin} attempts/min, ${res.profiling.effectiveExperimentsPerMin} effective/min). Ready for Resume or Partial Export.`,
          );
        } else {
          this.state = 'completed';
          this.logEvent(
            'info',
            'run',
            `Run completed: ${res.attemptsExecutedThisRun} attempts (${res.effectiveThisRun} effective, ${res.baselinesCompletedThisRun} baselines) across ${res.contextsTouched.length} contexts at ${res.profiling.attemptsPerMin} attempts/min.`,
          );
        }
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
    process.on('SIGTERM', () => {
      this.stopped = true;
    });
    process.on('SIGINT', () => {
      this.stopped = true;
    });

    this.logEvent(
      'info',
      'daemon',
      `Offline Lab Worker Daemon V2 started (pid=${process.pid}, workspace=${this.workspaceDir}, hotDir=${this.hotDir ?? 'direct'}, networkIsolated=${Object.keys(os.networkInterfaces()).filter((n) => n !== 'lo').length === 0}, GPU required=false).`,
    );
    this.writeStatusSnapshot();

    const heartbeat = setInterval(() => {
      this.writeStatusSnapshot();
    }, 2000);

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
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    } finally {
      clearInterval(heartbeat);
      this.logEvent('info', 'daemon', 'Offline Lab Worker Daemon V2 shutting down cleanly.');
      this.writeStatusSnapshot();
    }
  }
}

export type { RuntimeProfilingReport };
