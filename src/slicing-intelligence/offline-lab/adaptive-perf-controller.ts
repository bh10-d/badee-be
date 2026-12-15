import * as fs from 'fs';
import * as os from 'os';
import { probeRuntimeHardware, type RuntimeHardwareProfile } from './auto-perf-tuner.service';

/**
 * Runtime Adaptive Performance Controller & Lease-Based CPU Affinity Allocator
 * (CPU-First Performance Strategy — Priorities 3, 4, 5, 6, 7).
 *
 * Monitors live end-to-end effective throughput, STL complexity mix, RAM pressure, and CPU load
 * over a rolling window and dynamically adjusts BOTH `(targetConcurrency, threadsPerJob)` at
 * SAFE JOB BOUNDARIES — NEVER terminates an active OrcaSlicer job!
 *
 * Key guarantees:
 *  - Simultaneous adjustment of workers AND threads/job (gives heavy STLs more threads when
 *    concurrency steps down; rebalances back when light/medium workload resumes).
 *  - Automatic concurrency recovery (scale-back-up) after heavy workloads or transient RAM spikes
 *    subside — NO permanent latch that traps concurrency at low levels forever.
 *  - Workload-aware comparison so heavy STLs arriving in the window do not falsely trigger
 *    permanent throughput-regression lockouts.
 *  - Lease-based disjoint CPU affinity allocation respecting Linux cgroup `cpuset.cpus.effective`.
 */

export type StlComplexityTier = 'light' | 'medium' | 'heavy';

export function classifyStlComplexity(input: {
  stlBytes: number;
  triangleCount?: number;
  observedSliceMs?: number | null;
}): StlComplexityTier {
  const { stlBytes, triangleCount = 0, observedSliceMs = null } = input;
  if (
    (observedSliceMs !== null && observedSliceMs >= 15_000) ||
    triangleCount >= 80_000 ||
    stlBytes >= 5 * 1024 * 1024
  ) {
    return 'heavy';
  }
  if (
    (observedSliceMs !== null && observedSliceMs >= 4_500) ||
    triangleCount >= 15_000 ||
    stlBytes >= 1 * 1024 * 1024
  ) {
    return 'medium';
  }
  return 'light';
}

export function parseLinuxCpuList(spec: string): number[] {
  const cpus = new Set<number>();
  for (const part of spec.trim().split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.split('-');
    if (range.length === 2) {
      const start = Number(range[0]);
      const end = Number(range[1]);
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start) {
        for (let c = start; c <= end && cpus.size < 256; c++) cpus.add(c);
      }
    } else {
      const single = Number(trimmed);
      if (Number.isInteger(single) && single >= 0) cpus.add(single);
    }
  }
  return [...cpus].sort((a, b) => a - b);
}

/**
 * Discovers the exact set of CPU IDs this process is allowed to run on (respecting Linux cgroup
 * cpuset and sched_getaffinity masks so `taskset -c` never pins to a disallowed CPU).
 */
export function detectAllowedCpuIds(fallbackCoreCount?: number): number[] {
  if (process.platform === 'linux') {
    for (const p of [
      '/sys/fs/cgroup/cpuset.cpus.effective',
      '/sys/fs/cgroup/cpuset/cpuset.effective_cpus',
    ]) {
      try {
        if (fs.existsSync(p)) {
          const parsed = parseLinuxCpuList(fs.readFileSync(p, 'utf8'));
          if (parsed.length > 0) return parsed;
        }
      } catch {
        /* ignore restricted cgroup */
      }
    }
    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const match = /^Cpus_allowed_list:\s*(.+)$/m.exec(status);
      if (match?.[1]) {
        const parsed = parseLinuxCpuList(match[1]);
        if (parsed.length > 0) return parsed;
      }
    } catch {
      /* ignore */
    }
  }
  const n = Math.max(1, fallbackCoreCount ?? os.cpus().length);
  return Array.from({ length: n }, (_, i) => i);
}

export interface CpuAffinityLease {
  cpus: number[];
  cpuList: string | null;
  release: () => void;
}

/**
 * Lease-based disjoint CPU core allocator for heterogeneous concurrent OrcaSlicer jobs.
 * Assigns non-overlapping CPU sets (e.g. heavy job -> 4 cores, light jobs -> 1 core each)
 * from the process's actual allowed CPU set and releases them immediately on job completion.
 */
export class CpuAffinityAllocator {
  private readonly allowedCpus: number[];
  private readonly slicingCpus: number[];
  private readonly controlReservedCpus: number[];
  private readonly refCounts = new Map<number, number>();

  constructor(allowedCpus?: number[], opts?: { reserveControlCores?: number }) {
    const list = allowedCpus && allowedCpus.length > 0 ? [...new Set(allowedCpus)] : detectAllowedCpuIds();
    this.allowedCpus = list.sort((a, b) => a - b);
    // Phase 11.5 P0: Reserve 1 CPU core for Node control plane (heartbeat, event loop, SQLite, signals)
    // when >= 4 cores are available so OrcaSlicer taskset jobs never starve control responsiveness!
    const reserveCount =
      opts?.reserveControlCores !== undefined
        ? Math.max(0, Math.min(this.allowedCpus.length - 1, opts.reserveControlCores))
        : this.allowedCpus.length >= 4
          ? 1
          : 0;
    this.controlReservedCpus = this.allowedCpus.slice(0, reserveCount);
    this.slicingCpus = this.allowedCpus.slice(reserveCount);
    for (const c of this.slicingCpus) this.refCounts.set(c, 0);
  }

  getAllowedCpus(): number[] {
    return [...this.allowedCpus];
  }

  getControlReservedCpus(): number[] {
    return [...this.controlReservedCpus];
  }

  getSlicingCpus(): number[] {
    return [...this.slicingCpus];
  }

  getActiveLeasedCoreCount(): number {
    let leased = 0;
    for (const count of this.refCounts.values()) {
      if (count > 0) leased++;
    }
    return leased;
  }

  acquire(requestedThreads: number): CpuAffinityLease {
    const pool = this.slicingCpus.length > 0 ? this.slicingCpus : this.allowedCpus;
    const total = pool.length;
    const width = Math.max(1, Math.min(total, Math.floor(requestedThreads || 1)));
    // Sort by lowest current usage first, then CPU index for cache locality
    const ranked = [...pool].sort((a, b) => {
      const diff = (this.refCounts.get(a) ?? 0) - (this.refCounts.get(b) ?? 0);
      return diff !== 0 ? diff : a - b;
    });
    const picked = ranked.slice(0, width).sort((a, b) => a - b);
    for (const c of picked) {
      this.refCounts.set(c, (this.refCounts.get(c) ?? 0) + 1);
    }
    let released = false;
    return {
      cpus: picked,
      // Always emit explicit cpuList when control cores are reserved so Orca never spills onto core 0!
      cpuList: width >= this.allowedCpus.length ? null : picked.join(','),
      release: () => {
        if (released) return;
        released = true;
        for (const c of picked) {
          this.refCounts.set(c, Math.max(0, (this.refCounts.get(c) ?? 0) - 1));
        }
      },
    };
  }
}

export interface AdaptiveControllerConfig {
  mode: 'auto' | 'manual';
  initialConcurrency: number;
  initialThreadsPerJob: number;
  minConcurrency?: number;
  maxConcurrency?: number;
  warmupMinSamples?: number;
  warmupMinSec?: number;
  cooldownSec?: number;
  cooldownMinSamples?: number;
  rollingWindowSize?: number;
  ramHighWaterPct?: number;
  ramSafeScaleUpPct?: number;
  /** Optional deterministic load provider for testing */
  loadAvg1mProvider?: () => number;
}

export type ThroughputDiagnosticCategory =
  | 'healthy'
  | 'slow_slicing'
  | 'insufficient_runnable_work'
  | 'dependency_constrained'
  | 'excessive_concurrency'
  | 'cpu_underutilization'
  | 'ram_pressure'
  | 'post_processing_bottleneck';

export interface CompletedAttemptSample {
  completedAtMs: number;
  endToEndMs: number;
  orcaSliceMs: number;
  orcaInvoked: boolean;
  effective: boolean;
  isBaseline: boolean;
  rssMb: number;
  systemRamUsedPct: number;
  complexityTier?: StlComplexityTier;
  /** Phase 11.5.1: Remaining runnable jobs so controller distinguishes tail starvation from contention */
  runnableJobsRemaining?: number;
  pendingPostProcessJobs?: number;
}

export interface AdaptiveAdjustmentEvent {
  at: string;
  previousConcurrency: number;
  newConcurrency: number;
  previousThreadsPerJob: number;
  newThreadsPerJob: number;
  diagnosticCategory?: ThroughputDiagnosticCategory;
  reason: string;
  rollingAttemptsPerMin: number;
  rollingEffectivePerMin: number;
  systemRamUsedPct: number;
  cpuLoad1m: number;
}

export interface AdaptiveControllerTelemetry {
  mode: 'auto' | 'manual';
  targetConcurrency: number;
  threadsPerJob: number;
  heavyThreadsPerJob: number;
  lightThreadsPerJob: number;
  maxConcurrentHeavy: number;
  minConcurrency: number;
  maxConcurrency: number;
  rollingAttemptsPerMin: number;
  rollingActualOrcaPerMin: number;
  rollingEffectivePerMin: number;
  rollingBaselineCoveragePerMin: number;
  medianEndToEndSec: number | null;
  p90EndToEndSec: number | null;
  recentHeavyRatio: number;
  lastSystemRamUsedPct: number;
  diagnosticCategory?: ThroughputDiagnosticCategory;
  lastAdjustmentReason: string | null;
  lastAdjustedAt: string | null;
  adjustmentCount: number;
  recoveryScaleUpCount: number;
  history: AdaptiveAdjustmentEvent[];
}

export function computeRecommendedThreadsForConcurrency(
  concurrency: number,
  effectiveCores: number,
  tier: StlComplexityTier = 'medium',
): number {
  const ratio = Math.floor(effectiveCores / Math.max(1, concurrency));
  if (tier === 'light') {
    return Math.max(1, Math.min(2, ratio));
  }
  if (tier === 'heavy') {
    // Heavy STLs benefit from higher per-job TBB threads (up to 6 cores) when concurrency is bounded
    return Math.max(1, Math.min(6, Math.max(2, ratio)));
  }
  return Math.max(1, Math.min(4, ratio));
}

export class AdaptivePerformanceController {
  private readonly mode: 'auto' | 'manual';
  private readonly hw: RuntimeHardwareProfile;
  private readonly minConcurrency: number;
  private readonly maxConcurrency: number;
  private readonly warmupMinSamples: number;
  private readonly warmupMinSec: number;
  private readonly cooldownSec: number;
  private readonly cooldownMinSamples: number;
  private readonly rollingWindowSize: number;
  private readonly ramHighWaterPct: number;
  private readonly ramSafeScaleUpPct: number;
  private readonly loadAvg1mProvider: () => number;

  private targetConcurrency: number;
  private threadsPerJob: number;
  private readonly startedAtMs: number;
  private lastAdjustedAtMs = 0;
  private samplesSinceLastAdjust = 0;
  private lastEpochEffectivePerMin = 0;
  private lastEpochHeavyRatio = 0;
  private scaleUpBackoffUntilMs = 0;
  private scaledDownDueToPressureOrHeavy = false;
  private recoveryScaleUpCount = 0;
  private lastSystemRamUsedPct = 0;
  private lastDiagnosticCategory: ThroughputDiagnosticCategory = 'healthy';
  private lastAdjustmentReason: string | null = null;
  private lastAdjustedAt: string | null = null;
  private readonly samples: CompletedAttemptSample[] = [];
  private readonly history: AdaptiveAdjustmentEvent[] = [];

  constructor(cfg: AdaptiveControllerConfig, hardwareOverride?: RuntimeHardwareProfile) {
    this.hw = hardwareOverride ?? probeRuntimeHardware();
    this.mode = cfg.mode;
    const ramBoundMax = Math.max(1, Math.min(10, Math.floor((this.hw.effectiveRamMb * 0.8) / 850)));
    const cpuBoundMax = Math.max(1, Math.min(10, this.hw.effectiveCpuCores));
    this.minConcurrency = Math.max(1, cfg.minConcurrency ?? 1);
    this.maxConcurrency = Math.max(
      this.minConcurrency,
      Math.min(cfg.maxConcurrency ?? Math.min(ramBoundMax, cpuBoundMax), cpuBoundMax),
    );
    this.targetConcurrency = Math.max(
      this.minConcurrency,
      Math.min(this.maxConcurrency, Math.floor(cfg.initialConcurrency || 1)),
    );
    this.threadsPerJob = Math.max(
      1,
      Math.min(
        6,
        Math.floor(
          cfg.initialThreadsPerJob ||
            computeRecommendedThreadsForConcurrency(this.targetConcurrency, this.hw.effectiveCpuCores),
        ),
      ),
    );
    this.warmupMinSamples = cfg.warmupMinSamples ?? 6;
    this.warmupMinSec = cfg.warmupMinSec ?? 25;
    this.cooldownSec = cfg.cooldownSec ?? 45;
    this.cooldownMinSamples = cfg.cooldownMinSamples ?? 6;
    this.rollingWindowSize = cfg.rollingWindowSize ?? 24;
    this.ramHighWaterPct = cfg.ramHighWaterPct ?? 82;
    this.ramSafeScaleUpPct = cfg.ramSafeScaleUpPct ?? 72;
    this.loadAvg1mProvider = cfg.loadAvg1mProvider ?? (() => os.loadavg()[0] ?? 0);
    this.startedAtMs = Date.now();
  }

  getTargetConcurrency(): number {
    return this.targetConcurrency;
  }

  getThreadsPerJob(): number {
    return this.threadsPerJob;
  }

  /**
   * Returns tier-specific thread allocation so heavy STLs get higher TBB thread budgets while
   * light STLs stay compact for peak parallel throughput.
   */
  getThreadsForTier(tier: StlComplexityTier): number {
    if (this.mode === 'manual') {
      if (tier === 'heavy') {
        return Math.max(
          this.threadsPerJob,
          Math.min(6, Math.floor(this.hw.effectiveCpuCores / Math.max(1, this.getMaxConcurrentHeavy()))),
        );
      }
      return this.threadsPerJob;
    }
    if (tier === 'light') {
      return Math.max(1, Math.min(2, this.threadsPerJob));
    }
    if (tier === 'heavy') {
      const heavyBudget = Math.floor(this.hw.effectiveCpuCores / Math.max(1, this.getMaxConcurrentHeavy() + 1));
      return Math.max(this.threadsPerJob, Math.min(6, Math.max(2, heavyBudget)));
    }
    return this.threadsPerJob;
  }

  /**
   * Limits concurrent heavy STLs so heavy meshes never all pile up simultaneously and trigger OOM,
   * while remaining worker slots keep processing light/medium STLs concurrently.
   */
  getMaxConcurrentHeavy(): number {
    if (this.targetConcurrency <= 2) return 1;
    if (this.lastSystemRamUsedPct >= this.ramSafeScaleUpPct) return 1;
    return Math.max(1, Math.floor(this.targetConcurrency / 2));
  }

  private computeRecentHeavyRatio(): number {
    const recent = this.samples.slice(-Math.min(8, this.rollingWindowSize));
    if (recent.length === 0) return 0;
    const heavyCount = recent.filter((s) => s.complexityTier === 'heavy').length;
    return Math.round((heavyCount / recent.length) * 100) / 100;
  }

  /**
   * Records a completed job at a SAFE BOUNDARY and evaluates whether `(concurrency, threadsPerJob)`
   * should adapt. Supports both scale-down under heavy/RAM pressure and automatic recovery scale-up
   * once heavy workload subsides.
   */
  recordCompletion(sample: CompletedAttemptSample, nowMs = Date.now()): AdaptiveAdjustmentEvent | null {
    this.samples.push(sample);
    if (this.samples.length > this.rollingWindowSize * 2) {
      this.samples.splice(0, this.samples.length - this.rollingWindowSize * 2);
    }
    this.samplesSinceLastAdjust++;
    this.lastSystemRamUsedPct = sample.systemRamUsedPct;

    if (this.mode !== 'auto') return null;

    const elapsedSec = (nowMs - this.startedAtMs) / 1000;
    const telemetry = this.getTelemetry(nowMs);
    const load1m = this.loadAvg1mProvider();
    const recentHeavyRatio = telemetry.recentHeavyRatio;

    // Classify current throughput/bottleneck diagnostic cleanly (Phase 11.5.1 Section 11)
    if (sample.systemRamUsedPct >= this.ramHighWaterPct) {
      this.lastDiagnosticCategory = 'ram_pressure';
    } else if ((sample.pendingPostProcessJobs ?? 0) >= 3) {
      this.lastDiagnosticCategory = 'post_processing_bottleneck';
    } else if (
      sample.runnableJobsRemaining !== undefined &&
      sample.runnableJobsRemaining <= Math.max(2, this.targetConcurrency)
    ) {
      this.lastDiagnosticCategory = 'insufficient_runnable_work';
    } else if (recentHeavyRatio >= 0.5 && load1m >= this.hw.effectiveCpuCores * 0.9) {
      this.lastDiagnosticCategory = 'slow_slicing';
    } else if (load1m < this.hw.effectiveCpuCores * 0.65) {
      this.lastDiagnosticCategory = 'cpu_underutilization';
    } else {
      this.lastDiagnosticCategory = 'healthy';
    }

    // 1. Emergency RAM pressure scale-down applies immediately at safe boundary (never waits for warmup!)
    //    Simultaneously increases threadsPerJob so remaining workers utilize freed cores to finish heavy STLs faster!
    if (
      sample.systemRamUsedPct >= this.ramHighWaterPct &&
      this.targetConcurrency > this.minConcurrency &&
      (nowMs - this.lastAdjustedAtMs) / 1000 >= 12
    ) {
      const nextConc = this.targetConcurrency - 1;
      const nextThreads = computeRecommendedThreadsForConcurrency(
        nextConc,
        this.hw.effectiveCpuCores,
        recentHeavyRatio >= 0.4 ? 'heavy' : 'medium',
      );
      this.scaledDownDueToPressureOrHeavy = true;
      this.scaleUpBackoffUntilMs = nowMs + this.cooldownSec * 1000;
      return this.applyAdjustment(
        nextConc,
        nextThreads,
        `RAM pressure high (${sample.systemRamUsedPct.toFixed(1)}% >= ${this.ramHighWaterPct}%) — scaling concurrency ${this.targetConcurrency}->${nextConc} and boosting threads/job ${this.threadsPerJob}->${nextThreads} at safe boundary.`,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    // 2. Respect warm-up and cooldown hysteresis for throughput/workload-driven tuning
    if (this.samples.length < this.warmupMinSamples || elapsedSec < this.warmupMinSec) {
      return null;
    }
    if (
      this.lastAdjustedAtMs > 0 &&
      ((nowMs - this.lastAdjustedAtMs) / 1000 < this.cooldownSec ||
        this.samplesSinceLastAdjust < this.cooldownMinSamples)
    ) {
      return null;
    }

    const curEffPerMin =
      telemetry.rollingEffectivePerMin > 0
        ? telemetry.rollingEffectivePerMin
        : telemetry.rollingAttemptsPerMin;
    if (curEffPerMin <= 0) return null;

    // 3. Heavy-STL workload rebalance: when >=50% recent jobs are heavy and system is under CPU/RAM pressure,
    //    shift from high-worker/low-thread to fewer-worker/higher-thread simultaneously!
    const cpuSaturated = load1m >= this.hw.effectiveCpuCores * 0.95;
    const ramElevated = sample.systemRamUsedPct >= this.ramSafeScaleUpPct;
    if (
      recentHeavyRatio >= 0.5 &&
      (cpuSaturated || ramElevated) &&
      this.targetConcurrency > Math.max(this.minConcurrency, 2)
    ) {
      const nextConc = this.targetConcurrency - 1;
      const nextThreads = computeRecommendedThreadsForConcurrency(
        nextConc,
        this.hw.effectiveCpuCores,
        'heavy',
      );
      this.scaledDownDueToPressureOrHeavy = true;
      this.scaleUpBackoffUntilMs = nowMs + this.cooldownSec * 1000;
      return this.applyAdjustment(
        nextConc,
        nextThreads,
        `Heavy STL burst (heavyRatio=${Math.round(recentHeavyRatio * 100)}%, load1m=${load1m.toFixed(1)}/${this.hw.effectiveCpuCores}, RAM=${sample.systemRamUsedPct.toFixed(1)}%) — rebalancing workers ${this.targetConcurrency}->${nextConc} and threads/job ${this.threadsPerJob}->${nextThreads}.`,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    // 4. Contention-driven throughput degradation after a prior scale-up
    //    (NEVER triggers during batch tail when runnable work is scarce or workload just got heavier!)
    const hasSufficientRunnableWork =
      sample.runnableJobsRemaining === undefined || sample.runnableJobsRemaining > this.targetConcurrency;
    if (
      hasSufficientRunnableWork &&
      this.lastEpochEffectivePerMin > 0 &&
      recentHeavyRatio <= this.lastEpochHeavyRatio + 0.15 &&
      curEffPerMin < this.lastEpochEffectivePerMin * 0.85 &&
      this.targetConcurrency > this.minConcurrency
    ) {
      this.lastDiagnosticCategory = 'excessive_concurrency';
      const nextConc = this.targetConcurrency - 1;
      const nextThreads = computeRecommendedThreadsForConcurrency(
        nextConc,
        this.hw.effectiveCpuCores,
        recentHeavyRatio >= 0.4 ? 'heavy' : 'medium',
      );
      this.scaledDownDueToPressureOrHeavy = true;
      // Temporary backoff (2x cooldown) instead of permanent lockout so future workload shifts can recover!
      this.scaleUpBackoffUntilMs = nowMs + this.cooldownSec * 2 * 1000;
      this.lastEpochEffectivePerMin = 0;
      return this.applyAdjustment(
        nextConc,
        nextThreads,
        `Effective throughput dropped on comparable mix (${curEffPerMin.toFixed(1)} vs ${this.lastEpochEffectivePerMin.toFixed(1)} eff/min) — stepping down workers ${this.targetConcurrency}->${nextConc}, threads/job ${this.threadsPerJob}->${nextThreads}.`,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    // 5. Scale UP (including automatic RECOVERY after heavy workload or RAM pressure ends!)
    const cpuUnderutilized = load1m < this.hw.effectiveCpuCores * 0.85;
    const ramSafe = sample.systemRamUsedPct < this.ramSafeScaleUpPct;
    const backoffExpired = nowMs >= this.scaleUpBackoffUntilMs;
    const heavySubsided = recentHeavyRatio < 0.35;

    if (
      hasSufficientRunnableWork &&
      backoffExpired &&
      cpuUnderutilized &&
      ramSafe &&
      heavySubsided &&
      this.targetConcurrency < this.maxConcurrency
    ) {
      this.lastEpochEffectivePerMin = curEffPerMin;
      this.lastEpochHeavyRatio = recentHeavyRatio;
      const nextConc = this.targetConcurrency + 1;
      const nextThreads = computeRecommendedThreadsForConcurrency(
        nextConc,
        this.hw.effectiveCpuCores,
        recentHeavyRatio === 0 ? 'light' : 'medium',
      );
      const isRecovery = this.scaledDownDueToPressureOrHeavy;
      if (isRecovery) {
        this.recoveryScaleUpCount++;
        if (nextConc >= this.maxConcurrency) {
          this.scaledDownDueToPressureOrHeavy = false;
        }
      }
      const reason = isRecovery
        ? `Heavy workload/pressure subsided (heavyRatio=${Math.round(recentHeavyRatio * 100)}%, load1m=${load1m.toFixed(1)}/${this.hw.effectiveCpuCores}, RAM=${sample.systemRamUsedPct.toFixed(1)}%) — recovering concurrency ${this.targetConcurrency}->${nextConc}, threads/job ${this.threadsPerJob}->${nextThreads}.`
        : `CPU & RAM headroom available (load1m=${load1m.toFixed(1)}/${this.hw.effectiveCpuCores}, RAM=${sample.systemRamUsedPct.toFixed(1)}%) — scaling up concurrency ${this.targetConcurrency}->${nextConc}, threads/job ${this.threadsPerJob}->${nextThreads}.`;
      return this.applyAdjustment(
        nextConc,
        nextThreads,
        reason,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    return null;
  }

  private applyAdjustment(
    nextConcurrency: number,
    nextThreads: number,
    reason: string,
    telemetry: AdaptiveControllerTelemetry,
    ramPct: number,
    load1m: number,
    nowMs: number,
  ): AdaptiveAdjustmentEvent {
    const evt: AdaptiveAdjustmentEvent = {
      at: new Date(nowMs).toISOString(),
      previousConcurrency: this.targetConcurrency,
      newConcurrency: nextConcurrency,
      previousThreadsPerJob: this.threadsPerJob,
      newThreadsPerJob: nextThreads,
      diagnosticCategory: this.lastDiagnosticCategory,
      reason,
      rollingAttemptsPerMin: telemetry.rollingAttemptsPerMin,
      rollingEffectivePerMin: telemetry.rollingEffectivePerMin,
      systemRamUsedPct: Math.round(ramPct * 10) / 10,
      cpuLoad1m: Math.round(load1m * 100) / 100,
    };
    this.targetConcurrency = nextConcurrency;
    this.threadsPerJob = nextThreads;
    this.lastAdjustedAtMs = nowMs;
    this.samplesSinceLastAdjust = 0;
    this.lastAdjustmentReason = reason;
    this.lastAdjustedAt = evt.at;
    this.history.push(evt);
    if (this.history.length > 40) this.history.shift();
    return evt;
  }

  getTelemetry(nowMs = Date.now()): AdaptiveControllerTelemetry {
    const recent = this.samples.slice(-this.rollingWindowSize);
    let rollingAttemptsPerMin = 0;
    let rollingActualOrcaPerMin = 0;
    let rollingEffectivePerMin = 0;
    let rollingBaselineCoveragePerMin = 0;
    let medianEndToEndSec: number | null = null;
    let p90EndToEndSec: number | null = null;

    if (recent.length >= 2) {
      const spanSec = Math.max(1, (recent[recent.length - 1].completedAtMs - recent[0].completedAtMs) / 1000);
      const scale = 60 / spanSec;
      rollingAttemptsPerMin = Math.round(recent.length * scale * 10) / 10;
      rollingActualOrcaPerMin = Math.round(recent.filter((s) => s.orcaInvoked).length * scale * 10) / 10;
      rollingEffectivePerMin = Math.round(recent.filter((s) => s.effective).length * scale * 10) / 10;
      rollingBaselineCoveragePerMin = Math.round(recent.filter((s) => s.isBaseline).length * scale * 10) / 10;
    } else if (recent.length === 1) {
      const elapsedSec = Math.max(1, (nowMs - this.startedAtMs) / 1000);
      rollingAttemptsPerMin = Math.round((60 / elapsedSec) * 10) / 10;
      rollingActualOrcaPerMin = recent[0].orcaInvoked ? rollingAttemptsPerMin : 0;
      rollingEffectivePerMin = recent[0].effective ? rollingAttemptsPerMin : 0;
      rollingBaselineCoveragePerMin = recent[0].isBaseline ? rollingAttemptsPerMin : 0;
    }

    if (recent.length > 0) {
      const sorted = recent.map((s) => s.endToEndMs).sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const medMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      const p90Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
      medianEndToEndSec = Math.round((medMs / 1000) * 100) / 100;
      p90EndToEndSec = Math.round((p90Ms / 1000) * 100) / 100;
    }

    return {
      mode: this.mode,
      targetConcurrency: this.targetConcurrency,
      threadsPerJob: this.threadsPerJob,
      heavyThreadsPerJob: this.getThreadsForTier('heavy'),
      lightThreadsPerJob: this.getThreadsForTier('light'),
      maxConcurrentHeavy: this.getMaxConcurrentHeavy(),
      minConcurrency: this.minConcurrency,
      maxConcurrency: this.maxConcurrency,
      rollingAttemptsPerMin,
      rollingActualOrcaPerMin,
      rollingEffectivePerMin,
      rollingBaselineCoveragePerMin,
      medianEndToEndSec,
      p90EndToEndSec,
      recentHeavyRatio: this.computeRecentHeavyRatio(),
      lastSystemRamUsedPct: Math.round(this.lastSystemRamUsedPct * 10) / 10,
      diagnosticCategory: this.lastDiagnosticCategory,
      lastAdjustmentReason: this.lastAdjustmentReason,
      lastAdjustedAt: this.lastAdjustedAt,
      adjustmentCount: this.history.length,
      recoveryScaleUpCount: this.recoveryScaleUpCount,
      history: [...this.history],
    };
  }
}
