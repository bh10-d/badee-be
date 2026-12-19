import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { gzip as gzipCb } from 'zlib';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import { type PrinterHardwareSpecs, resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import type { AuthTokenPayload } from '../auth/token.util';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';
import { PrintersService } from '../printers/printers.service';
import { QueueService } from '../queue/queue.service';
import { type GcodeValidationResult, GcodeValidatorService } from '../rentals/gcode-validator.service';
import {
  type CachedSliceOutput,
  clampSlicerSettingsToHardware,
  computeSliceCacheKey,
  computeSpooledCacheKey,
  createSliceJobSchema,
  formatZodFieldErrors,
  type PendingQueueEntry,
  type SliceJobRecord,
  type SliceJobStatus,
  type SlicerSettingsDto,
  type SpooledInputFile,
  type StoredSliceJob,
  sha256FileStream,
  slicerSettingsSchema,
} from './slicer.schemas';
import { SlicerHistoryService } from './slicer-history.service';

export {
  clampSlicerSettingsToHardware,
  computeSliceCacheKey,
  createSliceJobSchema,
  type SliceJobRecord,
  type SliceJobStatus,
  type SlicerSettingsDto,
  slicerSettingsSchema,
};

const gzip = promisify(gzipCb);

const MAX_CACHE_ENTRIES = 200;
const MAX_FINISHED_JOBS = 200;
const MAX_PENDING_QUEUE = 150;

@Injectable()
export class SlicerService implements OnModuleInit {
  private readonly jobs = new Map<string, StoredSliceJob>();
  private readonly cache = new Map<string, CachedSliceOutput>();
  private readonly inFlight = new Map<string, Promise<CachedSliceOutput>>();
  private readonly pendingQueue: PendingQueueEntry[] = [];
  private activeCount = 0;
  private avgSliceMs = 2500;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly gcodeValidator: GcodeValidatorService,
    private readonly printersService: PrintersService,
    private readonly queueService: QueueService,
    private readonly history: SlicerHistoryService,
  ) {}

  async clearCache(): Promise<{ cleared: number }> {
    const count = this.cache.size;
    this.cache.clear();
    const cacheDir = this.getCacheDir();
    const files = await fs.readdir(cacheDir).catch(() => []);
    await Promise.all(
      files
        .filter((f) => f.endsWith('.gcode.gz'))
        .map((f) => fs.unlink(path.join(cacheDir, f)).catch(() => {})),
    );
    return { cleared: Math.max(count, files.length) };
  }

  private getSpoolRoot(): string {
    return path.resolve(getEnv().SLICER_SPOOL_DIR);
  }

  private getInputDir(): string {
    return path.join(this.getSpoolRoot(), 'in');
  }

  private getCacheDir(): string {
    return path.join(this.getSpoolRoot(), 'cache');
  }

  async onModuleInit(): Promise<void> {
    await fs.mkdir(this.getInputDir(), { recursive: true }).catch(() => {});
    await fs.mkdir(this.getCacheDir(), { recursive: true }).catch(() => {});
  }

  async getWorkerStatus() {
    const url = getEnv().SLICER_SERVICE_URL;
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as Record<string, unknown>;
      return {
        online: true,
        workerUrl: url,
        engine: String(data.engine ?? 'prusaslicer'),
        binaryAvailable: Boolean(data.binaryAvailable),
        activeJobs: this.activeCount,
        queuedJobs: this.pendingQueue.length,
        cacheEntries: this.cache.size,
      };
    } catch (err) {
      return {
        online: false,
        workerUrl: url,
        engine: 'offline',
        binaryAvailable: false,
        activeJobs: this.activeCount,
        queuedJobs: this.pendingQueue.length,
        cacheEntries: this.cache.size,
        hint: 'Run "docker compose up -d --build slicer-worker" inside backend/ to enable cloud-grade online slicing.',
        error: (err as Error).message,
      };
    }
  }

  /**
   * High-throughput Multipart Binary Upload endpoint (100 CCU on 8GB RAM):
   * Files are already streamed to SSD by Multer diskStorage — 0 bytes of STL held in V8 heap!
   */
  async createSliceJobFromMultipart(
    uploadedFiles: Array<{ originalname: string; path: string; size: number }>,
    rawBody: { printerId?: unknown; settings?: unknown; replaceQueued?: unknown },
    user?: AuthTokenPayload,
  ): Promise<SliceJobRecord> {
    const cleanupUploaded = async () => {
      await Promise.all(uploadedFiles.map((f) => fs.unlink(f.path).catch(() => {})));
    };

    try {
      if (!uploadedFiles || uploadedFiles.length === 0) {
        throw new BadRequestException('At least one .stl file is required');
      }
      if (uploadedFiles.length > 32) {
        throw new BadRequestException('Maximum 32 .stl files per plate');
      }
      for (const f of uploadedFiles) {
        if (!/\.stl$/i.test(f.originalname)) {
          throw new BadRequestException(`Only .stl files can be sliced (got "${f.originalname}")`);
        }
      }

      const printerId = String(rawBody.printerId ?? '').trim();
      if (!printerId) {
        throw new BadRequestException('printerId is required');
      }
      let parsedSettingsObj: unknown = rawBody.settings;
      if (typeof parsedSettingsObj === 'string') {
        try {
          parsedSettingsObj = JSON.parse(parsedSettingsObj);
        } catch {
          throw new BadRequestException('Invalid JSON in settings field');
        }
      }
      const settingsParsed = slicerSettingsSchema.safeParse(parsedSettingsObj ?? {});
      if (!settingsParsed.success) {
        const { message, fieldErrors } = formatZodFieldErrors(settingsParsed.error);
        throw new BadRequestException({
          message: `Invalid slicer settings: ${message}`,
          fieldErrors,
        });
      }

      const replaceQueued = rawBody.replaceQueued === true || rawBody.replaceQueued === 'true';
      const spoolRoot = this.getSpoolRoot();
      const spooled: SpooledInputFile[] = await Promise.all(
        uploadedFiles.map(async (f) => ({
          filename: path.basename(f.originalname).slice(0, 200),
          localPath: path.resolve(f.path),
          relPath: path.relative(spoolRoot, path.resolve(f.path)).replace(/\\/g, '/'),
          sha256: await sha256FileStream(f.path),
        })),
      );

      return await this.submitSpooledJob({
        printerId,
        settings: settingsParsed.data,
        spooledFiles: spooled,
        replaceQueued,
        userId: user?.sub ?? null,
      });
    } catch (err) {
      await cleanupUploaded();
      throw err;
    }
  }

  /**
   * Backward-compatible JSON endpoint: immediately spools base64 STL payload to SSD
   * and drops the in-memory string BEFORE enqueuing so queued jobs hold 0 bytes of STL in RAM.
   */
  async createSliceJob(raw: unknown, user?: AuthTokenPayload): Promise<SliceJobRecord> {
    const parsed = createSliceJobSchema.safeParse(raw);
    if (!parsed.success) {
      const { message, fieldErrors } = formatZodFieldErrors(parsed.error);
      throw new BadRequestException({
        message: `Invalid slicer settings: ${message}`,
        fieldErrors,
      });
    }
    const dto = parsed.data;
    const batchDir = path.join(this.getInputDir(), `in_${Date.now()}_${randomBytes(4).toString('hex')}`);
    await fs.mkdir(batchDir, { recursive: true });

    const spoolRoot = this.getSpoolRoot();
    const spooledFiles: SpooledInputFile[] = [];
    try {
      for (let i = 0; i < dto.files.length; i++) {
        const f = dto.files[i];
        const buf = Buffer.from(f.stlBase64, 'base64');
        const sha256 = createHash('sha256').update(buf).digest('hex');
        const safe = path.basename(f.filename).replace(/[^a-zA-Z0-9._-]/g, '_');
        const localPath = path.join(batchDir, `${i}_${safe}`);
        await fs.writeFile(localPath, buf);
        spooledFiles.push({
          filename: f.filename,
          localPath,
          relPath: path.relative(spoolRoot, localPath).replace(/\\/g, '/'),
          sha256,
        });
      }

      return await this.submitSpooledJob({
        printerId: dto.printerId,
        settings: dto.settings,
        spooledFiles,
        cleanupDir: batchDir,
        replaceQueued: Boolean(dto.replaceQueued),
        userId: user?.sub ?? null,
      });
    } catch (err) {
      await fs.rm(batchDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private async submitSpooledJob(input: {
    printerId: string;
    settings: SlicerSettingsDto;
    spooledFiles: SpooledInputFile[];
    cleanupDir?: string;
    replaceQueued: boolean;
    userId: string | null;
  }): Promise<SliceJobRecord> {
    const cleanupSpool = async () => {
      if (input.cleanupDir) {
        await fs.rm(input.cleanupDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await Promise.all(input.spooledFiles.map((f) => fs.unlink(f.localPath).catch(() => {})));
      }
    };

    const printer = await this.prisma.printer.findUnique({
      where: { id: input.printerId },
      select: { id: true, name: true, brand: true, model: true, hardwareSpecs: true, isEnabled: true },
    });
    if (!printer?.isEnabled) {
      await cleanupSpool();
      throw new NotFoundException(`Printer ${input.printerId} not found or disabled`);
    }

    const driver = this.registry.getDriver(printer.id);
    const specs = resolvePrinterHardwareSpecs(
      printer.brand,
      printer.model,
      driver?.getFirmwareSpecs?.() ?? null,
      printer.hardwareSpecs,
    );

    const { clamped, warnings } = clampSlicerSettingsToHardware(input.settings, specs);
    const cacheKey = computeSpooledCacheKey(printer.brand, printer.model, input.spooledFiles, clamped);
    const id = `slc_${Date.now()}_${randomBytes(4).toString('hex')}`;

    // 1. Instant SHA-256 Cache Hit (0ms CPU — auto-evicts if backing .gcode.gz was deleted from disk)
    let cached = this.cache.get(cacheKey);
    if (cached) {
      const existsOnDisk = await fs
        .access(cached.gcodeGzPath)
        .then(() => true)
        .catch(() => false);
      if (!existsOnDisk) {
        this.cache.delete(cacheKey);
        cached = undefined;
      }
    }
    if (cached) {
      await cleanupSpool();
      const validation = await this.getOrComputeValidation(cached, specs, printer.brand, printer.model);
      const job: StoredSliceJob = {
        id,
        userId: input.userId,
        cacheKey,
        cacheHit: true,
        printerId: printer.id,
        printerName: printer.name,
        status: 'completed',
        settings: clamped,
        clampedWarnings: warnings,
        createdAt: Date.now(),
        finishedAt: Date.now(),
        durationMs: 1,
        error: null,
        gcodeGzPath: cached.gcodeGzPath,
        result: {
          filename: cached.filename,
          ...cached.stats,
          validation,
        },
      };
      this.storeJob(job);
      return this.toPublicRecord(job);
    }

    // 2. Per-user fairness: if user clicked Slice again after tweaking settings, cancel their stale queued job
    if (input.replaceQueued && input.userId) {
      await this.cancelQueuedJobsForUser(input.userId);
    }

    // 3. Backpressure: fail fast with HTTP 429 before disk/queue grows unbounded
    const existingInFlight = this.inFlight.get(cacheKey);
    if (!existingInFlight && this.pendingQueue.length >= MAX_PENDING_QUEUE) {
      await cleanupSpool();
      throw new HttpException(
        `Slicer queue is full (${this.pendingQueue.length}/${MAX_PENDING_QUEUE} jobs pending). Please retry shortly.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const job: StoredSliceJob = {
      id,
      userId: input.userId,
      cacheKey,
      cacheHit: false,
      printerId: printer.id,
      printerName: printer.name,
      status: 'queued',
      settings: clamped,
      clampedWarnings: warnings,
      createdAt: Date.now(),
      finishedAt: null,
      durationMs: null,
      error: null,
      gcodeGzPath: null,
      result: null,
    };
    this.storeJob(job);

    // 4. In-flight coalescing: share result if identical STL+settings is already slicing
    if (existingInFlight) {
      await cleanupSpool();
      const started = Date.now();
      job.status = 'slicing';
      void existingInFlight
        .then(async (output) => {
          const validation = await this.getOrComputeValidation(output, specs, printer.brand, printer.model);
          job.cacheHit = true;
          job.gcodeGzPath = output.gcodeGzPath;
          job.result = { filename: output.filename, ...output.stats, validation };
          job.status = 'completed';
          job.finishedAt = Date.now();
          job.durationMs = Date.now() - started;
        })
        .catch((err: Error) => {
          job.status = 'failed';
          job.error = err.message;
          job.finishedAt = Date.now();
          job.durationMs = Date.now() - started;
        });
      return this.toPublicRecord(job);
    }

    const flightPromise = new Promise<CachedSliceOutput>((resolveFlight, rejectFlight) => {
      this.enqueueTask({
        jobId: job.id,
        userId: input.userId,
        cancel: async () => {
          job.status = 'cancelled';
          job.finishedAt = Date.now();
          job.error = 'Superseded by newer slice request';
          await cleanupSpool();
          this.inFlight.delete(cacheKey);
          rejectFlight(new Error('Cancelled'));
        },
        run: async () => {
          job.status = 'slicing';
          const started = Date.now();
          try {
            const env = getEnv();
            const workerUrl = env.SLICER_SERVICE_URL;
            const sharedWorkerDir = env.SLICER_WORKER_SHARED_DIR.trim();

            let workerFiles: Array<{ filename: string; filePath?: string; stlBase64?: string }>;
            if (sharedWorkerDir) {
              // Zero-copy path: pass shared Docker volume paths (<1 KB JSON!)
              workerFiles = input.spooledFiles.map((f) => ({
                filename: f.filename,
                filePath: path.posix.join(sharedWorkerDir, f.relPath),
              }));
            } else {
              // Fallback when shared volume isn't mounted yet: read binary from SSD ONLY at execution time
              workerFiles = await Promise.all(
                input.spooledFiles.map(async (f) => ({
                  filename: f.filename,
                  stlBase64: (await fs.readFile(f.localPath)).toString('base64'),
                })),
              );
            }

            const res = await fetch(`${workerUrl}/slice`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                printerBrand: printer.brand,
                printerModel: printer.model,
                buildVolumeMm: specs.buildVolumeMm,
                slotIndex:
                  (clamped.projectFilaments?.[0] as { slotIndex?: number } | undefined)?.slotIndex ??
                  (clamped as { slotIndex?: number }).slotIndex ??
                  0,
                totalSlots: driver?.getState()?.filamentRack?.totalSlots ?? 1,
                files: workerFiles,
                settings: clamped,
              }),
              signal: AbortSignal.timeout(300_000),
            });
            const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            if (!res.ok) {
              throw new Error(String(data.error ?? `Slicer worker returned HTTP ${res.status}`));
            }
            const gcodeText = String(data.gcodeText ?? '');
            const filename = String(data.filename ?? 'sliced_plate.gcode');
            const stats = (data.stats ?? {}) as {
              filamentGrams?: number;
              filamentMeters?: number;
              perFilamentGrams?: number[];
              toolchangeCount?: number;
              estimatedSec?: number | null;
              layerCount?: number;
            };
            const normalizedStats = {
              filamentGrams: Number(stats.filamentGrams ?? 0),
              filamentMeters: Number(stats.filamentMeters ?? 0),
              ...(Array.isArray(stats.perFilamentGrams) ? { perFilamentGrams: stats.perFilamentGrams } : {}),
              ...(typeof stats.toolchangeCount === 'number'
                ? { toolchangeCount: stats.toolchangeCount }
                : {}),
              estimatedSec: stats.estimatedSec ?? null,
              layerCount: Number(stats.layerCount ?? 0),
            };

            // Compress G-code to SSD (.gcode.gz) so 0 bytes of G-code sit in Node.js heap!
            await fs.mkdir(this.getCacheDir(), { recursive: true });
            const gcodeGzPath = path.join(this.getCacheDir(), `${cacheKey}.gcode.gz`);
            const gzBuf = await gzip(Buffer.from(gcodeText, 'utf8'), { level: 3 });
            await fs.writeFile(gcodeGzPath, gzBuf);

            const validation = this.validateSlicedGcode(gcodeText, specs, printer.brand, printer.model);
            const cacheEntry: CachedSliceOutput = {
              filename,
              gcodeGzPath,
              stats: normalizedStats,
              validations: new Map([[this.specFingerprint(specs, printer.brand, printer.model), validation]]),
            };

            // Bounded LRU disk cache (evicts oldest .gcode.gz from SSD when full)
            if (this.cache.size >= MAX_CACHE_ENTRIES) {
              const oldestKey = this.cache.keys().next().value;
              if (oldestKey) {
                const oldestEntry = this.cache.get(oldestKey);
                this.cache.delete(oldestKey);
                if (oldestEntry) void fs.unlink(oldestEntry.gcodeGzPath).catch(() => {});
              }
            }
            this.cache.set(cacheKey, cacheEntry);

            const elapsed = Date.now() - started;
            this.avgSliceMs = Math.round(this.avgSliceMs * 0.7 + elapsed * 0.3);

            // Persist permanently into SliceRecord + uploads/slice-history/ so sliced models are never lost
            const sliceRecordId = await this.history.persistSliceRecord({
              printerId: printer.id,
              printerName: printer.name,
              printerBrand: printer.brand,
              printerModel: printer.model,
              filename,
              gzBuf,
              materialCode: job.settings.materialCode,
              layerHeightMm: job.settings.layerHeightMm,
              estimatedSec: normalizedStats.estimatedSec ?? 0,
              filamentGrams: normalizedStats.filamentGrams,
              filamentMeters: normalizedStats.filamentMeters,
              layerCount: normalizedStats.layerCount,
              settings: job.settings,
            });

            job.gcodeGzPath = gcodeGzPath;
            job.result = {
              filename,
              ...normalizedStats,
              validation,
              ...(sliceRecordId ? { sliceRecordId } : {}),
            };
            job.status = 'completed';
            job.finishedAt = Date.now();
            job.durationMs = elapsed;
            resolveFlight(cacheEntry);
          } catch (err) {
            job.status = 'failed';
            job.error = (err as Error).message;
            job.finishedAt = Date.now();
            job.durationMs = Date.now() - started;
            rejectFlight(err);
          } finally {
            this.inFlight.delete(cacheKey);
            await cleanupSpool();
          }
        },
      });
    });
    flightPromise.catch(() => {});
    this.inFlight.set(cacheKey, flightPromise);

    return this.toPublicRecord(job);
  }

  getJob(id: string): SliceJobRecord {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException(`Slice job ${id} not found`);
    return this.toPublicRecord(job);
  }

  async getJobGcode(id: string): Promise<{ filename: string; gcodeText: string }> {
    const job = this.jobs.get(id);
    if (job?.status !== 'completed' || !job.gcodeGzPath || !job.result) {
      throw new NotFoundException(`Completed G-code for job ${id} not found`);
    }
    const gcodeText = await this.readGcodeFromDisk(job.gcodeGzPath);
    return { filename: job.result.filename, gcodeText };
  }

  async sendJobToQueue(id: string) {
    const job = this.jobs.get(id);
    if (job?.status !== 'completed' || !job.gcodeGzPath || !job.result) {
      throw new NotFoundException(`Completed slice job ${id} not found`);
    }
    if (!job.result.validation.safe) {
      throw new BadRequestException(
        `Sliced G-code failed safety validation: ${job.result.validation.violations.join('; ')}`,
      );
    }
    const gcodeText = await this.readGcodeFromDisk(job.gcodeGzPath);
    return this.queueService.enqueue({
      printerId: job.printerId,
      filename: job.result.filename,
      gcodeText,
      estimatedSec: job.result.estimatedSec ?? undefined,
      filamentGrams: job.result.filamentGrams > 0 ? job.result.filamentGrams : undefined,
    });
  }

  async printJobNow(
    id: string,
    user: AuthTokenPayload,
    opts?: {
      slotIndex?: number;
      amsMapping?: number[];
      autoLevel?: boolean;
      timelapse?: boolean;
      flowCali?: boolean;
      vibrationCali?: boolean;
      useAms?: boolean;
    },
  ) {
    const job = this.jobs.get(id);
    if (job?.status !== 'completed' || !job.gcodeGzPath || !job.result) {
      throw new NotFoundException(`Completed slice job ${id} not found`);
    }
    if (!job.result.validation.safe) {
      throw new BadRequestException(
        `Sliced G-code failed safety validation: ${job.result.validation.violations.join('; ')}`,
      );
    }
    const gcodeText = await this.readGcodeFromDisk(job.gcodeGzPath);
    return this.printersService.uploadAndPrint(
      job.printerId,
      {
        filename: job.result.filename,
        gcodeText,
        startNow: true,
        autoLevel: opts?.autoLevel !== false,
        slotIndex: opts?.slotIndex ?? 0,
        ...(opts?.amsMapping ? { amsMapping: opts.amsMapping } : {}),
        ...(opts?.timelapse !== undefined ? { timelapse: opts.timelapse } : {}),
        ...(opts?.flowCali !== undefined ? { flowCali: opts.flowCali } : {}),
        ...(opts?.vibrationCali !== undefined ? { vibrationCali: opts.vibrationCali } : {}),
        ...(opts?.useAms !== undefined ? { useAms: opts.useAms } : {}),
        estimatedSec: job.result.estimatedSec ?? undefined,
        filamentGrams: job.result.filamentGrams > 0 ? job.result.filamentGrams : undefined,
      },
      user,
    );
  }

  listHistory(printerId?: string, limit = 50) {
    return this.history.listHistory(printerId, limit);
  }

  getHistoryGcode(id: string) {
    return this.history.getHistoryGcode(id);
  }

  updateHistoryMetadata(id: string, payload: { thumbnailBase64?: string; qualityScore?: number }) {
    return this.history.updateHistoryMetadata(id, payload);
  }

  deleteHistoryRecord(id: string) {
    return this.history.deleteHistoryRecord(id);
  }

  private readGcodeFromDisk(gcodeGzPath: string): Promise<string> {
    return this.history.readGcodeFromDisk(gcodeGzPath);
  }

  private specFingerprint(specs: PrinterHardwareSpecs, printerBrand = '', printerModel = ''): string {
    return [
      printerBrand.toLowerCase(),
      printerModel.toLowerCase(),
      specs.thermalLimits.maxNozzleTemp,
      specs.thermalLimits.maxBedTemp,
      specs.thermalLimits.maxChamberTemp,
      specs.buildVolumeMm.x,
      specs.buildVolumeMm.y,
      specs.buildVolumeMm.z,
      specs.motionLimits.maxAccelMmS2,
    ].join(':');
  }

  private async getOrComputeValidation(
    entry: CachedSliceOutput,
    specs: PrinterHardwareSpecs,
    printerBrand = '',
    printerModel = '',
  ): Promise<GcodeValidationResult> {
    const key = this.specFingerprint(specs, printerBrand, printerModel);
    const existing = entry.validations.get(key);
    if (existing) return existing;
    const gcodeText = await this.readGcodeFromDisk(entry.gcodeGzPath);
    const computed = this.validateSlicedGcode(gcodeText, specs, printerBrand, printerModel);
    entry.validations.set(key, computed);
    return computed;
  }

  private validateSlicedGcode(
    gcodeText: string,
    specs: PrinterHardwareSpecs,
    printerBrand = '',
    printerModel = '',
  ): GcodeValidationResult {
    return this.gcodeValidator.validate(gcodeText, {
      maxNozzleTemp: specs.thermalLimits.maxNozzleTemp,
      maxBedTemp: specs.thermalLimits.maxBedTemp,
      maxChamberTemp: specs.thermalLimits.maxChamberTemp,
      buildVolume: specs.buildVolumeMm,
      travelLimitsMm: specs.travelLimitsMm,
      maxAccelMmS2: specs.motionLimits.maxAccelMmS2,
      maxFeedratePct: specs.motionLimits.maxFeedratePct,
      maxFlowPct: specs.motionLimits.maxFlowPct,
      printerBrand,
      printerModel,
      remainingRentalSec: null,
    });
  }

  private async cancelQueuedJobsForUser(userId: string): Promise<void> {
    for (let i = this.pendingQueue.length - 1; i >= 0; i--) {
      if (this.pendingQueue[i].userId === userId) {
        const [removed] = this.pendingQueue.splice(i, 1);
        await removed.cancel().catch(() => {});
      }
    }
  }

  private enqueueTask(entry: PendingQueueEntry) {
    const maxConcurrency = getEnv().SLICER_CONCURRENCY;
    const runNext = () => {
      if (this.activeCount >= maxConcurrency || this.pendingQueue.length === 0) return;
      const next = this.pendingQueue.shift();
      if (!next) return;
      this.activeCount++;
      void next.run().finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        runNext();
      });
    };
    this.pendingQueue.push(entry);
    runNext();
  }

  private storeJob(job: StoredSliceJob) {
    // NEVER evict active ('queued' | 'slicing') jobs — only evict oldest completed/failed/cancelled jobs above limit
    let finishedCount = 0;
    for (const j of this.jobs.values()) {
      if (j.status !== 'queued' && j.status !== 'slicing') finishedCount++;
    }
    if (finishedCount >= MAX_FINISHED_JOBS) {
      for (const [k, j] of this.jobs.entries()) {
        if (j.status !== 'queued' && j.status !== 'slicing') {
          this.jobs.delete(k);
          finishedCount--;
          if (finishedCount < MAX_FINISHED_JOBS) break;
        }
      }
    }
    this.jobs.set(job.id, job);
  }

  private toPublicRecord(job: StoredSliceJob): SliceJobRecord {
    const { gcodeGzPath: _omit, userId: _u, ...pub } = job;
    let queuePosition = 0;
    let estimatedWaitSec: number | null = null;
    if (job.status === 'queued') {
      const idx = this.pendingQueue.findIndex((e) => e.jobId === job.id);
      queuePosition = idx >= 0 ? idx + 1 : 0;
      const concurrency = Math.max(1, getEnv().SLICER_CONCURRENCY);
      estimatedWaitSec =
        queuePosition > 0
          ? Math.max(1, Math.ceil((queuePosition / concurrency) * (this.avgSliceMs / 1000)))
          : null;
    }
    return { ...pub, queuePosition, estimatedWaitSec };
  }
}
