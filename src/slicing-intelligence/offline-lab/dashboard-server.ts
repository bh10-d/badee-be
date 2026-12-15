import { resolveRuntimeSelection } from './runtime-identity';
import { presentSessionProgress } from './session-presentation';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import type { AutoPerfBenchmarkReport } from './auto-perf-tuner.service';
import {
  ExperimentPlannerService,
  type ExperimentPlanRequest,
  type ExperimentPurposeMode,
  type ImmutablePlanSnapshot,
  type ModelSelectionMode,
  OPTIMIZATION_PRESET_BUDGETS,
  type OptimizationDepthPreset,
  type SchedulingPolicyMode,
} from './experiment-planner.service';
import {
  type RuntimeProfilingReport,
  verifyAndRecoverLegacyWorkspace,
} from './global-workload-scheduler.service';
import { aggregateWorkspaceLifecycleMetrics } from './multi-context-matrix.service';
import { evaluateDiskPressure, type FastWorkerHeartbeat } from './runtime-health.util';
import { OfflineLabSessionManager } from './session-manager.service';
import {
  getControlPaths,
  type WorkerCommandEnvelope,
  type WorkerDaemonAction,
  type WorkerLiveStatus,
} from './worker-daemon';

/**
 * Local-Only Offline Lab Dashboard HTTP Server V2 (Portable Offline Lab V2 — Part C).
 *
 * Security & Air-Gap Design:
 *  - Bound strictly to localhost (`127.0.0.1:4177` via docker-compose port mapping).
 *  - NEVER invokes OrcaSlicer directly, NEVER connects to external internet/LLM/printers.
 *  - Backend is the single authoritative source of truth for Experiment Plan Previews (`POST /api/plan/preview`).
 *  - Prevents mutating immutable plan settings while a batch is actively running.
 */

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function listStlsInModelsDir(
  modelsDir: string,
): Array<{ relativePath: string; filename: string; bytes: number; modifiedAt: string }> {
  if (!fs.existsSync(modelsDir)) return [];
  const results: Array<{ relativePath: string; filename: string; bytes: number; modifiedAt: string }> = [];
  const stack = [modelsDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.stl')) {
        const st = fs.statSync(full);
        results.push({
          relativePath: path.relative(modelsDir, full).replace(/\\/g, '/'),
          filename: ent.name,
          bytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        });
      }
    }
  }
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return results;
}

function listExportedZips(
  resultsDir: string,
): Array<{ filename: string; bytes: number; modifiedAt: string }> {
  if (!fs.existsSync(resultsDir)) return [];
  return fs
    .readdirSync(resultsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.zip'))
    .map((d) => {
      const st = fs.statSync(path.join(resultsDir, d.name));
      return { filename: d.name, bytes: st.size, modifiedAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

function readTailLines(filePath: string, limit: number): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return [];
    const lines = raw.split(/\r?\n/).slice(-Math.max(1, Math.min(1000, limit)));
    const parsed: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        parsed.push({ ts: '', level: 'info', source: 'raw', message: line });
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 512 * 1024) throw new Error('Request payload exceeds 512 KB limit');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

export interface OfflineLabDashboardServerOptions {
  workspaceDir: string;
  modelsDir?: string;
  resultsDir?: string;
  configPath?: string;
  releaseManifestPath?: string;
  uiHtmlPath?: string;
  host?: string;
  port?: number;
}

const VALID_PURPOSE_MODES = new Set<ExperimentPurposeMode>([
  'experience_collection',
  'validation',
  'held_out',
  'all_splits',
]);
const VALID_OPT_PRESETS = new Set<OptimizationDepthPreset>([
  'quick',
  'standard',
  'deep',
  'extended',
  'custom',
]);
const VALID_SEL_MODES = new Set<ModelSelectionMode>(['smart', 'manual', 'all']);
const VALID_SCHED_POLICIES = new Set<SchedulingPolicyMode>([
  'baseline_first_then_refine',
  'coverage_balanced',
]);

export function createOfflineLabDashboardServer(opts: OfflineLabDashboardServerOptions): http.Server {
  const workspaceDir = path.resolve(opts.workspaceDir);
  const modelsDir = path.resolve(opts.modelsDir ?? '/data/models');
  const resultsDir = path.resolve(opts.resultsDir ?? '/data/results');
  const configPath = path.resolve(opts.configPath ?? '/data/lab-config.json');
  const releaseManifestPath = path.resolve(opts.releaseManifestPath ?? '/data/release-manifest.json');
  const control = getControlPaths(workspaceDir);
  const registry = new AuthoritativeProfileRegistryService();
  const planner = new ExperimentPlannerService(registry);
  const sessionManager = new OfflineLabSessionManager({
    workspaceDir,
    hotDir: process.env.OFFLINE_LAB_HOT_DIR?.trim() || null,
  });

  // Phase 11.5 P0: Cache static/slow directory scans (5s TTL) so 2s UI polls never walk Windows bind mounts!
  let cachedModels: ReturnType<typeof listStlsInModelsDir> | null = null;
  let cachedModelsAtMs = 0;
  let cachedZips: ReturnType<typeof listExportedZips> | null = null;
  let cachedZipsAtMs = 0;
  const cachedRegContexts = registry.listContexts().map((c) => ({
    contextId: c.contextId,
    printerId: c.printerId,
    exactModel: c.exactModel,
    nozzleDiameterMm: c.nozzleDiameterMm,
    materialFamily: c.materialFamily,
    status: c.status,
    sourceTier: c.sourceProvenance.sourceTier,
    blockReasons: c.blockReasons,
  }));
  const cachedRegSummary = registry.getSummary();

  const getModelsCached = (force = false) => {
    const now = Date.now();
    if (!force && cachedModels && now - cachedModelsAtMs < 5000) return cachedModels;
    cachedModels = listStlsInModelsDir(modelsDir);
    cachedModelsAtMs = now;
    return cachedModels;
  };
  const getZipsCached = (force = false) => {
    const now = Date.now();
    if (!force && cachedZips && now - cachedZipsAtMs < 5000) return cachedZips;
    cachedZips = listExportedZips(resultsDir);
    cachedZipsAtMs = now;
    return cachedZips;
  };

  const evaluateWorkerLiveness = (
    hb: FastWorkerHeartbeat | null,
    live: WorkerLiveStatus | null,
    nowMs = Date.now(),
  ) => {
    const hbTimeMs = hb?.heartbeatAt ? new Date(hb.heartbeatAt).getTime() : null;
    const liveTimeMs = live?.workerHeartbeatAt ? new Date(live.workerHeartbeatAt).getTime() : null;
    const freshestMs =
      hbTimeMs !== null && liveTimeMs !== null ? Math.max(hbTimeMs, liveTimeMs) : (hbTimeMs ?? liveTimeMs);
    const hbAgeMs =
      freshestMs !== null && Number.isFinite(freshestMs) ? Math.max(0, nowMs - freshestMs) : null;
    const statusAgeMs =
      liveTimeMs !== null && Number.isFinite(liveTimeMs) ? Math.max(0, nowMs - liveTimeMs) : null;

    // Distinguish process liveness, heartbeat freshness, scheduler health, and experiment progress!
    const heartbeatFreshness: 'fresh' | 'delayed' | 'stale' | 'unknown' =
      hbAgeMs === null ? 'unknown' : hbAgeMs < 10_000 ? 'fresh' : hbAgeMs < 45_000 ? 'delayed' : 'stale';
    const workerAlive = hbAgeMs !== null && hbAgeMs < 45_000;
    const activeOrca = hb?.activeOrcaProcesses ?? live?.activeOrcaProcesses ?? 0;
    const elP99 = hb?.eventLoop?.p99Ms ?? live?.controlPlaneHealth?.eventLoop?.p99Ms ?? 0;
    const wState = hb?.state ?? live?.workerState ?? 'offline';

    const schedulerHealth: 'healthy' | 'busy_high_cpu' | 'degraded_event_loop' | 'blocked' | 'offline' =
      !workerAlive
        ? 'offline'
        : wState === 'blocked'
          ? 'blocked'
          : elP99 > 500
            ? 'degraded_event_loop'
            : heartbeatFreshness === 'delayed' || activeOrca > 0
              ? 'busy_high_cpu'
              : 'healthy';

    const lastProgIso = live?.controlPlaneHealth?.lastProgressChangeAt ?? null;
    const progressAgeSec = lastProgIso
      ? Math.max(0, Math.round((nowMs - new Date(lastProgIso).getTime()) / 1000))
      : null;

    return {
      workerAlive,
      workerHeartbeatAgeMs: hbAgeMs,
      statusSnapshotAgeMs: statusAgeMs,
      heartbeatFreshness,
      schedulerHealth,
      progressAgeSec,
      telemetryStale: statusAgeMs !== null && statusAgeMs >= 10_000,
    };
  };

  const candidateUiPaths = [
    opts.uiHtmlPath,
    '/app/offline-lab-ui/index.html',
    path.resolve(__dirname, '../../../../offline-lab/ui/index.html'),
    path.resolve(process.cwd(), 'offline-lab/ui/index.html'),
  ].filter(Boolean) as string[];

  const resolveUiHtml = (): string => {
    for (const p of candidateUiPaths) {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    }
    return '<html><body><h1>Offline Lab UI asset missing</h1></body></html>';
  };

  const enqueueCommand = (action: WorkerDaemonAction, payload?: WorkerCommandEnvelope['payload']) => {
    const env: WorkerCommandEnvelope = {
      id: `cmd_${Date.now()}_${randomBytes(3).toString('hex')}`,
      action,
      requestedAt: new Date().toISOString(),
      payload,
    };
    writeJsonAtomic(control.commandPath, env);
    return env;
  };

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(json);
  };

  const buildPlanRequest = (
    body: Record<string, unknown>,
    cfg: Record<string, unknown> | null,
  ): ExperimentPlanRequest => {
    const mx = (cfg?.multiContextMatrix as Record<string, unknown> | undefined) ?? {};
    const ep = (cfg?.experimentPlan as Record<string, unknown> | undefined) ?? {};
    const guard = (mx.massBatchGuardrails as Record<string, unknown> | undefined) ?? {};

    const purposeRaw = String(body.purposeMode ?? ep.purposeMode ?? 'experience_collection');
    const purposeMode: ExperimentPurposeMode = VALID_PURPOSE_MODES.has(purposeRaw as ExperimentPurposeMode)
      ? (purposeRaw as ExperimentPurposeMode)
      : 'experience_collection';

    const selRaw = String(body.selectionMode ?? ep.selectionMode ?? 'smart');
    const selectionMode: ModelSelectionMode = VALID_SEL_MODES.has(selRaw as ModelSelectionMode)
      ? (selRaw as ModelSelectionMode)
      : 'smart';

    const presetRaw = String(body.optimizationPreset ?? ep.optimizationPreset ?? 'standard');
    const optimizationPreset: OptimizationDepthPreset = VALID_OPT_PRESETS.has(
      presetRaw as OptimizationDepthPreset,
    )
      ? (presetRaw as OptimizationDepthPreset)
      : 'standard';

    const schedRaw = String(body.schedulingPolicy ?? ep.schedulingPolicy ?? 'baseline_first_then_refine');
    const schedulingPolicy: SchedulingPolicyMode = VALID_SCHED_POLICIES.has(schedRaw as SchedulingPolicyMode)
      ? (schedRaw as SchedulingPolicyMode)
      : 'baseline_first_then_refine';

    const reqCountVal =
      body.requestedModelCount !== undefined ? body.requestedModelCount : ep.requestedModelCount;
    const requestedModelCount =
      typeof reqCountVal === 'number' && Number.isFinite(reqCountVal) && reqCountVal > 0
        ? Math.floor(reqCountVal)
        : null;

    const globalOverrideVal =
      body.globalMaxAttemptsOverride !== undefined
        ? body.globalMaxAttemptsOverride
        : ep.globalMaxAttemptsOverride !== undefined
          ? ep.globalMaxAttemptsOverride
          : guard.globalMaxSlicingAttempts;
    const globalMaxAttemptsOverride =
      typeof globalOverrideVal === 'number' && Number.isFinite(globalOverrideVal) && globalOverrideVal > 0
        ? Math.floor(globalOverrideVal)
        : null;

    const printerIds = Array.isArray(body.printerIds)
      ? body.printerIds.map(String)
      : Array.isArray(mx.printerIds)
        ? (mx.printerIds as string[])
        : undefined;
    const materials = Array.isArray(body.materials)
      ? body.materials.map(String).filter((m): m is 'PLA' | 'PETG' => m === 'PLA' || m === 'PETG')
      : Array.isArray(mx.materials)
        ? (mx.materials as Array<'PLA' | 'PETG'>)
        : (['PLA', 'PETG'] as Array<'PLA' | 'PETG'>);
    const nozzlesMm = Array.isArray(body.nozzlesMm)
      ? body.nozzlesMm.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : Array.isArray(mx.nozzlesMm)
        ? (mx.nozzlesMm as number[])
        : undefined;
    const excludedContextIds = Array.isArray(body.excludedContextIds)
      ? body.excludedContextIds.map(String)
      : Array.isArray(ep.excludedContextIds)
        ? (ep.excludedContextIds as string[])
        : undefined;
    const manualModelHashes = Array.isArray(body.manualModelHashes)
      ? body.manualModelHashes.map(String)
      : Array.isArray(ep.manualModelHashes)
        ? (ep.manualModelHashes as string[])
        : undefined;

    return {
      modelsDirectory: modelsDir,
      workspaceDir,
      globalSplitManifestPath:
        typeof mx.globalSplitManifestPath === 'string' ? mx.globalSplitManifestPath : undefined,
      purposeMode,
      selectionMode,
      requestedModelCount,
      manualModelHashes,
      selectionSeed:
        typeof body.selectionSeed === 'number'
          ? Math.floor(body.selectionSeed)
          : typeof ep.selectionSeed === 'number'
            ? ep.selectionSeed
            : 20261211,
      printerIds,
      materials,
      nozzlesMm: nozzlesMm && nozzlesMm.length > 0 ? nozzlesMm : undefined,
      excludedContextIds,
      optimizationPreset,
      customCandidateBudget:
        typeof body.customCandidateBudget === 'number'
          ? Math.floor(body.customCandidateBudget)
          : typeof ep.customCandidateBudget === 'number'
            ? ep.customCandidateBudget
            : undefined,
      globalMaxAttemptsOverride,
      schedulingPolicy,
      baselineOnly: typeof body.baselineOnly === 'boolean' ? body.baselineOnly : Boolean(mx.baselineOnly),
      defaultPurpose: 'unknown',
    };
  };

  const preparationPath = path.join(workspaceDir, 'session-preparation.json');
  const previews = new Map<string, { request: string; plan: string; expires: number }>();
  const planIdentity = (snapshot: ImmutablePlanSnapshot) => JSON.stringify({ ...snapshot, planId: '', createdAt: '' });
  const requireIdle = () => {
    const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
    const session = sessionManager.getCurrentSession();
    const pending = readJsonSafe<WorkerCommandEnvelope>(control.commandPath);
    if ((live && (['running', 'pausing', 'stopping', 'benchmarking'].includes(live.workerState) || live.activeOrcaProcesses > 0)) ||
        (session && ['running', 'paused', 'pausing', 'stopping'].includes(session.status)) ||
        (pending && ['start', 'resume', 'benchmark'].includes(pending.action))) {
      throw new Error('Stop the existing session safely before preparing or starting another session');
    }
  };

  return http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(resolveUiHtml());
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        const t0 = Date.now();
        const hb = readJsonSafe<FastWorkerHeartbeat>(control.heartbeatPath);
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const liveness = evaluateWorkerLiveness(hb, live);
        sendJson(res, 200, {
          ok: true,
          dashboardMode: 'localhost_only_no_slicing',
          ...liveness,
          workerNetworkIsolated: live?.networkIsolated ?? null,
          eventLoop: hb?.eventLoop ?? live?.controlPlaneHealth?.eventLoop ?? null,
          diskPressureStatus: hb?.diskPressureStatus ?? live?.diskPressure?.overallStatus ?? 'UNKNOWN',
          apiLatencyMs: Date.now() - t0,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const t0 = Date.now();
        const hb = readJsonSafe<FastWorkerHeartbeat>(control.heartbeatPath);
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const cfg = readJsonSafe<Record<string, unknown>>(configPath);
        const releaseManifest = readJsonSafe<Record<string, unknown>>(releaseManifestPath);
        const benchmark = readJsonSafe<AutoPerfBenchmarkReport>(
          path.join(workspaceDir, 'perf-benchmark-report.json'),
        );
        const profiling = readJsonSafe<RuntimeProfilingReport>(
          path.join(workspaceDir, 'runtime-profiling-report.json'),
        );
        const activePlanSnapshot = readJsonSafe<ImmutablePlanSnapshot>(
          path.join(workspaceDir, 'active-plan-snapshot.json'),
        );
        const liveness = evaluateWorkerLiveness(hb, live);
        const fallbackMetrics = !live
          ? aggregateWorkspaceLifecycleMetrics(workspaceDir, { skipDiskWalk: true })
          : null;

        const sessionStore = sessionManager.loadStore();
        const storedCurrent =
          (sessionStore.activeSessionId
            ? sessionStore.sessions.find((s) => s.sessionId === sessionStore.activeSessionId)
            : null) ??
          sessionStore.sessions[0] ??
          null;
        // Prefer freshest live session snapshot from worker when sessionId matches
        const preparing = fs.existsSync(preparationPath);
        const currentSession = preparing ? null :
          live?.currentSession && storedCurrent && live.currentSession.sessionId === storedCurrent.sessionId
            ? {
                ...storedCurrent,
                totalRuntimeSec: Math.max(
                  storedCurrent.totalRuntimeSec ?? 0,
                  live.currentSession.totalRuntimeSec ?? 0,
                ),
              }
            : (storedCurrent ?? live?.currentSession ?? null);

        const diskPressure =
          live?.diskPressure ??
          evaluateDiskPressure([
            { label: 'workspace', targetPath: workspaceDir },
            { label: 'results', targetPath: resultsDir },
          ]);

        const payload: Record<string, unknown> = {
          now: new Date().toISOString(),
          workerAlive: liveness.workerAlive,
          workerHeartbeatAgeMs: liveness.workerHeartbeatAgeMs,
          controlPlaneHealth: {
            ...liveness,
            eventLoop: hb?.eventLoop ?? live?.controlPlaneHealth?.eventLoop ?? null,
            heartbeat: hb?.heartbeatHealth ?? live?.controlPlaneHealth?.heartbeat ?? null,
            apiLatencyMs: Date.now() - t0,
          },
          fastHeartbeat: hb,
          diskPressure,
          liveStatus: presentSessionProgress(live, currentSession),
          currentSession,
          preparing,
          sessions: sessionStore.sessions,
          lifetimeWorkspace: live?.lifetimeWorkspace ?? {
            totalAccumulatedExperiments: fallbackMetrics?.totals.totalAttempts ?? 0,
            effectiveExperiments: fallbackMetrics?.totals.effective ?? 0,
            ragEligibleExperiences: fallbackMetrics?.totals.ragEligible ?? 0,
            historicalFailures:
              (fallbackMetrics?.totals.slice_failure ?? 0) + (fallbackMetrics?.totals.safety_rejected ?? 0),
            sessionsCount: sessionStore.sessions.length,
            workspaceStorageMb: 0,
          },
          fallbackLifecycleCounters: fallbackMetrics?.totals ?? null,
          planLockedWhileRunning: Boolean(
            !preparing && ((live && ['running', 'pausing', 'stopping'].includes(live.workerState)) || currentSession?.status === 'paused'),
          ),
          config: cfg,
          releaseManifest,
          runtimeImageId: process.env.OFFLINE_LAB_RUNTIME_IMAGE_ID || null,
          registrySummary: cachedRegSummary,
          registryContexts: cachedRegContexts,
          optimizationPresets: OPTIMIZATION_PRESET_BUDGETS,
          activePlanSnapshot: preparing ? null : activePlanSnapshot,
          benchmarkReport: benchmark,
          profilingReport: profiling,
          models: getModelsCached(false),
          exportedArchives: getZipsCached(false),
        };
        const jsonStr = JSON.stringify(payload);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-API-Latency-Ms': String(Date.now() - t0),
          'X-Payload-Bytes': String(Buffer.byteLength(jsonStr, 'utf8')),
        });
        res.end(jsonStr);
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, {
          ok: true,
          currentSession: sessionManager.getCurrentSession(),
          sessions: sessionManager.listSessions(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/stop') {
        const body = await readBodyJson(req);
        const mode = body.mode === 'force' ? 'stop_force' : 'stop_graceful';
        writeJsonAtomic(control.signalPath, { mode, updatedAt: new Date().toISOString() });
        // If no worker is currently executing (e.g. session is paused), transition session to stopped immediately!
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const curSess = sessionManager.getCurrentSession();
        if (
          curSess &&
          curSess.status === 'paused' &&
          (!live || !['running', 'pausing', 'stopping'].includes(live.workerState))
        ) {
          sessionManager.updateSession(curSess.sessionId, {
            status: 'stopped',
            endedAt: new Date().toISOString(),
            terminalReason: mode === 'stop_force' ? 'user_force_stop' : 'user_graceful_stop',
          });
        }
        sendJson(res, 200, { ok: true, signal: mode, currentSession: sessionManager.getCurrentSession() });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/clean-preview') {
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const activeJobs = (live?.activeWorkerCount ?? 0) + (live?.activeOrcaProcesses ?? 0);
        sendJson(res, 200, { ok: true, preview: sessionManager.previewCleanWorkspace(activeJobs) });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/clean') {
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const activeJobs = (live?.activeWorkerCount ?? 0) + (live?.activeOrcaProcesses ?? 0);
        const result = sessionManager.executeCleanWorkspace(activeJobs);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/reset-preview') {
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const activeJobs = (live?.activeWorkerCount ?? 0) + (live?.activeOrcaProcesses ?? 0);
        sendJson(res, 200, { ok: true, preview: sessionManager.previewResetLabData(activeJobs) });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/reset') {
        const body = await readBodyJson(req);
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        const activeJobs = (live?.activeWorkerCount ?? 0) + (live?.activeOrcaProcesses ?? 0);
        const result = sessionManager.executeResetLabData({
          confirmation: String(body.confirmation ?? ''),
          activeJobsCount: activeJobs,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/new-session') {
        requireIdle();
        previews.clear();
        writeJsonAtomic(preparationPath, { preparedAt: new Date().toISOString() });
        sendJson(res, 200, { ok: true, preparing: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/plan/preview') {
        const body = await readBodyJson(req);
        const cfg = readJsonSafe<Record<string, unknown>>(configPath);
        const planReq = buildPlanRequest(body, cfg);
        planReq.runtimeSettings = resolveRuntimeSelection({ ...cfg, ...body });
        const workerEngine = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath)?.engineVersion;
        if (workerEngine?.startsWith('OrcaSlicer ')) planReq.runtimeSettings.engineVersion = workerEngine;
        const forceRescan = Boolean(body.forceRescan);
        const built = planner.buildExperimentPlan(planReq, {
          measuredThroughputExpPerMin: null,
          forceRescan,
        });
        const runtimeSettings = planReq.runtimeSettings;
        const previewToken = randomBytes(24).toString('hex');
        for (const [key, value] of previews) if (value.expires < Date.now()) previews.delete(key);
        if (previews.size >= 100) previews.delete(previews.keys().next().value!);
        previews.set(previewToken, { request: JSON.stringify(planReq), plan: planIdentity(built.snapshot), expires: Date.now() + 300_000 });
        sendJson(res, 200, { ok: true, previewToken, plan: { ...built.plan, runtimeSettings, etaCalibration: 'Uncalibrated: no workload/optimizer/VPQE-matched benchmark' } });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const limit = Number(urlObj.searchParams.get('limit') || '200');
        sendJson(res, 200, {
          events: readTailLines(control.eventsPath, Number.isFinite(limit) ? limit : 200),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config') {
        const live = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath);
        if ((live && ['running', 'pausing', 'stopping'].includes(live.workerState)) || sessionManager.getCurrentSession()?.status === 'paused') {
          sendJson(res, 409, {
            error:
              'Không thể thay đổi thuộc tính kế hoạch bất biến khi batch đang chạy. Hãy Tạm dừng hoặc Dừng an toàn trước.',
          });
          return;
        }
        const body = await readBodyJson(req);
        const current = readJsonSafe<Record<string, unknown>>(configPath) ?? {};
        const curMx = (current.multiContextMatrix as Record<string, unknown> | undefined) ?? {
          enabled: true,
        };
        const curEp = (current.experimentPlan as Record<string, unknown> | undefined) ?? {};
        const curGuard = (curMx.massBatchGuardrails as Record<string, unknown> | undefined) ?? {};
        const nextGuard: Record<string, unknown> = { ...curGuard };
        const nextMx: Record<string, unknown> = { ...curMx, enabled: true, massBatchGuardrails: nextGuard };
        const nextEp: Record<string, unknown> = { ...curEp };
        const next: Record<string, unknown> = {
          ...current,
          experimentPlan: nextEp,
          multiContextMatrix: nextMx,
        };
        resolveRuntimeSelection({ ...current, ...body });

        if (
          body.performanceMode === 'auto' ||
          body.performanceMode === 'max_performance' ||
          body.performanceMode === 'balanced' ||
          body.performanceMode === 'background' ||
          body.performanceMode === 'manual'
        ) {
          next.performanceMode = body.performanceMode;
        }
        if (
          body.optimizerMode === 'v2_legacy' ||
          body.optimizerMode === 'v3_quality_guided' ||
          body.optimizerMode === 'v4_compositional_reasoning'
        ) {
          next.optimizerMode = body.optimizerMode;
        }
        if (
          body.vpqeMode === 'off' ||
          body.vpqeMode === 'fast_screening' ||
          body.vpqeMode === 'standard' ||
          body.vpqeMode === 'detailed'
        ) {
          next.vpqeMode = body.vpqeMode;
        }
        if (
          typeof body.purposeMode === 'string' &&
          VALID_PURPOSE_MODES.has(body.purposeMode as ExperimentPurposeMode)
        ) {
          nextEp.purposeMode = body.purposeMode;
        }
        if (
          typeof body.selectionMode === 'string' &&
          VALID_SEL_MODES.has(body.selectionMode as ModelSelectionMode)
        ) {
          nextEp.selectionMode = body.selectionMode;
        }
        if (body.requestedModelCount === null) {
          nextEp.requestedModelCount = null;
        } else if (typeof body.requestedModelCount === 'number' && body.requestedModelCount >= 1) {
          nextEp.requestedModelCount = Math.floor(body.requestedModelCount);
        }
        if (Array.isArray(body.manualModelHashes)) {
          nextEp.manualModelHashes = body.manualModelHashes.map(String);
        }
        if (typeof body.selectionSeed === 'number' && Number.isFinite(body.selectionSeed)) {
          nextEp.selectionSeed = Math.floor(body.selectionSeed);
        }
        if (
          typeof body.optimizationPreset === 'string' &&
          VALID_OPT_PRESETS.has(body.optimizationPreset as OptimizationDepthPreset)
        ) {
          nextEp.optimizationPreset = body.optimizationPreset;
        }
        if (typeof body.customCandidateBudget === 'number' && body.customCandidateBudget >= 1) {
          const b = Math.max(1, Math.min(50, Math.floor(body.customCandidateBudget)));
          nextEp.customCandidateBudget = b;
          nextMx.candidateBudgetPerContext = b;
          next.candidateBudgetPerModel = b;
        } else if (
          typeof body.candidateBudgetPerContext === 'number' &&
          body.candidateBudgetPerContext >= 1
        ) {
          const b = Math.max(1, Math.min(50, Math.floor(body.candidateBudgetPerContext)));
          nextMx.candidateBudgetPerContext = b;
          next.candidateBudgetPerModel = b;
        }
        if (
          typeof body.schedulingPolicy === 'string' &&
          VALID_SCHED_POLICIES.has(body.schedulingPolicy as SchedulingPolicyMode)
        ) {
          nextEp.schedulingPolicy = body.schedulingPolicy;
        }
        if (Array.isArray(body.excludedContextIds)) {
          nextEp.excludedContextIds = body.excludedContextIds.map(String);
        }
        if (body.globalMaxAttemptsOverride === null || body.globalMaxAttemptsOverride === '') {
          nextEp.globalMaxAttemptsOverride = null;
          delete nextGuard.globalMaxSlicingAttempts;
        } else if (
          typeof body.globalMaxAttemptsOverride === 'number' &&
          body.globalMaxAttemptsOverride >= 1
        ) {
          const g = Math.floor(body.globalMaxAttemptsOverride);
          nextEp.globalMaxAttemptsOverride = g;
          nextGuard.globalMaxSlicingAttempts = g;
        } else if (typeof body.globalMaxSlicingAttempts === 'number' && body.globalMaxSlicingAttempts >= 1) {
          const g = Math.floor(body.globalMaxSlicingAttempts);
          nextEp.globalMaxAttemptsOverride = g;
          nextGuard.globalMaxSlicingAttempts = g;
        }

        if (typeof body.concurrency === 'number' && body.concurrency >= 1) {
          const c = Math.max(1, Math.min(12, Math.floor(body.concurrency)));
          next.concurrency = c;
          nextMx.concurrency = c;
        }
        if (typeof body.threadsPerJob === 'number' && body.threadsPerJob >= 1) {
          const t = Math.max(1, Math.min(8, Math.floor(body.threadsPerJob)));
          next.threadsPerJob = t;
          nextMx.threadsPerJob = t;
        }
        if (typeof body.diskQuotaMb === 'number' && body.diskQuotaMb >= 256) {
          nextGuard.diskQuotaMb = Math.floor(body.diskQuotaMb);
        }
        if (typeof body.sliceTimeoutMs === 'number' && body.sliceTimeoutMs >= 30_000) {
          next.sliceTimeoutMs = Math.min(600_000, Math.floor(body.sliceTimeoutMs));
        }
        if (typeof body.baselineOnly === 'boolean') {
          nextMx.baselineOnly = body.baselineOnly;
        }
        if (typeof body.debugLogging === 'boolean') {
          next.debugLogging = body.debugLogging;
        }
        if (
          body.retentionMode === 'MINIMAL' ||
          body.retentionMode === 'SELECTIVE' ||
          body.retentionMode === 'FULL'
        ) {
          nextMx.retentionMode = body.retentionMode;
          const curRet = (next.retentionPolicy as Record<string, unknown> | undefined) ?? {};
          next.retentionPolicy = {
            ...curRet,
            mode: body.retentionMode,
            maxRetainedGcodesPerModel: body.retentionMode === 'MINIMAL' ? 0 : 4,
          };
        }
        if (Array.isArray(body.printerIds) && body.printerIds.length > 0) {
          nextMx.printerIds = body.printerIds.map(String);
        }
        if (Array.isArray(body.materials) && body.materials.length > 0) {
          nextMx.materials = body.materials.map(String).filter((m) => m === 'PLA' || m === 'PETG');
        }
        if (Array.isArray(body.nozzlesMm)) {
          const nums = body.nozzlesMm.map(Number).filter((n) => Number.isFinite(n) && n > 0);
          if (nums.length > 0) nextMx.nozzlesMm = nums;
          else delete nextMx.nozzlesMm;
        }

        // Preserve immutable scientific invariants
        next.defaultPurpose = 'unknown';
        nextMx.benchmarkMode = 'OEM_NATIVE_BENCHMARK';

        // Write in-place (works cleanly on single-file Docker bind mounts on Windows!)
        resolveRuntimeSelection(next);
        fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
        sendJson(res, 200, { ok: true, config: next });
        return;
      }

      // Phase 11.5.1: Live performance mode switch allowed DURING an active session (never resets plan!)
      if (method === 'POST' && pathname === '/api/actions/performance-mode') {
        const body = await readBodyJson(req);
        const mode = String(body.mode ?? 'auto');
        if (!['auto', 'max_performance', 'balanced', 'background', 'manual'].includes(mode)) {
          sendJson(res, 400, { error: `Invalid performance mode: ${mode}` });
          return;
        }
        writeJsonAtomic(control.perfModePath, {
          mode,
          updatedAt: new Date().toISOString(),
        });
        try {
          const current = readJsonSafe<Record<string, unknown>>(configPath) ?? {};
          current.performanceMode = mode;
          fs.writeFileSync(configPath, JSON.stringify(current, null, 2), 'utf8');
        } catch {
          /* non-fatal if config read-only */
        }
        sendJson(res, 200, { ok: true, performanceMode: mode, liveApplied: true });
        return;
      }

      // Dedicated 1-click Use AUTO endpoint (fixes legacy UI bug where Use AUTO didn't persist!)
      if (method === 'POST' && pathname === '/api/actions/use-auto') {
        const current = readJsonSafe<Record<string, unknown>>(configPath) ?? {};
        const bench = readJsonSafe<AutoPerfBenchmarkReport>(
          path.join(workspaceDir, 'perf-benchmark-report.json'),
        );
        const curMx = (current.multiContextMatrix as Record<string, unknown> | undefined) ?? {
          enabled: true,
        };
        const rec = bench?.recommendedProfile;
        const next: Record<string, unknown> = {
          ...current,
          performanceMode: 'auto',
          ...(rec
            ? {
                concurrency: rec.concurrency,
                threadsPerJob: rec.threadsPerJob,
                maxMemoryMb: rec.maxMemoryMb,
              }
            : {}),
          multiContextMatrix: {
            ...curMx,
            ...(rec ? { concurrency: rec.concurrency, threadsPerJob: rec.threadsPerJob } : {}),
          },
        };
        fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
        sendJson(res, 200, {
          ok: true,
          performanceMode: 'auto',
          appliedRecommendation: rec ?? null,
          config: next,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/scan') {
        const body = await readBodyJson(req);
        planner.invalidateCatalogCache();
        const cmd = enqueueCommand('scan', {
          baselineOnly: typeof body.baselineOnly === 'boolean' ? body.baselineOnly : undefined,
        });
        sendJson(res, 202, { ok: true, command: cmd });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/benchmark') {
        const body = await readBodyJson(req);
        const cmd = enqueueCommand('benchmark', {
          applyRecommended: body.applyRecommended !== false,
        });
        sendJson(res, 202, { ok: true, command: cmd });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/start') {
        const body = await readBodyJson(req);
        requireIdle();
        const cfg = readJsonSafe<Record<string, unknown>>(configPath) ?? {};
        const planBody = (body.planRequest ?? {}) as Record<string, unknown>;
        const planReq = buildPlanRequest(planBody, cfg);
        const runtimeSettings = resolveRuntimeSelection({ ...cfg, ...planBody });
        const workerEngine = readJsonSafe<WorkerLiveStatus>(control.liveStatusPath)?.engineVersion;
        if (workerEngine?.startsWith('OrcaSlicer ')) runtimeSettings.engineVersion = workerEngine;
        planReq.runtimeSettings = runtimeSettings;
        const verified = previews.get(String(body.previewToken));
        if (!verified || verified.expires < Date.now() || verified.request !== JSON.stringify(planReq) ||
            verified.plan !== planIdentity(planner.buildExperimentPlan(planReq, { forceRescan: true }).snapshot)) {
          sendJson(res, 409, { error: 'Stale or missing plan preview. Verify the selected plan again.' });
          return;
        }
        previews.clear();
        if (fs.existsSync(preparationPath)) fs.unlinkSync(preparationPath);
        writeJsonAtomic(control.signalPath, { mode: 'run', updatedAt: new Date().toISOString() });
        const cmd = enqueueCommand('start', {
          runtimeSettings,
          baselineOnly: typeof body.baselineOnly === 'boolean' ? body.baselineOnly : undefined,
          planRequestOverride: planReq,
        });
        sendJson(res, 202, { ok: true, command: cmd });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/pause') {
        writeJsonAtomic(control.signalPath, { mode: 'pause', updatedAt: new Date().toISOString() });
        sendJson(res, 200, { ok: true, signal: 'pause' });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/resume') {
        if (fs.existsSync(preparationPath)) {
          sendJson(res, 409, { error: 'A new plan is being prepared; use Start Experiment after verifying it.' });
          return;
        }
        writeJsonAtomic(control.signalPath, { mode: 'run', updatedAt: new Date().toISOString() });
        const cmd = enqueueCommand('resume');
        sendJson(res, 202, { ok: true, signal: 'run', command: cmd });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/cancel') {
        writeJsonAtomic(control.signalPath, { mode: 'cancel', updatedAt: new Date().toISOString() });
        sendJson(res, 200, { ok: true, signal: 'cancel' });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/export') {
        const body = await readBodyJson(req);
        const mode =
          body.mode === 'FULL' || body.mode === 'SELECTIVE' || body.mode === 'MINIMAL'
            ? body.mode
            : 'MINIMAL';
        const cmd = enqueueCommand('export', {
          exportMode: mode,
          partial: body.partial !== false,
          outputFilename: typeof body.filename === 'string' ? body.filename : undefined,
        });
        sendJson(res, 202, { ok: true, command: cmd });
        return;
      }

      if (method === 'POST' && pathname === '/api/actions/verify-workspace') {
        const rec = verifyAndRecoverLegacyWorkspace(workspaceDir, { createBackup: true });
        sendJson(res, 200, { ok: true, report: rec });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/results/')) {
        const requested = path.basename(decodeURIComponent(pathname.slice('/api/results/'.length)));
        if (!requested.toLowerCase().endsWith('.zip') || requested.includes('..')) {
          sendJson(res, 400, { error: 'Invalid archive filename' });
          return;
        }
        const fullPath = path.join(resultsDir, requested);
        if (!fs.existsSync(fullPath)) {
          sendJson(res, 404, { error: 'Archive not found' });
          return;
        }
        const st = fs.statSync(fullPath);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': st.size,
          'Content-Disposition': `attachment; filename="${requested}"`,
        });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export async function startOfflineLabDashboardServer(
  opts: OfflineLabDashboardServerOptions,
): Promise<http.Server> {
  const host = opts.host ?? '0.0.0.0';
  const port = opts.port ?? 4177;
  const server = createOfflineLabDashboardServer(opts);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  process.stdout.write(
    `[offline-lab-dashboard] Listening on http://${host}:${port} (host-mapped to http://127.0.0.1:${port})\n`,
  );
  return server;
}
