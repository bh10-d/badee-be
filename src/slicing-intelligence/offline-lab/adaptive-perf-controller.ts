import * as os from 'os';
import { probeRuntimeHardware, type RuntimeHardwareProfile } from './auto-perf-tuner.service';

/**
 * Runtime Adaptive Performance Controller (Portable Offline Lab V2 — Part B Section 4).
 *
 * Monitors live end-to-end throughput, latency, RAM pressure, and CPU load over a rolling sample
 * window and dynamically adjusts `(targetConcurrency, threadsPerJob)` strictly at SAFE JOB
 * BOUNDARIES — NEVER terminates an active OrcaSlicer job!
 *
 * Stability guards:
 *  - Warm-up window (min completed jobs + elapsed seconds) before first adjustment.
 *  - Cooldown window between consecutive adjustments.
 *  - Hysteresis thresholds so concurrency never oscillates on noisy STL mixes.
 *  - Memory ceiling guard scales down cleanly if workload shifts from light to heavy STLs.
 */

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
}

export interface CompletedAttemptSample {
  completedAtMs: number;
  endToEndMs: number;
  orcaSliceMs: number;
  orcaInvoked: boolean;
  effective: boolean;
  isBaseline: boolean;
  rssMb: number;
  systemRamUsedPct: number;
}

export interface AdaptiveAdjustmentEvent {
  at: string;
  previousConcurrency: number;
  newConcurrency: number;
  previousThreadsPerJob: number;
  newThreadsPerJob: number;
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
  minConcurrency: number;
  maxConcurrency: number;
  rollingAttemptsPerMin: number;
  rollingActualOrcaPerMin: number;
  rollingEffectivePerMin: number;
  rollingBaselineCoveragePerMin: number;
  medianEndToEndSec: number | null;
  p90EndToEndSec: number | null;
  lastAdjustmentReason: string | null;
  lastAdjustedAt: string | null;
  adjustmentCount: number;
  history: AdaptiveAdjustmentEvent[];
}

function computeRecommendedThreadsForConcurrency(concurrency: number, effectiveCores: number): number {
  const ratio = Math.floor(effectiveCores / Math.max(1, concurrency));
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

  private targetConcurrency: number;
  private threadsPerJob: number;
  private readonly startedAtMs: number;
  private lastAdjustedAtMs = 0;
  private samplesSinceLastAdjust = 0;
  private lastEpochThroughputPerMin = 0;
  private probedHigherAndWorse = false;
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
        4,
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
    this.startedAtMs = Date.now();
  }

  getTargetConcurrency(): number {
    return this.targetConcurrency;
  }

  getThreadsPerJob(): number {
    return this.threadsPerJob;
  }

  /**
   * Records a completed job at a SAFE BOUNDARY and evaluates whether concurrency/threads should adapt.
   */
  recordCompletion(sample: CompletedAttemptSample, nowMs = Date.now()): AdaptiveAdjustmentEvent | null {
    this.samples.push(sample);
    if (this.samples.length > this.rollingWindowSize * 2) {
      this.samples.splice(0, this.samples.length - this.rollingWindowSize * 2);
    }
    this.samplesSinceLastAdjust++;

    if (this.mode !== 'auto') return null;

    const elapsedSec = (nowMs - this.startedAtMs) / 1000;
    const telemetry = this.getTelemetry(nowMs);
    const load1m = os.loadavg()[0] ?? 0;

    // Emergency RAM pressure scale-down applies immediately at safe boundary (never waits for warmup!)
    if (
      sample.systemRamUsedPct >= this.ramHighWaterPct &&
      this.targetConcurrency > this.minConcurrency &&
      (nowMs - this.lastAdjustedAtMs) / 1000 >= 12
    ) {
      return this.applyAdjustment(
        this.targetConcurrency - 1,
        computeRecommendedThreadsForConcurrency(this.targetConcurrency - 1, this.hw.effectiveCpuCores),
        `RAM pressure high (${sample.systemRamUsedPct.toFixed(1)}% >= ${this.ramHighWaterPct}%) — scaling down concurrency at safe boundary to protect multi-day stability.`,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    // Respect warm-up and cooldown hysteresis for throughput-driven tuning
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

    const curTpm = telemetry.rollingAttemptsPerMin;
    if (curTpm <= 0) return null;

    // Detect heavy-STL throughput degradation after a prior scale-up: back off gracefully!
    if (
      this.lastEpochThroughputPerMin > 0 &&
      curTpm < this.lastEpochThroughputPerMin * 0.88 &&
      this.targetConcurrency > this.minConcurrency
    ) {
      this.probedHigherAndWorse = true;
      return this.applyAdjustment(
        this.targetConcurrency - 1,
        computeRecommendedThreadsForConcurrency(this.targetConcurrency - 1, this.hw.effectiveCpuCores),
        `Rolling throughput dropped (${curTpm.toFixed(1)} vs ${this.lastEpochThroughputPerMin.toFixed(1)} attempts/min) — stepping down concurrency to reduce contention.`,
        telemetry,
        sample.systemRamUsedPct,
        load1m,
        nowMs,
      );
    }

    // Scale UP when CPU & RAM headroom exist and we haven't already hit diminishing returns
    const cpuUnderutilized = load1m < this.hw.effectiveCpuCores * 0.85;
    const ramSafe = sample.systemRamUsedPct < this.ramSafeScaleUpPct;
    if (
      !this.probedHigherAndWorse &&
      cpuUnderutilized &&
      ramSafe &&
      this.targetConcurrency < this.maxConcurrency
    ) {
      this.lastEpochThroughputPerMin = curTpm;
      const nextConc = this.targetConcurrency + 1;
      return this.applyAdjustment(
        nextConc,
        computeRecommendedThreadsForConcurrency(nextConc, this.hw.effectiveCpuCores),
        `CPU headroom available (load1m=${load1m.toFixed(1)}/${this.hw.effectiveCpuCores}, RAM=${sample.systemRamUsedPct.toFixed(1)}%) — scaling up concurrency to ${nextConc} at safe boundary.`,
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
      minConcurrency: this.minConcurrency,
      maxConcurrency: this.maxConcurrency,
      rollingAttemptsPerMin,
      rollingActualOrcaPerMin,
      rollingEffectivePerMin,
      rollingBaselineCoveragePerMin,
      medianEndToEndSec,
      p90EndToEndSec,
      lastAdjustmentReason: this.lastAdjustmentReason,
      lastAdjustedAt: this.lastAdjustedAt,
      adjustmentCount: this.history.length,
      history: [...this.history],
    };
  }
}
