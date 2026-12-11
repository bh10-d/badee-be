import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import {
  type AuthoritativeProfileContext,
  AuthoritativeProfileRegistryService,
} from '../configuration/authoritative-profile-registry.service';
import {
  type ConfigurationTargetBundle,
  type ResolveConfigurationInput,
  resolveConfiguration,
  stableConfigHash,
} from '../configuration/config-resolver';
import { buildThreeStagePatchProvenanceDiffs } from '../configuration/effective-config-pipeline';
import { computeSceneHash } from '../configuration/state-isolation';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import { buildPrintContext, type PrintContext } from '../context/print-context';
import { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import type {
  CandidateLifecycleStatus,
  LocalFineZVerificationResult,
} from '../experiments/candidate-evaluation.service';
import {
  computeReproducibilityKey,
  extractReproducibilityFactorsFromSnapshot,
  type VirtualExperimentRecordV2,
} from '../experiments/experiment-contracts';
import type { SlicerExecutionAdapter } from '../experiments/headless-slicing.service';
import { CANONICAL_MEASUREMENT_ANALYZER_VERSION } from '../measurement/canonical-gcode-measurement.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import type { AdaptiveSearchObservedCandidate } from '../optimization/adaptive-search.service';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { FIRMWARE_CAPABILITY_PROFILES } from '../safety/firmware-capability-registry';
import {
  type AdaptiveAdjustmentEvent,
  type AdaptiveControllerTelemetry,
  AdaptivePerformanceController,
} from './adaptive-perf-controller';
import { probeRuntimeHardware } from './auto-perf-tuner.service';
import {
  ExperimentPlannerService,
  type ExperimentPlanPreview,
  type ExperimentPlanRequest,
  type ImmutablePlanSnapshot,
  type PlannedCellItem,
} from './experiment-planner.service';
import { sanitizeContextDirName } from './multi-context-matrix.service';
import {
  type ArtifactRetentionPolicy,
  type CompactExperimentRow,
  type CompactFailureRow,
  DEFAULT_RETENTION_POLICY,
  EXPERIMENT_PACKAGE_SCHEMA_VERSION,
  type ExperimentPackageManifest,
  type HostContextManifest,
  type OfflineCalibrationSnapshotPayload,
  type OfflineKnowledgeSnapshotPayload,
  type OfflineVirtualExperienceSnapshotPayload,
} from './offline-lab-contracts';
import {
  readPortableZipFile,
  sanitizePortableZipPath,
  sha256String,
  verifyChecksumsManifest,
} from './portable-zip.util';
import { ArtifactRetentionManager } from './retention-manager';
import {
  createStandaloneIntelligenceCore,
  DirectOrcaCliAdapter,
  getActiveOrcaProcessCount,
  resolveOfflineSlicerAdapter,
  type StandaloneIntelligenceCore,
} from './shared-core-runtime';
import { SqliteLabStore, type StoredModelState } from './sqlite-lab-store';

/**
 * Global Workload Scheduler & Shared Content-Addressed Store (Portable Offline Lab V2 — Part B, D, F, G).
 *
 * Replaces coarse per-context sequential loops with a bounded global worker pool operating directly
 * on independent `(modelHash, contextId)` cells:
 *  - ZERO per-context STL duplication, ZERO 152 MB ZIP create/extract per context.
 *  - Shared content-addressed STL buffer LRU + geometry cache + resolved OEM profile cache.
 *  - Optional Linux-native hot SQLite staging (`OFFLINE_LAB_HOT_DIR`) with atomic checkpoint sync
 *    back to Windows `./workspace/` so bind-mount 9p latency never stalls SQLite WAL commits.
 *  - Atomic 1-attempt budget reservation (never starves contexts!).
 *  - Strict per-cell sequential adaptive search dependencies & deterministic lineage.
 *  - Real-time per-worker telemetry (12 canonical stages) + end-to-end profiling breakdown.
 *  - Cryptographically verified legacy workspace recovery (preserving 100% of prior experiments).
 */

export type LiveWorkerStage =
  | 'preparing'
  | 'analyzing_geometry'
  | 'resolving_profile'
  | 'retrieving_knowledge'
  | 'generating_candidate'
  | 'slicing'
  | 'analyzing_gcode'
  | 'evaluating'
  | 'validating'
  | 'saving'
  | 'waiting'
  | 'completed';

export interface LiveWorkerSlotState {
  workerId: string;
  slotIndex: number;
  active: boolean;
  stage: LiveWorkerStage;
  modelId: string | null;
  filename: string | null;
  contextId: string | null;
  printerName: string | null;
  nozzleMm: number | null;
  material: string | null;
  candidateId: string | null;
  strategy: string | null;
  roundIndex: number | null;
  startedAt: string | null;
  elapsedSec: number;
  rssMb: number;
}

export interface PauseDrainProgress {
  phase: 'none' | 'pausing' | 'draining' | 'saving_checkpoint' | 'paused';
  activeJobsRemaining: number;
  updatedAt: string;
}

export interface StageTimingAccumulator {
  count: number;
  totalMs: number;
  maxMs: number;
  samplesMs: number[];
}

export interface StageTimingSummary {
  count: number;
  totalMs: number;
  meanMs: number;
  medianMs: number;
  p90Ms: number;
  maxMs: number;
}

export interface RuntimeProfilingReport {
  schemaVersion: '1.0.0';
  generatedAt: string;
  wallClockMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  hotLinuxVolumeActive: boolean;
  workspaceFsType: string;
  orcaThreadControlMechanism: 'linux_taskset_sched_getaffinity' | 'env_only_fallback';
  totalAttemptsExecuted: number;
  actualOrcaInvocations: number;
  effectiveExperiments: number;
  attemptsPerMin: number;
  actualOrcaInvocationsPerMin: number;
  effectiveExperimentsPerMin: number;
  baselineCoveragePerMin: number;
  peakActiveWorkers: number;
  peakActiveOrcaProcesses: number;
  peakRssMb: number;
  stages: Record<string, StageTimingSummary>;
  adaptiveAdjustments: AdaptiveAdjustmentEvent[];
}

export interface GlobalSchedulerRunConfig {
  planRequest: ExperimentPlanRequest;
  hostContextPath?: string | null;
  performanceMode?: 'auto' | 'manual';
  initialConcurrency?: number;
  initialThreadsPerJob?: number;
  maxMemoryMb?: number;
  sliceTimeoutMs?: number;
  diskQuotaMb?: number;
  retentionPolicy?: ArtifactRetentionPolicy;
  searchStrategy?: {
    enableAdvisorCandidates?: boolean;
    enableCommunityHypothesisCandidates?: boolean;
    enableAdaptiveParetoMutation?: boolean;
    enableLocalFineZCandidates?: boolean;
    maxCommunityHypothesesPerModel?: number;
    maxRoundsPerModel?: number;
    randomSeed?: number;
  };
}

export interface GlobalSchedulerRunResult {
  plan: ExperimentPlanPreview;
  planSnapshot: ImmutablePlanSnapshot;
  planSnapshotPath: string;
  status: 'completed' | 'paused' | 'cancelled';
  attemptsExecutedThisRun: number;
  actualOrcaInvocationsThisRun: number;
  effectiveThisRun: number;
  baselinesCompletedThisRun: number;
  contextsTouched: string[];
  stoppedByGlobalCap: boolean;
  stoppedByDiskQuota: boolean;
  profiling: RuntimeProfilingReport;
  profilingReportPath: string;
  controllerTelemetry: AdaptiveControllerTelemetry;
}

export interface LegacyWorkspaceRecoveryReport {
  workspaceDir: string;
  checkedAt: string;
  contextsScanned: number;
  experimentsScanned: number;
  missingResolvedSnapshotsFound: number;
  cryptographicallyRecovered: number;
  unrecoverableMissingCount: number;
  unrecoverableHashes: string[];
  backupDir: string | null;
}

function hashJson(obj: unknown): string {
  return sha256String(JSON.stringify(obj));
}

function summarizeStage(acc: StageTimingAccumulator): StageTimingSummary {
  const s = [...acc.samplesMs].sort((a, b) => a - b);
  const med = s.length
    ? s.length % 2 === 1
      ? s[(s.length - 1) / 2]
      : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
    : 0;
  const p90 = s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.9))] : 0;
  return {
    count: acc.count,
    totalMs: Math.round(acc.totalMs),
    meanMs: acc.count > 0 ? Math.round((acc.totalMs / acc.count) * 10) / 10 : 0,
    medianMs: Math.round(med * 10) / 10,
    p90Ms: Math.round(p90 * 10) / 10,
    maxMs: Math.round(acc.maxMs),
  };
}

/**
 * Detects mount filesystem type on Linux via `/proc/mounts` so we know empirically whether
 * `workspaceDir` sits on a slow Windows bind mount (`9p`, `drvfs`, `fuse`, `cifs`).
 */
export function detectMountFsType(targetDir: string): string {
  if (process.platform !== 'linux') return process.platform;
  try {
    const abs = path.resolve(targetDir);
    const lines = fs.readFileSync('/proc/mounts', 'utf8').split('\n').filter(Boolean);
    let bestMount = '';
    let bestFs = 'unknown';
    for (const line of lines) {
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const mp = parts[1];
      const fsType = parts[2];
      if ((abs === mp || abs.startsWith(mp === '/' ? '/' : `${mp}/`)) && mp.length > bestMount.length) {
        bestMount = mp;
        bestFs = fsType;
      }
    }
    return bestFs;
  } catch {
    return 'linux_unknown';
  }
}

function isSlowRemoteOrWindowsBindFs(fsType: string): boolean {
  return /^(9p|drvfs|cifs|smb|fuse|virtiofs|vboxsf)/i.test(fsType);
}

/**
 * Interleaves `(model, context)` cells so that workers cover diverse model families, printers,
 * nozzles, and materials from the very first slice instead of hammering 1 context × 2 families!
 */
export function orderCellsForDiverseCoverage(cells: PlannedCellItem[]): PlannedCellItem[] {
  if (cells.length <= 1) return [...cells];
  // Group cells by contextId, and inside each context order by family diversity (round-robin across families)
  const byContext = new Map<string, PlannedCellItem[]>();
  for (const c of cells) {
    const arr = byContext.get(c.contextId) ?? [];
    arr.push(c);
    byContext.set(c.contextId, arr);
  }

  // Round-robin models across families inside each context
  for (const [ctxId, list] of byContext.entries()) {
    const byFam = new Map<string, PlannedCellItem[]>();
    for (const c of list) {
      const arr = byFam.get(c.geometryFamilyId) ?? [];
      arr.push(c);
      byFam.set(c.geometryFamilyId, arr);
    }
    const famQueues = [...byFam.values()];
    const interleaved: PlannedCellItem[] = [];
    let progress = true;
    while (progress) {
      progress = false;
      for (const q of famQueues) {
        const next = q.shift();
        if (next) {
          interleaved.push(next);
          progress = true;
        }
      }
    }
    byContext.set(ctxId, interleaved);
  }

  // Interleave contexts across printers first so concurrent workers span Bambu/Elegoo/Kobra/Creator5!
  const byPrinter = new Map<string, string[]>();
  for (const ctxId of [...byContext.keys()].sort()) {
    const printerId = byContext.get(ctxId)![0].printerId;
    const arr = byPrinter.get(printerId) ?? [];
    arr.push(ctxId);
    byPrinter.set(printerId, arr);
  }
  const orderedContextIds: string[] = [];
  const printerQueues = [...byPrinter.values()];
  let pProg = true;
  while (pProg) {
    pProg = false;
    for (const q of printerQueues) {
      const next = q.shift();
      if (next) {
        orderedContextIds.push(next);
        pProg = true;
      }
    }
  }

  // Now round-robin cells across orderedContextIds (1 cell per context per wave)
  const out: PlannedCellItem[] = [];
  let cProg = true;
  while (cProg) {
    cProg = false;
    for (const ctxId of orderedContextIds) {
      const q = byContext.get(ctxId)!;
      const next = q.shift();
      if (next) {
        out.push(next);
        cProg = true;
      }
    }
  }
  return out;
}

/**
 * Cryptographically verified legacy workspace recovery (Part E Section 11 + Part G Section 14).
 *
 * Scans every existing `workspace/contexts/<ctx>/lab-state.sqlite`:
 *  - NEVER overwrites or deletes committed experiments, splits, or checkpoints.
 *  - NEVER guesses or substitutes current profiles for missing `resolvedConfigHash` snapshots.
 *  - ONLY writes a missing `resolvedConfigHash` snapshot when `stableConfigHash(existingRequestedSnapshot)`
 *    matches `row.resolvedConfigHash` to the exact 256-bit SHA-256 digest!
 */
export function verifyAndRecoverLegacyWorkspace(
  workspaceDir: string,
  opts?: { createBackup?: boolean },
): LegacyWorkspaceRecoveryReport {
  const contextsRoot = path.join(workspaceDir, 'contexts');
  const report: LegacyWorkspaceRecoveryReport = {
    workspaceDir: path.resolve(workspaceDir),
    checkedAt: new Date().toISOString(),
    contextsScanned: 0,
    experimentsScanned: 0,
    missingResolvedSnapshotsFound: 0,
    cryptographicallyRecovered: 0,
    unrecoverableMissingCount: 0,
    unrecoverableHashes: [],
    backupDir: null,
  };

  if (!fs.existsSync(contextsRoot)) return report;

  if (opts?.createBackup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const bDir = path.join(workspaceDir, '_backups', `pre-recovery-${stamp}`);
    fs.mkdirSync(bDir, { recursive: true });
    for (const f of [
      'global-split-manifest.json',
      'multi-context-matrix.json',
      'active-plan-snapshot.json',
    ]) {
      const src = path.join(workspaceDir, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(bDir, f));
    }
    report.backupDir = bDir;
  }

  const unrecSet = new Set<string>();
  for (const ent of fs.readdirSync(contextsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dbFile = path.join(contextsRoot, ent.name, 'lab-state.sqlite');
    if (!fs.existsSync(dbFile)) continue;
    report.contextsScanned++;

    const store = new SqliteLabStore(dbFile);
    try {
      const rows = store.listAllExperiments();
      report.experimentsScanned += rows.length;
      const toRecover = new Map<string, ConfigurationTargetBundle>();

      for (const row of rows) {
        if (!row.resolvedConfigHash || store.hasSnapshot(row.resolvedConfigHash)) continue;
        report.missingResolvedSnapshotsFound++;
        if (toRecover.has(row.resolvedConfigHash)) continue;

        const reqCfg = store.getSnapshot<ConfigurationTargetBundle>(row.requestedConfigHash);
        if (reqCfg && stableConfigHash(reqCfg) === row.resolvedConfigHash) {
          toRecover.set(row.resolvedConfigHash, reqCfg);
        } else {
          report.unrecoverableMissingCount++;
          unrecSet.add(row.resolvedConfigHash);
        }
      }

      if (toRecover.size > 0) {
        store.inTransaction(() => {
          for (const [hashKey, bundle] of toRecover.entries()) {
            store.putSnapshot(hashKey, 'config', {
              version: '2.0.0-recovered-verified',
              configHash: hashKey,
              resolved: bundle,
              recoveryProvenance:
                'Cryptographically verified via SHA-256 stableConfigHash(requestedConfig) === resolvedConfigHash from original committed SQLite snapshot.',
            });
            report.cryptographicallyRecovered++;
          }
        });
      }
    } finally {
      store.close();
    }
  }

  report.unrecoverableHashes = [...unrecSet];
  return report;
}

/**
 * Bounded LRU cache for raw STL buffers so 100 models are never duplicated across 29 contexts
 * and memory stays bounded on multi-day runs.
 */
class SharedStlBufferCache {
  private readonly maxBytes: number;
  private currentBytes = 0;
  private readonly map = new Map<string, Buffer>();

  constructor(maxBytes = 256 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  getOrRead(stlSha256: string, absPath: string): Buffer {
    const existing = this.map.get(stlSha256);
    if (existing) {
      // Refresh LRU position
      this.map.delete(stlSha256);
      this.map.set(stlSha256, existing);
      return existing;
    }
    const buf = fs.readFileSync(absPath);
    if (buf.length <= this.maxBytes) {
      while (this.currentBytes + buf.length > this.maxBytes && this.map.size > 0) {
        const oldestKey = this.map.keys().next().value as string;
        const oldestBuf = this.map.get(oldestKey)!;
        this.map.delete(oldestKey);
        this.currentBytes -= oldestBuf.length;
      }
      this.map.set(stlSha256, buf);
      this.currentBytes += buf.length;
    }
    return buf;
  }
}

interface ContextRuntimeHandle {
  contextId: string;
  safeDir: string;
  authCtx: AuthoritativeProfileContext;
  bindWsDir: string;
  activeWsDir: string;
  usingHotVolume: boolean;
  store: SqliteLabStore;
  artifactStorage: ExperimentArtifactStorageService;
  retentionManager: ArtifactRetentionManager;
  batchId: string;
  manifest: ExperimentPackageManifest;
  hardwareSpecs: ReturnType<typeof resolvePrinterHardwareSpecs>;
  factoryBundle: ConfigurationTargetBundle;
  density: number;
  diameter: number;
  calibrations: OfflineCalibrationSnapshotPayload;
  dirtyCommitsSinceSync: number;
  lastSyncedAtMs: number;
}

export class GlobalWorkloadSchedulerService {
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly planner: ExperimentPlannerService;
  private readonly runnerMachineId: string;

  constructor(registry?: AuthoritativeProfileRegistryService, planner?: ExperimentPlannerService) {
    this.registry = registry ?? new AuthoritativeProfileRegistryService();
    this.planner = planner ?? new ExperimentPlannerService(this.registry);
    this.runnerMachineId = `${os.hostname()}_${os.platform()}_${os.arch()}`;
  }

  private loadOptionalHostContext(hostContextPath?: string | null): {
    manifest: HostContextManifest | null;
    calibrations: OfflineCalibrationSnapshotPayload | null;
    knowledge: OfflineKnowledgeSnapshotPayload;
    virtualExperiences: OfflineVirtualExperienceSnapshotPayload;
  } {
    const nowIso = new Date().toISOString();
    const emptyKnow: OfflineKnowledgeSnapshotPayload = {
      snapshotVersion: 'kb_offline_empty_0',
      exportedAt: nowIso,
      entryCount: 0,
      evidenceCount: 0,
      entries: [],
      evidences: [],
      relationshipEdges: [],
    };
    const emptyVexp: OfflineVirtualExperienceSnapshotPayload = {
      exportedAt: nowIso,
      allowedSplit: 'development',
      records: [],
    };
    if (!hostContextPath || !fs.existsSync(hostContextPath)) {
      return { manifest: null, calibrations: null, knowledge: emptyKnow, virtualExperiences: emptyVexp };
    }
    const entries = readPortableZipFile(hostContextPath);
    const chk = verifyChecksumsManifest(entries);
    if (!chk.valid) {
      throw new Error(`Host context snapshot checksum failed (${hostContextPath})`);
    }
    const map = new Map<string, Buffer>();
    for (const e of entries) map.set(sanitizePortableZipPath(e.name), e.data);
    return {
      manifest: JSON.parse(map.get('manifest.json')!.toString('utf8')) as HostContextManifest,
      calibrations: JSON.parse(
        map.get('calibrations.json')!.toString('utf8'),
      ) as OfflineCalibrationSnapshotPayload,
      knowledge: JSON.parse(
        gunzipSync(map.get('knowledge-snapshot.json.gz')!).toString('utf8'),
      ) as OfflineKnowledgeSnapshotPayload,
      virtualExperiences: JSON.parse(
        gunzipSync(map.get('virtual-experiences.json.gz')!).toString('utf8'),
      ) as OfflineVirtualExperienceSnapshotPayload,
    };
  }

  async runScheduledBatch(
    config: GlobalSchedulerRunConfig,
    opts: {
      slicerAdapterFactory?: (slotIndex: number, threadsPerJob: number) => SlicerExecutionAdapter;
      slicerWorkerUrl?: string;
      preferDirectCli?: boolean;
      controlSignalChecker?: () => 'run' | 'pause' | 'cancel';
      onLog?: (level: 'info' | 'warn' | 'error', source: string, msg: string) => void;
      onTelemetry?: (snapshot: {
        workers: LiveWorkerSlotState[];
        pauseDrain: PauseDrainProgress;
        controller: AdaptiveControllerTelemetry;
        activeOrcaProcesses: number;
        attemptsThisRun: number;
      }) => void;
    },
  ): Promise<GlobalSchedulerRunResult> {
    const runStartMs = Date.now();
    const runCpuStart = process.cpuUsage();
    const workspaceDir = path.resolve(config.planRequest.workspaceDir);
    fs.mkdirSync(workspaceDir, { recursive: true });

    const stageAccs = new Map<string, StageTimingAccumulator>();
    const recordStage = (name: string, ms: number) => {
      let acc = stageAccs.get(name);
      if (!acc) {
        acc = { count: 0, totalMs: 0, maxMs: 0, samplesMs: [] };
        stageAccs.set(name, acc);
      }
      acc.count++;
      acc.totalMs += ms;
      if (ms > acc.maxMs) acc.maxMs = ms;
      if (acc.samplesMs.length < 500) acc.samplesMs.push(ms);
    };

    // 1. Build authoritative experiment plan & persist immutable snapshot BEFORE execution!
    const tPlan0 = Date.now();
    const built = this.planner.buildExperimentPlan(config.planRequest);
    const { plan, snapshot: planSnapshot, modelsByHash } = built;
    const planSnapshotPath = this.planner.persistImmutablePlanSnapshot(workspaceDir, planSnapshot);
    recordStage('discovery_and_planning', Date.now() - tPlan0);

    // Detect filesystem type & optional Linux-native hot staging volume
    const wsFsType = detectMountFsType(workspaceDir);
    const envHotDir = process.env.OFFLINE_LAB_HOT_DIR?.trim() || '';
    const useHotVolume = Boolean(
      envHotDir && process.platform === 'linux' && isSlowRemoteOrWindowsBindFs(wsFsType),
    );
    if (useHotVolume) {
      fs.mkdirSync(envHotDir, { recursive: true });
      opts.onLog?.(
        'info',
        'scheduler',
        `Detected ${wsFsType} bind mount at ${workspaceDir} — enabling Linux-native hot SQLite staging at ${envHotDir} with atomic mirror checkpoints back to workspace/.`,
      );
    }

    // 2. Load shared Host Knowledge & Virtual Experiences ONCE (ZERO per-context re-unzip!)
    const tKnow0 = Date.now();
    const hostCtx = this.loadOptionalHostContext(config.hostContextPath);
    const core: StandaloneIntelligenceCore = createStandaloneIntelligenceCore();
    if (hostCtx.knowledge.relationshipEdges.length > 0) {
      core.knowledgeGraph.registerEdges(
        hostCtx.knowledge.relationshipEdges.map((e, idx) => ({
          id: `offline_rel_${idx}`,
          defectTag: e.fromKey.replace(/^defect:/, ''),
          possibleCause: e.relation,
          relevantParameter: e.toKey.replace(/^param:/, ''),
          intervention: e.note ?? 'Evaluate in virtual experiment',
          expectedEffect: 'Context-dependent improvement',
          tradeoff: 'May affect time or material',
          evidenceIds: [],
          confidence: e.weight,
        })),
      );
    }
    core.rag.clearRegistry();
    core.rag.registerKnowledge(hostCtx.knowledge.entries, hostCtx.knowledge.evidences);
    if (hostCtx.virtualExperiences.records.length > 0) {
      core.rag.registerVirtualExperiments(hostCtx.virtualExperiences.records);
    }
    recordStage('host_context_init', Date.now() - tKnow0);

    // 3. Initialize Adaptive Performance Controller & Bounded Global Worker Pool
    const hw = probeRuntimeHardware();
    const perfMode = config.performanceMode ?? 'auto';
    const defaultInitConc = Math.max(
      1,
      Math.min(
        hw.effectiveCpuCores >= 8 ? 6 : hw.effectiveCpuCores >= 4 ? 4 : 2,
        Math.floor((hw.effectiveRamMb * 0.72) / 950) || 1,
      ),
    );
    const initConc = Math.max(1, config.initialConcurrency ?? defaultInitConc);
    const initThreads = Math.max(
      1,
      config.initialThreadsPerJob ?? Math.max(1, Math.min(2, Math.floor(hw.effectiveCpuCores / initConc))),
    );
    const controller = new AdaptivePerformanceController(
      {
        mode: perfMode,
        initialConcurrency: initConc,
        initialThreadsPerJob: initThreads,
      },
      hw,
    );
    const maxPoolSlots =
      perfMode === 'auto' ? Math.max(initConc, controller.getTelemetry().maxConcurrency) : initConc;

    const retentionPolicy: ArtifactRetentionPolicy = config.retentionPolicy ?? {
      ...DEFAULT_RETENTION_POLICY,
      mode: 'MINIMAL',
      maxRetainedGcodesPerModel: 0,
    };
    const searchCfg = {
      deterministicModeOnly: true,
      enableAdvisorCandidates: planSnapshot.baselineOnly
        ? false
        : (config.searchStrategy?.enableAdvisorCandidates ?? true),
      enableCommunityHypothesisCandidates: planSnapshot.baselineOnly
        ? false
        : (config.searchStrategy?.enableCommunityHypothesisCandidates ?? true),
      enableAdaptiveParetoMutation: planSnapshot.baselineOnly
        ? false
        : (config.searchStrategy?.enableAdaptiveParetoMutation ?? true),
      enableLocalFineZCandidates: planSnapshot.baselineOnly
        ? false
        : (config.searchStrategy?.enableLocalFineZCandidates ?? true),
      maxCommunityHypothesesPerModel: config.searchStrategy?.maxCommunityHypothesesPerModel ?? 2,
      randomSeed: config.searchStrategy?.randomSeed ?? 20261211,
    };

    const stlCache = new SharedStlBufferCache(
      Math.max(128, Math.min(512, Math.round(hw.effectiveRamMb * 0.1))) * 1024 * 1024,
    );
    const contextHandles = new Map<string, ContextRuntimeHandle>();

    const syncContextToBindMount = (h: ContextRuntimeHandle, force = false) => {
      if (!h.usingHotVolume) return;
      if (!force && h.dirtyCommitsSinceSync < 10 && Date.now() - h.lastSyncedAtMs < 15_000) return;
      const tSync = Date.now();
      h.store.snapshotToFile(path.join(h.bindWsDir, 'lab-state.sqlite'));
      h.dirtyCommitsSinceSync = 0;
      h.lastSyncedAtMs = Date.now();
      recordStage('checkpoint_sync', Date.now() - tSync);
    };

    const getOrOpenContextHandle = (contextId: string): ContextRuntimeHandle => {
      const cached = contextHandles.get(contextId);
      if (cached) return cached;

      const tInit = Date.now();
      const authCtx = this.registry.getByContextId(contextId);
      if (authCtx?.status !== 'eligible_virtual_slicing') {
        throw new Error(`Context "${contextId}" is blocked or missing in AuthoritativeProfileRegistry`);
      }

      const safeDir = sanitizeContextDirName(contextId);
      const bindWsDir = path.join(workspaceDir, 'contexts', safeDir);
      fs.mkdirSync(bindWsDir, { recursive: true });
      const activeWsDir = useHotVolume ? path.join(envHotDir, 'contexts', safeDir) : bindWsDir;
      fs.mkdirSync(activeWsDir, { recursive: true });

      // Preserve 100% of existing committed experiments when seeding Linux hot volume!
      if (useHotVolume) {
        const bindDb = path.join(bindWsDir, 'lab-state.sqlite');
        const hotDb = path.join(activeWsDir, 'lab-state.sqlite');
        if (fs.existsSync(bindDb)) {
          const bindSt = fs.statSync(bindDb);
          const hotSt = fs.existsSync(hotDb) ? fs.statSync(hotDb) : null;
          if (!hotSt || bindSt.mtimeMs > hotSt.mtimeMs + 1000 || bindSt.size > hotSt.size) {
            fs.copyFileSync(bindDb, hotDb);
            for (const ext of ['-wal', '-shm']) {
              if (fs.existsSync(`${bindDb}${ext}`)) fs.copyFileSync(`${bindDb}${ext}`, `${hotDb}${ext}`);
            }
          }
        }
      }

      const store = new SqliteLabStore(path.join(activeWsDir, 'lab-state.sqlite'));
      store.recoverInterruptedState();

      const artifactStorage = new ExperimentArtifactStorageService({
        rootDir: path.join(bindWsDir, 'artifacts'),
        maxTotalBytes: 20 * 1024 * 1024 * 1024,
      });
      const retentionManager = new ArtifactRetentionManager(store, artifactStorage);
      const hardwareSpecs = resolvePrinterHardwareSpecs(authCtx.brand, authCtx.modelSlug);
      const factoryBundle = this.registry.buildFactoryConfigurationBundle(authCtx);
      const density =
        Number(factoryBundle.filament.filament_density) || (authCtx.materialFamily === 'PETG' ? 1.25 : 1.24);
      const diameter = Number(factoryBundle.filament.filament_diameter) || 1.75;

      const hostMatches =
        hostCtx.calibrations &&
        Math.abs(
          (hostCtx.calibrations.calibration.calibratedNozzleDiameterMm ?? 0) - authCtx.nozzleDiameterMm,
        ) < 0.05 &&
        (hostCtx.calibrations.calibration.calibratedMaterialVariant ?? '').toUpperCase() ===
          authCtx.materialFamily.toUpperCase();
      const calibrations: OfflineCalibrationSnapshotPayload = hostMatches
        ? hostCtx.calibrations!
        : {
            exportedAt: new Date().toISOString(),
            sourceProfileId: null,
            calibration: {
              hasPrinterTunedProfile: false,
              scopeMatch: 'uncalibrated',
              calibratedPrinterId: null,
              calibratedNozzleDiameterMm: authCtx.nozzleDiameterMm,
              calibratedFilamentId: null,
              calibratedFilamentBrand: null,
              calibratedMaterialVariant: authCtx.materialFamily,
              calibratedNozzleTempC: null,
              calibratedBedTempC: null,
              calibratedFlowRatio: null,
              calibratedTopFlowRatio: null,
              calibratedPressureAdvanceK: null,
              calibratedRetractLengthMm: null,
              calibratedRetractSpeedMmS: null,
              calibratedVolumetricFlowMm3S: null,
              verifiedAt: null,
            },
          };

      let activeBatch = store.getActiveBatch();
      const nowIso = new Date().toISOString();
      if (!activeBatch) {
        const batchId = `v2_${safeDir}_${Date.now()}_${randomBytes(2).toString('hex')}`;
        const defaultObjectives = buildPrintContext({
          printerBrand: authCtx.brand,
          printerModel: authCtx.modelSlug,
          nozzleDiameterMm: authCtx.nozzleDiameterMm,
          materialCode: authCtx.materialFamily,
          purpose: config.planRequest.defaultPurpose ?? 'unknown',
        }).objective;

        const manifest: ExperimentPackageManifest = {
          schemaVersion: EXPERIMENT_PACKAGE_SCHEMA_VERSION,
          packageId: `v2_shared_${planSnapshot.planId}`,
          batchId,
          createdAt: nowIso,
          exportedByHost: this.runnerMachineId,
          pinnedVersions: hostCtx.manifest?.pinnedVersions ?? {
            engineVersion: 'OrcaSlicer 2.3.0',
            analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
            optimizerVersion: '2.2.0-adaptive',
            knowledgeSnapshotVersion: hostCtx.knowledge.snapshotVersion,
            retrievalVersion: 'offline-structured-keyword-v2',
          },
          modelCount: plan.selectionSummary.selectedModelCount,
          objectives: defaultObjectives,
          budgets: {
            maxCandidatesPerModel: planSnapshot.candidateBudgetCeiling,
            maxParallelModels: initConc,
            maxMemoryMb: config.maxMemoryMb ?? 8192,
            sliceTimeoutMs: config.sliceTimeoutMs ?? 240_000,
            convergencePatienceRounds: 2,
          },
          searchStrategy: searchCfg,
          retentionPolicy,
          secretsScrubbed: true,
          files: {
            models: 'models.json',
            profiles: 'profiles.json',
            calibrations: 'calibrations.json',
            hardwareConstraints: 'hardware-constraints.json',
            firmwareCapabilities: 'firmware-capabilities.json',
            knowledgeSnapshot: 'knowledge-snapshot.json.gz',
            virtualExperiences: 'virtual-experiences.json.gz',
            checksums: 'checksums.sha256',
          },
        };
        store.inTransaction(() => {
          store.upsertBatch({
            batchId,
            packageId: manifest.packageId,
            status: 'running',
            manifest,
            retentionPolicy,
            inputPackageBytes: 0,
            runnerMachineId: this.runnerMachineId,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          store.putSnapshot('pkg_profiles', 'profile', {
            printerBrand: authCtx.brand,
            printerModel: authCtx.modelSlug,
            extruderType: 'direct_drive',
            nozzleDiameterMm: authCtx.nozzleDiameterMm,
            nozzleMaterial: authCtx.nozzleType === 'unknown' ? 'brass' : authCtx.nozzleType,
            materialCode: authCtx.materialFamily,
            materialVariant: authCtx.materialFamily,
            filamentDensityGcm3: density,
            filamentDiameterMm: diameter,
            immutableFactoryPreset: factoryBundle,
          });
          store.putSnapshot('pkg_calibrations', 'profile', calibrations);
          store.putSnapshot('pkg_hardware', 'profile', {
            printerBrand: authCtx.brand,
            printerModel: authCtx.modelSlug,
            hardwareSpecs,
          });
          store.putSnapshot('pkg_firmware', 'profile', {
            exportedAt: nowIso,
            profiles: FIRMWARE_CAPABILITY_PROFILES,
          });
        });
        activeBatch = store.getActiveBatch()!;
      } else {
        store.setBatchStatus(activeBatch.batchId, 'running');
      }

      const handle: ContextRuntimeHandle = {
        contextId,
        safeDir,
        authCtx,
        bindWsDir,
        activeWsDir,
        usingHotVolume: useHotVolume,
        store,
        artifactStorage,
        retentionManager,
        batchId: activeBatch.batchId,
        manifest: activeBatch.manifest,
        hardwareSpecs,
        factoryBundle,
        density,
        diameter,
        calibrations,
        dirtyCommitsSinceSync: 0,
        lastSyncedAtMs: Date.now(),
      };
      contextHandles.set(contextId, handle);
      recordStage('context_init', Date.now() - tInit);
      return handle;
    };

    // 4. Build Coverage-Aware Two-Phase Cell Queue:
    //    Phase 1: Baselines first across ALL active cells (broad printer × nozzle × material × family diversity!)
    //    Phase 2: Adaptive refinement rounds per cell (respecting per-cell sequential dependencies!)
    const activeCells = orderCellsForDiverseCoverage(
      plan.cells.filter((c) => !c.cellCompleted && c.remainingNewBudget > 0),
    );

    interface ScheduledWorkUnit {
      cell: PlannedCellItem;
      phase: 'baseline' | 'refine';
      enqueuedAtMs: number;
    }

    const workQueue: ScheduledWorkUnit[] = [];
    const nowEnq = Date.now();
    if (planSnapshot.schedulingPolicy === 'baseline_first_then_refine') {
      for (const cell of activeCells) {
        if (!cell.baselineAlreadyCommitted) {
          workQueue.push({ cell, phase: 'baseline', enqueuedAtMs: nowEnq });
        }
      }
      if (planSnapshot.candidateBudgetCeiling > 1) {
        for (const cell of activeCells) {
          workQueue.push({ cell, phase: 'refine', enqueuedAtMs: nowEnq });
        }
      }
    } else {
      for (const cell of activeCells) {
        workQueue.push({ cell, phase: 'refine', enqueuedAtMs: nowEnq });
      }
    }

    // Track per-cell in-flight lock so NO two workers ever touch the same `(modelHash, contextId)` simultaneously!
    const inFlightCellIds = new Set<string>();
    const cellDoneSet = new Set<string>();

    // Atomic 1-attempt budget reservation
    const globalAttemptLimit = planSnapshot.effectiveAttemptsLimit;
    let attemptsReservedThisRun = 0;
    let attemptsExecutedThisRun = 0;
    let actualOrcaInvocationsThisRun = 0;
    let effectiveThisRun = 0;
    let baselinesCompletedThisRun = 0;
    let stoppedByGlobalCap = false;
    let stoppedByDiskQuota = false;

    const diskQuotaBytes =
      typeof config.diskQuotaMb === 'number' && config.diskQuotaMb > 0
        ? config.diskQuotaMb * 1024 * 1024
        : null;

    const reserveOneAttempt = (): boolean => {
      if (attemptsReservedThisRun >= globalAttemptLimit) {
        stoppedByGlobalCap = true;
        return false;
      }
      attemptsReservedThisRun++;
      return true;
    };
    const releaseOneAttempt = (): void => {
      attemptsReservedThisRun = Math.max(0, attemptsReservedThisRun - 1);
    };

    // Per-worker live slot states & adapters
    const workerSlots: LiveWorkerSlotState[] = Array.from({ length: maxPoolSlots }, (_, i) => ({
      workerId: `W${i + 1}`,
      slotIndex: i,
      active: false,
      stage: 'waiting',
      modelId: null,
      filename: null,
      contextId: null,
      printerName: null,
      nozzleMm: null,
      material: null,
      candidateId: null,
      strategy: null,
      roundIndex: null,
      startedAt: null,
      elapsedSec: 0,
      rssMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
    }));
    const workerAdapters: SlicerExecutionAdapter[] = Array.from({ length: maxPoolSlots }, (_, i) =>
      opts.slicerAdapterFactory
        ? opts.slicerAdapterFactory(i, controller.getThreadsPerJob())
        : resolveOfflineSlicerAdapter({
            preferDirectCli: opts.preferDirectCli !== false,
            workerUrl: opts.slicerWorkerUrl,
            threadsPerJob: controller.getThreadsPerJob(),
            timeoutMs: config.sliceTimeoutMs ?? 240_000,
          }),
    );

    let activeWorkerCount = 0;
    let peakActiveWorkers = 0;
    let peakActiveOrca = 0;
    let peakRssMb = 0;
    let pauseDrain: PauseDrainProgress = {
      phase: 'none',
      activeJobsRemaining: 0,
      updatedAt: new Date().toISOString(),
    };
    let pausedBySignal = false;
    let cancelledBySignal = false;

    const emitTelemetry = () => {
      const curOrca = getActiveOrcaProcessCount();
      if (curOrca > peakActiveOrca) peakActiveOrca = curOrca;
      const rss = Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
      if (rss > peakRssMb) peakRssMb = rss;
      for (const s of workerSlots) {
        s.rssMb = rss;
        s.elapsedSec =
          s.active && s.startedAt
            ? Math.round(((Date.now() - new Date(s.startedAt).getTime()) / 1000) * 10) / 10
            : 0;
      }
      if (pauseDrain.phase === 'pausing' || pauseDrain.phase === 'draining') {
        pauseDrain = {
          phase: activeWorkerCount > 0 ? 'draining' : 'saving_checkpoint',
          activeJobsRemaining: activeWorkerCount,
          updatedAt: new Date().toISOString(),
        };
      }
      opts.onTelemetry?.({
        workers: workerSlots.map((w) => ({ ...w })),
        pauseDrain: { ...pauseDrain },
        controller: controller.getTelemetry(),
        activeOrcaProcesses: curOrca,
        attemptsThisRun: attemptsExecutedThisRun,
      });
    };

    const setWorkerStage = (
      slot: LiveWorkerSlotState,
      stage: LiveWorkerStage,
      patch?: Partial<LiveWorkerSlotState>,
    ) => {
      slot.stage = stage;
      if (patch) Object.assign(slot, patch);
      emitTelemetry();
    };

    const checkSignal = (): 'run' | 'pause' | 'cancel' => {
      const sig = opts.controlSignalChecker?.() ?? 'run';
      if (sig === 'pause') {
        pausedBySignal = true;
        if (pauseDrain.phase === 'none') {
          pauseDrain = {
            phase: activeWorkerCount > 0 ? 'draining' : 'pausing',
            activeJobsRemaining: activeWorkerCount,
            updatedAt: new Date().toISOString(),
          };
          emitTelemetry();
        }
      } else if (sig === 'cancel') {
        cancelledBySignal = true;
      }
      return sig;
    };

    // Execute ONE step (baseline-only OR 1 full adaptive refinement round step, re-queuing cell if more rounds remain!)
    // Re-queuing after each round enables true fine-grained concurrency & adaptive coverage across ALL models & contexts!
    const executeCellStep = async (
      slot: LiveWorkerSlotState,
      adapter: SlicerExecutionAdapter,
      unit: ScheduledWorkUnit,
    ): Promise<'requeue_refine' | 'cell_done' | 'paused' | 'cancelled'> => {
      const { cell, phase } = unit;
      const modelRec = modelsByHash.get(cell.modelHash);
      if (!modelRec) return 'cell_done';

      recordStage('queue_wait', Math.max(0, Date.now() - unit.enqueuedAtMs));
      setWorkerStage(slot, 'preparing', {
        active: true,
        modelId: cell.modelId,
        filename: cell.filename,
        contextId: cell.contextId,
        printerName: cell.exactModel,
        nozzleMm: cell.nozzleDiameterMm,
        material: cell.materialFamily,
        candidateId: null,
        strategy: phase === 'baseline' ? 'immutable_baseline' : null,
        roundIndex: null,
        startedAt: new Date().toISOString(),
      });

      const handle = getOrOpenContextHandle(cell.contextId);
      const { store, batchId, manifest, hardwareSpecs, factoryBundle, calibrations, authCtx } = handle;
      const stlBuf = stlCache.getOrRead(cell.modelHash, cell.absolutePath);

      // Ensure model_state row exists in this context SQLite DB
      const existingModels = store.listModelStates(batchId);
      let modelState: StoredModelState | undefined = existingModels.find(
        (m) => m.modelHash === cell.modelHash,
      );
      if (!modelState) {
        modelState = {
          modelHash: cell.modelHash,
          modelId: cell.modelId,
          filename: cell.filename,
          modelFamily: cell.geometryFamilyId,
          datasetSplit: cell.datasetSplit,
          spec: {
            modelId: cell.modelId,
            filename: cell.filename,
            packageStlPath: `stls/${cell.modelHash}.stl`,
            stlSha256: cell.modelHash,
            stlBytes: cell.stlBytes,
            modelFamily: cell.geometryFamilyId,
            modelLicense: 'user_unclassified_models_dir',
            modelSource: cell.relativePath,
            datasetSplit: cell.datasetSplit,
            purpose: config.planRequest.defaultPurpose ?? 'unknown',
          },
          geometrySnapshotHash: null,
          status: 'running',
          currentRound: 0,
          completedCount: 0,
          stalledRounds: 0,
          totalBudget: cell.candidateBudgetCeiling,
          updatedAt: new Date().toISOString(),
        };
      } else {
        modelState.totalBudget = Math.max(modelState.totalBudget, cell.candidateBudgetCeiling);
        modelState.status = 'running';
      }

      // 1. Cached Geometry (ZERO redundant STL re-parsing!)
      setWorkerStage(slot, 'analyzing_geometry');
      const tGeom = Date.now();
      const geom: GeometryFeatureVector = modelRec.geometry;
      const geomHash = modelState.geometrySnapshotHash ?? hashJson(geom);
      modelState.geometrySnapshotHash = geomHash;
      recordStage('geometry_analysis', Date.now() - tGeom);

      // 2. Profile & Baseline Config Resolution
      setWorkerStage(slot, 'resolving_profile');
      const tProf = Date.now();
      const sceneHash = computeSceneHash({
        modelHash: cell.modelHash,
        transforms: {},
        layerRanges: [],
        extruders: {},
      });
      const printCtx: PrintContext = buildPrintContext({
        printerBrand: authCtx.brand,
        printerModel: authCtx.modelSlug,
        extruderType: 'direct_drive',
        nozzleDiameterMm: authCtx.nozzleDiameterMm,
        nozzleMaterial: authCtx.nozzleType === 'unknown' ? 'brass' : authCtx.nozzleType,
        materialCode: authCtx.materialFamily,
        filamentDensityGcm3: handle.density,
        filamentDiameterMm: handle.diameter,
        calibration: calibrations.calibration,
        purpose: modelState.spec.purpose,
        objective: manifest.objectives,
        geometry: geom,
      });
      const printCtxHash = hashJson(printCtx);
      const baselineConfigInput: ResolveConfigurationInput = {
        hardwareSpecs,
        modelHash: cell.modelHash,
        sceneHash,
        purpose: modelState.spec.purpose,
        factoryPreset: factoryBundle,
      };
      const baselineResolved = resolveConfiguration(baselineConfigInput);
      const baselineConfigHash = hashJson(baselineResolved.resolved);

      store.inTransaction(() => {
        store.putSnapshot(geomHash, 'geometry', geom);
        store.putSnapshot(printCtxHash, 'config', printCtx);
        store.putSnapshot(baselineConfigHash, 'config', baselineResolved.resolved);
        store.putSnapshot(baselineResolved.configHash, 'config', baselineResolved);
        store.upsertModelState(batchId, modelState!);
      });
      recordStage('profile_resolution', Date.now() - tProf);

      // 3. Offline Knowledge Retrieval
      setWorkerStage(slot, 'retrieving_knowledge');
      const tRag = Date.now();
      const defectHints: string[] = [];
      if (geom.printability.overhangAreaTotalMm2 > 40) defectHints.push('overhang_sag');
      if (geom.printability.floatingIslandsCount > 0) defectHints.push('support_scarring');
      if (geom.printability.stairSteppingSensitivity !== 'low') defectHints.push('stair_stepping');
      if (geom.printability.stabilityIndicators.tippingRisk === 'high') {
        defectHints.push('tall_knockover');
      }
      const retrieval: RetrievalResponse = await core.rag.retrieveTechnicalKnowledge(printCtx, {
        defectTags: defectHints,
        queryText: `${authCtx.brand} ${authCtx.modelSlug} ${authCtx.materialFamily} ${cell.geometryFamilyId} ${defectHints.join(' ')}`,
        limit: 12,
      });
      recordStage('knowledge_retrieval', Date.now() - tRag);

      // Rehydrate already-committed candidates for this `(modelHash, contextId)` cell (strict dependency preservation!)
      const existingExps = store.listExperimentsByModel(cell.modelHash);
      const existingParetoSet = new Set(
        store
          .listParetoArchive(batchId, cell.modelHash)
          .filter((p) => p.paretoRank === 1)
          .map((p) => p.candidateId),
      );
      const observedMap = new Map<string, AdaptiveSearchObservedCandidate>();
      const localFineZByCand = new Map<string, LocalFineZVerificationResult | null>();

      for (const exp of existingExps) {
        const reqCfg = store.getSnapshot<ConfigurationTargetBundle>(exp.requestedConfigHash);
        if (!reqCfg) continue;
        const snap = resolveConfiguration({
          hardwareSpecs,
          modelHash: cell.modelHash,
          sceneHash,
          purpose: modelState.spec.purpose,
          factoryPreset: reqCfg,
        });
        localFineZByCand.set(exp.candidateId, exp.localFineZVerification ?? null);
        observedMap.set(exp.candidateId, {
          candidateId: exp.candidateId,
          archetype: exp.archetype,
          strategy: exp.strategy,
          roundIndex: exp.roundIndex,
          configHash: exp.resolvedConfigHash,
          isParetoOptimal: existingParetoSet.has(exp.candidateId),
          lifecycleStatus: exp.lifecycleStatus,
          resolvedSnapshot: snap,
          measurement: exp.measurementReport,
          timeAttribution: exp.timeAttribution ?? null,
          evaluation: exp.evaluationReport,
        });
      }

      if (observedMap.size >= modelState.totalBudget) {
        modelState.status = 'completed';
        modelState.completedCount = observedMap.size;
        modelState.updatedAt = new Date().toISOString();
        store.upsertModelState(batchId, modelState);
        syncContextToBindMount(handle);
        return 'cell_done';
      }

      // 4. Generate Next Candidate(s) for current round
      setWorkerStage(slot, 'generating_candidate');
      const tGen = Date.now();
      let round = modelState.currentRound;
      const remaining = modelState.totalBudget - observedMap.size;
      const budgetForThisStep = phase === 'baseline' ? 1 : remaining;
      let planned = core.adaptiveSearch.planNextCandidates({
        modelHash: cell.modelHash,
        sceneHash,
        context: printCtx,
        baselineConfigInput,
        retrieval,
        observed: [...observedMap.values()],
        roundIndex: round,
        remainingBudget: budgetForThisStep,
        options: {
          enableAdvisorCandidates: phase === 'baseline' ? false : searchCfg.enableAdvisorCandidates,
          enableCommunityHypothesisCandidates:
            phase === 'baseline' ? false : searchCfg.enableCommunityHypothesisCandidates,
          enableAdaptiveParetoMutation: phase === 'baseline' ? false : searchCfg.enableAdaptiveParetoMutation,
          enableLocalFineZCandidates: phase === 'baseline' ? false : searchCfg.enableLocalFineZCandidates,
          maxCommunityHypothesesPerModel: searchCfg.maxCommunityHypothesesPerModel,
          randomSeed: searchCfg.randomSeed,
        },
      });

      while (planned.length === 0 && round < 3 && phase !== 'baseline') {
        round++;
        planned = core.adaptiveSearch.planNextCandidates({
          modelHash: cell.modelHash,
          sceneHash,
          context: printCtx,
          baselineConfigInput,
          retrieval,
          observed: [...observedMap.values()],
          roundIndex: round,
          remainingBudget: budgetForThisStep,
          options: {
            enableAdvisorCandidates: searchCfg.enableAdvisorCandidates,
            enableCommunityHypothesisCandidates: searchCfg.enableCommunityHypothesisCandidates,
            enableAdaptiveParetoMutation: searchCfg.enableAdaptiveParetoMutation,
            enableLocalFineZCandidates: searchCfg.enableLocalFineZCandidates,
            maxCommunityHypothesesPerModel: searchCfg.maxCommunityHypothesesPerModel,
            randomSeed: searchCfg.randomSeed,
          },
        });
      }
      recordStage('candidate_generation', Date.now() - tGen);

      if (planned.length === 0) {
        if (phase === 'baseline') return 'requeue_refine';
        modelState.status = 'completed';
        modelState.currentRound = round;
        modelState.completedCount = observedMap.size;
        modelState.updatedAt = new Date().toISOString();
        store.upsertModelState(batchId, modelState);
        syncContextToBindMount(handle);
        return 'cell_done';
      }

      // Pick the first uncommitted candidate in this round (executing 1 candidate per scheduling quantum
      // keeps worker pool ultra-responsive to Pause, Adaptive Concurrency, and Balanced Coverage!)
      let chosenSpec = null;
      for (const spec of planned) {
        const candSceneHash = computeSceneHash({
          modelHash: cell.modelHash,
          transforms: (spec.sceneSnapshot.transforms ?? {}) as Record<string, unknown>,
          layerRanges: spec.sceneSnapshot.layerRanges ?? [],
          extruders: spec.sceneSnapshot.extruders,
        });
        const reproFactors = extractReproducibilityFactorsFromSnapshot({
          modelHash: cell.modelHash,
          sceneHash: candSceneHash,
          context: printCtx,
          resolvedConfiguration: spec.resolvedSnapshot,
          engineVersion: manifest.pinnedVersions.engineVersion,
          analyzerVersion: manifest.pinnedVersions.analyzerVersion,
          optimizerVersion: manifest.pinnedVersions.optimizerVersion,
          knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
          retrievalVersion: manifest.pinnedVersions.retrievalVersion,
          aiModelVersion: null,
          randomSeed: searchCfg.randomSeed,
        });
        const preKey = computeReproducibilityKey(reproFactors);
        if (
          !store.hasCommittedReproducibilityKey(preKey) &&
          !store.hasCommittedStrategyForModel(cell.modelHash, spec.strategy)
        ) {
          chosenSpec = spec;
          break;
        }
      }

      if (!chosenSpec) {
        if (phase === 'baseline') return 'requeue_refine';
        modelState.currentRound = round + 1;
        modelState.updatedAt = new Date().toISOString();
        if (modelState.currentRound > 4 || observedMap.size >= modelState.totalBudget) {
          modelState.status = 'completed';
          store.upsertModelState(batchId, modelState);
          syncContextToBindMount(handle);
          return 'cell_done';
        }
        store.upsertModelState(batchId, modelState);
        return 'requeue_refine';
      }

      // Check cooperative signal & atomic 1-attempt budget reservation BEFORE invoking Orca!
      const sigBefore = checkSignal();
      if (sigBefore === 'cancel') return 'cancelled';
      if (sigBefore === 'pause') return 'paused';
      if (!reserveOneAttempt()) return 'paused';

      // Update DirectOrcaCliAdapter threadsPerJob & workerSlot safely before slicing!
      if (adapter instanceof DirectOrcaCliAdapter) {
        adapter.updateRuntimeOverrides({
          threadsPerJob: controller.getThreadsPerJob(),
          workerSlot: slot.slotIndex,
        });
      }

      const candEndToEndStart = Date.now();
      try {
        store.markCandidateRunning({
          candidateId: chosenSpec.candidateId,
          batchId,
          modelHash: cell.modelHash,
          archetype: chosenSpec.archetype,
          strategy: chosenSpec.strategy,
          roundIndex: chosenSpec.roundIndex,
          configHash: chosenSpec.resolvedSnapshot.configHash,
        });

        // 5. Real Headless Slicing + Measurement + Evaluation + Tier 1/2/3 Safety Gate!
        setWorkerStage(slot, 'slicing', {
          candidateId: chosenSpec.candidateId,
          strategy: chosenSpec.strategy,
          roundIndex: chosenSpec.roundIndex,
        });
        const useDiskArtifactStore = retentionPolicy.mode !== 'MINIMAL';
        const tSlice = Date.now();
        const { record } = await core.headlessSlicing.sliceImmutableSnapshot({
          modelArtifact: {
            modelId: cell.modelId,
            filename: cell.filename,
            modelFamily: cell.geometryFamilyId,
            modelLicense: modelState.spec.modelLicense,
            modelSource: cell.relativePath,
            stlBuffer: stlBuf,
            stlSha256: cell.modelHash,
          },
          sceneSnapshot: chosenSpec.sceneSnapshot,
          resolvedConfiguration: chosenSpec.resolvedSnapshot,
          baselineConfiguration: baselineResolved.resolved,
          printContext: printCtx,
          hardwareSpecs,
          engineVersion: manifest.pinnedVersions.engineVersion,
          optimizerVersion: manifest.pinnedVersions.optimizerVersion,
          knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
          retrievalVersion: manifest.pinnedVersions.retrievalVersion,
          aiModelVersion: null,
          randomSeed: searchCfg.randomSeed,
          executionMode: 'experiment',
          batchId,
          candidateProposal: chosenSpec.proposal,
          parentCandidateId: chosenSpec.parentCandidateId,
          explicitDatasetSplit: cell.datasetSplit,
          precomputedGeometry: geom,
          slicerAdapter: adapter,
          artifactStorage: useDiskArtifactStore ? handle.artifactStorage : null,
        });
        const sliceAndAnalyzeMs = Date.now() - tSlice;
        recordStage('orca_slice_and_analyze', sliceAndAnalyzeMs);
        if (record.measurementReport?.parseDurationMs !== undefined) {
          recordStage('gcode_measurement', record.measurementReport.parseDurationMs);
        }

        // 6. Classify, Validate & Persist Atomically (including resolvedConfigHash!)
        setWorkerStage(slot, 'saving');
        const tSave = Date.now();
        const timeAttr = record.timeAttribution ?? null;
        const localZVerif =
          (record.effectiveConfig?.localFineZVerification as LocalFineZVerificationResult | undefined) ??
          null;
        localFineZByCand.set(chosenSpec.candidateId, localZVerif);

        const reqCfgHash = hashJson(record.requestedConfig);
        const resolvedCfgHash = chosenSpec.resolvedSnapshot.configHash;
        const sceneSnapshotHash = hashJson(chosenSpec.sceneSnapshot ?? {});
        const effCfgHash = record.effectiveConfig ? hashJson(record.effectiveConfig) : null;

        let lifecycleStatus: CandidateLifecycleStatus = 'effective';
        let failureRow: CompactFailureRow | null = null;
        if (record.sliceFailureReason?.startsWith('UNSUPPORTED:')) {
          lifecycleStatus = 'unsupported';
        } else if (
          record.sliceFailureReason?.startsWith('PRE_SLICE_SAFETY_BLOCK:') ||
          !record.validationResult.tier12Passed
        ) {
          lifecycleStatus = 'safety_rejected';
        } else if (record.sliceFailureReason || !record.measurementReport || !record.evaluationReport) {
          lifecycleStatus = 'slice_failure';
        } else if (localZVerif?.requested && !localZVerif.effective) {
          lifecycleStatus = localZVerif.status === 'unsupported' ? 'unsupported' : 'no_op';
        }

        if (lifecycleStatus !== 'effective') {
          failureRow = {
            failureId: `fail_${Date.now()}_${randomBytes(3).toString('hex')}`,
            batchId,
            modelHash: cell.modelHash,
            candidateId: chosenSpec.candidateId,
            lifecycleStatus,
            reason:
              record.sliceFailureReason ??
              localZVerif?.failureReasons.join('; ') ??
              `Candidate classified as ${lifecycleStatus}`,
            debugArtifactHash: record.gcodeArtifactHash,
            createdAt: new Date().toISOString(),
          };
        }

        const patchItems = (chosenSpec.proposal?.patches ?? []).map((p) => {
          const wasClamped = chosenSpec!.resolvedSnapshot.clampedPatches.some(
            (c) => c.parameter === p.parameter && c.target === p.target,
          );
          const wasRejected = chosenSpec!.resolvedSnapshot.rejectedPatches.some(
            (r) => r.patch.parameter === p.parameter && r.patch.target === p.target,
          );
          const targetMap =
            p.target === 'process'
              ? chosenSpec!.resolvedSnapshot.resolved.process
              : p.target === 'filament'
                ? chosenSpec!.resolvedSnapshot.resolved.filament
                : p.target === 'printer'
                  ? chosenSpec!.resolvedSnapshot.resolved.printer
                  : chosenSpec!.resolvedSnapshot.resolved.scene;
          const resolvedValue = targetMap?.[p.parameter] ?? null;
          return {
            patchId: p.id,
            parameter: p.parameter,
            target: p.target,
            previousValue: p.previousValue,
            proposedValue: p.proposedValue,
            requestedValue: p.proposedValue,
            resolvedValue,
            source: p.source,
            reason: p.reason,
            evidenceIds: p.evidenceIds,
            status: wasRejected
              ? ('rejected' as const)
              : wasClamped
                ? ('clamped' as const)
                : ('accepted' as const),
          };
        });
        const patchProvenanceDiffs = buildThreeStagePatchProvenanceDiffs({
          patches: patchItems,
          effectiveConfig: (record.effectiveConfig as Record<string, unknown> | null) ?? null,
          executedCommands:
            ((record.effectiveConfig as Record<string, unknown> | null)?.executedCommands as
              | Parameters<typeof buildThreeStagePatchProvenanceDiffs>[0]['executedCommands']
              | null) ?? null,
        });

        const completeness = validateMeasurementCompleteness({
          lifecycleStatus,
          sliceFailureReason: record.sliceFailureReason,
          datasetSplit: cell.datasetSplit,
          physicalQcStatus: 'UNKNOWN',
          safetyPassed: record.validationResult.tier12Passed && record.validationResult.tier3Passed,
          measurementReport: record.measurementReport,
          timeAttribution: timeAttr,
          evaluationReport: record.evaluationReport,
        });

        const wasOrcaInvoked =
          record.orcaInvoked ??
          Boolean(
            !record.sliceFailureReason?.startsWith('UNSUPPORTED:') &&
              !record.sliceFailureReason?.startsWith('Blocked by Pre-Slicing Hardware Safety Gate:') &&
              !record.sliceFailureReason?.startsWith('PRE_SLICE_SAFETY_BLOCK:'),
          );

        const compactRow: CompactExperimentRow = {
          experimentId: record.experimentId,
          batchId,
          modelId: cell.modelId,
          modelHash: cell.modelHash,
          modelFamily: cell.geometryFamilyId,
          modelLicense: modelState.spec.modelLicense,
          modelSource: cell.relativePath,
          datasetSplit: cell.datasetSplit,
          candidateId: chosenSpec.candidateId,
          archetype: chosenSpec.archetype,
          strategy: chosenSpec.strategy,
          roundIndex: chosenSpec.roundIndex,
          lifecycleStatus,
          countsAsUniqueExperiment: lifecycleStatus === 'effective',
          duplicateOfCandidateId: null,
          parentCandidateId: chosenSpec.parentCandidateId,
          candidateHash: record.candidateHash,
          reproducibilityKey: record.reproducibilityKey,
          geometrySnapshotHash: geomHash,
          baselineConfigHash,
          requestedConfigHash: reqCfgHash,
          resolvedConfigHash: resolvedCfgHash,
          effectiveConfigHash: effCfgHash,
          printContextHash: printCtxHash,
          sceneSnapshotHash,
          localFineZVerification: localZVerif,
          knowledgeReferenceIds: chosenSpec.knowledgeIds,
          evidenceIds: chosenSpec.evidenceIds,
          parameterChanges: patchItems.map(
            ({ parameter, target, previousValue, proposedValue, source, reason, evidenceIds, status }) => ({
              parameter,
              target,
              previousValue,
              proposedValue,
              source,
              reason,
              evidenceIds,
              status,
            }),
          ),
          patchProvenanceDiffs,
          authoritativeContextId: cell.contextId,
          benchmarkMode: 'OEM_NATIVE_BENCHMARK',
          filamentProfileIdentity: record.filamentProfileIdentity ?? null,
          engineVersion: record.engineVersion,
          analyzerVersion: record.analyzerVersion,
          optimizerVersion: record.optimizerVersion,
          knowledgeSnapshotVersion: record.knowledgeSnapshotVersion,
          retrievalVersion: record.retrievalVersion,
          aiModelVersion: record.aiModelVersion,
          randomSeed: record.randomSeed,
          gcodeArtifactHash: record.gcodeArtifactHash,
          gcodeRetainedInPackage: Boolean(record.gcodeArtifactHash && useDiskArtifactStore),
          gcodePackagePath:
            record.gcodeArtifactHash && useDiskArtifactStore
              ? `selected-gcodes/${record.gcodeArtifactHash}.gcode.gz`
              : null,
          normalizedToolpathHash: record.measurementReport?.normalizedToolpathHash ?? null,
          measurementReport: record.measurementReport,
          timeAttribution: timeAttr,
          evaluationReport: record.evaluationReport,
          measurementCompleteness: completeness,
          ragEligible: completeness.ragEligible,
          validationResult: record.validationResult,
          orcaInvoked: wasOrcaInvoked,
          sliceFailureReason: record.sliceFailureReason,
          executionDurationMs: Date.now() - candEndToEndStart,
          resourceUsage: record.resourceUsage,
          physicalQcStatus: 'UNKNOWN',
          createdAt: record.createdAt,
        };

        const usedHitSet = new Set(chosenSpec.knowledgeIds);
        const knowledgeLinks = retrieval.hits
          .filter((h) => usedHitSet.has(h.entry.id))
          .map((h) => ({
            knowledgeId: h.entry.id,
            title: h.entry.title,
            type: h.entry.type,
            verificationStatus: h.entry.verificationStatus,
            evidenceIds: h.entry.evidenceIds,
            sourceIds: h.entry.sourceIds,
            compatibility: h.compatibility,
            score: h.scoreBreakdown.finalScore,
          }));

        let finalLifecycle: CandidateLifecycleStatus = lifecycleStatus;

        store.inTransaction(() => {
          store.putSnapshot(reqCfgHash, 'config', record.requestedConfig);
          store.putSnapshot(resolvedCfgHash, 'config', chosenSpec!.resolvedSnapshot);
          store.putSnapshot(sceneSnapshotHash, 'config', chosenSpec!.sceneSnapshot ?? {});
          if (effCfgHash && record.effectiveConfig) {
            store.putSnapshot(effCfgHash, 'config', record.effectiveConfig);
          }
          store.commitExperimentResult({
            row: compactRow,
            knowledgeLinks,
            failureRecord: failureRow,
          });
          if (record.gcodeArtifactHash) {
            const nowIso = new Date().toISOString();
            store.upsertArtifactRef({
              artifactHash: record.gcodeArtifactHash,
              kind: 'gcode_gz',
              relativePath:
                record.gcodeArtifactPath ??
                `gcode/${record.gcodeArtifactHash.slice(0, 2)}/${record.gcodeArtifactHash}.gcode.gz`,
              rawBytes: record.resourceUsage.gcodeRawBytes,
              compressedBytes: record.resourceUsage.gcodeCompressedBytes,
              status: useDiskArtifactStore ? 'retained' : 'pruned',
              retentionReason: useDiskArtifactStore
                ? failureRow
                  ? 'failure_debug'
                  : 'committed_pending_retention'
                : 'pruned_by_minimal_policy',
              modelHash: cell.modelHash,
              candidateId: chosenSpec!.candidateId,
              createdAt: nowIso,
              prunedAt: useDiskArtifactStore ? null : nowIso,
            });
          }

          // Recompute Pareto frontier & duplicate/no-op lifecycle cleanly
          const allModelExps = store.listExperimentsByModel(cell.modelHash);
          const baselineExp = allModelExps.find((e) => e.archetype === 'baseline_replay');
          const evalSet = core.candidateEvaluator.evaluateCandidateSet({
            baselineNormalizedToolpathHash: baselineExp?.normalizedToolpathHash ?? null,
            candidates: allModelExps.map((e) => ({
              candidateId: e.candidateId,
              archetype: e.archetype,
              strategy: e.strategy,
              unsupportedReason: e.sliceFailureReason?.startsWith('UNSUPPORTED:')
                ? e.sliceFailureReason
                : null,
              localRefinementVerification: localFineZByCand.get(e.candidateId) ?? null,
              record: {
                reproducibilityKey: e.reproducibilityKey,
                sliceFailureReason: e.sliceFailureReason,
                validationResult: e.validationResult,
                measurementReport: e.measurementReport,
                evaluationReport: e.evaluationReport,
                effectiveConfig: null,
                physicalQcStatus: 'UNKNOWN',
              } as unknown as VirtualExperimentRecordV2,
            })),
          });
          const nowIso = new Date().toISOString();
          const paretoRows = [];
          for (const entry of evalSet.entries) {
            if (entry.candidateId === chosenSpec!.candidateId) {
              finalLifecycle = entry.lifecycleStatus;
            }
            const exp = allModelExps.find((e) => e.candidateId === entry.candidateId);
            if (exp && exp.lifecycleStatus !== entry.lifecycleStatus) {
              store.updateExperimentRowLifecycle(
                exp.experimentId,
                entry.lifecycleStatus,
                entry.countsAsUniqueExperiment,
                entry.duplicateOfCandidateId,
                exp.gcodeRetainedInPackage,
                exp.gcodePackagePath,
              );
            }
            if (entry.paretoRank !== null) {
              paretoRows.push({
                batchId,
                modelHash: cell.modelHash,
                candidateId: entry.candidateId,
                paretoRank: entry.paretoRank,
                dominatedByCandidateIds: entry.dominatedByCandidateIds,
                objectives: entry.evaluation
                  ? {
                      quality: entry.evaluation.predictedQuality.compositeQualityIndex,
                      reliability: entry.evaluation.reliabilityRisk.compositeReliabilityIndex,
                      timeSec: entry.evaluation.cost.estimatedPrintTimeSec,
                      materialGrams: entry.evaluation.cost.totalMaterialGrams,
                      supportWasteGrams: entry.evaluation.cost.supportMaterialGrams,
                    }
                  : {},
                updatedAt: nowIso,
              });
            }
          }
          store.replaceParetoArchive(batchId, cell.modelHash, paretoRows);
          if (useDiskArtifactStore) {
            handle.retentionManager.applyPolicyForModel(batchId, cell.modelHash, retentionPolicy);
          }

          const newCompletedCount = allModelExps.length;
          const isTerminal = newCompletedCount >= modelState!.totalBudget;
          modelState!.completedCount = newCompletedCount;
          modelState!.currentRound = chosenSpec!.roundIndex + (planned.length <= 1 ? 1 : 0);
          modelState!.status = isTerminal ? 'completed' : 'paused';
          modelState!.updatedAt = nowIso;
          store.upsertModelState(batchId, modelState!);
          store.saveCheckpoint(batchId, cell.modelHash, chosenSpec!.roundIndex, {
            completedCount: newCompletedCount,
            strategy: chosenSpec!.strategy,
            lifecycleStatus: finalLifecycle,
          });
        });

        handle.dirtyCommitsSinceSync++;
        syncContextToBindMount(handle);
        recordStage('sqlite_commit', Date.now() - tSave);

        const totalCandMs = Date.now() - candEndToEndStart;
        recordStage('end_to_end_attempt', totalCandMs);

        attemptsExecutedThisRun++;
        if (wasOrcaInvoked) actualOrcaInvocationsThisRun++;
        if (finalLifecycle === 'effective') effectiveThisRun++;
        if (chosenSpec.archetype === 'baseline_replay') baselinesCompletedThisRun++;

        const estSec =
          timeAttr?.timeEstimates.orcaMetadataEstimatedSec ??
          record.measurementReport?.metadata.estimatedSec ??
          null;
        const matGrams = record.measurementReport?.material.totalMaterialGrams ?? null;
        opts.onLog?.(
          'info',
          'slice',
          `[${slot.workerId}][${cell.contextId}] ${cell.filename} r${chosenSpec.roundIndex} ${chosenSpec.strategy} -> ${finalLifecycle} (${estSec !== null ? `${Math.round(estSec)}s` : 'n/a'}, ${matGrams !== null ? `${matGrams.toFixed(1)}g` : 'n/a'}, wall ${(totalCandMs / 1000).toFixed(2)}s)`,
        );

        // Adaptive Performance Controller safe-boundary feedback
        const curHw = probeRuntimeHardware();
        const ramUsedPct =
          curHw.osTotalRamMb > 0 ? ((curHw.osTotalRamMb - curHw.osFreeRamMb) / curHw.osTotalRamMb) * 100 : 0;
        const adj = controller.recordCompletion({
          completedAtMs: Date.now(),
          endToEndMs: totalCandMs,
          orcaSliceMs: sliceAndAnalyzeMs,
          orcaInvoked: wasOrcaInvoked,
          effective: finalLifecycle === 'effective',
          isBaseline: chosenSpec.archetype === 'baseline_replay',
          rssMb: record.resourceUsage.peakRssMb,
          systemRamUsedPct: ramUsedPct,
        });
        if (adj) {
          opts.onLog?.(
            'info',
            'perf-controller',
            `Adjusted concurrency ${adj.previousConcurrency}->${adj.newConcurrency}, threads/job ${adj.previousThreadsPerJob}->${adj.newThreadsPerJob}: ${adj.reason}`,
          );
        }

        if (phase === 'baseline') {
          return modelState.status === 'completed' ? 'cell_done' : 'requeue_refine';
        }
        return modelState.status === 'completed' ? 'cell_done' : 'requeue_refine';
      } catch (err) {
        releaseOneAttempt();
        opts.onLog?.(
          'error',
          'slice',
          `[${slot.workerId}][${cell.contextId}] ${cell.filename} error: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 'cell_done';
      }
    };

    // 5. Run Bounded Global Worker Pool with Dynamic Concurrency Gate!
    const pullNextEligibleWorkUnit = (): ScheduledWorkUnit | null => {
      for (let i = 0; i < workQueue.length; i++) {
        const u = workQueue[i];
        if (cellDoneSet.has(u.cell.cellId)) {
          workQueue.splice(i, 1);
          i--;
          continue;
        }
        if (inFlightCellIds.has(u.cell.cellId)) continue;
        workQueue.splice(i, 1);
        return u;
      }
      return null;
    };

    let workerLoopsFinished = 0;
    const workerPromises = Array.from({ length: maxPoolSlots }, async (_, slotIdx) => {
      const slot = workerSlots[slotIdx];
      const adapter = workerAdapters[slotIdx];

      while (true) {
        const sig = checkSignal();
        if (sig === 'cancel' || sig === 'pause') break;
        if (attemptsReservedThisRun >= globalAttemptLimit) {
          stoppedByGlobalCap = true;
          break;
        }

        // Dynamic concurrency parking at safe job boundary (NEVER kills an active job!)
        if (slotIdx >= controller.getTargetConcurrency()) {
          if (workQueue.length === 0 && activeWorkerCount === 0) break;
          setWorkerStage(slot, 'waiting', {
            active: false,
            modelId: null,
            filename: null,
            contextId: null,
            printerName: null,
            nozzleMm: null,
            material: null,
            candidateId: null,
            strategy: null,
            roundIndex: null,
            startedAt: null,
          });
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }

        const unit = pullNextEligibleWorkUnit();
        if (!unit) {
          if (activeWorkerCount === 0 && workQueue.length === 0) break;
          setWorkerStage(slot, 'waiting', { active: false });
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }

        // Disk quota guardrail checked lazily every 25 attempts at safe boundary (zero hot-loop 9p walks!)
        if (diskQuotaBytes !== null && attemptsExecutedThisRun > 0 && attemptsExecutedThisRun % 25 === 0) {
          let totalDbBytes = 0;
          for (const h of contextHandles.values()) {
            try {
              const p = path.join(h.activeWsDir, 'lab-state.sqlite');
              if (fs.existsSync(p)) totalDbBytes += fs.statSync(p).size;
            } catch {
              /* ignore */
            }
          }
          if (totalDbBytes >= diskQuotaBytes) {
            stoppedByDiskQuota = true;
            break;
          }
        }

        inFlightCellIds.add(unit.cell.cellId);
        activeWorkerCount++;
        if (activeWorkerCount > peakActiveWorkers) peakActiveWorkers = activeWorkerCount;
        emitTelemetry();

        let outcome: 'requeue_refine' | 'cell_done' | 'paused' | 'cancelled' = 'cell_done';
        try {
          outcome = await executeCellStep(slot, adapter, unit);
        } finally {
          inFlightCellIds.delete(unit.cell.cellId);
          activeWorkerCount = Math.max(0, activeWorkerCount - 1);
          setWorkerStage(slot, 'completed', { active: false });
        }

        if (outcome === 'cell_done') {
          cellDoneSet.add(unit.cell.cellId);
        } else if (outcome === 'requeue_refine' && unit.phase === 'refine') {
          workQueue.push({ cell: unit.cell, phase: 'refine', enqueuedAtMs: Date.now() });
        } else if (outcome === 'paused' || outcome === 'cancelled') {
          break;
        }
      }

      workerLoopsFinished++;
      setWorkerStage(slot, 'waiting', {
        active: false,
        modelId: null,
        filename: null,
        contextId: null,
        printerName: null,
        nozzleMm: null,
        material: null,
        candidateId: null,
        strategy: null,
        roundIndex: null,
        startedAt: null,
      });
    });

    await Promise.all(workerPromises);

    // 6. Final Checkpoint Sync & Clean SQLite Closure across all touched contexts!
    if (pausedBySignal) {
      pauseDrain = {
        phase: 'saving_checkpoint',
        activeJobsRemaining: 0,
        updatedAt: new Date().toISOString(),
      };
      emitTelemetry();
    }

    const finalRunStatus: 'completed' | 'paused' | 'cancelled' = cancelledBySignal
      ? 'cancelled'
      : pausedBySignal || stoppedByGlobalCap || stoppedByDiskQuota || workQueue.length > 0
        ? 'paused'
        : 'completed';

    const contextsTouched: string[] = [];
    for (const [ctxId, handle] of contextHandles.entries()) {
      contextsTouched.push(ctxId);
      try {
        const modelsInCtx = handle.store.listModelStates(handle.batchId);
        const allDoneInCtx = modelsInCtx.length > 0 && modelsInCtx.every((m) => m.status === 'completed');
        handle.store.setBatchStatus(
          handle.batchId,
          cancelledBySignal
            ? 'cancelled'
            : allDoneInCtx && finalRunStatus === 'completed'
              ? 'completed'
              : 'paused',
        );
        handle.store.checkpointWal('TRUNCATE');
        syncContextToBindMount(handle, true);
      } finally {
        handle.store.close();
      }
    }

    if (pausedBySignal) {
      pauseDrain = {
        phase: 'paused',
        activeJobsRemaining: 0,
        updatedAt: new Date().toISOString(),
      };
      emitTelemetry();
    }

    const wallClockMs = Math.max(1, Date.now() - runStartMs);
    const cpuDelta = process.cpuUsage(runCpuStart);
    const scaleMin = 60_000 / wallClockMs;
    const stagesSummary: Record<string, StageTimingSummary> = {};
    for (const [k, acc] of stageAccs.entries()) {
      stagesSummary[k] = summarizeStage(acc);
    }

    const hasTaskset =
      process.platform === 'linux' && (fs.existsSync('/usr/bin/taskset') || fs.existsSync('/bin/taskset'));
    const profiling: RuntimeProfilingReport = {
      schemaVersion: '1.0.0',
      generatedAt: new Date().toISOString(),
      wallClockMs,
      cpuUserMs: Math.round(cpuDelta.user / 1000),
      cpuSystemMs: Math.round(cpuDelta.system / 1000),
      hotLinuxVolumeActive: useHotVolume,
      workspaceFsType: wsFsType,
      orcaThreadControlMechanism: hasTaskset ? 'linux_taskset_sched_getaffinity' : 'env_only_fallback',
      totalAttemptsExecuted: attemptsExecutedThisRun,
      actualOrcaInvocations: actualOrcaInvocationsThisRun,
      effectiveExperiments: effectiveThisRun,
      attemptsPerMin: Math.round(attemptsExecutedThisRun * scaleMin * 10) / 10,
      actualOrcaInvocationsPerMin: Math.round(actualOrcaInvocationsThisRun * scaleMin * 10) / 10,
      effectiveExperimentsPerMin: Math.round(effectiveThisRun * scaleMin * 10) / 10,
      baselineCoveragePerMin: Math.round(baselinesCompletedThisRun * scaleMin * 10) / 10,
      peakActiveWorkers,
      peakActiveOrcaProcesses: peakActiveOrca,
      peakRssMb,
      stages: stagesSummary,
      adaptiveAdjustments: controller.getTelemetry().history,
    };

    const profilingReportPath = path.join(workspaceDir, 'runtime-profiling-report.json');
    fs.writeFileSync(profilingReportPath, JSON.stringify(profiling, null, 2), 'utf8');

    // Suppress unused variable lint if needed
    void workerLoopsFinished;

    return {
      plan,
      planSnapshot,
      planSnapshotPath,
      status: finalRunStatus,
      attemptsExecutedThisRun,
      actualOrcaInvocationsThisRun,
      effectiveThisRun,
      baselinesCompletedThisRun,
      contextsTouched,
      stoppedByGlobalCap,
      stoppedByDiskQuota,
      profiling,
      profilingReportPath,
      controllerTelemetry: controller.getTelemetry(),
    };
  }
}
