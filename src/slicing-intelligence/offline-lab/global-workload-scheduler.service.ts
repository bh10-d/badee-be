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
import {
  createEmptyV4SessionMemory,
  type V4CandidateEvaluation,
  type V4DiagnosedProblem,
  type V4ParentState,
  type V4SearchFamily,
  type V4SessionExperienceMemory,
  type V4SynthesisBatchResult,
  type V4SynthesizedCandidate,
} from '../optimization/compositional-reasoning-v4.service';
import { canonicalResolvedBundleHash } from '../optimization/parameter-knowledge-graph';
import type {
  CorrectiveHypothesis,
  MeasuredDefectDiagnosis,
  NonCompensatoryEvaluationResult,
  OptimizationPhase,
  ProgressiveCandidateEvaluation,
  ProgressiveHypothesis,
  ProgressiveParentState,
} from '../optimization/quality-guided-optimizer.service';
import type { DepositionSupportReport } from '../quality/deposition-support-analyzer.service';
import type { FullSurfaceReport } from '../quality/full-surface-quality.service';
import { vpqeCacheIdentity } from '../quality/vpqe-identity';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { FIRMWARE_CAPABILITY_PROFILES } from '../safety/firmware-capability-registry';
import {
  type AdaptiveAdjustmentEvent,
  type AdaptiveControllerTelemetry,
  AdaptivePerformanceController,
  classifyStlComplexity,
  type StlComplexityTier,
} from './adaptive-perf-controller';
import { probeRuntimeHardware } from './auto-perf-tuner.service';
import {
  type LabPerformanceProfileMode,
  type UnifiedCpuBudgetTelemetry,
  UnifiedCpuResourceCoordinator,
} from './cpu-resource-coordinator';
import { evidenceEligibility } from './evidence-eligibility';
import {
  ExperimentPlannerService,
  type ExperimentPlanPreview,
  type ExperimentPlanRequest,
  type ImmutablePlanSnapshot,
  type PlannedCellItem,
} from './experiment-planner.service';
import { GcodePostProcessPool, type VpqeAnalysisMode } from './gcode-postprocess-pool';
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
  captureScopedMemorySnapshot,
  DynamicDiskReservationTracker,
  evaluateDiskPressure,
  readLinuxProcessTreeRssMb,
} from './runtime-health.util';
import { type RuntimeSelection, resolveRuntimeSelection } from './runtime-identity';
import {
  createStandaloneIntelligenceCore,
  DirectOrcaCliAdapter,
  forceStopActiveOrcaProcesses,
  getActiveOrcaProcessCount,
  getActiveOrcaProcesses,
  resolveOfflineSlicerAdapter,
  type StandaloneIntelligenceCore,
} from './shared-core-runtime';
import { type CellTerminalReason, SqliteLabStore, type StoredModelState } from './sqlite-lab-store';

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

export type OptimizerMode = 'v2_legacy' | 'v3_quality_guided' | 'v4_compositional_reasoning';

export interface V3DecisionTraceEntry {
  cellId: string;
  filename: string;
  contextId: string;
  candidateId: string;
  experimentId?: string;
  parentCandidateId?: string | null;
  parentExperimentId?: string | null;
  baselineExperimentId?: string | null;
  optimizationPhase?: OptimizationPhase | 'baseline';
  strategy: string;
  roundIndex: number;
  targetedDefect: string | null;
  remainingDefects?: string[];
  correctedDefects?: string[];
  parameterDeltaFromParent?: Record<string, string | number | boolean>;
  hypothesisReason: string | null;
  accepted: boolean | null;
  canBecomeParent?: boolean;
  outcome: string;
  rejectionReasons: string[];
  incompleteReasons: string[];
  deltas: NonCompensatoryEvaluationResult['deltas'] | null;
  timestamp: string;
}

export interface V3LiveInsightsSnapshot {
  optimizerMode: OptimizerMode;
  vpqeMode: VpqeAnalysisMode;
  totalDiagnosedCells: number;
  totalDefectsFound: number;
  acceptedCandidates: number;
  paretoImprovements: number;
  rejectedLocalRegressions: number;
  rejectedNoGain: number;
  incompleteEvidenceCount: number;
  recentDecisions: V3DecisionTraceEntry[];
}

export type LiveWorkerStage =
  | 'preparing'
  | 'analyzing_geometry'
  | 'resolving_profile'
  | 'retrieving_knowledge'
  | 'generating_candidate'
  | 'slicing'
  | 'analyzing_gcode'
  | 'analyzing_surface'
  | 'analyzing_support'
  | 'diagnosing_defects'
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
  /** Per-worker OrcaSlicer child process RSS in MB (null when idle or unavailable on non-Linux). */
  orcaRssMb?: number | null;
  /** Active OrcaSlicer child PID for this worker slot (null when idle). */
  orcaPid?: number | null;
  /** Phase 11.5.1: Number of CPUs leased to this active job (0 when idle). */
  allocatedCpus?: number;
  /** Phase 11.5.1: Exact Linux taskset CPU affinity mask for this active job. */
  cpuAffinityList?: string | null;
  /** Backward-compatible numeric field: per-worker Orca RSS (0 when idle; NEVER duplicated daemon RSS). */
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
  byComplexityTier?: Record<
    StlComplexityTier,
    { attempts: number; effective: number; meanEndToEndMs: number }
  >;
  cellTerminalReasons?: Record<string, number>;
  cacheStats?: {
    stlBufferHits: number;
    stlBufferMisses: number;
    profileCacheHits: number;
    profileCacheMisses: number;
    ragCacheHits: number;
    ragCacheMisses: number;
    observedCacheHits: number;
    observedCacheMisses: number;
  };
  resourcePressure?: {
    peakSystemRamUsedPct: number;
    meanSystemRamUsedPct: number;
    peakCpuLoad1m: number;
    allowedCpuCount: number;
    recoveryScaleUpCount: number;
  };
  /** Phase 11.5.1: Tail latency & full-pipeline resource coordination metrics */
  tailLatency?: {
    last20PctDurationMs: number;
    last10PctDurationMs: number;
    last5PctDurationMs: number;
    penultimateToFinalMs: number;
    tailModeActivations: number;
    allocationChangeCount: number;
  };
  postProcessStats?: {
    offThreadEnabled: boolean;
    maxWorkers: number;
    totalJobsCompleted: number;
    meanWaitMs: number;
    meanExecMs: number;
  };
}

export interface GlobalSchedulerRunConfig {
  planRequest: ExperimentPlanRequest;
  hostContextPath?: string | null;
  performanceMode?: LabPerformanceProfileMode;
  initialConcurrency?: number;
  initialThreadsPerJob?: number;
  maxMemoryMb?: number;
  sliceTimeoutMs?: number;
  diskQuotaMb?: number;
  /** Phase 11.5 P0: Minimum free disk headroom (MB) reserved for checkpoints before pausing dispatch. */
  minFreeDiskMb?: number;
  /** Phase 12: Session-pinned optimizer mode (`v2_legacy` default, `v3_quality_guided`, or `v4_compositional_reasoning`). */
  runtimeIdentity?: RuntimeSelection;
  optimizerMode?: OptimizerMode;
  /** Phase 12: Session-pinned VPQE analysis mode (`off` default for V2, `standard` default for V3/V4). */
  vpqeMode?: VpqeAnalysisMode;
  /** Phase 13: Optional toggle for Experience RAG influence inside V4 (default true; false disables prior + in-session RAG boost for ablation). */
  enableExperienceRag?: boolean;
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

export type SchedulerControlSignal = 'run' | 'pause' | 'stop_graceful' | 'stop_force' | 'cancel';

export interface GlobalSchedulerRunResult {
  plan: ExperimentPlanPreview;
  planSnapshot: ImmutablePlanSnapshot;
  planSnapshotPath: string;
  status: 'completed' | 'paused' | 'stopped' | 'cancelled' | 'blocked';
  attemptsExecutedThisRun: number;
  actualOrcaInvocationsThisRun: number;
  effectiveThisRun: number;
  vpqeCompleteThisRun: number;
  failedThisRun: number;
  cancelledThisRun: number;
  reusedCommittedCount: number;
  baselinesCompletedThisRun: number;
  contextsTouched: string[];
  stoppedByGlobalCap: boolean;
  stoppedByDiskQuota: boolean;
  stoppedByDiskPressure?: boolean;
  watchdogBlockedReason: string | null;
  profiling: RuntimeProfilingReport;
  profilingReportPath: string;
  controllerTelemetry: AdaptiveControllerTelemetry;
  /** Phase 12: V3 quality-guided decision traces & summary (present when V3/VPQE enabled). */
  v3Insights?: V3LiveInsightsSnapshot;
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
  hits = 0;
  misses = 0;

  constructor(maxBytes = 256 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  getOrRead(stlSha256: string, absPath: string): Buffer {
    const existing = this.map.get(stlSha256);
    if (existing) {
      this.hits++;
      // Refresh LRU position
      this.map.delete(stlSha256);
      this.map.set(stlSha256, existing);
      return existing;
    }
    this.misses++;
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

  getStats(): { currentBytes: number; maxBytes: number; entryCount: number } {
    return {
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      entryCount: this.map.size,
    };
  }

  clear(): void {
    this.map.clear();
    this.currentBytes = 0;
  }
}

interface CellRuntimeCacheEntry {
  geomHash: string;
  sceneHash: string;
  printCtx: PrintContext;
  printCtxHash: string;
  baselineConfigInput: ResolveConfigurationInput;
  baselineResolved: ReturnType<typeof resolveConfiguration>;
  baselineConfigHash: string;
  retrieval: RetrievalResponse;
  observedMap: Map<string, AdaptiveSearchObservedCandidate>;
  localFineZByCand: Map<string, LocalFineZVerificationResult | null>;
  snapshotsPersisted: boolean;
  consecutiveFailures: number;
  /** Phase 12 V3 quality-guided runtime state per `(modelHash, contextId)` cell. */
  baselineSurfaceReport?: FullSurfaceReport | null;
  baselineSupportReport?: DepositionSupportReport | null;
  baselineTimeSec?: number | null;
  baselineMaterialGrams?: number | null;
  v3Diagnoses?: MeasuredDefectDiagnosis[];
  v3HypothesisByStrategy?: Map<string, CorrectiveHypothesis>;
  v3ProgressiveHypByStrategy?: Map<string, ProgressiveHypothesis>;
  v3BaselineState?: ProgressiveParentState | null;
  v3AcceptedParents?: ProgressiveParentState[];
  v3RejectedCandidateIds?: Set<string>;
  v3FailedOemBaseline?: {
    experimentId: string;
    candidateId: string;
    resolvedConfigHash: string;
    failureReason: string;
  } | null;
  /** Phase 13 V4 compositional reasoning state per `(modelHash, contextId)` cell. */
  v4Diagnoses?: V4DiagnosedProblem[];
  v4BaselineState?: V4ParentState | null;
  v4AcceptedParents?: V4ParentState[];
  v4SessionMemory?: V4SessionExperienceMemory;
  v4TriedKeys?: Set<string>;
  v4CandByStrategy?: Map<string, V4SynthesizedCandidate>;
  v4RejectedCandidateIds?: Set<string>;
  v4EvalByCand?: Map<string, V4CandidateEvaluation>;
  v4ObjectivesByCand?: Map<
    string,
    {
      unsupportedLenMm: number;
      surfaceP95Mm: number;
      overallPhysicalRisk: number;
      timeSec: number;
      materialGrams: number;
      supportGrams: number;
      accepted: boolean;
    }
  >;
  v4TerminationDiagnostics?: V4SynthesisBatchResult['terminationDiagnostics'] | null;
  v4FailedOemBaseline?: {
    experimentId: string;
    candidateId: string;
    resolvedConfigHash: string;
    failureReason: string;
  } | null;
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
      controlSignalChecker?: () => SchedulerControlSignal;
      /** Phase 11.5.1: Live performance mode switcher during active session (never resets plan!) */
      performanceModeChecker?: () => LabPerformanceProfileMode | null;
      onLog?: (level: 'info' | 'warn' | 'error', source: string, msg: string) => void;
      onTelemetry?: (snapshot: {
        workers: LiveWorkerSlotState[];
        pauseDrain: PauseDrainProgress;
        controller: AdaptiveControllerTelemetry;
        cpuBudget?: UnifiedCpuBudgetTelemetry;
        activeOrcaProcesses: number;
        attemptsThisRun: number;
        actualOrcaThisRun?: number;
        effectiveThisRun?: number;
        vpqeCompleteThisRun?: number;
        failedThisRun?: number;
        cancelledThisRun?: number;
        terminalCellsThisRun?: number;
        forceSessionSync?: boolean;
        v3Insights?: V3LiveInsightsSnapshot;
      }) => void;
    },
  ): Promise<GlobalSchedulerRunResult> {
    const runStartMs = Date.now();
    const runCpuStart = process.cpuUsage();
    const workspaceDir = path.resolve(config.planRequest.workspaceDir);
    fs.mkdirSync(workspaceDir, { recursive: true });

    // Phase 12: Session-pinned optimizer mode & VPQE mode (immutable for this run!)
    const selection = resolveRuntimeSelection(config);
    const activeOptimizerMode = selection.optimizerMode;
    const activeVpqeMode = selection.vpqeMode;
    const pinnedOptimizerVersion = selection.optimizerVersion;
    const engineVersion = config.runtimeIdentity?.engineVersion ?? 'OrcaSlicer 2.5.3';

    const v3Insights: V3LiveInsightsSnapshot = {
      optimizerMode: activeOptimizerMode,
      vpqeMode: activeVpqeMode,
      totalDiagnosedCells: 0,
      totalDefectsFound: 0,
      acceptedCandidates: 0,
      paretoImprovements: 0,
      rejectedLocalRegressions: 0,
      rejectedNoGain: 0,
      incompleteEvidenceCount: 0,
      recentDecisions: [],
    };
    // Phase 12.1 P0: Per-run deterministic invalid-VPQE geometry cache (`modelHash:vpqeVersion` -> reason)
    // Prevents repeated VPQE analysis on deterministically invalid meshes while preserving canonical measurements.
    const invalidVpqeGeometryByModel = new Map<string, string>();
    const isSystemFatalSchedulerError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      return /ENOSPC|ENOMEM|SQLITE_CORRUPT|SQLITE_FULL|SQLITE_IOERR|SESSION_OPTIMIZER_MISMATCH|DISK_PRESSURE|EACCES|EROFS/i.test(
        msg,
      );
    };
    const pushV3Decision = (entry: V3DecisionTraceEntry) => {
      v3Insights.recentDecisions.push(entry);
      if (v3Insights.recentDecisions.length > 64) {
        v3Insights.recentDecisions.shift();
      }
    };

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

    // 3. Initialize Adaptive Performance Controller, Unified CPU Resource Coordinator & Off-Thread Post-Process Pool
    const hw = probeRuntimeHardware();
    const rawPerfMode: LabPerformanceProfileMode = config.performanceMode ?? 'auto';
    const controllerPerfMode: 'auto' | 'manual' = rawPerfMode === 'manual' ? 'manual' : 'auto';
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
        mode: controllerPerfMode,
        initialConcurrency: initConc,
        initialThreadsPerJob: initThreads,
      },
      hw,
    );
    const maxPoolSlots =
      controllerPerfMode === 'auto' ? Math.max(initConc, controller.getTelemetry().maxConcurrency) : initConc;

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
    const MAX_CELL_RUNTIME_CACHE_ENTRIES = 64;
    const cellRuntimeCache = new Map<string, CellRuntimeCacheEntry>();
    const cpuCoordinator = new UnifiedCpuResourceCoordinator({
      workspaceDir,
      performanceMode: rawPerfMode,
      manualThreadsPerJob: initThreads,
      engineVersion,
    });
    const postProcessPool = new GcodePostProcessPool({
      maxWorkers: Math.max(1, Math.min(2, Math.floor(hw.effectiveCpuCores / 4))),
      onLoadChange: (activeThreads, pendingJobs) => {
        cpuCoordinator.updatePostProcessLoad(activeThreads, pendingJobs);
      },
    });
    const completionTimestampsMs: number[] = [];
    const diskReservations = new DynamicDiskReservationTracker();
    const hostDiskStatusPath = path.join(workspaceDir, '.control', 'host-disk-status.json');
    const observedSliceMsByModel = new Map<string, number>();
    const maxRoundsPerModel = Math.max(2, config.searchStrategy?.maxRoundsPerModel ?? 4);
    const convergencePatienceRounds = 3;

    const cacheStats = {
      profileCacheHits: 0,
      profileCacheMisses: 0,
      ragCacheHits: 0,
      ragCacheMisses: 0,
      observedCacheHits: 0,
      observedCacheMisses: 0,
    };
    const tierStats: Record<
      StlComplexityTier,
      { attempts: number; effective: number; totalEndToEndMs: number }
    > = {
      light: { attempts: 0, effective: 0, totalEndToEndMs: 0 },
      medium: { attempts: 0, effective: 0, totalEndToEndMs: 0 },
      heavy: { attempts: 0, effective: 0, totalEndToEndMs: 0 },
    };
    const cellTerminalReasons = new Map<string, number>();
    const recordTerminalReason = (reason: CellTerminalReason) => {
      cellTerminalReasons.set(reason, (cellTerminalReasons.get(reason) ?? 0) + 1);
    };
    let peakSystemRamUsedPct = 0;
    let sumSystemRamUsedPct = 0;
    let ramSampleCount = 0;
    let peakCpuLoad1m = 0;

    const getCellComplexityTier = (cell: PlannedCellItem): StlComplexityTier => {
      const mRec = modelsByHash.get(cell.modelHash);
      const triCount = mRec?.geometry.fundamentals.triangleCount ?? 0;
      const obsMs = observedSliceMsByModel.get(cell.modelHash) ?? null;
      return classifyStlComplexity({
        stlBytes: cell.stlBytes,
        triangleCount: triCount,
        observedSliceMs: obsMs,
      });
    };

    const syncContextToBindMount = (h: ContextRuntimeHandle, force = false) => {
      if (!h.usingHotVolume) return;
      if (!force && h.dirtyCommitsSinceSync < 20 && Date.now() - h.lastSyncedAtMs < 25_000) return;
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
      if (
        activeBatch &&
        (activeBatch.manifest.pinnedVersions.engineVersion !== engineVersion ||
          activeBatch.manifest.pinnedVersions.analyzerVersion !== selection.analyzerVersion ||
          activeBatch.manifest.pinnedVersions.optimizerVersion !== pinnedOptimizerVersion ||
          (activeBatch.manifest.runtimeSettings?.vpqeMode ?? 'off') !== activeVpqeMode)
      ) {
        // Preserve the old batch and its evidence. Never execute with its stale provenance.
        activeBatch = null;
      }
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
          runtimeSettings: { ...selection, ...config.runtimeIdentity },
          pinnedVersions: hostCtx.manifest?.pinnedVersions
            ? {
                ...hostCtx.manifest.pinnedVersions,
                engineVersion,
                analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
                optimizerVersion: pinnedOptimizerVersion,
              }
            : {
                engineVersion,
                analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
                optimizerVersion: pinnedOptimizerVersion,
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
    const reusedCommittedCount = plan.executionBudget.reusableCommittedExperiments;
    let attemptsReservedThisRun = 0;
    let attemptsExecutedThisRun = 0;
    let actualOrcaInvocationsThisRun = 0;
    let effectiveThisRun = 0;
    let vpqeCompleteThisRun = 0;
    let failedThisRun = 0;
    let cancelledThisRun = 0;
    let baselinesCompletedThisRun = 0;
    let stoppedByGlobalCap = false;
    let stoppedByDiskQuota = false;
    let stoppedByDiskPressure = false;
    let lastDiskPressureCheckMs = 0;
    let stopScheduling = false;
    let watchdogBlockedReason: string | null = null;
    const roundParetoImprovedByCell = new Map<string, boolean>();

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
      orcaRssMb: null,
      orcaPid: null,
      allocatedCpus: 0,
      cpuAffinityList: null,
      rssMb: 0,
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
    let stoppedGracefullyBySignal = false;
    let stoppedForcefullyBySignal = false;
    let cancelledBySignal = false;

    const emitTelemetry = (forceSessionSync = false) => {
      const curOrcaProcs = getActiveOrcaProcesses();
      const curOrca = Math.max(getActiveOrcaProcessCount(), curOrcaProcs.length);
      if (curOrca > peakActiveOrca) peakActiveOrca = curOrca;
      const daemonRss = Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
      if (daemonRss > peakRssMb) peakRssMb = daemonRss;

      const orcaBySlot = new Map<number, number>();
      for (const p of curOrcaProcs) {
        if (p.workerSlot !== null) orcaBySlot.set(p.workerSlot, p.pid);
      }

      const cpuTel = cpuCoordinator.getTelemetry();
      for (const s of workerSlots) {
        const pid = s.active ? (orcaBySlot.get(s.slotIndex) ?? null) : null;
        s.orcaPid = pid;
        const perSlotRss = pid !== null ? readLinuxProcessTreeRssMb(pid) : null;
        s.orcaRssMb = s.active ? perSlotRss : null;
        const leaseInfo = cpuTel.activeLeasesByWorker[s.slotIndex];
        s.allocatedCpus = leaseInfo ? leaseInfo.cpus.length : 0;
        s.cpuAffinityList = leaseInfo ? leaseInfo.cpuList : null;
        // Never duplicate shared daemon RSS onto worker rows (0 when idle!)
        s.rssMb = s.active && perSlotRss !== null ? perSlotRss : 0;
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
      let terminalCellsThisRun = 0;
      for (const cnt of cellTerminalReasons.values()) terminalCellsThisRun += cnt;

      opts.onTelemetry?.({
        workers: workerSlots.map((w) => ({ ...w })),
        pauseDrain: { ...pauseDrain },
        controller: controller.getTelemetry(),
        cpuBudget: cpuTel,
        activeOrcaProcesses: curOrca,
        attemptsThisRun: attemptsExecutedThisRun,
        actualOrcaThisRun: actualOrcaInvocationsThisRun,
        effectiveThisRun,
        vpqeCompleteThisRun,
        failedThisRun,
        cancelledThisRun,
        terminalCellsThisRun,
        forceSessionSync,
        v3Insights:
          activeOptimizerMode === 'v3_quality_guided' ||
          activeOptimizerMode === 'v4_compositional_reasoning' ||
          activeVpqeMode !== 'off'
            ? { ...v3Insights, recentDecisions: [...v3Insights.recentDecisions] }
            : undefined,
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

    const checkSignal = (): SchedulerControlSignal => {
      const sig = opts.controlSignalChecker?.() ?? 'run';
      if (sig === 'pause') {
        pausedBySignal = true;
        stopScheduling = true;
        if (pauseDrain.phase === 'none') {
          pauseDrain = {
            phase: activeWorkerCount > 0 ? 'draining' : 'pausing',
            activeJobsRemaining: activeWorkerCount,
            updatedAt: new Date().toISOString(),
          };
          emitTelemetry();
        }
      } else if (sig === 'stop_graceful') {
        stoppedGracefullyBySignal = true;
        stopScheduling = true;
        if (pauseDrain.phase === 'none') {
          pauseDrain = {
            phase: activeWorkerCount > 0 ? 'draining' : 'pausing',
            activeJobsRemaining: activeWorkerCount,
            updatedAt: new Date().toISOString(),
          };
          emitTelemetry();
        }
      } else if (sig === 'stop_force') {
        if (!stoppedForcefullyBySignal) {
          stoppedForcefullyBySignal = true;
          stopScheduling = true;
          const killed = forceStopActiveOrcaProcesses();
          opts.onLog?.(
            'warn',
            'scheduler',
            `Force Stop signal received — terminated ${killed} active OrcaSlicer process tree(s) immediately.`,
          );
        }
      } else if (sig === 'cancel') {
        cancelledBySignal = true;
        stopScheduling = true;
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

      // O(1) indexed lookup for model_state row in this context SQLite DB
      let modelState: StoredModelState | null = store.getModelState(batchId, cell.modelHash);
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
          terminalReason: null,
          updatedAt: new Date().toISOString(),
        };
      } else {
        modelState.totalBudget = Math.max(modelState.totalBudget, cell.candidateBudgetCeiling);
        modelState.status = 'running';
      }

      const markCellTerminal = (
        status: 'completed' | 'failed',
        reason: CellTerminalReason,
        roundIdx: number,
        committedCount: number,
      ): 'cell_done' => {
        modelState!.status = status;
        modelState!.terminalReason = reason;
        modelState!.currentRound = roundIdx;
        modelState!.completedCount = committedCount;
        modelState!.updatedAt = new Date().toISOString();
        store.upsertModelState(batchId, modelState!);
        syncContextToBindMount(handle);
        cellRuntimeCache.delete(cell.cellId);
        recordTerminalReason(reason);
        opts.onLog?.(
          'info',
          'lifecycle',
          `[${slot.workerId}][${cell.contextId}] ${cell.filename} terminal=${status} (${reason}, committed=${committedCount}/${modelState!.totalBudget}, round=${roundIdx})`,
        );
        return 'cell_done';
      };

      // 1-3. Cached Geometry, Profile Resolution, RAG Retrieval & Observed Candidate Map per `(modelHash, contextId)`!
      // Eliminates 90% of redundant resolveConfiguration, RAG queries, and O(B^2) SQLite rehydration across rounds.
      const geom: GeometryFeatureVector = modelRec.geometry;
      let cellCache = cellRuntimeCache.get(cell.cellId);
      if (!cellCache) {
        cacheStats.profileCacheMisses++;
        cacheStats.ragCacheMisses++;
        cacheStats.observedCacheMisses++;

        setWorkerStage(slot, 'analyzing_geometry');
        const tGeom = Date.now();
        const geomHash = modelState.geometrySnapshotHash ?? hashJson(geom);
        modelState.geometrySnapshotHash = geomHash;
        recordStage('geometry_analysis', Date.now() - tGeom);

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

        setWorkerStage(slot, 'retrieving_knowledge');
        const tRag = Date.now();
        const defectHints: string[] = [];
        if (geom.printability.overhangAreaTotalMm2 > 40) defectHints.push('overhang_sag');
        if (geom.printability.floatingIslandsCount > 0) defectHints.push('support_scarring');
        if (geom.printability.stairSteppingSensitivity !== 'low') defectHints.push('stair_stepping');
        if (geom.printability.stabilityIndicators.tippingRisk === 'high') {
          defectHints.push('tall_knockover');
        }
        if (geom.printability.thinWallRegionsCount > 0) defectHints.push('thin_wall', 'inner_wall_exposure');
        if (geom.printability.bridgeCandidates.count > 0) defectHints.push('bridge_droop');
        defectHints.push('stringing_ooze', 'heat_accumulation', 'cooling');
        const retrieval: RetrievalResponse = await core.rag.retrieveTechnicalKnowledge(printCtx, {
          defectTags: defectHints,
          queryText: `${authCtx.brand} ${authCtx.modelSlug} ${authCtx.materialFamily} ${cell.geometryFamilyId} ${defectHints.join(' ')}`,
          limit: 24,
        });
        recordStage('knowledge_retrieval', Date.now() - tRag);

        // Rehydrate already-committed candidates ONCE per cell per run
        const existingExps = store
          .listExperimentsByModel(cell.modelHash)
          .filter((e) => e.batchId === batchId);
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

        cellCache = {
          geomHash,
          sceneHash,
          printCtx,
          printCtxHash,
          baselineConfigInput,
          baselineResolved,
          baselineConfigHash,
          retrieval,
          observedMap,
          localFineZByCand,
          snapshotsPersisted: true,
          consecutiveFailures: 0,
        };
        if (activeOptimizerMode === 'v3_quality_guided') {
          const checkpoint = store.getLatestCheckpoint<{
            v3Progress?: {
              baselineHash: string | null;
              parentHashes: string[];
              rejectedIds: string[];
              failedOemBaseline?: CellRuntimeCacheEntry['v3FailedOemBaseline'];
            };
          }>(batchId, cell.modelHash);
          if (checkpoint?.v3Progress) {
            const progress = checkpoint.v3Progress;
            cellCache.v3FailedOemBaseline = progress.failedOemBaseline ?? null;
            cellCache.v3BaselineState = progress.baselineHash
              ? store.getSnapshot<ProgressiveParentState>(progress.baselineHash)
              : null;
            cellCache.v3AcceptedParents = progress.parentHashes
              .map((h) => store.getSnapshot<ProgressiveParentState>(h))
              .filter((p): p is ProgressiveParentState => Boolean(p));
            cellCache.v3RejectedCandidateIds = new Set(progress.rejectedIds);
            if (
              (progress.baselineHash && !cellCache.v3BaselineState) ||
              (!progress.baselineHash && !cellCache.v3FailedOemBaseline) ||
              cellCache.v3AcceptedParents.length !== progress.parentHashes.length
            )
              throw new Error('V3_CHECKPOINT_INCOMPLETE: no V2 fallback');
          }
        } else if (activeOptimizerMode === 'v4_compositional_reasoning') {
          const checkpoint = store.getLatestCheckpoint<{
            v4Progress?: {
              baselineHash: string | null;
              parentHashes: string[];
              rejectedIds: string[];
              triedKeys: string[];
              memorySummary?: {
                triedCanonicalHashes?: string[];
                testedSimplificationKeys?: string[];
                simplificationBudgetUsed?: number;
                exploredFamilyCounts?: Array<[V4SearchFamily, number]>;
              };
              terminationDiagnostics?: V4SynthesisBatchResult['terminationDiagnostics'] | null;
              failedOemBaseline?: CellRuntimeCacheEntry['v4FailedOemBaseline'];
            };
          }>(batchId, cell.modelHash);
          cellCache.v4SessionMemory = createEmptyV4SessionMemory();
          cellCache.v4TriedKeys = new Set();
          cellCache.v4EvalByCand = new Map();
          cellCache.v4ObjectivesByCand = new Map();
          if (checkpoint?.v4Progress) {
            const progress = checkpoint.v4Progress;
            cellCache.v4FailedOemBaseline = progress.failedOemBaseline ?? null;
            cellCache.v4BaselineState = progress.baselineHash
              ? store.getSnapshot<V4ParentState>(progress.baselineHash)
              : null;
            cellCache.v4AcceptedParents = progress.parentHashes
              .map((h) => store.getSnapshot<V4ParentState>(h))
              .filter((p): p is V4ParentState => Boolean(p));
            cellCache.v4RejectedCandidateIds = new Set(progress.rejectedIds);
            cellCache.v4TriedKeys = new Set(progress.triedKeys ?? []);
            cellCache.v4TerminationDiagnostics = progress.terminationDiagnostics ?? null;
            if (progress.memorySummary) {
              for (const h of progress.memorySummary.triedCanonicalHashes ?? []) {
                cellCache.v4SessionMemory.triedCanonicalHashes.add(h);
              }
              for (const k of progress.memorySummary.testedSimplificationKeys ?? []) {
                cellCache.v4SessionMemory.testedSimplificationKeys.add(k);
              }
              cellCache.v4SessionMemory.simplificationBudgetUsed =
                progress.memorySummary.simplificationBudgetUsed ?? 0;
              for (const [fam, cnt] of progress.memorySummary.exploredFamilyCounts ?? []) {
                cellCache.v4SessionMemory.exploredFamilyCounts.set(fam, cnt);
              }
            }
            const seedObj = (p: V4ParentState | null | undefined) => {
              if (!p) return;
              cellCache!.v4ObjectivesByCand!.set(p.candidateId, {
                unsupportedLenMm: p.supportReport?.metrics.exteriorUnsupportedLengthMm ?? 0,
                surfaceP95Mm: p.surfaceReport?.metrics.absoluteDeviationP95Mm ?? 0,
                overallPhysicalRisk: p.physicsAssessment.overallPhysicalRiskIndex,
                timeSec: p.timeSec,
                materialGrams: p.materialGrams,
                supportGrams: p.supportGrams,
                accepted: true,
              });
            };
            seedObj(cellCache.v4BaselineState);
            for (const ap of cellCache.v4AcceptedParents) seedObj(ap);
            if (
              (progress.baselineHash && !cellCache.v4BaselineState) ||
              (!progress.baselineHash && !cellCache.v4FailedOemBaseline) ||
              cellCache.v4AcceptedParents.length !== progress.parentHashes.length
            )
              throw new Error('V4_CHECKPOINT_INCOMPLETE: no V2 fallback');
          }
        }
        // Evict oldest non-in-flight cell cache entry if bounded limit reached (Phase 11.5 P1)
        if (cellRuntimeCache.size >= MAX_CELL_RUNTIME_CACHE_ENTRIES) {
          for (const oldCellId of cellRuntimeCache.keys()) {
            if (!inFlightCellIds.has(oldCellId)) {
              cellRuntimeCache.delete(oldCellId);
              break;
            }
          }
        }
        cellRuntimeCache.set(cell.cellId, cellCache);
      } else {
        // Refresh LRU order
        cellRuntimeCache.delete(cell.cellId);
        cellRuntimeCache.set(cell.cellId, cellCache);
        cacheStats.profileCacheHits++;
        cacheStats.ragCacheHits++;
        cacheStats.observedCacheHits++;
        modelState.geometrySnapshotHash = cellCache.geomHash;
      }

      const {
        geomHash,
        sceneHash,
        printCtx,
        printCtxHash,
        baselineConfigInput,
        baselineResolved,
        baselineConfigHash,
        retrieval,
        observedMap,
        localFineZByCand,
      } = cellCache;

      const committedCountNow = Math.max(observedMap.size, modelState.completedCount);
      if (committedCountNow >= modelState.totalBudget) {
        return markCellTerminal('completed', 'budget_reached', modelState.currentRound, committedCountNow);
      }

      // 4. Generate Next Candidate(s) for current round with clean, stall-free round progression
      setWorkerStage(slot, 'generating_candidate');
      const tGen = Date.now();
      const hasBaselineCommitted = [...observedMap.values()].some(
        (o) => o.archetype === 'baseline_replay' || o.strategy === 'immutable_baseline',
      );
      let round = phase === 'baseline' ? 0 : Math.max(hasBaselineCommitted ? 1 : 0, modelState.currentRound);
      const remaining = Math.max(1, modelState.totalBudget - committedCountNow);
      const budgetForThisStep = phase === 'baseline' ? 1 : remaining;

      const findNextUncommittedCandidate = (
        rIdx: number,
        isBaselinePhase: boolean,
      ): {
        planned: ReturnType<typeof core.adaptiveSearch.planNextCandidates>;
        chosen: ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number] | null;
      } => {
        // Phase 13 V4 Compositional Parameter Reasoning & Autonomous Search
        if (activeOptimizerMode === 'v4_compositional_reasoning' && !isBaselinePhase) {
          if (!cellCache.v4TriedKeys) cellCache.v4TriedKeys = new Set();
          if (!cellCache.v4SessionMemory) cellCache.v4SessionMemory = createEmptyV4SessionMemory();
          if (!cellCache.v4CandByStrategy) cellCache.v4CandByStrategy = new Map();
          if (!cellCache.v4EvalByCand) cellCache.v4EvalByCand = new Map();
          if (!cellCache.v4ObjectivesByCand) cellCache.v4ObjectivesByCand = new Map();
          if (!cellCache.v3ProgressiveHypByStrategy) cellCache.v3ProgressiveHypByStrategy = new Map();

          if (cellCache.v4BaselineState) {
            const acceptedParents = cellCache.v4AcceptedParents ?? [];
            if (acceptedParents.length > 0) {
              const synth = core.compositionalReasoningV4.synthesizeNextCandidates({
                context: printCtx,
                baselineConfigInput,
                baselineState: cellCache.v4BaselineState,
                acceptedParents,
                alreadyTriedKeys: cellCache.v4TriedKeys,
                enableExperienceRag: config.enableExperienceRag !== false,
                retrieval: config.enableExperienceRag === false ? null : retrieval,
                compatibleVirtualRecords:
                  config.enableExperienceRag === false ? [] : hostCtx.virtualExperiences.records,
                sessionMemory: cellCache.v4SessionMemory,
                maxCandidates: 18,
                totalBudget: modelState.totalBudget,
                currentRoundIndex: rIdx,
              });
              cellCache.v4TerminationDiagnostics = synth.terminationDiagnostics ?? null;
              for (const v4Cand of synth.candidates) {
                cellCache.v4TriedKeys.add(v4Cand.candidateKey);
                if (v4Cand.canonicalResolvedHash) {
                  cellCache.v4TriedKeys.add(`canon:${v4Cand.canonicalResolvedHash}`);
                  cellCache.v4SessionMemory.triedCanonicalHashes.add(v4Cand.canonicalResolvedHash);
                }
                const patches = v4Cand.cumulativeOverridesFromBaseline.map((ov, idx) => ({
                  id: `v4p_${v4Cand.candidateKey.slice(0, 8)}_${idx}`,
                  parameter: ov.parameter,
                  target: ov.target,
                  scope: 'experiment' as const,
                  operation: 'set' as const,
                  previousValue: ((baselineResolved.resolved[ov.target] as Record<string, unknown> | undefined)?.[
                    ov.parameter
                  ] ?? null) as string | number | boolean | null,
                  proposedValue: ov.value,
                  source: 'virtual_experiment' as const,
                  confidence: Math.max(0.5, Math.min(0.99, v4Cand.priorityScore)),
                  reason: v4Cand.trace.valueSelectionRationale,
                  evidenceIds: v4Cand.trace.ragDecisionImpact.referenceIds,
                  createdAt: new Date().toISOString(),
                  version: '4.0.0',
                }));
                const sceneRanges = v4Cand.layerRanges.map((lr) => ({
                  minZMm: lr.minZMm,
                  maxZMm: lr.maxZMm,
                  overrides: lr.overrides,
                }));
                const candSceneHash = computeSceneHash({
                  modelHash: cell.modelHash,
                  transforms: {},
                  layerRanges: sceneRanges,
                  extruders: {},
                });
                const reproFactors = extractReproducibilityFactorsFromSnapshot({
                  modelHash: cell.modelHash,
                  sceneHash: candSceneHash,
                  context: printCtx,
                  resolvedConfiguration: v4Cand.resolvedSnapshot,
                  engineVersion: manifest.pinnedVersions.engineVersion,
                  analyzerVersion: manifest.pinnedVersions.analyzerVersion,
                  optimizerVersion: manifest.pinnedVersions.optimizerVersion,
                  knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
                  retrievalVersion: manifest.pinnedVersions.retrievalVersion,
                  aiModelVersion: null,
                  randomSeed: searchCfg.randomSeed,
                });
                const preKey = computeReproducibilityKey({
                  ...reproFactors,
                  vpqeIdentity: vpqeCacheIdentity(activeVpqeMode),
                });
                if (
                  !store.hasCommittedReproducibilityKey(preKey) &&
                  !store.hasCommittedStrategyForModel(cell.modelHash, v4Cand.strategy, batchId)
                ) {
                  cellCache.v4CandByStrategy.set(v4Cand.strategy, v4Cand);
                  cellCache.v4SessionMemory.exploredFamilyCounts.set(
                    v4Cand.searchFamily,
                    (cellCache.v4SessionMemory.exploredFamilyCounts.get(v4Cand.searchFamily) ?? 0) + 1,
                  );
                  if (v4Cand.searchFamily === 'minimal_simplification') {
                    cellCache.v4SessionMemory.simplificationBudgetUsed++;
                    if (v4Cand.canonicalResolvedHash) {
                      cellCache.v4SessionMemory.testedSimplificationKeys.add(v4Cand.canonicalResolvedHash);
                    }
                  }
                  const v4Archetype =
                    v4Cand.searchFamily === 'cost_efficiency' ||
                    v4Cand.searchFamily === 'minimal_simplification'
                      ? ('efficiency' as const)
                      : v4Cand.targetedProblem === 'overhang_and_anchoring' ||
                          v4Cand.targetedProblem === 'bridge_droop' ||
                          v4Cand.targetedProblem === 'stringing_and_ooze'
                        ? ('reliability' as const)
                        : ('quality' as const);
                  const v4Spec: ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number] = {
                    candidateId: `v4_r${rIdx}_${v4Cand.candidateKey.slice(0, 10)}_${randomBytes(3).toString('hex')}`,
                    archetype: v4Archetype,
                    strategy: v4Cand.strategy,
                    roundIndex: rIdx,
                    parentCandidateId: v4Cand.parentCandidateId,
                    rationale: `${v4Cand.trace.combinationRationale} | ${v4Cand.budgetReason}`,
                    resolvedSnapshot: v4Cand.resolvedSnapshot,
                    sceneSnapshot: {
                      transforms: {},
                      layerRanges: sceneRanges,
                      extruders: {},
                    },
                    proposal: {
                      candidateId: `prop_${v4Cand.strategy}`,
                      strategy: v4Cand.strategy,
                      patches,
                      expectedImpact: v4Cand.trace.expectedDirectEffects.join('; ') || v4Cand.budgetReason,
                      riskSummary: v4Cand.trace.expectedSideEffects.join('; '),
                      confidence: Math.max(0.5, Math.min(0.99, v4Cand.priorityScore)),
                      knowledgeIds: v4Cand.trace.ragDecisionImpact.referenceIds,
                      evidenceIds: v4Cand.trace.ragDecisionImpact.referenceIds,
                      requiresPhysicalVerification: true,
                    } as unknown as ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number]['proposal'],
                    knowledgeIds: v4Cand.trace.ragDecisionImpact.referenceIds,
                    evidenceIds: v4Cand.trace.ragDecisionImpact.referenceIds,
                  };
                  return { planned: [v4Spec], chosen: v4Spec };
                }
              }
            }
          } else if (cellCache.v4FailedOemBaseline) {
            const recHyps = core.qualityGuidedOptimizer.generateBaselineRecoveryHypotheses({
              failedBaselineExperimentId: cellCache.v4FailedOemBaseline.experimentId,
              failedBaselineCandidateId: cellCache.v4FailedOemBaseline.candidateId,
              failedBaselineConfigHash: cellCache.v4FailedOemBaseline.resolvedConfigHash,
              failureReason: cellCache.v4FailedOemBaseline.failureReason,
              maxCandidates: Math.min(2, remaining),
            });
            for (const hyp of recHyps) {
              const strategyName = `v4_rec_${hyp.hypothesisId}`;
              const patches = Object.entries(hyp.cumulativeOverridesFromBaseline).map(
                ([parameter, proposedValue], idx) => ({
                  id: `v4rec_${hyp.hypothesisId}_${idx}`,
                  parameter,
                  target: 'process' as const,
                  scope: 'experiment' as const,
                  operation: 'set' as const,
                  previousValue: (baselineResolved.resolved.process?.[parameter] ?? null) as
                    | string
                    | number
                    | boolean
                    | null,
                  proposedValue,
                  source: 'virtual_experiment' as const,
                  confidence: 0.85,
                  reason: hyp.reason,
                  evidenceIds: hyp.evidenceProvenance,
                  createdAt: new Date().toISOString(),
                  version: '4.0.0',
                }),
              );
              const resolvedHyp = resolveConfiguration({
                ...baselineConfigInput,
                experimentalCandidatePatches: patches,
              });
              const candSceneHash = computeSceneHash({
                modelHash: cell.modelHash,
                transforms: {},
                layerRanges: [],
                extruders: {},
              });
              const reproFactors = extractReproducibilityFactorsFromSnapshot({
                modelHash: cell.modelHash,
                sceneHash: candSceneHash,
                context: printCtx,
                resolvedConfiguration: resolvedHyp,
                engineVersion: manifest.pinnedVersions.engineVersion,
                analyzerVersion: manifest.pinnedVersions.analyzerVersion,
                optimizerVersion: manifest.pinnedVersions.optimizerVersion,
                knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
                retrievalVersion: manifest.pinnedVersions.retrievalVersion,
                aiModelVersion: null,
                randomSeed: searchCfg.randomSeed,
              });
              const preKey = computeReproducibilityKey({
                ...reproFactors,
                vpqeIdentity: vpqeCacheIdentity(activeVpqeMode),
              });
              if (
                !store.hasCommittedReproducibilityKey(preKey) &&
                !store.hasCommittedStrategyForModel(cell.modelHash, strategyName, batchId)
              ) {
                cellCache.v3ProgressiveHypByStrategy.set(strategyName, hyp);
                const recSpec: ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number] = {
                  candidateId: `v4_r${rIdx}_${sha256String(strategyName).slice(0, 10)}_${randomBytes(3).toString('hex')}`,
                  archetype: 'reliability',
                  strategy: strategyName,
                  roundIndex: rIdx,
                  parentCandidateId: hyp.parentCandidateId,
                  rationale: hyp.reason,
                  resolvedSnapshot: resolvedHyp,
                  sceneSnapshot: { transforms: {}, layerRanges: [], extruders: {} },
                  proposal: {
                    candidateId: `prop_${strategyName}`,
                    strategy: strategyName,
                    patches,
                    expectedImpact: hyp.expectedEffect,
                    riskSummary: hyp.possibleNegativeEffects.join('; '),
                    confidence: 0.85,
                    knowledgeIds: [],
                    evidenceIds: hyp.evidenceProvenance,
                    requiresPhysicalVerification: true,
                  } as unknown as ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number]['proposal'],
                  knowledgeIds: [],
                  evidenceIds: hyp.evidenceProvenance,
                };
                return { planned: [recSpec], chosen: recSpec };
              }
            }
          }
          if (!cellCache.v4BaselineState && !cellCache.v4FailedOemBaseline) {
            throw new Error(
              'V4_STATE_UNAVAILABLE: verified V4 baseline or recorded OEM baseline failure is required; no V2 fallback',
            );
          }
          return { planned: [], chosen: null };
        }

        // Phase 12.1 / 12.2 Progressive Parent-Aware V3 Quality-Guided Optimizer:
        // - If OEM baseline failed slicing, run bounded deterministic V3 baseline recovery (max 2 candidates).
        // - If baseline VPQE was incomplete (no accepted parents), do NOT generate invalid comparisons.
        // - Otherwise accumulate fixes on accepted parents (Defect Resolution -> Quality Preservation -> Cost Recovery).
        if (activeOptimizerMode === 'v3_quality_guided' && !isBaselinePhase) {
          let progHyps: ProgressiveHypothesis[] = [];
          if (cellCache.v3BaselineState) {
            const acceptedParents = cellCache.v3AcceptedParents ?? [];
            if (acceptedParents.length > 0) {
              progHyps = core.qualityGuidedOptimizer.generateProgressiveHypotheses({
                baseline: cellCache.v3BaselineState,
                acceptedParents,
                maxHypotheses: 12,
              });
            }
          } else if (cellCache.v3FailedOemBaseline) {
            progHyps = core.qualityGuidedOptimizer.generateBaselineRecoveryHypotheses({
              failedBaselineExperimentId: cellCache.v3FailedOemBaseline.experimentId,
              failedBaselineCandidateId: cellCache.v3FailedOemBaseline.candidateId,
              failedBaselineConfigHash: cellCache.v3FailedOemBaseline.resolvedConfigHash,
              failureReason: cellCache.v3FailedOemBaseline.failureReason,
              maxCandidates: Math.min(2, remaining),
            });
          }
          if (!cellCache.v3ProgressiveHypByStrategy) cellCache.v3ProgressiveHypByStrategy = new Map();
          if (!cellCache.v3HypothesisByStrategy) cellCache.v3HypothesisByStrategy = new Map();

          for (const hyp of progHyps) {
            const strategyName = `v3_${hyp.hypothesisId}`;
            const patches = Object.entries(hyp.cumulativeOverridesFromBaseline).map(
              ([parameter, proposedValue], idx) => ({
                id: `v3p_${hyp.hypothesisId}_${idx}`,
                parameter,
                target: 'process' as const,
                scope: 'experiment' as const,
                operation: 'set' as const,
                previousValue: (baselineResolved.resolved.process?.[parameter] ?? null) as
                  | string
                  | number
                  | boolean
                  | null,
                proposedValue,
                source: 'virtual_experiment' as const,
                confidence: 0.85,
                reason: hyp.reason,
                evidenceIds: hyp.evidenceProvenance,
                createdAt: new Date().toISOString(),
                version: '3.1.0',
              }),
            );
            const resolvedHyp = resolveConfiguration({
              ...baselineConfigInput,
              experimentalCandidatePatches: patches,
            });
            const candSceneHash = computeSceneHash({
              modelHash: cell.modelHash,
              transforms: {},
              layerRanges: [],
              extruders: {},
            });
            const reproFactors = extractReproducibilityFactorsFromSnapshot({
              modelHash: cell.modelHash,
              sceneHash: candSceneHash,
              context: printCtx,
              resolvedConfiguration: resolvedHyp,
              engineVersion: manifest.pinnedVersions.engineVersion,
              analyzerVersion: manifest.pinnedVersions.analyzerVersion,
              optimizerVersion: manifest.pinnedVersions.optimizerVersion,
              knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
              retrievalVersion: manifest.pinnedVersions.retrievalVersion,
              aiModelVersion: null,
              randomSeed: searchCfg.randomSeed,
            });
            const preKey = computeReproducibilityKey({
              ...reproFactors,
              vpqeIdentity: vpqeCacheIdentity(activeVpqeMode),
            });
            if (
              !store.hasCommittedReproducibilityKey(preKey) &&
              !store.hasCommittedStrategyForModel(cell.modelHash, strategyName, batchId)
            ) {
              cellCache.v3ProgressiveHypByStrategy.set(strategyName, hyp);
              cellCache.v3HypothesisByStrategy.set(strategyName, hyp);
              const v3Archetype =
                hyp.optimizationPhase === 'cost_recovery'
                  ? ('efficiency' as const)
                  : hyp.targetedDefect === 'critical_unsupported_overhang' ||
                      hyp.targetedDefect === 'unanchored_bridge'
                    ? ('reliability' as const)
                    : ('quality' as const);
              const v3Spec: ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number] = {
                candidateId: `v3_r${rIdx}_${sha256String(strategyName).slice(0, 10)}_${randomBytes(3).toString('hex')}`,
                archetype: v3Archetype,
                strategy: strategyName,
                roundIndex: rIdx,
                parentCandidateId: hyp.parentCandidateId,
                rationale: hyp.reason,
                resolvedSnapshot: resolvedHyp,
                sceneSnapshot: { transforms: {}, layerRanges: [], extruders: {} },
                proposal: {
                  candidateId: `prop_${strategyName}`,
                  strategy: strategyName,
                  patches,
                  expectedImpact: hyp.expectedEffect,
                  riskSummary: hyp.possibleNegativeEffects.join('; '),
                  confidence: 0.85,
                  knowledgeIds: [],
                  evidenceIds: hyp.evidenceProvenance,
                  requiresPhysicalVerification: true,
                } as unknown as ReturnType<typeof core.adaptiveSearch.planNextCandidates>[number]['proposal'],
                knowledgeIds: [],
                evidenceIds: hyp.evidenceProvenance,
              };
              return { planned: [v3Spec], chosen: v3Spec };
            }
          }
        }

        if (activeOptimizerMode === 'v3_quality_guided' && !isBaselinePhase) {
          if (!cellCache.v3BaselineState && !cellCache.v3FailedOemBaseline)
            throw new Error(
              'V3_STATE_UNAVAILABLE: verified progressive baseline or recorded OEM baseline failure is required; no V2 fallback',
            );
          return { planned: [], chosen: null };
        }
        const list = core.adaptiveSearch.planNextCandidates({
          modelHash: cell.modelHash,
          sceneHash,
          context: printCtx,
          baselineConfigInput,
          retrieval,
          observed: [...observedMap.values()],
          roundIndex: rIdx,
          remainingBudget: budgetForThisStep,
          options: {
            enableAdvisorCandidates: isBaselinePhase ? false : searchCfg.enableAdvisorCandidates,
            enableCommunityHypothesisCandidates: isBaselinePhase
              ? false
              : searchCfg.enableCommunityHypothesisCandidates,
            enableAdaptiveParetoMutation: isBaselinePhase ? false : searchCfg.enableAdaptiveParetoMutation,
            enableLocalFineZCandidates: isBaselinePhase ? false : searchCfg.enableLocalFineZCandidates,
            maxCommunityHypothesesPerModel: searchCfg.maxCommunityHypothesesPerModel,
            randomSeed: searchCfg.randomSeed,
          },
        });
        for (const spec of list) {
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
          const preKey = computeReproducibilityKey({
            ...reproFactors,
            vpqeIdentity: vpqeCacheIdentity(activeVpqeMode),
          });
          if (
            !store.hasCommittedReproducibilityKey(preKey) &&
            !store.hasCommittedStrategyForModel(cell.modelHash, spec.strategy, batchId)
          ) {
            return { planned: list, chosen: spec };
          }
        }
        return { planned: list, chosen: null };
      };

      let { planned, chosen: chosenSpec } = findNextUncommittedCandidate(round, phase === 'baseline');
      while (!chosenSpec && phase !== 'baseline' && round < maxRoundsPerModel) {
        round++;
        const nextTry = findNextUncommittedCandidate(round, false);
        planned = nextTry.planned;
        chosenSpec = nextTry.chosen;
      }
      recordStage('candidate_generation', Date.now() - tGen);

      if (!chosenSpec) {
        if (phase === 'baseline') {
          if (modelState.totalBudget <= 1 && hasBaselineCommitted) {
            return markCellTerminal('completed', 'budget_reached', 1, committedCountNow);
          }
          modelState.currentRound = Math.max(1, modelState.currentRound);
          modelState.status = 'paused';
          modelState.updatedAt = new Date().toISOString();
          store.upsertModelState(batchId, modelState);
          return 'requeue_refine';
        }
        const effectiveCountInCell = [...observedMap.values()].filter(
          (o) => o.lifecycleStatus === 'effective',
        ).length;
        const termReason: CellTerminalReason =
          committedCountNow >= modelState.totalBudget
            ? 'budget_reached'
            : hasBaselineCommitted && effectiveCountInCell === 0
              ? 'baseline_failed_no_effective_seed'
              : activeOptimizerMode === 'v3_quality_guided' ||
                  activeOptimizerMode === 'v4_compositional_reasoning'
                ? 'search_space_exhausted'
                : round >= maxRoundsPerModel
                  ? 'max_rounds_reached'
                  : 'search_space_exhausted';
        return markCellTerminal('completed', termReason, round, committedCountNow);
      }

      chosenSpec = {
        ...chosenSpec,
        candidateId: `cand_${sha256String(`${batchId}:${chosenSpec.candidateId}`).slice(0, 32)}`,
      };

      // Check cooperative signal & atomic 1-attempt budget reservation BEFORE invoking Orca!
      const sigBefore = checkSignal();
      if (sigBefore === 'cancel' || sigBefore === 'stop_force') return 'cancelled';
      if (sigBefore === 'pause' || sigBefore === 'stop_graceful') return 'paused';
      if (!reserveOneAttempt()) {
        stopScheduling = true;
        return 'paused';
      }

      // Sync live-switchable performance mode without resetting plan or losing committed work!
      const livePerfMode = opts.performanceModeChecker?.();
      if (livePerfMode && livePerfMode !== cpuCoordinator.getPerformanceMode()) {
        cpuCoordinator.setPerformanceMode(livePerfMode);
      }

      // Compute workload-aware heterogeneous CPU lease (switches throughput -> balanced -> tail latency!)
      const complexityTier = getCellComplexityTier(cell);
      const procCand = chosenSpec.resolvedSnapshot.resolved.process ?? {};
      const candidateHasSupport =
        procCand.enable_support === true ||
        procCand.enable_support === 1 ||
        String(procCand.enable_support ?? '').toLowerCase() === 'true' ||
        String(procCand.enable_support ?? '') === '1';
      const queuedRunnableNow = workQueue.filter(
        (u) => !cellDoneSet.has(u.cell.cellId) && !inFlightCellIds.has(u.cell.cellId),
      ).length;
      const runnableIncludingSelf = Math.max(1, queuedRunnableNow + 1);
      const ppStatsNow = postProcessPool.getStats();
      const memNowSnap = captureScopedMemorySnapshot();

      const allocDecision = cpuCoordinator.acquireOrcaJobLease({
        workerSlotIndex: slot.slotIndex,
        jobId: `${cell.cellId}:${chosenSpec.candidateId}`,
        complexityTier,
        candidateHasSupport,
        historicalSliceMs: observedSliceMsByModel.get(cell.modelHash) ?? null,
        runnableJobsRemaining: runnableIncludingSelf,
        queuedJobsCount: queuedRunnableNow,
        activeOrcaJobs: getActiveOrcaProcessCount(),
        pendingPostProcessJobs: ppStatsNow.pendingJobs,
        ramPressurePct: memNowSnap.effectiveRamPressurePct,
        diskPressureStatus: 'OK',
      });
      const cpuLease = allocDecision.lease;
      const tierThreads = allocDecision.allocatedCpus;
      if (adapter instanceof DirectOrcaCliAdapter) {
        adapter.updateRuntimeOverrides({
          threadsPerJob: tierThreads,
          workerSlot: slot.slotIndex,
          cpuAffinityList: allocDecision.cpuList,
        });
      }

      const candEndToEndStart = Date.now();
      const releaseDiskReserve = diskReservations.reserve(
        `${cell.cellId}:${chosenSpec.candidateId}`,
        DynamicDiskReservationTracker.estimateJobTempReserveMb(cell.stlBytes),
      );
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
        const { record, vpqeReports } = await core.headlessSlicing.sliceImmutableSnapshot({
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
          disableRecordCache: true,
          postProcessPool: postProcessPool.isAvailable() ? postProcessPool : null,
          vpqeOptions:
            activeVpqeMode !== 'off' && !invalidVpqeGeometryByModel.has(cell.modelHash)
              ? { mode: activeVpqeMode }
              : null,
          onOrcaComplete: () => {
            // Release Orca CPU lease immediately upon Orca exit BEFORE off-thread G-code analysis!
            cpuLease.release();
          },
        });
        // Yield to event loop after heavy synchronous G-code parsing/measurement so heartbeats & signals stay responsive!
        await new Promise((r) => setImmediate(r));
        const sliceAndAnalyzeMs = Date.now() - tSlice;
        recordStage('orca_slice_and_analyze', sliceAndAnalyzeMs);
        if (record.measurementReport?.parseDurationMs !== undefined) {
          recordStage('gcode_measurement', record.measurementReport.parseDurationMs);
        }

        // Force Stop guard: an interrupted Orca job MUST be classified as cancelled (NOT slice_failure!)
        // and rolled back cleanly without polluting experiment_records or failure_records!
        if (stoppedForcefullyBySignal || record.sliceFailureReason?.includes('FORCE_STOPPED')) {
          releaseOneAttempt();
          cancelledThisRun++;
          cellRuntimeCache.delete(cell.cellId);
          modelState.status = 'paused';
          modelState.updatedAt = new Date().toISOString();
          store.upsertModelState(batchId, modelState);
          emitTelemetry(true);
          opts.onLog?.(
            'warn',
            'slice',
            `[${slot.workerId}][${cell.contextId}] ${cell.filename} interrupted by Force Stop (classified as cancelled, NOT slice_failure).`,
          );
          return 'cancelled';
        }

        // 6. Classify, Validate & Persist Atomically (including resolvedConfigHash & Phase 12.1/12.2 Progressive V3 Evaluation!)
        let v3Eval:
          | NonCompensatoryEvaluationResult
          | ProgressiveCandidateEvaluation
          | Record<string, unknown>
          | null = null;
        let v4EvalRecord: V4CandidateEvaluation | null = null;
        let v4EvalMeta: Record<string, unknown> | null = null;
        const isBaselineCand = chosenSpec.archetype === 'baseline_replay' || chosenSpec.roundIndex === 0;
        const matchedRecoveryHyp =
          !isBaselineCand &&
          cellCache.v3ProgressiveHypByStrategy?.get(chosenSpec.strategy)?.optimizationPhase ===
            'baseline_recovery'
            ? cellCache.v3ProgressiveHypByStrategy.get(chosenSpec.strategy)!
            : null;
        if (activeOptimizerMode === 'v4_compositional_reasoning' && isBaselineCand && !record.measurementReport) {
          cellCache.v4FailedOemBaseline = {
            experimentId: record.experimentId,
            candidateId: chosenSpec.candidateId,
            resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
            failureReason: record.sliceFailureReason || 'OEM_BASELINE_SLICE_FAILURE',
          };
          pushV3Decision({
            cellId: cell.cellId,
            filename: cell.filename,
            contextId: cell.contextId,
            candidateId: chosenSpec.candidateId,
            experimentId: record.experimentId,
            parentCandidateId: null,
            parentExperimentId: null,
            baselineExperimentId: record.experimentId,
            optimizationPhase: 'baseline',
            strategy: chosenSpec.strategy,
            roundIndex: chosenSpec.roundIndex,
            targetedDefect: null,
            remainingDefects: [],
            correctedDefects: [],
            parameterDeltaFromParent: {},
            hypothesisReason: `OEM baseline failed slicing (${cellCache.v4FailedOemBaseline.failureReason}); scheduling bounded V4 recovery`,
            accepted: false,
            canBecomeParent: false,
            outcome: 'baseline_slice_failure',
            rejectionReasons: ['OEM_BASELINE_SLICE_FAILURE'],
            incompleteReasons: ['NO_BASELINE_GCODE'],
            deltas: null,
            timestamp: new Date().toISOString(),
          });
        }
        if (activeOptimizerMode === 'v4_compositional_reasoning' && record.measurementReport) {
          const measTimeSec =
            record.evaluationReport?.cost.estimatedPrintTimeSec ??
            record.measurementReport.motion.totalCommandedTimeEstSec;
          const measMatGrams = record.measurementReport.material.totalMaterialGrams;
          const measSupportGrams = record.measurementReport.support.supportTotalMassGrams;
          const surfRep = vpqeReports?.surfaceReport ?? null;
          const supRep = vpqeReports?.supportReport ?? null;
          if (!surfRep || !supRep) {
            throw new Error('V4_VPQE_UNAVAILABLE: surface and support evidence are required; no V2 fallback');
          }
          const vpqeSkippedFromRecord =
            (record.effectiveConfig?.vpqeSummary as { skippedReason?: string | null } | undefined)
              ?.skippedReason ??
            invalidVpqeGeometryByModel.get(cell.modelHash) ??
            null;
          if (
            vpqeSkippedFromRecord &&
            /VPQE_INVALID|VPQE_DEGENERATE|VPQE_TRIANGLE_LIMIT|VPQE_STL_BYTE_LIMIT|UNVERIFIED_TRANSFORM/i.test(
              vpqeSkippedFromRecord,
            )
          ) {
            invalidVpqeGeometryByModel.set(cell.modelHash, vpqeSkippedFromRecord);
          }
          if (
            surfRep?.issues.includes('VPQE_INVALID_OR_EXCESSIVELY_DEGENERATE_MESH') ||
            surfRep?.issues.includes('INVERTED_MESH_WINDING')
          ) {
            invalidVpqeGeometryByModel.set(cell.modelHash, surfRep.issues.join(','));
          }
          const incompleteReasons: string[] = [
            ...(vpqeSkippedFromRecord ? [vpqeSkippedFromRecord] : []),
            ...(surfRep && surfRep.status !== 'complete_for_scope' ? surfRep.issues : []),
            ...(supRep && supRep.status !== 'complete_for_scope' ? supRep.issues : []),
          ];
          const physicsAssessment = core.processPhysicsModel.assess({
            context: printCtx,
            resolvedConfig: chosenSpec.resolvedSnapshot.resolved,
            surfaceReport: surfRep,
            supportReport: supRep,
            measurement: record.measurementReport,
          });
          const diagnosedHere = core.compositionalReasoningV4.diagnoseProblemsWithMechanisms({
            context: printCtx,
            surfaceReport: surfRep,
            supportReport: supRep,
            measurementReport: record.measurementReport,
            physicsAssessment,
            timeSec: measTimeSec,
            materialGrams: measMatGrams,
          });

          if (isBaselineCand || (matchedRecoveryHyp && !cellCache.v4BaselineState)) {
            setWorkerStage(slot, 'diagnosing_defects');
            cellCache.baselineSurfaceReport = surfRep;
            cellCache.baselineSupportReport = supRep;
            cellCache.baselineTimeSec = measTimeSec;
            cellCache.baselineMaterialGrams = measMatGrams;
            cellCache.v4Diagnoses = diagnosedHere;
            cellCache.v4SessionMemory = cellCache.v4SessionMemory ?? createEmptyV4SessionMemory();
            cellCache.v4TriedKeys = cellCache.v4TriedKeys ?? new Set();
            const isRecoveredRef = Boolean(matchedRecoveryHyp);
            const baselineState: V4ParentState = {
              experimentId: record.experimentId,
              candidateId: chosenSpec.candidateId,
              strategy: chosenSpec.strategy,
              roundIndex: chosenSpec.roundIndex,
              resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
              resolvedConfig: chosenSpec.resolvedSnapshot.resolved,
              cumulativeOverridesFromBaseline: isRecoveredRef
                ? Object.entries(matchedRecoveryHyp!.cumulativeOverridesFromBaseline).map(
                    ([parameter, value]) => ({ target: 'process' as const, parameter, value }),
                  )
                : [],
              layerRanges: [],
              surfaceReport: surfRep,
              supportReport: supRep,
              measurementReport: record.measurementReport,
              timeAttribution: record.timeAttribution ?? null,
              physicsAssessment,
              timeSec: measTimeSec,
              materialGrams: measMatGrams,
              supportGrams: measSupportGrams,
              diagnosedProblems: diagnosedHere,
              correctedProblems: [],
              searchFamily: isRecoveredRef ? 'baseline_recovery' : 'baseline',
              isRecoveredReference: isRecoveredRef,
              originalFailedBaselineExperimentId: isRecoveredRef
                ? (cellCache.v4FailedOemBaseline?.experimentId ?? null)
                : null,
            };
            const baselineComplete =
              incompleteReasons.length === 0 &&
              (!surfRep || surfRep.status === 'complete_for_scope') &&
              (!supRep || supRep.status === 'complete_for_scope');
            cellCache.v4BaselineState = baselineState;
            cellCache.v4AcceptedParents = baselineComplete ? [baselineState] : [];
            const baseCanonHash = canonicalResolvedBundleHash(
              chosenSpec.resolvedSnapshot.resolved,
              [],
              (k) => core.compositionalReasoningV4.graph.getNode(k),
            );
            cellCache.v4SessionMemory.triedCanonicalHashes.add(baseCanonHash);
            cellCache.v4TriedKeys.add(`canon:${baseCanonHash}`);
            if (!cellCache.v4ObjectivesByCand) cellCache.v4ObjectivesByCand = new Map();
            cellCache.v4ObjectivesByCand.set(chosenSpec.candidateId, {
              unsupportedLenMm: supRep?.metrics.exteriorUnsupportedLengthMm ?? 0,
              surfaceP95Mm: surfRep?.metrics.absoluteDeviationP95Mm ?? 0,
              overallPhysicalRisk: physicsAssessment.overallPhysicalRiskIndex,
              timeSec: measTimeSec,
              materialGrams: measMatGrams,
              supportGrams: measSupportGrams,
              accepted: baselineComplete,
            });
            v3Insights.totalDiagnosedCells++;
            v3Insights.totalDefectsFound += diagnosedHere.length;
            if (!baselineComplete) v3Insights.incompleteEvidenceCount++;
            if (isRecoveredRef) v3Insights.acceptedCandidates += baselineComplete ? 1 : 0;
            v4EvalMeta = {
              baselinePhysics: physicsAssessment,
              v4Diagnoses: diagnosedHere,
              ...(isRecoveredRef
                ? {
                    recoveredReferenceProvenance: {
                      isRecoveredReference: true,
                      originalFailedBaselineExperimentId: cellCache.v4FailedOemBaseline?.experimentId ?? null,
                      recoveryFailureClassification: cellCache.v4FailedOemBaseline?.failureReason ?? null,
                      recoveryStrategy: chosenSpec.strategy,
                      completeVpqe: baselineComplete,
                    },
                  }
                : {}),
            };
            pushV3Decision({
              cellId: cell.cellId,
              filename: cell.filename,
              contextId: cell.contextId,
              candidateId: chosenSpec.candidateId,
              experimentId: record.experimentId,
              parentCandidateId: isRecoveredRef ? matchedRecoveryHyp!.parentCandidateId : null,
              parentExperimentId: isRecoveredRef ? matchedRecoveryHyp!.parentExperimentId : null,
              baselineExperimentId: isRecoveredRef
                ? (cellCache.v4FailedOemBaseline?.experimentId ?? record.experimentId)
                : record.experimentId,
              optimizationPhase: isRecoveredRef ? 'baseline_recovery' : 'baseline',
              strategy: chosenSpec.strategy,
              roundIndex: chosenSpec.roundIndex,
              targetedDefect: diagnosedHere[0]?.problemId ?? null,
              remainingDefects: diagnosedHere.map((d) => d.problemId),
              correctedDefects: [],
              parameterDeltaFromParent: isRecoveredRef ? matchedRecoveryHyp!.parameterDeltaFromParent : {},
              hypothesisReason: !baselineComplete
                ? `V4 ${isRecoveredRef ? 'recovered reference' : 'baseline'} VPQE incomplete (${incompleteReasons.join(', ')})`
                : `V4 diagnosed ${diagnosedHere.length} problem(s): ${diagnosedHere.map((d) => d.problemId).join(', ') || 'none'}`,
              accepted: baselineComplete,
              canBecomeParent: baselineComplete,
              outcome: !baselineComplete
                ? 'incomplete_evidence'
                : isRecoveredRef
                  ? 'baseline_recovered'
                  : 'baseline_diagnosed',
              rejectionReasons: [],
              incompleteReasons,
              deltas: null,
              timestamp: new Date().toISOString(),
            });
          } else {
            const matchedV4Cand = cellCache.v4CandByStrategy?.get(chosenSpec.strategy) ?? null;
            const baselineState = cellCache.v4BaselineState ?? null;
            const parentState =
              matchedV4Cand && cellCache.v4AcceptedParents
                ? (cellCache.v4AcceptedParents.find(
                    (p) => p.candidateId === matchedV4Cand.parentCandidateId,
                  ) ?? baselineState)
                : baselineState;
            const safetyPassed = record.validationResult.tier12Passed && record.validationResult.tier3Passed;

            if (matchedV4Cand && baselineState && parentState) {
              const localZVerifEarly =
                (record.effectiveConfig?.localFineZVerification as LocalFineZVerificationResult | undefined) ??
                null;
              const rawV4Eval = core.compositionalReasoningV4.evaluateCandidate({
                candidate: matchedV4Cand,
                baseline: baselineState,
                parent: parentState,
                candidateSafetyPassed: safetyPassed,
                candidateSurface: surfRep,
                candidateSupport: supRep,
                candidateMeasurement: record.measurementReport,
                candidateTimeSec: measTimeSec,
                candidateMaterialGrams: measMatGrams,
                candidateSupportGrams: measSupportGrams,
                candidatePhysics: physicsAssessment,
                diagnosedProblems: diagnosedHere,
              });
              v4EvalRecord =
                localZVerifEarly?.requested && !localZVerifEarly.effective
                  ? {
                      ...rawV4Eval,
                      accepted: false,
                      canBecomeParent: false,
                      outcomeClass: 'no_measured_gain',
                      rejectionReasons: [...rawV4Eval.rejectionReasons, ...localZVerifEarly.failureReasons],
                      postSliceExplanation: `Local fine Z verification was ineffective (no_op): ${localZVerifEarly.failureReasons.join('; ')}`,
                    }
                  : rawV4Eval;
              const mem = cellCache.v4SessionMemory ?? createEmptyV4SessionMemory();
              if (!cellCache.v4EvalByCand) cellCache.v4EvalByCand = new Map();
              if (!cellCache.v4ObjectivesByCand) cellCache.v4ObjectivesByCand = new Map();
              cellCache.v4EvalByCand.set(chosenSpec.candidateId, v4EvalRecord);
              cellCache.v4ObjectivesByCand.set(chosenSpec.candidateId, {
                unsupportedLenMm: supRep?.metrics.exteriorUnsupportedLengthMm ?? 0,
                surfaceP95Mm: surfRep?.metrics.absoluteDeviationP95Mm ?? 0,
                overallPhysicalRisk: physicsAssessment.overallPhysicalRiskIndex,
                timeSec: measTimeSec,
                materialGrams: measMatGrams,
                supportGrams: measSupportGrams,
                accepted: v4EvalRecord.accepted,
              });
              for (const ov of matchedV4Cand.parameterOverrides) {
                mem.measuredParamEffects.push({
                  parameter: ov.parameter,
                  metricDelta: {
                    extUnsupLenMm: v4EvalRecord.geometricDeltas.unsupportedLengthDeltaMm ?? 0,
                    p95Mm: v4EvalRecord.geometricDeltas.surfaceP95DeltaMm ?? 0,
                    timeSec: measTimeSec - parentState.timeSec,
                    materialGrams: measMatGrams - parentState.materialGrams,
                    overallRisk: v4EvalRecord.physicalRiskDeltas.overallRiskDelta,
                  },
                });
                if (v4EvalRecord.accepted) {
                  mem.positiveParamCounts.set(ov.parameter, (mem.positiveParamCounts.get(ov.parameter) ?? 0) + 1);
                } else if (
                  v4EvalRecord.outcomeClass === 'geometric_regression' ||
                  v4EvalRecord.outcomeClass === 'physical_risk_regression'
                ) {
                  mem.negativeParamCounts.set(ov.parameter, (mem.negativeParamCounts.get(ov.parameter) ?? 0) + 1);
                }
              }
              if (matchedV4Cand.trace.interactionPairMeta) {
                mem.interactionObservations.push({
                  pairKey: matchedV4Cand.trace.interactionPairMeta.pairKey,
                  role: matchedV4Cand.trace.interactionPairMeta.role,
                  targetDelta: v4EvalRecord.physicalRiskDeltas.stringingOozeRiskDelta,
                });
              }
              cellCache.v4SessionMemory = mem;

              if (v4EvalRecord.canBecomeParent && cellCache.v4AcceptedParents) {
                const nextParent: V4ParentState = {
                  experimentId: record.experimentId,
                  candidateId: chosenSpec.candidateId,
                  strategy: chosenSpec.strategy,
                  roundIndex: chosenSpec.roundIndex,
                  resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
                  resolvedConfig: chosenSpec.resolvedSnapshot.resolved,
                  cumulativeOverridesFromBaseline: [...matchedV4Cand.cumulativeOverridesFromBaseline],
                  layerRanges: [...matchedV4Cand.layerRanges],
                  surfaceReport: surfRep,
                  supportReport: supRep,
                  measurementReport: record.measurementReport,
                  timeAttribution: record.timeAttribution ?? null,
                  physicsAssessment,
                  timeSec: measTimeSec,
                  materialGrams: measMatGrams,
                  supportGrams: measSupportGrams,
                  diagnosedProblems: diagnosedHere,
                  correctedProblems: v4EvalRecord.correctedProblems,
                  searchFamily: matchedV4Cand.searchFamily,
                  outcomeClass: v4EvalRecord.outcomeClass,
                };
                cellCache.v4AcceptedParents.push(nextParent);
                // Preserve diverse multi-objective parent frontier (baseline + up to 5 diverse accepted parents)
                if (cellCache.v4AcceptedParents.length > 6) {
                  const baseParent = cellCache.v4AcceptedParents[0];
                  const rest = cellCache.v4AcceptedParents.slice(1);
                  const bestQual = [...rest].sort(
                    (a, b) =>
                      (a.supportReport?.metrics.exteriorUnsupportedLengthMm ?? 9e9) +
                      (a.surfaceReport?.metrics.absoluteDeviationP95Mm ?? 1) * 200 -
                      ((b.supportReport?.metrics.exteriorUnsupportedLengthMm ?? 9e9) +
                        (b.surfaceReport?.metrics.absoluteDeviationP95Mm ?? 1) * 200),
                  )[0];
                  const bestFast = [...rest].sort((a, b) => a.timeSec - b.timeSec)[0];
                  const bestFree = rest.find((p) => p.searchFamily === 'support_free') ?? null;
                  const latest = rest[rest.length - 1];
                  const kept = [baseParent];
                  for (const candP of [bestQual, bestFast, bestFree, latest, ...rest.slice(-3)]) {
                    if (candP && kept.length < 6 && !kept.some((k) => k.candidateId === candP.candidateId)) {
                      kept.push(candP);
                    }
                  }
                  cellCache.v4AcceptedParents = kept;
                }
              }
              if (v4EvalRecord.accepted) {
                v3Insights.acceptedCandidates++;
                if (
                  v4EvalRecord.outcomeClass === 'strict_pareto' ||
                  v4EvalRecord.outcomeClass === 'minimal_intervention_equivalent'
                ) {
                  v3Insights.paretoImprovements++;
                }
              } else if (
                v4EvalRecord.outcomeClass === 'geometric_regression' ||
                v4EvalRecord.outcomeClass === 'physical_risk_regression'
              ) {
                v3Insights.rejectedLocalRegressions++;
                if (!cellCache.v4RejectedCandidateIds) cellCache.v4RejectedCandidateIds = new Set();
                cellCache.v4RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (v4EvalRecord.outcomeClass === 'no_measured_gain') {
                v3Insights.rejectedNoGain++;
                if (!cellCache.v4RejectedCandidateIds) cellCache.v4RejectedCandidateIds = new Set();
                cellCache.v4RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (v4EvalRecord.outcomeClass === 'incomplete_evidence') {
                v3Insights.incompleteEvidenceCount++;
              }

              v3Eval = {
                comparable: v4EvalRecord.comparableGeometry,
                outcome: v4EvalRecord.accepted
                  ? v4EvalRecord.outcomeClass === 'strict_pareto'
                    ? 'pareto_improvement'
                    : 'accepted_tradeoff'
                  : v4EvalRecord.outcomeClass === 'incomplete_evidence'
                    ? 'incomplete_evidence'
                    : v4EvalRecord.outcomeClass === 'no_measured_gain'
                      ? 'rejected_no_measured_gain'
                      : 'rejected_local_regression',
                parentCandidateId: matchedV4Cand.parentCandidateId,
                parentExperimentId: matchedV4Cand.parentExperimentId,
                baselineExperimentId: matchedV4Cand.baselineExperimentId,
                vsParent: { comparable: v4EvalRecord.comparableGeometry },
                vsBaseline: { comparable: v4EvalRecord.comparableGeometry },
              };
              v4EvalMeta = {
                v4Evaluation: v4EvalRecord,
                v4Trace: matchedV4Cand.trace,
                candidatePhysics: physicsAssessment,
              };
              pushV3Decision({
                cellId: cell.cellId,
                filename: cell.filename,
                contextId: cell.contextId,
                candidateId: chosenSpec.candidateId,
                experimentId: record.experimentId,
                parentCandidateId: matchedV4Cand.parentCandidateId,
                parentExperimentId: matchedV4Cand.parentExperimentId,
                baselineExperimentId: matchedV4Cand.baselineExperimentId,
                strategy: chosenSpec.strategy,
                roundIndex: chosenSpec.roundIndex,
                targetedDefect: matchedV4Cand.targetedProblem,
                remainingDefects: v4EvalRecord.remainingProblems,
                correctedDefects: v4EvalRecord.correctedProblems,
                parameterDeltaFromParent: Object.fromEntries(
                  matchedV4Cand.parameterOverrides.map((ov) => [ov.parameter, ov.value]),
                ),
                hypothesisReason: matchedV4Cand.trace.combinationRationale,
                accepted: v4EvalRecord.accepted,
                canBecomeParent: v4EvalRecord.canBecomeParent,
                outcome: v4EvalRecord.outcomeClass,
                rejectionReasons: v4EvalRecord.rejectionReasons,
                incompleteReasons,
                deltas: null,
                timestamp: new Date().toISOString(),
              });
            }
          }
        }
        if (activeOptimizerMode === 'v3_quality_guided' && isBaselineCand && !record.measurementReport) {
          // Preserve the original failed OEM baseline untouched and record it so Round 1+ can attempt bounded recovery.
          cellCache.v3FailedOemBaseline = {
            experimentId: record.experimentId,
            candidateId: chosenSpec.candidateId,
            resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
            failureReason: record.sliceFailureReason || 'OEM_BASELINE_SLICE_FAILURE',
          };
          pushV3Decision({
            cellId: cell.cellId,
            filename: cell.filename,
            contextId: cell.contextId,
            candidateId: chosenSpec.candidateId,
            experimentId: record.experimentId,
            parentCandidateId: null,
            parentExperimentId: null,
            baselineExperimentId: record.experimentId,
            optimizationPhase: 'baseline',
            strategy: chosenSpec.strategy,
            roundIndex: chosenSpec.roundIndex,
            targetedDefect: null,
            remainingDefects: [],
            correctedDefects: [],
            parameterDeltaFromParent: {},
            hypothesisReason: `OEM baseline failed slicing (${cellCache.v3FailedOemBaseline.failureReason}); scheduling bounded deterministic baseline recovery`,
            accepted: false,
            canBecomeParent: false,
            outcome: 'baseline_slice_failure',
            rejectionReasons: ['OEM_BASELINE_SLICE_FAILURE'],
            incompleteReasons: ['NO_BASELINE_GCODE'],
            deltas: null,
            timestamp: new Date().toISOString(),
          });
        }
        if (activeOptimizerMode === 'v3_quality_guided' && record.measurementReport) {
          const measTimeSec =
            record.evaluationReport?.cost.estimatedPrintTimeSec ??
            record.measurementReport.motion.totalCommandedTimeEstSec;
          const measMatGrams = record.measurementReport.material.totalMaterialGrams;
          const measSupportGrams = record.measurementReport.support.supportTotalMassGrams;
          const surfRep = vpqeReports?.surfaceReport ?? null;
          const supRep = vpqeReports?.supportReport ?? null;
          if (!surfRep || !supRep)
            throw new Error('V3_VPQE_UNAVAILABLE: surface and support evidence are required; no V2 fallback');
          const vpqeSkippedFromRecord =
            (record.effectiveConfig?.vpqeSummary as { skippedReason?: string | null } | undefined)
              ?.skippedReason ??
            invalidVpqeGeometryByModel.get(cell.modelHash) ??
            null;
          if (
            vpqeSkippedFromRecord &&
            /VPQE_INVALID|VPQE_DEGENERATE|VPQE_TRIANGLE_LIMIT|VPQE_STL_BYTE_LIMIT|UNVERIFIED_TRANSFORM/i.test(
              vpqeSkippedFromRecord,
            )
          ) {
            invalidVpqeGeometryByModel.set(cell.modelHash, vpqeSkippedFromRecord);
          }
          if (
            surfRep?.issues.includes('VPQE_INVALID_OR_EXCESSIVELY_DEGENERATE_MESH') ||
            surfRep?.issues.includes('INVERTED_MESH_WINDING')
          ) {
            invalidVpqeGeometryByModel.set(cell.modelHash, surfRep.issues.join(','));
          }
          const incompleteReasons: string[] = [
            ...(vpqeSkippedFromRecord ? [vpqeSkippedFromRecord] : []),
            ...(surfRep && surfRep.status !== 'complete_for_scope' ? surfRep.issues : []),
            ...(supRep && supRep.status !== 'complete_for_scope' ? supRep.issues : []),
          ];

          if (isBaselineCand || (matchedRecoveryHyp && !cellCache.v3BaselineState)) {
            setWorkerStage(slot, 'diagnosing_defects');
            cellCache.baselineSurfaceReport = surfRep;
            cellCache.baselineSupportReport = supRep;
            cellCache.baselineTimeSec = measTimeSec;
            cellCache.baselineMaterialGrams = measMatGrams;
            const diagnoses = core.qualityGuidedOptimizer.diagnoseMeasuredDefects({
              surfaceReport: surfRep,
              supportReport: supRep,
              measurementReport: record.measurementReport,
            });
            cellCache.v3Diagnoses = diagnoses;
            const isRecoveredRef = Boolean(matchedRecoveryHyp);
            const baselineState: ProgressiveParentState = {
              experimentId: record.experimentId,
              candidateId: chosenSpec.candidateId,
              strategy: chosenSpec.strategy,
              roundIndex: chosenSpec.roundIndex,
              resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
              resolvedConfig: chosenSpec.resolvedSnapshot.resolved,
              cumulativeProcessOverrides: isRecoveredRef
                ? { ...matchedRecoveryHyp!.cumulativeOverridesFromBaseline }
                : {},
              surfaceReport: surfRep,
              supportReport: supRep,
              measurementReport: record.measurementReport,
              timeAttribution: record.timeAttribution ?? null,
              timeSec: measTimeSec,
              materialGrams: measMatGrams,
              supportGrams: measSupportGrams,
              remainingDefects: diagnoses,
              correctedDefects: [],
              isRecoveredReference: isRecoveredRef,
              originalFailedBaselineExperimentId: isRecoveredRef
                ? (cellCache.v3FailedOemBaseline?.experimentId ?? null)
                : null,
              recoveryFailureClassification: isRecoveredRef
                ? (cellCache.v3FailedOemBaseline?.failureReason ?? null)
                : null,
            };
            const baselineComplete =
              incompleteReasons.length === 0 &&
              (!surfRep || surfRep.status === 'complete_for_scope') &&
              (!supRep || supRep.status === 'complete_for_scope');
            cellCache.v3BaselineState = baselineState;
            cellCache.v3AcceptedParents = baselineComplete ? [baselineState] : [];
            v3Insights.totalDiagnosedCells++;
            v3Insights.totalDefectsFound += diagnoses.length;
            if (!baselineComplete) v3Insights.incompleteEvidenceCount++;
            if (isRecoveredRef) {
              v3Insights.acceptedCandidates += baselineComplete ? 1 : 0;
              if (record.effectiveConfig) {
                (record.effectiveConfig as Record<string, unknown>).recoveredReferenceProvenance = {
                  isRecoveredReference: true,
                  originalFailedBaselineExperimentId: cellCache.v3FailedOemBaseline?.experimentId ?? null,
                  recoveryFailureClassification: cellCache.v3FailedOemBaseline?.failureReason ?? null,
                  recoveryStrategy: chosenSpec.strategy,
                  completeVpqe: baselineComplete,
                };
              }
            }
            pushV3Decision({
              cellId: cell.cellId,
              filename: cell.filename,
              contextId: cell.contextId,
              candidateId: chosenSpec.candidateId,
              experimentId: record.experimentId,
              parentCandidateId: isRecoveredRef ? matchedRecoveryHyp!.parentCandidateId : null,
              parentExperimentId: isRecoveredRef ? matchedRecoveryHyp!.parentExperimentId : null,
              baselineExperimentId: isRecoveredRef
                ? (cellCache.v3FailedOemBaseline?.experimentId ?? record.experimentId)
                : record.experimentId,
              optimizationPhase: isRecoveredRef ? 'baseline_recovery' : 'baseline',
              strategy: chosenSpec.strategy,
              roundIndex: chosenSpec.roundIndex,
              targetedDefect: diagnoses[0]?.defectType ?? null,
              remainingDefects: diagnoses.map((d) => d.defectType),
              correctedDefects: [],
              parameterDeltaFromParent: isRecoveredRef ? matchedRecoveryHyp!.parameterDeltaFromParent : {},
              hypothesisReason: !baselineComplete
                ? `${isRecoveredRef ? 'Recovered reference' : 'Baseline'} VPQE incomplete (${incompleteReasons.join(', ')}) — excluded from quality parents`
                : isRecoveredRef
                  ? `Recovered reference established (distinct from failed OEM baseline ${cellCache.v3FailedOemBaseline?.experimentId ?? 'unknown'}); diagnosed ${diagnoses.length} defect(s)`
                  : diagnoses.length > 0
                    ? `Baseline diagnosed ${diagnoses.length} defect(s): ${diagnoses.map((d) => d.defectType).join(', ')}`
                    : 'Baseline clean (efficiency-only candidates allowed)',
              accepted: baselineComplete,
              canBecomeParent: baselineComplete,
              outcome: !baselineComplete
                ? 'incomplete_evidence'
                : isRecoveredRef
                  ? 'baseline_recovered'
                  : 'baseline_diagnosed',
              rejectionReasons: [],
              incompleteReasons,
              deltas: null,
              timestamp: new Date().toISOString(),
            });
          } else {
            const matchedProgHyp = cellCache.v3ProgressiveHypByStrategy?.get(chosenSpec.strategy) ?? null;
            const baselineState = cellCache.v3BaselineState ?? null;
            const parentState =
              matchedProgHyp && cellCache.v3AcceptedParents
                ? (cellCache.v3AcceptedParents.find(
                    (p) => p.candidateId === matchedProgHyp.parentCandidateId,
                  ) ?? baselineState)
                : baselineState;
            const safetyPassed = record.validationResult.tier12Passed && record.validationResult.tier3Passed;

            if (matchedProgHyp && baselineState && parentState) {
              const progEval = core.qualityGuidedOptimizer.evaluateProgressiveCandidate({
                hypothesis: matchedProgHyp,
                baseline: baselineState,
                parent: parentState,
                candidateSafetyPassed: safetyPassed,
                candidateSurface: surfRep,
                candidateSupport: supRep,
                candidateMeasurement: record.measurementReport,
                candidateTimeSec: measTimeSec,
                candidateMaterialGrams: measMatGrams,
                candidateSupportGrams: measSupportGrams,
              });
              v3Eval = progEval;
              if (progEval.canBecomeParent && cellCache.v3AcceptedParents) {
                const candDiagnoses = core.qualityGuidedOptimizer.diagnoseMeasuredDefects({
                  surfaceReport: surfRep,
                  supportReport: supRep,
                  measurementReport: record.measurementReport,
                });
                const nextParent: ProgressiveParentState = {
                  experimentId: record.experimentId,
                  candidateId: chosenSpec.candidateId,
                  strategy: chosenSpec.strategy,
                  roundIndex: chosenSpec.roundIndex,
                  resolvedConfigHash: chosenSpec.resolvedSnapshot.configHash,
                  resolvedConfig: chosenSpec.resolvedSnapshot.resolved,
                  cumulativeProcessOverrides: { ...matchedProgHyp.cumulativeOverridesFromBaseline },
                  surfaceReport: surfRep,
                  supportReport: supRep,
                  measurementReport: record.measurementReport,
                  timeAttribution: record.timeAttribution ?? null,
                  timeSec: measTimeSec,
                  materialGrams: measMatGrams,
                  supportGrams: measSupportGrams,
                  remainingDefects: candDiagnoses,
                  correctedDefects: progEval.correctedDefects,
                };
                if (cellCache.v3AcceptedParents.length >= 4) {
                  // Keep baseline at index 0 and replace oldest non-baseline parent
                  cellCache.v3AcceptedParents.splice(1, 1);
                }
                cellCache.v3AcceptedParents.push(nextParent);
              }
              if (progEval.accepted) {
                v3Insights.acceptedCandidates++;
                if (progEval.outcome === 'pareto_improvement') v3Insights.paretoImprovements++;
              } else if (progEval.outcome === 'rejected_local_regression') {
                v3Insights.rejectedLocalRegressions++;
                if (!cellCache.v3RejectedCandidateIds) cellCache.v3RejectedCandidateIds = new Set();
                cellCache.v3RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (progEval.outcome === 'rejected_no_measured_gain') {
                v3Insights.rejectedNoGain++;
                if (!cellCache.v3RejectedCandidateIds) cellCache.v3RejectedCandidateIds = new Set();
                cellCache.v3RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (progEval.outcome === 'incomplete_evidence') {
                v3Insights.incompleteEvidenceCount++;
              }
              pushV3Decision({
                cellId: cell.cellId,
                filename: cell.filename,
                contextId: cell.contextId,
                candidateId: chosenSpec.candidateId,
                experimentId: record.experimentId,
                parentCandidateId: matchedProgHyp.parentCandidateId,
                parentExperimentId: matchedProgHyp.parentExperimentId,
                baselineExperimentId: matchedProgHyp.baselineExperimentId,
                optimizationPhase: matchedProgHyp.optimizationPhase,
                strategy: chosenSpec.strategy,
                roundIndex: chosenSpec.roundIndex,
                targetedDefect: matchedProgHyp.targetedDefect,
                remainingDefects: progEval.remainingDefects,
                correctedDefects: progEval.correctedDefects,
                parameterDeltaFromParent: matchedProgHyp.parameterDeltaFromParent,
                hypothesisReason: matchedProgHyp.reason,
                accepted: progEval.accepted,
                canBecomeParent: progEval.canBecomeParent,
                outcome: progEval.outcome,
                rejectionReasons: progEval.rejectionReasons,
                incompleteReasons,
                deltas: progEval.deltas,
                timestamp: new Date().toISOString(),
              });
            } else {
              const matchedHyp = cellCache.v3HypothesisByStrategy?.get(chosenSpec.strategy) ?? null;
              const targetDefect = matchedHyp?.targetedDefect ?? 'time_material_inefficiency';
              v3Eval = core.qualityGuidedOptimizer.evaluateCandidateNonCompensatory({
                targetedDefect: targetDefect,
                baselineSafetyPassed: true,
                candidateSafetyPassed: safetyPassed,
                baselineSurface: cellCache.baselineSurfaceReport ?? null,
                candidateSurface: surfRep,
                baselineSupport: cellCache.baselineSupportReport ?? null,
                candidateSupport: supRep,
                baselineTimeSec: cellCache.baselineTimeSec ?? null,
                candidateTimeSec: measTimeSec,
                baselineMaterialGrams: cellCache.baselineMaterialGrams ?? null,
                candidateMaterialGrams: measMatGrams,
              });
              if (v3Eval.accepted) {
                v3Insights.acceptedCandidates++;
                if (v3Eval.outcome === 'pareto_improvement') v3Insights.paretoImprovements++;
              } else if (v3Eval.outcome === 'rejected_local_regression') {
                v3Insights.rejectedLocalRegressions++;
                if (!cellCache.v3RejectedCandidateIds) cellCache.v3RejectedCandidateIds = new Set();
                cellCache.v3RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (v3Eval.outcome === 'rejected_no_measured_gain') {
                v3Insights.rejectedNoGain++;
                if (!cellCache.v3RejectedCandidateIds) cellCache.v3RejectedCandidateIds = new Set();
                cellCache.v3RejectedCandidateIds.add(chosenSpec.candidateId);
              } else if (v3Eval.outcome === 'incomplete_evidence') {
                v3Insights.incompleteEvidenceCount++;
              }
              pushV3Decision({
                cellId: cell.cellId,
                filename: cell.filename,
                contextId: cell.contextId,
                candidateId: chosenSpec.candidateId,
                experimentId: record.experimentId,
                parentCandidateId: chosenSpec.parentCandidateId,
                parentExperimentId: baselineState?.experimentId ?? null,
                baselineExperimentId: baselineState?.experimentId ?? null,
                optimizationPhase: 'cost_recovery',
                strategy: chosenSpec.strategy,
                roundIndex: chosenSpec.roundIndex,
                targetedDefect: targetDefect,
                hypothesisReason: matchedHyp?.reason ?? null,
                accepted: v3Eval.accepted,
                canBecomeParent: false,
                outcome: v3Eval.outcome,
                rejectionReasons: v3Eval.rejectionReasons,
                incompleteReasons,
                deltas: v3Eval.deltas,
                timestamp: new Date().toISOString(),
              });
            }
          }
        }

        setWorkerStage(slot, 'saving');
        const tSave = Date.now();
        const timeAttr = record.timeAttribution ?? null;
        const localZVerif =
          (record.effectiveConfig?.localFineZVerification as LocalFineZVerificationResult | undefined) ??
          null;
        localFineZByCand.set(chosenSpec.candidateId, localZVerif);

        const persistedEffectiveConfig =
          record.effectiveConfig && (v3Eval || v4EvalMeta)
            ? {
                ...record.effectiveConfig,
                ...(v3Eval ? { v3Evaluation: v3Eval } : {}),
                ...(v4EvalMeta ?? {}),
              }
            : record.effectiveConfig;
        const reqCfgHash = hashJson(record.requestedConfig);
        const resolvedCfgHash = chosenSpec.resolvedSnapshot.configHash;
        const sceneSnapshotHash = hashJson(chosenSpec.sceneSnapshot ?? {});
        const effCfgHash = persistedEffectiveConfig ? hashJson(persistedEffectiveConfig) : null;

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
          vpqeSummary: record.effectiveConfig?.vpqeSummary ?? null,
          v3Evaluation: v3Eval ?? null,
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

        compactRow.measurementCompleteness = evidenceEligibility(compactRow);
        compactRow.ragEligible = compactRow.measurementCompleteness.ragEligible;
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
        let committedNew = false;

        store.inTransaction(() => {
          store.putSnapshot(reqCfgHash, 'config', record.requestedConfig);
          store.putSnapshot(resolvedCfgHash, 'config', chosenSpec!.resolvedSnapshot);
          store.putSnapshot(sceneSnapshotHash, 'config', chosenSpec!.sceneSnapshot ?? {});
          if (effCfgHash && persistedEffectiveConfig) {
            store.putSnapshot(effCfgHash, 'config', persistedEffectiveConfig);
          }
          const receipt = store.commitExperimentResult({
            row: compactRow,
            knowledgeLinks,
            failureRecord: failureRow,
          });
          committedNew = receipt.inserted;
          if (!receipt.inserted) finalLifecycle = 'duplicate';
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
          const allModelExps = store
            .listExperimentsByModel(cell.modelHash)
            .filter((e) => e.batchId === batchId);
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
          const v4Rank1Ids = new Set<string>();
          if (activeOptimizerMode === 'v4_compositional_reasoning' && cellCache.v4ObjectivesByCand) {
            const v4Eligible = evalSet.entries
              .map((entry) => {
                const exp = allModelExps.find((e) => e.candidateId === entry.candidateId);
                const obj = cellCache.v4ObjectivesByCand!.get(entry.candidateId);
                if (
                  !exp ||
                  !obj ||
                  (entry.lifecycleStatus !== 'effective' &&
                    !(entry.candidateId === chosenSpec!.candidateId && finalLifecycle === 'effective')) ||
                  cellCache.v4RejectedCandidateIds?.has(entry.candidateId) ||
                  (!obj.accepted && exp.archetype !== 'baseline_replay')
                ) {
                  return null;
                }
                return { entry, exp, obj };
              })
              .filter((x): x is NonNullable<typeof x> => Boolean(x));

            const dominatesV4 = (
              a: NonNullable<typeof v4Eligible[number]>['obj'],
              b: NonNullable<typeof v4Eligible[number]>['obj'],
            ): boolean => {
              const noWorse =
                a.unsupportedLenMm <= b.unsupportedLenMm + 1.0 &&
                a.surfaceP95Mm <= b.surfaceP95Mm + 0.002 &&
                a.overallPhysicalRisk <= b.overallPhysicalRisk + 0.02 &&
                a.timeSec <= b.timeSec + 2.0 &&
                a.materialGrams <= b.materialGrams + 0.2;
              if (!noWorse) return false;
              return (
                a.unsupportedLenMm < b.unsupportedLenMm - 1.0 ||
                a.surfaceP95Mm < b.surfaceP95Mm - 0.002 ||
                a.overallPhysicalRisk < b.overallPhysicalRisk - 0.02 ||
                a.timeSec < b.timeSec - 2.0 ||
                a.materialGrams < b.materialGrams - 0.2
              );
            };

            for (const entry of evalSet.entries) {
              if (receipt.inserted && entry.candidateId === chosenSpec!.candidateId) {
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
              const item = v4Eligible.find((v) => v.entry.candidateId === entry.candidateId);
              if (item) {
                const domBy = v4Eligible
                  .filter((other) => other.entry.candidateId !== item.entry.candidateId && dominatesV4(other.obj, item.obj))
                  .map((other) => other.entry.candidateId);
                const rank = domBy.length === 0 ? 1 : 2;
                if (rank === 1) v4Rank1Ids.add(entry.candidateId);
                paretoRows.push({
                  batchId,
                  modelHash: cell.modelHash,
                  candidateId: entry.candidateId,
                  paretoRank: rank,
                  dominatedByCandidateIds: domBy,
                  objectives: {
                    unsupportedLenMm: item.obj.unsupportedLenMm,
                    surfaceP95Mm: item.obj.surfaceP95Mm,
                    overallPhysicalRisk: item.obj.overallPhysicalRisk,
                    timeSec: item.obj.timeSec,
                    materialGrams: item.obj.materialGrams,
                    supportWasteGrams: item.obj.supportGrams,
                  },
                  updatedAt: nowIso,
                });
              }
            }
          } else {
            for (const entry of evalSet.entries) {
              if (receipt.inserted && entry.candidateId === chosenSpec!.candidateId) {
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
              if (
                entry.paretoRank !== null &&
                !((cellCache.v3RejectedCandidateIds?.has(entry.candidateId) ||
                  cellCache.v4RejectedCandidateIds?.has(entry.candidateId)) &&
                  entry.paretoRank === 1)
              ) {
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
          }
          store.replaceParetoArchive(batchId, cell.modelHash, paretoRows);
          if (useDiskArtifactStore) {
            handle.retentionManager.applyPolicyForModel(batchId, cell.modelHash, retentionPolicy);
          }

          const newCompletedCount = store.countCommittedAttempts(batchId, cell.modelHash);
          const chosenParetoEntry = evalSet.entries.find((e) => e.candidateId === chosenSpec!.candidateId);
          const isNewParetoOptimal =
            activeOptimizerMode === 'v4_compositional_reasoning'
              ? finalLifecycle === 'effective' &&
                (v4Rank1Ids.has(chosenSpec!.candidateId) || Boolean(v4EvalRecord?.accepted))
              : chosenParetoEntry?.paretoRank === 1 && finalLifecycle === 'effective';

          // Update in-memory observedMap & Pareto flags so next round never needs O(B^2) SQLite rehydration!
          const paretoRank1Ids =
            activeOptimizerMode === 'v4_compositional_reasoning'
              ? v4Rank1Ids
              : new Set(evalSet.entries.filter((e) => e.paretoRank === 1).map((e) => e.candidateId));
          for (const [cid, obs] of observedMap.entries()) {
            obs.isParetoOptimal = paretoRank1Ids.has(cid);
          }
          observedMap.set(chosenSpec!.candidateId, {
            candidateId: chosenSpec!.candidateId,
            archetype: chosenSpec!.archetype,
            strategy: chosenSpec!.strategy,
            roundIndex: chosenSpec!.roundIndex,
            configHash: resolvedCfgHash,
            isParetoOptimal: isNewParetoOptimal,
            lifecycleStatus: finalLifecycle,
            resolvedSnapshot: chosenSpec!.resolvedSnapshot,
            measurement: record.measurementReport,
            timeAttribution: timeAttr,
            evaluation: record.evaluationReport,
          });

          // Track consecutive failures & round-level Pareto convergence (NEVER prematurely stops mid-round!)
          if (finalLifecycle === 'slice_failure') {
            cellCache!.consecutiveFailures++;
            failedThisRun++;
          } else if (finalLifecycle === 'effective') {
            cellCache!.consecutiveFailures = 0;
          }

          const roundBoundaryReached = planned.length <= 1;
          if (chosenSpec!.roundIndex >= 2) {
            if (isNewParetoOptimal) {
              roundParetoImprovedByCell.set(cell.cellId, true);
            }
            if (roundBoundaryReached) {
              const improvedThisRound = roundParetoImprovedByCell.get(cell.cellId) === true;
              roundParetoImprovedByCell.set(cell.cellId, false);
              if (improvedThisRound) {
                modelState!.stalledRounds = 0;
              } else {
                modelState!.stalledRounds = (modelState!.stalledRounds || 0) + 1;
              }
            }
          }

          const effectiveCountNow = [...observedMap.values()].filter(
            (o) => o.lifecycleStatus === 'effective',
          ).length;
          const exploredStrategiesCount = new Set([...observedMap.values()].map((o) => o.strategy)).size;
          const v4ExploredFamiliesCount = cellCache!.v4SessionMemory?.exploredFamilyCounts.size ?? 0;
          const v4RemainingFamiliesCount =
            cellCache!.v4TerminationDiagnostics?.remainingApplicableFamilies.length ?? 0;
          const v4EffectivePatience = Math.max(convergencePatienceRounds + 10, 14);
          if (
            activeOptimizerMode === 'v4_compositional_reasoning' &&
            finalLifecycle === 'effective' &&
            v4Rank1Ids.has(chosenSpec!.candidateId) &&
            v4EvalRecord?.accepted &&
            v4EvalRecord.outcomeClass !== 'strict_pareto' &&
            v4EvalRecord.outcomeClass !== 'minimal_intervention_equivalent'
          ) {
            v3Insights.paretoImprovements++;
          }
          let termReason: CellTerminalReason | null = null;
          if (newCompletedCount >= modelState!.totalBudget) {
            termReason = 'budget_reached';
          } else if (cellCache!.consecutiveFailures >= 3 && effectiveCountNow === 0) {
            termReason = 'consecutive_failures';
          } else if (activeOptimizerMode === 'v4_compositional_reasoning') {
            if (
              chosenSpec!.roundIndex >= 2 &&
              effectiveCountNow >= 4 &&
              modelState!.stalledRounds >= v4EffectivePatience &&
              (v4ExploredFamiliesCount >= 5 || v4RemainingFamiliesCount === 0)
            ) {
              termReason = 'converged_no_pareto_improvement';
            }
          } else if (
            roundBoundaryReached &&
            chosenSpec!.roundIndex >= 2 &&
            effectiveCountNow >= 3 &&
            exploredStrategiesCount >= 5 &&
            modelState!.stalledRounds >= convergencePatienceRounds
          ) {
            termReason = 'converged_no_pareto_improvement';
          }

          const isTerminal = termReason !== null;
          modelState!.completedCount = newCompletedCount;
          modelState!.currentRound = chosenSpec!.roundIndex + (planned.length <= 1 ? 1 : 0);
          modelState!.status = isTerminal ? 'completed' : 'paused';
          modelState!.terminalReason = termReason;
          modelState!.updatedAt = nowIso;
          store.upsertModelState(batchId, modelState!);
          const persistParent = (parent: ProgressiveParentState) => {
            const hash = hashJson(parent);
            store.putSnapshot(hash, 'config', parent);
            return hash;
          };
          const v3Progress =
            cellCache!.v3BaselineState || cellCache!.v3FailedOemBaseline
              ? {
                  baselineHash: cellCache!.v3BaselineState ? persistParent(cellCache!.v3BaselineState) : null,
                  parentHashes: (cellCache!.v3AcceptedParents ?? []).map(persistParent),
                  rejectedIds: [...(cellCache!.v3RejectedCandidateIds ?? [])],
                  failedOemBaseline: cellCache!.v3FailedOemBaseline ?? null,
                }
              : undefined;
          const persistV4Parent = (parent: V4ParentState) => {
            const hash = hashJson(parent);
            store.putSnapshot(hash, 'config', parent);
            return hash;
          };
          const v4Progress =
            cellCache!.v4BaselineState || cellCache!.v4FailedOemBaseline
              ? {
                  baselineHash: cellCache!.v4BaselineState ? persistV4Parent(cellCache!.v4BaselineState) : null,
                  parentHashes: (cellCache!.v4AcceptedParents ?? []).map(persistV4Parent),
                  rejectedIds: [...(cellCache!.v4RejectedCandidateIds ?? [])],
                  triedKeys: [...(cellCache!.v4TriedKeys ?? [])],
                  memorySummary: cellCache!.v4SessionMemory
                    ? {
                        triedCanonicalHashes: [...cellCache!.v4SessionMemory.triedCanonicalHashes],
                        testedSimplificationKeys: [...cellCache!.v4SessionMemory.testedSimplificationKeys],
                        simplificationBudgetUsed: cellCache!.v4SessionMemory.simplificationBudgetUsed,
                        exploredFamilyCounts: [...cellCache!.v4SessionMemory.exploredFamilyCounts.entries()],
                      }
                    : undefined,
                  terminationDiagnostics: cellCache!.v4TerminationDiagnostics ?? null,
                  failedOemBaseline: cellCache!.v4FailedOemBaseline ?? null,
                }
              : undefined;
          store.saveCheckpoint(batchId, cell.modelHash, chosenSpec!.roundIndex, {
            v3Progress,
            v4Progress,
            completedCount: newCompletedCount,
            strategy: chosenSpec!.strategy,
            lifecycleStatus: finalLifecycle,
            terminalReason: termReason,
          });
        });

        handle.dirtyCommitsSinceSync++;
        syncContextToBindMount(handle);
        recordStage('sqlite_commit', Date.now() - tSave);

        const totalCandMs = Math.max(0, Date.now() - candEndToEndStart);
        recordStage('end_to_end_attempt', totalCandMs);

        // Update rolling EMA slice duration per model so mixed-STL complexity adapts dynamically!
        const prevEma = observedSliceMsByModel.get(cell.modelHash);
        observedSliceMsByModel.set(
          cell.modelHash,
          prevEma === undefined ? sliceAndAnalyzeMs : Math.round(prevEma * 0.65 + sliceAndAnalyzeMs * 0.35),
        );

        tierStats[complexityTier].attempts++;
        tierStats[complexityTier].totalEndToEndMs += totalCandMs;
        if (finalLifecycle === 'effective') tierStats[complexityTier].effective++;

        attemptsExecutedThisRun++;
        completionTimestampsMs.push(Date.now());
        if (wasOrcaInvoked) actualOrcaInvocationsThisRun++;
        if (finalLifecycle === 'effective') effectiveThisRun++;
        if (committedNew && vpqeReports?.surfaceReport && vpqeReports?.supportReport) vpqeCompleteThisRun++;
        if (chosenSpec.archetype === 'baseline_replay') baselinesCompletedThisRun++;

        const estSec =
          timeAttr?.timeEstimates.orcaMetadataEstimatedSec ??
          record.measurementReport?.metadata.estimatedSec ??
          null;
        const matGrams = record.measurementReport?.material.totalMaterialGrams ?? null;
        opts.onLog?.(
          'info',
          'slice',
          `[${slot.workerId}][${cell.contextId}] ${cell.filename} [${complexityTier}|t=${tierThreads}] r${chosenSpec.roundIndex} ${chosenSpec.strategy} -> ${finalLifecycle} (${estSec !== null ? `${Math.round(estSec)}s` : 'n/a'}, ${matGrams !== null ? `${matGrams.toFixed(1)}g` : 'n/a'}, wall ${(totalCandMs / 1000).toFixed(2)}s)`,
        );

        // Adaptive Performance Controller safe-boundary feedback (Phase 11.5: explicit scoped memory!)
        const scopedMem = captureScopedMemorySnapshot({
          stlBufferCacheBytes: stlCache.getStats().currentBytes,
          stlBufferCacheMaxBytes: stlCache.getStats().maxBytes,
          cellRuntimeCacheEntries: cellRuntimeCache.size,
          cellRuntimeCacheMaxEntries: MAX_CELL_RUNTIME_CACHE_ENTRIES,
        });
        const ramUsedPct = scopedMem.effectiveRamPressurePct;
        const curLoad1m = os.loadavg()[0] ?? 0;
        if (ramUsedPct > peakSystemRamUsedPct) peakSystemRamUsedPct = ramUsedPct;
        sumSystemRamUsedPct += ramUsedPct;
        ramSampleCount++;
        if (curLoad1m > peakCpuLoad1m) peakCpuLoad1m = curLoad1m;

        const adj = controller.recordCompletion({
          completedAtMs: Date.now(),
          endToEndMs: totalCandMs,
          orcaSliceMs: sliceAndAnalyzeMs,
          orcaInvoked: wasOrcaInvoked,
          effective: finalLifecycle === 'effective',
          isBaseline: chosenSpec.archetype === 'baseline_replay',
          rssMb: scopedMem.daemonRssMb,
          systemRamUsedPct: ramUsedPct,
          complexityTier,
          runnableJobsRemaining: workQueue.filter((u) => !cellDoneSet.has(u.cell.cellId)).length,
          pendingPostProcessJobs: postProcessPool.getStats().pendingJobs,
        });
        if (adj) {
          opts.onLog?.(
            'info',
            'perf-controller',
            `Adjusted concurrency ${adj.previousConcurrency}->${adj.newConcurrency}, threads/job ${adj.previousThreadsPerJob}->${adj.newThreadsPerJob}: ${adj.reason}`,
          );
        }

        if (modelState.status === 'completed') {
          cellRuntimeCache.delete(cell.cellId);
          recordTerminalReason(modelState.terminalReason ?? 'budget_reached');
          emitTelemetry(true);
          return 'cell_done';
        }
        emitTelemetry(true);
        return 'requeue_refine';
      } catch (err) {
        releaseOneAttempt();
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isSystemFatalSchedulerError(err)) {
          watchdogBlockedReason = `Runtime execution blocked: ${errMsg}`;
          stopScheduling = true;
        }
        opts.onLog?.(
          'error',
          'slice',
          `[${slot.workerId}][${cell.contextId}] ${cell.filename} ${isSystemFatalSchedulerError(err) ? 'FATAL system error' : 'isolated cell error'}: ${errMsg}`,
        );
        cellRuntimeCache.delete(cell.cellId);
        return markCellTerminal(
          'failed',
          'worker_exception',
          modelState.currentRound,
          modelState.completedCount,
        );
      } finally {
        cpuLease.release();
        releaseDiskReserve();
      }
    };

    // 5. Run Bounded Global Worker Pool with Dynamic Concurrency Gate & Mixed-STL Heavy Cap!
    let activeHeavyCount = 0;

    const pullNextEligibleWorkUnit = (): { unit: ScheduledWorkUnit; tier: StlComplexityTier } | null => {
      const maxHeavy = controller.getMaxConcurrentHeavy();
      let deferredHeavyIdx = -1;
      let bestHeavyIdx = -1;
      let bestHeavyWeight = -1;
      let firstEligibleNonHeavyIdx = -1;
      let firstEligibleNonHeavyTier: StlComplexityTier = 'light';

      // Determine active phase (preserve baseline-first coverage while applying LPT straggler management!)
      let activePhase: 'baseline' | 'refine' | null = null;
      for (let i = 0; i < workQueue.length; i++) {
        const u = workQueue[i];
        if (cellDoneSet.has(u.cell.cellId)) {
          workQueue.splice(i, 1);
          i--;
          continue;
        }
        if (inFlightCellIds.has(u.cell.cellId)) continue;
        if (activePhase === null) activePhase = u.phase;
        if (u.phase !== activePhase) continue;

        const tier = getCellComplexityTier(u.cell);
        const estWeight = (observedSliceMsByModel.get(u.cell.modelHash) ?? 0) + u.cell.stlBytes / 1024;
        if (tier === 'heavy') {
          if (activeHeavyCount < maxHeavy) {
            // LPT straggler management: start heaviest jobs early so they overlap with light/medium jobs!
            if (estWeight > bestHeavyWeight) {
              bestHeavyWeight = estWeight;
              bestHeavyIdx = i;
            }
          } else if (deferredHeavyIdx === -1) {
            deferredHeavyIdx = i;
          }
        } else if (firstEligibleNonHeavyIdx === -1) {
          firstEligibleNonHeavyIdx = i;
          firstEligibleNonHeavyTier = tier;
        }
      }

      if (bestHeavyIdx !== -1) {
        const u = workQueue.splice(bestHeavyIdx, 1)[0];
        return { unit: u, tier: 'heavy' };
      }
      if (firstEligibleNonHeavyIdx !== -1) {
        const u = workQueue.splice(firstEligibleNonHeavyIdx, 1)[0];
        return { unit: u, tier: firstEligibleNonHeavyTier };
      }

      // Starvation guard (Phase 11.5.1): if ONLY heavy cells remain in the queue and RAM is safe,
      // allow concurrent heavy execution up to floor(budgetedSlicingCpus / 2) instead of serializing
      // all remaining heavy jobs 1-at-a-time while CPUs sit idle!
      const tailHeavyCap =
        captureScopedMemorySnapshot().effectiveRamPressurePct < 75
          ? Math.max(maxHeavy, Math.min(3, Math.floor(cpuCoordinator.getBudgetedSlicingCapacity() / 2)))
          : 1;
      if (deferredHeavyIdx !== -1 && activeHeavyCount < Math.max(1, tailHeavyCap)) {
        const u = workQueue.splice(deferredHeavyIdx, 1)[0];
        return { unit: u, tier: 'heavy' };
      }
      return null;
    };

    // 5b. Scheduler Liveness Watchdog & Reconciliation (detects active=0 with runnable work!)
    let idleWithWorkTicks = 0;
    const watchdogTimer = setInterval(() => {
      checkSignal();
      if (stopScheduling) return;
      if (activeWorkerCount === 0 && workQueue.length > 0) {
        idleWithWorkTicks++;
        if (idleWithWorkTicks === 3) {
          const staleInFlight = inFlightCellIds.size;
          if (staleInFlight > 0) {
            inFlightCellIds.clear();
          }
          opts.onLog?.(
            'warn',
            'watchdog',
            `Liveness reconciliation: 0 active workers with ${workQueue.length} queued item(s) (cleared ${staleInFlight} stale in-flight locks, targetConc=${controller.getTargetConcurrency()}).`,
          );
        } else if (idleWithWorkTicks >= 8) {
          watchdogBlockedReason = `Scheduler liveness watchdog tripped: 0 active workers with ${workQueue.length} queued items remaining for 8s (targetConc=${controller.getTargetConcurrency()}).`;
          stopScheduling = true;
          opts.onLog?.('error', 'watchdog', watchdogBlockedReason);
        }
      } else {
        idleWithWorkTicks = 0;
      }
    }, 1000);

    let workerLoopsFinished = 0;
    const workerPromises = Array.from({ length: maxPoolSlots }, async (_, slotIdx) => {
      const slot = workerSlots[slotIdx];
      const adapter = workerAdapters[slotIdx];

      while (true) {
        const sig = checkSignal();
        if (
          stopScheduling ||
          sig === 'cancel' ||
          sig === 'pause' ||
          sig === 'stop_graceful' ||
          sig === 'stop_force'
        ) {
          break;
        }
        if (attemptsReservedThisRun >= globalAttemptLimit) {
          stoppedByGlobalCap = true;
          stopScheduling = true;
          break;
        }

        // Dynamic concurrency parking & unified CPU budget gate (prevents oversubscription!)
        const effectiveTargetConc = cpuCoordinator.getModeConcurrencyCeiling(
          controller.getTargetConcurrency(),
        );
        if (slotIdx >= effectiveTargetConc || !cpuCoordinator.hasAvailableOrcaCpuCapacity()) {
          if (stopScheduling || (workQueue.length === 0 && activeWorkerCount === 0)) break;
          if (slot.active || slot.stage !== 'waiting') {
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
          }
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }

        const pulled = pullNextEligibleWorkUnit();
        if (!pulled) {
          if (stopScheduling || (activeWorkerCount === 0 && workQueue.length === 0)) break;
          if (slot.active || slot.stage !== 'waiting') {
            setWorkerStage(slot, 'waiting', { active: false });
          }
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        const { unit, tier } = pulled;

        // Phase 11.5.1: Unified Linux + Windows Host VHDX disk pressure guard with dynamic per-job temp reservations!
        const nowDiskMs = Date.now();
        if (nowDiskMs - lastDiskPressureCheckMs >= 10_000) {
          lastDiskPressureCheckMs = nowDiskMs;
          const slicerTmpDir = process.env.SLICER_WORK_DIR || path.join(os.tmpdir(), 'slicer-jobs');
          const pressure = evaluateDiskPressure(
            [
              { label: 'workspace', targetPath: workspaceDir },
              { label: 'slicer_tmp', targetPath: slicerTmpDir },
              ...(useHotVolume ? [{ label: 'hot_sqlite', targetPath: envHotDir }] : []),
            ],
            {
              minFreeReserveMb: config.minFreeDiskMb,
              activeJobTempReservedMb: diskReservations.getTotalReservedMb(),
              hostDiskStatusPath,
            },
          );
          if (pressure.shouldBlockDispatch) {
            stoppedByDiskPressure = true;
            stopScheduling = true;
            opts.onLog?.(
              'error',
              'disk-guard',
              `Storage pressure guard tripped (reserved=${diskReservations.getTotalReservedMb()}MB + checkpoint=${pressure.minFreeReserveMb}MB) — pausing dispatch safely: ${pressure.reason}`,
            );
            break;
          }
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
            stopScheduling = true;
            break;
          }
        }

        inFlightCellIds.add(unit.cell.cellId);
        activeWorkerCount++;
        if (tier === 'heavy') activeHeavyCount++;
        if (activeWorkerCount > peakActiveWorkers) peakActiveWorkers = activeWorkerCount;
        emitTelemetry();

        let outcome: 'requeue_refine' | 'cell_done' | 'paused' | 'cancelled' = 'cell_done';
        try {
          outcome = await executeCellStep(slot, adapter, unit);
        } catch (unexpectedErr) {
          const errMsg = unexpectedErr instanceof Error ? unexpectedErr.message : String(unexpectedErr);
          if (isSystemFatalSchedulerError(unexpectedErr)) {
            watchdogBlockedReason = `Runtime execution blocked: ${errMsg}`;
            stopScheduling = true;
          }
          opts.onLog?.(
            'error',
            'scheduler',
            `[${slot.workerId}][${unit.cell.contextId}] ${isSystemFatalSchedulerError(unexpectedErr) ? 'FATAL' : 'Isolated'} worker step error on ${unit.cell.filename}: ${errMsg}`,
          );
          recordTerminalReason('worker_exception');
          outcome = 'cell_done';
        } finally {
          inFlightCellIds.delete(unit.cell.cellId);
          activeWorkerCount = Math.max(0, activeWorkerCount - 1);
          if (tier === 'heavy') activeHeavyCount = Math.max(0, activeHeavyCount - 1);
          setWorkerStage(slot, 'completed', { active: false });
        }

        if (outcome === 'cell_done') {
          cellDoneSet.add(unit.cell.cellId);
        } else if (outcome === 'requeue_refine' && unit.phase === 'refine') {
          workQueue.push({ cell: unit.cell, phase: 'refine', enqueuedAtMs: Date.now() });
        } else if (outcome === 'paused' || outcome === 'cancelled') {
          stopScheduling = true;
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

    try {
      await Promise.all(workerPromises);
    } finally {
      clearInterval(watchdogTimer);
      await postProcessPool.shutdown();
    }

    // 6. Final Checkpoint Sync & Clean SQLite Closure across all touched contexts!
    if (pausedBySignal || stoppedGracefullyBySignal || stoppedForcefullyBySignal) {
      pauseDrain = {
        phase: 'saving_checkpoint',
        activeJobsRemaining: 0,
        updatedAt: new Date().toISOString(),
      };
      emitTelemetry();
    }

    const finalRunStatus: GlobalSchedulerRunResult['status'] = watchdogBlockedReason
      ? 'blocked'
      : stoppedForcefullyBySignal || stoppedGracefullyBySignal
        ? 'stopped'
        : cancelledBySignal
          ? 'cancelled'
          : pausedBySignal ||
              stoppedByDiskQuota ||
              stoppedByDiskPressure ||
              (stoppedByGlobalCap &&
                (planSnapshot.globalMaxAttemptsOverride !== null ||
                  activeCells.some((c) => !cellDoneSet.has(c.cellId))))
            ? 'paused'
            : workQueue.some((u) => !cellDoneSet.has(u.cell.cellId))
              ? 'paused'
              : 'completed';

    const contextsTouched: string[] = [];
    for (const [ctxId, handle] of contextHandles.entries()) {
      contextsTouched.push(ctxId);
      try {
        const modelsInCtx = handle.store.listModelStates(handle.batchId);
        const plannedCellsInCtx = activeCells.filter((c) => c.contextId === ctxId);
        const allPlannedCellsDoneInCtx =
          plannedCellsInCtx.length > 0 && plannedCellsInCtx.every((c) => cellDoneSet.has(c.cellId));
        const allDoneInCtx =
          (modelsInCtx.length > 0 && modelsInCtx.every((m) => m.status === 'completed')) ||
          (modelsInCtx.length === 0 && allPlannedCellsDoneInCtx);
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
    const ctrlTelemetry = controller.getTelemetry();
    const terminalReasonObj: Record<string, number> = {};
    for (const [k, v] of cellTerminalReasons.entries()) terminalReasonObj[k] = v;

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
      adaptiveAdjustments: ctrlTelemetry.history,
      byComplexityTier: {
        light: {
          attempts: tierStats.light.attempts,
          effective: tierStats.light.effective,
          meanEndToEndMs:
            tierStats.light.attempts > 0
              ? Math.round(tierStats.light.totalEndToEndMs / tierStats.light.attempts)
              : 0,
        },
        medium: {
          attempts: tierStats.medium.attempts,
          effective: tierStats.medium.effective,
          meanEndToEndMs:
            tierStats.medium.attempts > 0
              ? Math.round(tierStats.medium.totalEndToEndMs / tierStats.medium.attempts)
              : 0,
        },
        heavy: {
          attempts: tierStats.heavy.attempts,
          effective: tierStats.heavy.effective,
          meanEndToEndMs:
            tierStats.heavy.attempts > 0
              ? Math.round(tierStats.heavy.totalEndToEndMs / tierStats.heavy.attempts)
              : 0,
        },
      },
      cellTerminalReasons: terminalReasonObj,
      cacheStats: {
        stlBufferHits: stlCache.hits,
        stlBufferMisses: stlCache.misses,
        ...cacheStats,
      },
      resourcePressure: {
        peakSystemRamUsedPct: Math.round(peakSystemRamUsedPct * 10) / 10,
        meanSystemRamUsedPct:
          ramSampleCount > 0 ? Math.round((sumSystemRamUsedPct / ramSampleCount) * 10) / 10 : 0,
        peakCpuLoad1m: Math.round(peakCpuLoad1m * 100) / 100,
        allowedCpuCount: cpuCoordinator.getTopology().allowedCpuIds.length,
        recoveryScaleUpCount: ctrlTelemetry.recoveryScaleUpCount,
      },
      tailLatency: (() => {
        const sortedTs = [...completionTimestampsMs].sort((a, b) => a - b);
        const n = sortedTs.length;
        const finalTs = n > 0 ? sortedTs[n - 1] : runStartMs;
        const idx20 = Math.max(0, Math.floor(n * 0.8) - 1);
        const idx10 = Math.max(0, Math.floor(n * 0.9) - 1);
        const idx5 = Math.max(0, Math.floor(n * 0.95) - 1);
        const cpuTelFinal = cpuCoordinator.getTelemetry();
        return {
          last20PctDurationMs: n >= 2 ? Math.max(0, finalTs - sortedTs[idx20]) : 0,
          last10PctDurationMs: n >= 2 ? Math.max(0, finalTs - sortedTs[idx10]) : 0,
          last5PctDurationMs: n >= 2 ? Math.max(0, finalTs - sortedTs[idx5]) : 0,
          penultimateToFinalMs: n >= 2 ? Math.max(0, finalTs - sortedTs[n - 2]) : 0,
          tailModeActivations: cpuTelFinal.tailModeActivations,
          allocationChangeCount: cpuTelFinal.allocationChangeCount,
        };
      })(),
      postProcessStats: {
        offThreadEnabled: postProcessPool.getStats().totalJobsCompleted > 0,
        ...postProcessPool.getStats(),
      },
    };

    const profilingReportPath = path.join(workspaceDir, 'runtime-profiling-report.json');
    fs.writeFileSync(profilingReportPath, JSON.stringify(profiling, null, 2), 'utf8');

    // Release all in-memory batch caches cleanly on batch completion/pause/stop (Phase 11.5 P1)
    cellRuntimeCache.clear();
    stlCache.clear();
    core.headlessSlicing.clearCache();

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
      vpqeCompleteThisRun,
      failedThisRun,
      cancelledThisRun,
      reusedCommittedCount,
      baselinesCompletedThisRun,
      contextsTouched,
      stoppedByGlobalCap,
      stoppedByDiskQuota,
      stoppedByDiskPressure,
      watchdogBlockedReason,
      profiling,
      profilingReportPath,
      controllerTelemetry: controller.getTelemetry(),
      v3Insights:
        activeOptimizerMode === 'v3_quality_guided' ||
        activeOptimizerMode === 'v4_compositional_reasoning' ||
        activeVpqeMode !== 'off'
          ? v3Insights
          : undefined,
    };
  }
}
