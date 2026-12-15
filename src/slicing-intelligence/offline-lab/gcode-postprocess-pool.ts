import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import type { verifyEffectiveGcodeConfiguration } from '../configuration/effective-config-pipeline';
import type {
  LocalFineZVerificationResult,
  verifyEffectiveLocalFineZFromGcode,
} from '../experiments/candidate-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { DepositionSupportReport } from '../quality/deposition-support-analyzer.service';
import type { FullSurfaceReport } from '../quality/full-surface-quality.service';
import type { AuthoritativeGeometryTransform } from '../quality/geometry-transform';

export type VpqeAnalysisMode = 'off' | 'fast_screening' | 'standard' | 'detailed';

export interface GcodePostProcessTask {
  gcodeText: string;
  validatorOpts: Parameters<GcodeValidatorService['validate']>[1];
  effVerifyRequested: Parameters<typeof verifyEffectiveGcodeConfiguration>[0]['requested'];
  effVerifyResolved: Record<string, unknown>;
  printerBrand: string;
  printerModel: string;
  measurementOpts: { filamentDensityGcm3: number; filamentDiameterMm: number };
  localFineZInput: Omit<Parameters<typeof verifyEffectiveLocalFineZFromGcode>[0], 'gcodeText'> | null;
  vpqeOptions?: {
    mode: Exclude<VpqeAnalysisMode, 'off'>;
    stlBuffer: Uint8Array;
    authoritativeTransform: AuthoritativeGeometryTransform;
  } | null;
}

export interface GcodePostProcessResult {
  tier3Val: ReturnType<GcodeValidatorService['validate']>;
  effVerify: ReturnType<typeof verifyEffectiveGcodeConfiguration>;
  measurement: ToolpathFeatureVector;
  timeAttribution: PrintTimeAttributionReport;
  localFineZVerification: LocalFineZVerificationResult | null;
  vpqeSummary?: {
    mode: string;
    surfaceReport: FullSurfaceReport | null;
    supportReport: DepositionSupportReport | null;
    vpqeError?: string | null;
  } | null;
  waitMs: number;
  execMs: number;
  offThread: boolean;
}

interface QueuedPostJob {
  jobId: number;
  enqueuedAtMs: number;
  task: GcodePostProcessTask;
  resolve: (res: GcodePostProcessResult) => void;
  reject: (err: Error) => void;
}

/**
 * Bounded `worker_threads` Pool for Off-Thread G-code Validation, Canonical Measurement & Time Attribution
 * (Phase 11.5.1 — Sections 13 & 14).
 *
 * Coordinated under the single CPU resource budget via `onLoadChange(activeThreads, pendingJobs)`.
 * Automatically uses compiled `gcode-postprocess.worker.js` in production/Docker and gracefully
 * reports `isAvailable() === false` if running uncompiled TS (e.g. direct Vitest).
 */
export class GcodePostProcessPool {
  private readonly maxWorkers: number;
  private readonly workerScriptPath: string | null;
  private readonly onLoadChange?: (activeThreads: number, pendingJobs: number) => void;

  private readonly workers: Array<{ worker: Worker; busy: boolean; currentJob: QueuedPostJob | null }> = [];
  private readonly queue: QueuedPostJob[] = [];
  private nextJobId = 1;
  private closed = false;
  private totalJobsCompleted = 0;
  private totalWaitMs = 0;
  private totalExecMs = 0;

  constructor(opts?: {
    maxWorkers?: number;
    onLoadChange?: (activeThreads: number, pendingJobs: number) => void;
  }) {
    this.maxWorkers = Math.max(1, Math.min(4, opts?.maxWorkers ?? 2));
    this.onLoadChange = opts?.onLoadChange;

    const candidates = [
      path.join(__dirname, 'gcode-postprocess.worker.js'),
      '/app/dist/slicing-intelligence/offline-lab/gcode-postprocess.worker.js',
    ];
    this.workerScriptPath = candidates.find((p) => fs.existsSync(p)) ?? null;
  }

  isAvailable(): boolean {
    return !this.closed && this.workerScriptPath !== null;
  }

  getStats(): {
    maxWorkers: number;
    activeWorkers: number;
    pendingJobs: number;
    totalJobsCompleted: number;
    meanWaitMs: number;
    meanExecMs: number;
  } {
    const activeWorkers = this.workers.filter((w) => w.busy).length;
    return {
      maxWorkers: this.maxWorkers,
      activeWorkers,
      pendingJobs: this.queue.length,
      totalJobsCompleted: this.totalJobsCompleted,
      meanWaitMs: this.totalJobsCompleted > 0 ? Math.round(this.totalWaitMs / this.totalJobsCompleted) : 0,
      meanExecMs: this.totalJobsCompleted > 0 ? Math.round(this.totalExecMs / this.totalJobsCompleted) : 0,
    };
  }

  private notifyLoad(): void {
    const active = this.workers.filter((w) => w.busy).length;
    this.onLoadChange?.(active, this.queue.length);
  }

  private spawnWorkerSlot(): { worker: Worker; busy: boolean; currentJob: QueuedPostJob | null } {
    const worker = new Worker(this.workerScriptPath!);
    const slot: { worker: Worker; busy: boolean; currentJob: QueuedPostJob | null } = {
      worker,
      busy: false,
      currentJob: null,
    };

    worker.on(
      'message',
      (msg: {
        jobId: number;
        ok: boolean;
        durationMs: number;
        tier3Val?: GcodePostProcessResult['tier3Val'];
        effVerify?: GcodePostProcessResult['effVerify'];
        measurement?: GcodePostProcessResult['measurement'];
        timeAttribution?: GcodePostProcessResult['timeAttribution'];
        localFineZVerification?: GcodePostProcessResult['localFineZVerification'];
        vpqeSummary?: GcodePostProcessResult['vpqeSummary'];
        error?: string;
      }) => {
        const job = slot.currentJob;
        slot.currentJob = null;
        slot.busy = false;
        if (job) {
          const waitMs = Math.max(0, Date.now() - job.enqueuedAtMs - msg.durationMs);
          this.totalJobsCompleted++;
          this.totalWaitMs += waitMs;
          this.totalExecMs += msg.durationMs;
          if (msg.ok && msg.tier3Val && msg.effVerify && msg.measurement && msg.timeAttribution) {
            job.resolve({
              tier3Val: msg.tier3Val,
              effVerify: msg.effVerify,
              measurement: msg.measurement,
              timeAttribution: msg.timeAttribution,
              localFineZVerification: msg.localFineZVerification ?? null,
              vpqeSummary: msg.vpqeSummary ?? null,
              waitMs,
              execMs: msg.durationMs,
              offThread: true,
            });
          } else {
            job.reject(new Error(msg.error || 'Off-thread G-code post-processing failed'));
          }
        }
        this.pump();
      },
    );

    worker.on('error', (err) => {
      const job = slot.currentJob;
      slot.currentJob = null;
      slot.busy = false;
      const idx = this.workers.indexOf(slot);
      if (idx >= 0) this.workers.splice(idx, 1);
      if (job) job.reject(err instanceof Error ? err : new Error(String(err)));
      this.pump();
    });

    this.workers.push(slot);
    return slot;
  }

  private pump(): void {
    if (this.closed) {
      this.notifyLoad();
      return;
    }
    while (this.queue.length > 0) {
      let idleSlot = this.workers.find((w) => !w.busy);
      if (!idleSlot && this.workers.length < this.maxWorkers) {
        idleSlot = this.spawnWorkerSlot();
      }
      if (!idleSlot) break;

      const nextJob = this.queue.shift()!;
      idleSlot.busy = true;
      idleSlot.currentJob = nextJob;
      idleSlot.worker.postMessage({
        jobId: nextJob.jobId,
        ...nextJob.task,
      });
    }
    this.notifyLoad();
  }

  async run(task: GcodePostProcessTask): Promise<GcodePostProcessResult> {
    if (!this.isAvailable()) {
      throw new Error('GcodePostProcessPool worker script not available');
    }
    return new Promise<GcodePostProcessResult>((resolve, reject) => {
      this.queue.push({
        jobId: this.nextJobId++,
        enqueuedAtMs: Date.now(),
        task,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    while (this.queue.length > 0) {
      const q = this.queue.shift()!;
      q.reject(new Error('GcodePostProcessPool shut down'));
    }
    const terms = this.workers.map((w) => w.worker.terminate().catch(() => 0));
    this.workers.length = 0;
    this.notifyLoad();
    await Promise.all(terms);
  }
}
