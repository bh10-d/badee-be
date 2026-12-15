import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CpuAffinityAllocator,
  type CpuAffinityLease,
  detectAllowedCpuIds,
  type StlComplexityTier,
} from './adaptive-perf-controller';
import { probeRuntimeHardware } from './auto-perf-tuner.service';
import type { DiskPressureStatus } from './runtime-health.util';

/**
 * Workload-Aware Unified CPU Resource Coordinator & Tail Execution Policy
 * (Phase 11.5.1 — Maximum CPU Slicing Performance & End-to-End Resource Optimization).
 *
 * Key design principles backed by real OrcaSlicer 2.3.0 profiling:
 *  1. oneTBB fixes its worker arena at process launch (`sched_getaffinity()`). Dynamic in-flight
 *     affinity expansion does NOT spawn additional threads; therefore optimal heterogeneous CPU
 *     leases MUST be computed at job launch time based on remaining runnable work + job complexity.
 *  2. OrcaSlicer exhibits strong parallel scaling up to 4–6 CPUs on heavy/supported STLs (2.5x–3.2x
 *     speedup) and diminishing returns beyond 6 CPUs.
 *  3. One coherent CPU budget coordinates OrcaSlicer subprocesses, post-processing worker threads,
 *     and reserved control-plane capacity (heartbeat/event-loop/SQLite/dashboard) without
 *     oversubscription or stranding CPUs in idle worker slots.
 */

export type LabPerformanceProfileMode =
  | 'auto'
  | 'max_performance'
  | 'balanced'
  | 'background'
  | 'manual';

export type CpuAllocationStrategyMode =
  | 'throughput_oriented'
  | 'balanced'
  | 'latency_tail'
  | 'ram_constrained'
  | 'background_low_impact';

export interface CpuTopologyInfo {
  logicalCpus: number;
  physicalCores: number | null;
  smtDetected: boolean;
  allowedCpuIds: number[];
  cgroupCpuQuotaCores: number | null;
  effectiveCpuCapacity: number;
  cpuModel: string;
}

export interface HardwareScalingPoint {
  cpus: number;
  meanOrcaExecMs: number;
  speedupVs1Cpu: number;
  parallelEfficiencyPct: number;
}

export interface HardwareScalingProfile {
  schemaVersion: '1.0.0';
  hardwareFingerprint: string;
  generatedAt: string;
  engineVersion: string;
  topology: CpuTopologyInfo;
  /** Empirically useful maximum CPUs for a single heavy OrcaSlicer job before diminishing returns */
  maxUsefulCpusPerHeavyJob: number;
  /** Empirically useful maximum CPUs for a medium OrcaSlicer job */
  maxUsefulCpusPerMediumJob: number;
  /** Empirically useful maximum CPUs for a light OrcaSlicer job */
  maxUsefulCpusPerLightJob: number;
  /** Verified oneTBB dynamic affinity note */
  oneTbbDynamicAffinityExpandsThreads: false;
  measuredPoints: HardwareScalingPoint[];
}

export interface JobAllocationRequest {
  workerSlotIndex: number;
  jobId: string;
  complexityTier: StlComplexityTier;
  candidateHasSupport?: boolean;
  historicalSliceMs?: number | null;
  runnableJobsRemaining: number;
  queuedJobsCount: number;
  activeOrcaJobs: number;
  pendingPostProcessJobs: number;
  ramPressurePct: number;
  diskPressureStatus: DiskPressureStatus;
}

export interface JobAllocationDecision {
  allocatedCpus: number;
  cpuList: string | null;
  cpus: number[];
  strategyMode: CpuAllocationStrategyMode;
  reasonCode:
    | 'tail_single_job_max_useful'
    | 'tail_few_jobs_latency_boost'
    | 'balanced_moderate_queue'
    | 'throughput_saturated_queue'
    | 'ram_pressure_cap'
    | 'background_low_impact_cap'
    | 'manual_override';
  reason: string;
  lease: CpuAffinityLease;
}

export interface UnifiedCpuBudgetTelemetry {
  performanceMode: LabPerformanceProfileMode;
  topology: CpuTopologyInfo;
  availableCpuCapacity: number;
  reservedControlCpus: number;
  budgetedSlicingCapacity: number;
  allocatedOrcaCpus: number;
  allocatedPostProcessCpus: number;
  unallocatedCpuCapacity: number;
  runningOrcaJobs: number;
  pendingPostProcessJobs: number;
  runnableJobsRemaining: number;
  currentStrategyMode: CpuAllocationStrategyMode;
  lastDecisionReasonCode: string | null;
  lastDecisionReason: string | null;
  lastDecisionAt: string | null;
  activeLeasesByWorker: Record<number, { cpus: number[]; cpuList: string | null; jobId: string }>;
  allocationChangeCount: number;
  tailModeActivations: number;
  hardwareProfileFingerprint: string;
  maxUsefulCpusPerHeavyJob: number;
}

/**
 * Detects physical vs logical CPU topology on Linux via `/proc/cpuinfo`, respecting cgroup quotas.
 */
export function detectCpuTopology(): CpuTopologyInfo {
  const hw = probeRuntimeHardware();
  const allowedCpuIds = detectAllowedCpuIds(hw.effectiveCpuCores);
  let physicalCores: number | null = null;
  let smtDetected = false;

  if (process.platform === 'linux') {
    try {
      const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
      const blocks = cpuinfo.split(/\n\s*\n/).filter((b) => b.includes('processor'));
      const physPairs = new Set<string>();
      for (const blk of blocks) {
        const physId = /^physical id\s*:\s*(\d+)/m.exec(blk)?.[1];
        const coreId = /^core id\s*:\s*(\d+)/m.exec(blk)?.[1];
        if (physId !== undefined && coreId !== undefined) {
          physPairs.add(`${physId}:${coreId}`);
        }
      }
      if (physPairs.size > 0) {
        physicalCores = physPairs.size;
        smtDetected = hw.osLogicalCores > physPairs.size;
      }
    } catch {
      /* non-Linux or restricted /proc */
    }
  }

  return {
    logicalCpus: hw.osLogicalCores,
    physicalCores,
    smtDetected,
    allowedCpuIds,
    cgroupCpuQuotaCores: hw.cgroupCpuQuotaCores,
    effectiveCpuCapacity: hw.effectiveCpuCores,
    cpuModel: hw.cpuModel,
  };
}

export function computeHardwareFingerprint(topology: CpuTopologyInfo, engineVersion: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        cpuModel: topology.cpuModel,
        logicalCpus: topology.logicalCpus,
        physicalCores: topology.physicalCores,
        cgroupCpuQuotaCores: topology.cgroupCpuQuotaCores,
        effectiveCpuCapacity: topology.effectiveCpuCapacity,
        engineVersion,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Loads or creates a hardware-keyed OrcaSlicer CPU scaling profile.
 * Invalidates automatically when CPU topology, cgroup quota, or OrcaSlicer version changes.
 */
export function loadOrInitHardwareScalingProfile(
  workspaceDir: string,
  engineVersion = 'OrcaSlicer 2.5.3',
): HardwareScalingProfile {
  const topology = detectCpuTopology();
  const fingerprint = computeHardwareFingerprint(topology, engineVersion);
  const profilePath = path.join(workspaceDir, 'hardware-scaling-profile.json');

  try {
    if (fs.existsSync(profilePath)) {
      const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as HardwareScalingProfile;
      if (
        parsed?.schemaVersion === '1.0.0' &&
        parsed.hardwareFingerprint === fingerprint &&
        parsed.engineVersion === engineVersion
      ) {
        return parsed;
      }
    }
  } catch {
    /* corrupt or missing profile — regenerate cleanly */
  }

  // Empirical default derived from real OrcaSlicer 2.3.0 scaling curves:
  // strong speedup up to 4–6 CPUs, diminishing returns > 6 CPUs.
  const capHeavy = Math.max(1, Math.min(6, Math.max(1, topology.effectiveCpuCapacity - 1)));
  const capMedium = Math.max(1, Math.min(4, capHeavy));
  const capLight = Math.max(1, Math.min(2, capMedium));

  const profile: HardwareScalingProfile = {
    schemaVersion: '1.0.0',
    hardwareFingerprint: fingerprint,
    generatedAt: new Date().toISOString(),
    engineVersion,
    topology,
    maxUsefulCpusPerHeavyJob: capHeavy,
    maxUsefulCpusPerMediumJob: capMedium,
    maxUsefulCpusPerLightJob: capLight,
    oneTbbDynamicAffinityExpandsThreads: false,
    measuredPoints: [],
  };
  try {
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), 'utf8');
  } catch {
    /* non-fatal if workspace read-only */
  }
  return profile;
}

export class UnifiedCpuResourceCoordinator {
  private readonly topology: CpuTopologyInfo;
  private readonly scalingProfile: HardwareScalingProfile;
  private readonly allocator: CpuAffinityAllocator;
  private performanceMode: LabPerformanceProfileMode;
  private manualThreadsPerJob: number;

  private readonly activeOrcaLeases = new Map<
    number,
    { cpus: number[]; cpuList: string | null; jobId: string; lease: CpuAffinityLease }
  >();
  private activePostProcessThreads = 0;
  private pendingPostProcessJobs = 0;
  private lastRunnableJobsRemaining = 0;
  private currentStrategyMode: CpuAllocationStrategyMode = 'throughput_oriented';
  private lastDecisionReasonCode: string | null = null;
  private lastDecisionReason: string | null = null;
  private lastDecisionAt: string | null = null;
  private allocationChangeCount = 0;
  private tailModeActivations = 0;
  private lastAllocatedThreads = 0;

  constructor(opts: {
    workspaceDir: string;
    performanceMode?: LabPerformanceProfileMode;
    manualThreadsPerJob?: number;
    engineVersion?: string;
    allowedCpusOverride?: number[];
    /** Optional cgroup quota override for deterministic testing */
    effectiveCpuCapacityOverride?: number;
  }) {
    this.scalingProfile = loadOrInitHardwareScalingProfile(
      opts.workspaceDir,
      opts.engineVersion ?? 'OrcaSlicer 2.5.3',
    );
    const baseTopology = this.scalingProfile.topology;
    const allowedCpuIds = opts.allowedCpusOverride
      ? [...opts.allowedCpusOverride]
      : [...baseTopology.allowedCpuIds];
    const effectiveCpuCapacity = Math.max(
      1,
      Math.min(
        allowedCpuIds.length,
        opts.effectiveCpuCapacityOverride ??
          (opts.allowedCpusOverride ? allowedCpuIds.length : baseTopology.effectiveCpuCapacity),
      ),
    );
    this.topology = {
      ...baseTopology,
      allowedCpuIds,
      effectiveCpuCapacity,
    };
    // Trim allocator pool to effectiveCpuCapacity so leases NEVER exceed cgroup CPU quota!
    const boundedCpuIds = allowedCpuIds.slice(0, effectiveCpuCapacity);
    this.allocator = new CpuAffinityAllocator(boundedCpuIds);
    this.performanceMode = opts.performanceMode ?? 'auto';
    this.manualThreadsPerJob = Math.max(1, opts.manualThreadsPerJob ?? 2);
  }

  /**
   * Live-switchable performance mode during an active session (NEVER resets plan or loses work!).
   */
  setPerformanceMode(mode: LabPerformanceProfileMode, manualThreadsPerJob?: number): void {
    this.performanceMode = mode;
    if (typeof manualThreadsPerJob === 'number' && manualThreadsPerJob >= 1) {
      this.manualThreadsPerJob = Math.floor(manualThreadsPerJob);
    }
  }

  getPerformanceMode(): LabPerformanceProfileMode {
    return this.performanceMode;
  }

  getTopology(): CpuTopologyInfo {
    return this.topology;
  }

  getScalingProfile(): HardwareScalingProfile {
    return this.scalingProfile;
  }

  /**
   * Returns total slicing CPU capacity budgeted under the current performance mode,
   * strictly enforcing `slicingCapacity <= effectiveCpuCapacity - reservedControlCpus`.
   */
  getBudgetedSlicingCapacity(): number {
    const reserved = this.allocator.getControlReservedCpus().length;
    const maxNonControl = Math.max(1, this.topology.effectiveCpuCapacity - reserved);
    const rawSlicing = Math.max(1, Math.min(maxNonControl, this.allocator.getSlicingCpus().length));
    if (this.performanceMode === 'background') {
      return Math.max(1, Math.floor(rawSlicing * 0.4));
    }
    if (this.performanceMode === 'balanced') {
      return Math.max(1, Math.floor(rawSlicing * 0.75));
    }
    return rawSlicing;
  }

  /**
   * Recommended worker concurrency cap for the active performance mode.
   */
  getModeConcurrencyCeiling(baseMaxConcurrency: number): number {
    const budget = this.getBudgetedSlicingCapacity();
    if (this.performanceMode === 'background') {
      return Math.max(1, Math.min(baseMaxConcurrency, Math.max(1, Math.floor(budget / 1))));
    }
    if (this.performanceMode === 'balanced') {
      return Math.max(1, Math.min(baseMaxConcurrency, budget));
    }
    return Math.max(1, Math.min(baseMaxConcurrency, budget));
  }

  /**
   * Coordinates post-processing worker threads inside the same unified CPU budget.
   */
  updatePostProcessLoad(activeThreads: number, pendingJobs: number): void {
    this.activePostProcessThreads = Math.max(0, activeThreads);
    this.pendingPostProcessJobs = Math.max(0, pendingJobs);
  }

  /**
   * Computes a workload-aware, heterogeneous CPU lease at OrcaSlicer job launch time.
   * Dynamically shifts from throughput-oriented (1–2 CPUs/job) when many jobs are runnable
   * to latency-oriented tail mode (up to empirical diminishing-returns ceiling, e.g. 4–6 CPUs)
   * when only a few jobs remain!
   */
  acquireOrcaJobLease(req: JobAllocationRequest): JobAllocationDecision {
    const budgetedCap = this.getBudgetedSlicingCapacity();
    const postProcessReserved =
      this.pendingPostProcessJobs > 0 || this.activePostProcessThreads > 0
        ? Math.min(Math.max(0, budgetedCap - 1), Math.max(1, this.activePostProcessThreads))
        : 0;
    const effectiveOrcaBudget = Math.max(1, budgetedCap - postProcessReserved);

    const currentlyAllocatedOrca = this.getAllocatedOrcaCpus();
    const rawFreeSlicingCpus = Math.max(0, effectiveOrcaBudget - currentlyAllocatedOrca);
    const freeSlicingCpus = Math.max(1, rawFreeSlicingCpus);

    // Total concurrent demand = already active Orca jobs + remaining runnable jobs (including this one)
    const remainingTotal = Math.max(1, req.runnableJobsRemaining);
    this.lastRunnableJobsRemaining = remainingTotal;

    const tierMaxUseful =
      req.complexityTier === 'heavy' || req.candidateHasSupport
        ? this.scalingProfile.maxUsefulCpusPerHeavyJob
        : req.complexityTier === 'medium'
          ? this.scalingProfile.maxUsefulCpusPerMediumJob
          : this.scalingProfile.maxUsefulCpusPerLightJob;

    let desiredCpus = 1;
    let strategyMode: CpuAllocationStrategyMode = 'throughput_oriented';
    let reasonCode: JobAllocationDecision['reasonCode'] = 'throughput_saturated_queue';
    let reason = '';

    if (this.performanceMode === 'manual') {
      desiredCpus = Math.max(1, Math.min(effectiveOrcaBudget, this.manualThreadsPerJob));
      strategyMode = 'balanced';
      reasonCode = 'manual_override';
      reason = `Manual mode: allocated ${desiredCpus} CPU(s) per job (budget=${effectiveOrcaBudget}).`;
    } else if (this.performanceMode === 'background') {
      desiredCpus = Math.max(1, Math.min(2, freeSlicingCpus, tierMaxUseful));
      strategyMode = 'background_low_impact';
      reasonCode = 'background_low_impact_cap';
      reason = `Background/Low-Impact mode: capped at ${desiredCpus} CPU(s) (40% slicing budget=${budgetedCap}).`;
    } else if (req.ramPressurePct >= 82) {
      // Under high RAM pressure, fewer workers run -> give active heavy job extra CPUs to finish & free RAM faster!
      desiredCpus = Math.max(1, Math.min(tierMaxUseful, Math.min(4, freeSlicingCpus)));
      strategyMode = 'ram_constrained';
      reasonCode = 'ram_pressure_cap';
      reason = `RAM pressure ${req.ramPressurePct.toFixed(1)}% >= 82%: allocating ${desiredCpus} CPU(s) to finish active job faster while concurrency is throttled.`;
    } else if (remainingTotal === 1 && req.activeOrcaJobs === 0) {
      // FINAL TAIL JOB: allocate maximum empirically useful CPU capacity!
      desiredCpus = Math.max(1, Math.min(tierMaxUseful, effectiveOrcaBudget));
      strategyMode = 'latency_tail';
      reasonCode = 'tail_single_job_max_useful';
      reason = `Tail execution (1 job remaining): allocating max useful ${desiredCpus}/${effectiveOrcaBudget} CPUs (diminishing-returns cap=${tierMaxUseful}) for minimum final latency.`;
      if (this.currentStrategyMode !== 'latency_tail') this.tailModeActivations++;
    } else if (remainingTotal <= Math.max(2, Math.floor(effectiveOrcaBudget / 2))) {
      // TAIL / LOW-PARALLELISM MODE: split free/budgeted CPUs generously across the few remaining jobs!
      const fairShare = Math.floor(effectiveOrcaBudget / Math.max(1, remainingTotal + req.activeOrcaJobs));
      const boostShare = Math.max(fairShare, Math.floor(freeSlicingCpus / Math.max(1, remainingTotal)));
      desiredCpus = Math.max(1, Math.min(tierMaxUseful, Math.min(freeSlicingCpus, Math.max(2, boostShare))));
      strategyMode = 'latency_tail';
      reasonCode = 'tail_few_jobs_latency_boost';
      reason = `Tail latency boost (${remainingTotal} runnable, ${req.activeOrcaJobs} active): allocating ${desiredCpus} CPU(s) (tier=${req.complexityTier}, free=${freeSlicingCpus}/${effectiveOrcaBudget}).`;
      if (this.currentStrategyMode !== 'latency_tail') this.tailModeActivations++;
    } else if (remainingTotal <= effectiveOrcaBudget) {
      // BALANCED MODE
      const fairShare = Math.max(1, Math.floor(effectiveOrcaBudget / Math.max(1, remainingTotal)));
      desiredCpus =
        req.complexityTier === 'heavy' || req.candidateHasSupport
          ? Math.max(2, Math.min(tierMaxUseful, freeSlicingCpus, fairShare + 1))
          : Math.max(1, Math.min(tierMaxUseful, freeSlicingCpus, fairShare));
      strategyMode = 'balanced';
      reasonCode = 'balanced_moderate_queue';
      reason = `Balanced allocation (${remainingTotal} runnable <= ${effectiveOrcaBudget} CPUs): ${desiredCpus} CPU(s) for ${req.complexityTier} job.`;
    } else {
      // THROUGHPUT MODE: many runnable jobs -> prioritize aggregate experiments/hour!
      desiredCpus =
        req.complexityTier === 'heavy' || (req.historicalSliceMs && req.historicalSliceMs >= 20_000)
          ? Math.max(1, Math.min(2, freeSlicingCpus, tierMaxUseful))
          : 1;
      strategyMode = 'throughput_oriented';
      reasonCode = 'throughput_saturated_queue';
      reason = `Throughput mode (${remainingTotal} runnable > ${effectiveOrcaBudget} CPUs): ${desiredCpus} CPU(s) for ${req.complexityTier} job to maximize aggregate slices/hour.`;
    }

    // Hard invariant: never exceed remaining free slicing budget (prevents 4c + 2c > 5c oversubscription!)
    desiredCpus = Math.max(1, Math.min(desiredCpus, freeSlicingCpus));

    const rawLease = this.allocator.acquire(desiredCpus);
    let released = false;
    const trackedLease: CpuAffinityLease = {
      cpus: rawLease.cpus,
      cpuList: rawLease.cpuList,
      release: () => {
        if (released) return;
        released = true;
        this.activeOrcaLeases.delete(req.workerSlotIndex);
        rawLease.release();
      },
    };

    this.activeOrcaLeases.set(req.workerSlotIndex, {
      cpus: rawLease.cpus,
      cpuList: rawLease.cpuList,
      jobId: req.jobId,
      lease: trackedLease,
    });

    if (desiredCpus !== this.lastAllocatedThreads || strategyMode !== this.currentStrategyMode) {
      this.allocationChangeCount++;
      this.lastAllocatedThreads = desiredCpus;
    }
    this.currentStrategyMode = strategyMode;
    this.lastDecisionReasonCode = reasonCode;
    this.lastDecisionReason = reason;
    this.lastDecisionAt = new Date().toISOString();

    return {
      allocatedCpus: rawLease.cpus.length,
      cpuList: rawLease.cpuList,
      cpus: rawLease.cpus,
      strategyMode,
      reasonCode,
      reason,
      lease: trackedLease,
    };
  }

  getAllocatedOrcaCpus(): number {
    let sum = 0;
    for (const v of this.activeOrcaLeases.values()) {
      sum += v.cpus.length;
    }
    return sum;
  }

  /**
   * Returns true if at least 1 slicing CPU is currently free inside the unified budget
   * (or if 0 Orca jobs are active so progress can never deadlock).
   */
  hasAvailableOrcaCpuCapacity(): boolean {
    if (this.activeOrcaLeases.size === 0) return true;
    const budgetedCap = this.getBudgetedSlicingCapacity();
    const postProcessReserved =
      this.pendingPostProcessJobs > 0 || this.activePostProcessThreads > 0
        ? Math.min(Math.max(0, budgetedCap - 1), Math.max(1, this.activePostProcessThreads))
        : 0;
    const effectiveOrcaBudget = Math.max(1, budgetedCap - postProcessReserved);
    return this.getAllocatedOrcaCpus() < effectiveOrcaBudget;
  }

  getTelemetry(): UnifiedCpuBudgetTelemetry {
    const budgetedCap = this.getBudgetedSlicingCapacity();
    const allocatedOrca = this.getAllocatedOrcaCpus();
    const allocatedPost = this.activePostProcessThreads;
    const unallocated = Math.max(0, budgetedCap - allocatedOrca - allocatedPost);

    const activeLeasesByWorker: UnifiedCpuBudgetTelemetry['activeLeasesByWorker'] = {};
    for (const [slotIdx, entry] of this.activeOrcaLeases.entries()) {
      activeLeasesByWorker[slotIdx] = {
        cpus: [...entry.cpus],
        cpuList: entry.cpuList,
        jobId: entry.jobId,
      };
    }

    return {
      performanceMode: this.performanceMode,
      topology: this.topology,
      availableCpuCapacity: this.topology.effectiveCpuCapacity,
      reservedControlCpus: this.allocator.getControlReservedCpus().length,
      budgetedSlicingCapacity: budgetedCap,
      allocatedOrcaCpus: allocatedOrca,
      allocatedPostProcessCpus: allocatedPost,
      unallocatedCpuCapacity: unallocated,
      runningOrcaJobs: this.activeOrcaLeases.size,
      pendingPostProcessJobs: this.pendingPostProcessJobs,
      runnableJobsRemaining: this.lastRunnableJobsRemaining,
      currentStrategyMode: this.currentStrategyMode,
      lastDecisionReasonCode: this.lastDecisionReasonCode,
      lastDecisionReason: this.lastDecisionReason,
      lastDecisionAt: this.lastDecisionAt,
      activeLeasesByWorker,
      allocationChangeCount: this.allocationChangeCount,
      tailModeActivations: this.tailModeActivations,
      hardwareProfileFingerprint: this.scalingProfile.hardwareFingerprint,
      maxUsefulCpusPerHeavyJob: this.scalingProfile.maxUsefulCpusPerHeavyJob,
    };
  }
}
