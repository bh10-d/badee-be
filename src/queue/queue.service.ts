import {
  BadRequestException,
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import type { UnifiedPrinterState } from '../adapters/core/printer-driver.interface';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import { type HardwareSpecsOverride, resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import { PrismaService } from '../database/prisma.service';
import { BedVisionService } from '../farmloop/bed-vision.service';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { SpoolsService } from '../spools/spools.service';

const QUEUE_UPLOAD_DIR = path.resolve(process.cwd(), 'uploads', 'queue');
const SAFE_FILENAME_RE = /^[A-Za-z0-9._\-\s()]+\.(gcode|gco|3mf)$/i;

export const enqueueJobSchema = z.object({
  printerId: z.string().min(1).optional().nullable(),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine(
      (f) => !f.includes('..') && !f.includes('/') && !f.includes('\\') && SAFE_FILENAME_RE.test(f),
      'Filename must be a valid .gcode/.gco/.3mf file without path segments',
    ),
  gcodeText: z
    .string()
    .min(1)
    .max(50 * 1024 * 1024, 'G-code exceeds 50MB limit')
    .optional(),
  priority: z.number().int().min(-10).max(100).optional().default(0),
  estimatedSec: z.number().int().positive().optional(),
  filamentGrams: z.number().positive().optional(),
  loopTarget: z.number().int().min(1).max(99).optional().default(1),
  loopMode: z.enum(['single_file', 'queue_cycle']).optional().default('single_file'),
  ejectionProfileId: z.string().min(1).optional(),
  loopGroupId: z.string().min(1).max(64).optional(),
});

export const dispatchJobSchema = z.object({
  printerId: z.string().min(1),
  slotIndex: z.number().int().min(0).max(15).optional().default(0),
});

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly lastWorkState = new Map<string, string>();
  private autoDispatchEnabled = false;
  private readonly autoDispatchIntervalSec = 15;
  private autoDispatchLastRunAt: string | null = null;
  private autoDispatchedCount = 0;
  private autoDispatchTimer: NodeJS.Timeout | null = null;
  private autoDispatchRunning = false;
  private stateListener: ((state: UnifiedPrinterState) => void) | null = null;

  private readonly safetyValidator: GcodeValidatorService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly spools: SpoolsService,
    @Optional()
    @Inject(forwardRef(() => BedVisionService))
    private readonly bedVision?: BedVisionService,
    @Optional()
    gcodeValidator?: GcodeValidatorService,
  ) {
    this.safetyValidator = gcodeValidator ?? new GcodeValidatorService();
  }

  private validatePayloadForPrinter(
    filename: string,
    content: string | Buffer,
    printer: {
      id: string;
      brand?: string | null;
      model?: string | null;
      hardwareSpecs?: unknown;
    } | null,
  ): void {
    const driver = printer ? this.registry.getDriver?.(printer.id) : undefined;
    const specs = resolvePrinterHardwareSpecs(
      printer?.brand ?? 'generic',
      printer?.model ?? 'generic',
      driver?.getFirmwareSpecs?.() ?? null,
      (printer?.hardwareSpecs as HardwareSpecsOverride | null) ?? null,
    );
    const result = this.safetyValidator.validateArtifact(filename, content, {
      maxNozzleTemp: specs.thermalLimits.maxNozzleTemp,
      maxBedTemp: specs.thermalLimits.maxBedTemp,
      maxChamberTemp: specs.thermalLimits.maxChamberTemp,
      buildVolume: specs.buildVolumeMm,
      travelLimitsMm: specs.travelLimitsMm,
      maxAccelMmS2: specs.motionLimits.maxAccelMmS2,
      maxFeedratePct: specs.motionLimits.maxFeedratePct,
      maxFlowPct: specs.motionLimits.maxFlowPct,
      printerBrand: printer?.brand ?? undefined,
      printerModel: printer?.model ?? undefined,
      remainingRentalSec: null,
    });
    if (!result.safe) {
      throw new BadRequestException(
        `Print file "${filename}" blocked by backend safety gate: ${result.violations.join('; ')}`,
      );
    }
  }

  onModuleInit(): void {
    this.stateListener = (state: UnifiedPrinterState) => {
      void this.handleLiveStateTransition(state);
    };
    this.registry.on('state', this.stateListener);

    this.autoDispatchTimer = setInterval(() => {
      if (this.autoDispatchEnabled) {
        void this.runAutoDispatchTick();
      }
    }, this.autoDispatchIntervalSec * 1000);
    this.autoDispatchTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.stateListener) {
      this.registry.off('state', this.stateListener);
      this.stateListener = null;
    }
    if (this.autoDispatchTimer) {
      clearInterval(this.autoDispatchTimer);
      this.autoDispatchTimer = null;
    }
  }

  getAutoDispatchState() {
    return {
      enabled: this.autoDispatchEnabled,
      intervalSec: this.autoDispatchIntervalSec,
      lastRunAt: this.autoDispatchLastRunAt,
      dispatchedCount: this.autoDispatchedCount,
    };
  }

  setAutoDispatchState(raw: unknown) {
    const schema = z.object({ enabled: z.boolean() });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    this.autoDispatchEnabled = parsed.data.enabled;
    this.logger.log(`Farm Auto-Dispatcher ${this.autoDispatchEnabled ? 'ENABLED' : 'DISABLED'}`);
    if (this.autoDispatchEnabled) {
      void this.runAutoDispatchTick();
    }
    return this.getAutoDispatchState();
  }

  private async handleLiveStateTransition(state: UnifiedPrinterState): Promise<void> {
    const prev = this.lastWorkState.get(state.printerId);
    this.lastWorkState.set(state.printerId, state.workState);
    if (!prev || prev === state.workState) return;

    try {
      if (state.workState === 'printing') {
        const active = await this.prisma.printJob.findFirst({
          where: { printerId: state.printerId, status: 'dispatched' },
          orderBy: { startedAt: 'desc' },
        });
        if (active) {
          await this.prisma.printJob.update({
            where: { id: active.id },
            data: { status: 'printing' },
          });
        }
        return;
      }

      if (
        (prev === 'printing' || prev === 'paused') &&
        (state.workState === 'idle' || state.workState === 'error')
      ) {
        const active = await this.prisma.printJob.findFirst({
          where: {
            printerId: state.printerId,
            status: { in: ['dispatched', 'printing', 'paused'] },
          },
          orderBy: { startedAt: 'desc' },
        });
        if (!active) return;

        if (state.workState === 'idle') {
          const nextCompleted = Math.min(active.loopTarget, active.loopCompleted + 1);
          await this.prisma.printJob.update({
            where: { id: active.id },
            data: {
              status: 'completed',
              loopCompleted: nextCompleted,
              finishedAt: new Date(),
            },
          });
          await this.spools.deductFilamentGrams(state.printerId, active.filamentGrams);
          await this.handleAutoEjectAndLoopCycle(state.printerId, active, nextCompleted);
        } else {
          await this.prisma.printJob.update({
            where: { id: active.id },
            data: {
              status: 'failed',
              errorMessage: (state.statusText || 'Printer reported error').slice(0, 512),
              finishedAt: new Date(),
            },
          });
          if (active.loopMode === 'queue_cycle' && active.loopTarget > 1) {
            await this.prisma.printerEvent.create({
              data: {
                printerId: state.printerId,
                level: 'error',
                type: 'farmloop_halted',
                message: `Loop cycle halted at ${active.loopCompleted}/${active.loopTarget} due to printer error`,
              },
            });
          }
        }
      }
    } catch (err) {
      this.logger.warn(
        `State transition hook failed for printer ${state.printerId}: ${(err as Error).message}`,
      );
    }
  }

  private async handleAutoEjectAndLoopCycle(
    printerId: string,
    completedJob: {
      id: string;
      filename: string;
      storagePath: string | null;
      priority: number;
      estimatedSec: number | null;
      filamentGrams: number | null;
      loopTarget: number;
      loopCompleted: number;
      loopMode: 'single_file' | 'queue_cycle';
      ejectionProfileId: string | null;
      loopGroupId: string | null;
    },
    nextCompleted: number,
  ): Promise<void> {
    const printer = await this.prisma.printer?.findUnique({
      where: { id: printerId },
      select: {
        id: true,
        name: true,
        autoEjectEnabled: true,
        bedClearPolicy: true,
      },
    });
    if (!printer) return;

    await this.prisma.printerEvent?.create({
      data: {
        printerId,
        level: 'info',
        type: 'farmloop_cycle_done',
        message:
          completedJob.loopTarget > 1
            ? `Completed loop cycle ${nextCompleted}/${completedJob.loopTarget} for "${completedJob.filename}"`
            : `Completed print job "${completedJob.filename}"`,
      },
    });

    if (printer.autoEjectEnabled && printer.bedClearPolicy !== 'manual') {
      let visionStatus: 'clean' | 'dirty' | 'uncertain' = 'uncertain';
      if (this.bedVision) {
        try {
          const res = await this.bedVision.scanBed(printerId, {});
          visionStatus = res.scan.status;
          await this.prisma.printerEvent.create({
            data: {
              printerId,
              level: visionStatus === 'dirty' ? 'warn' : 'info',
              type: 'farmloop_vision_scan',
              message: `Post-eject bed scan: ${visionStatus.toUpperCase()} (${res.scan.clusters.length} zone(s), ${res.scan.dirtyAreaPct}% dirty)`,
            },
          });
        } catch (err) {
          this.logger.warn(`Post-eject camera scan skipped for ${printer.name}: ${(err as Error).message}`);
        }
      }

      if (printer.bedClearPolicy === 'auto_after_eject' && visionStatus === 'clean') {
        await this.prisma.printer.update({
          where: { id: printerId },
          data: { bedStatus: 'clean' },
        });
      }
    }

    if (completedJob.loopMode === 'queue_cycle' && nextCompleted < completedJob.loopTarget) {
      // Check filament spool balance before scheduling next cycle
      if (completedJob.filamentGrams && completedJob.filamentGrams > 0) {
        const spools = await this.prisma.filamentSpool.findMany({
          where: { assignedPrinterId: printerId },
          orderBy: [{ assignedSlot: 'asc' }, { updatedAt: 'desc' }],
          take: 1,
        });
        if (spools.length > 0 && spools[0].remainingGrams < completedJob.filamentGrams) {
          await this.prisma.printerEvent.create({
            data: {
              printerId,
              level: 'warn',
              type: 'farmloop_spool_low',
              message: `Loop paused at ${nextCompleted}/${completedJob.loopTarget}: spool "${spools[0].name}" has ${spools[0].remainingGrams}g left (needs ${completedJob.filamentGrams}g).`,
            },
          });
          return;
        }
      }

      await this.prisma.printJob.create({
        data: {
          printerId,
          filename: completedJob.filename,
          storagePath: completedJob.storagePath,
          priority: completedJob.priority,
          estimatedSec: completedJob.estimatedSec,
          filamentGrams: completedJob.filamentGrams,
          loopTarget: completedJob.loopTarget,
          loopCompleted: nextCompleted,
          loopMode: 'queue_cycle',
          ejectionProfileId: completedJob.ejectionProfileId,
          loopGroupId: completedJob.loopGroupId,
          status: 'queued',
        },
      });
    }
  }

  /**
   * Scans all enabled, clean-bed pool printers that are connected & idle,
   * and dispatches the highest-priority queued job with a stored print file.
   */
  async runAutoDispatchTick(): Promise<number> {
    if (this.autoDispatchRunning) return 0;
    this.autoDispatchRunning = true;
    this.autoDispatchLastRunAt = new Date().toISOString();
    let dispatchedNow = 0;

    try {
      const [printers, queuedJobs] = await Promise.all([
        this.prisma.printer.findMany({
          where: { isEnabled: true, mode: 'pool', bedStatus: 'clean' },
          select: { id: true, name: true },
          orderBy: { createdAt: 'asc' },
        }),
        this.prisma.printJob.findMany({
          where: { status: 'queued', storagePath: { not: null } },
          orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
          take: 50,
        }),
      ]);

      if (printers.length === 0 || queuedJobs.length === 0) return 0;

      const claimedJobIds = new Set<string>();
      for (const printer of printers) {
        const driver = this.registry.getDriver(printer.id);
        if (!driver) continue;
        const live = driver.getState();
        if (live.connectionState !== 'connected' || live.workState !== 'idle') continue;

        const match = queuedJobs.find(
          (j) => !claimedJobIds.has(j.id) && (j.printerId === printer.id || j.printerId === null),
        );
        if (!match) continue;

        claimedJobIds.add(match.id);
        try {
          await this.dispatch(match.id, { printerId: printer.id, slotIndex: 0 });
          this.autoDispatchedCount += 1;
          dispatchedNow += 1;
          this.logger.log(
            `Auto-dispatched queued job "${match.filename}" (${match.id}) -> printer "${printer.name}"`,
          );
        } catch (err) {
          this.logger.warn(
            `Auto-dispatch skipped job ${match.id} on ${printer.name}: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(`Auto-dispatch tick failed: ${(err as Error).message}`);
    } finally {
      this.autoDispatchRunning = false;
    }

    return dispatchedNow;
  }

  async list(printerId?: string) {
    // Single JOIN query — zero N+1.
    return this.prisma.printJob.findMany({
      where: printerId ? { printerId } : undefined,
      include: {
        printer: {
          select: {
            id: true,
            name: true,
            brand: true,
            model: true,
            bedStatus: true,
          },
        },
      },
      orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
      take: 100,
    });
  }

  async enqueue(raw: unknown) {
    const parsed = enqueueJobSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    let targetPrinter: {
      id: string;
      brand: string;
      model: string;
      hardwareSpecs: unknown;
    } | null = null;
    if (dto.printerId) {
      const printer = await this.prisma.printer.findUnique({
        where: { id: dto.printerId },
        select: { id: true, brand: true, model: true, hardwareSpecs: true },
      });
      if (!printer) throw new NotFoundException(`Printer ${dto.printerId} not found`);
      targetPrinter = printer;
    }

    let storagePath: string | null = null;
    if (dto.gcodeText) {
      // Phase 1.3 Mandatory Backend Safety Gate at Queue Enqueue
      this.validatePayloadForPrinter(dto.filename, dto.gcodeText, targetPrinter);
      await fs.mkdir(QUEUE_UPLOAD_DIR, { recursive: true });
      const safeDiskName = `${Date.now()}_${randomBytes(4).toString('hex')}_${dto.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const targetPath = path.resolve(QUEUE_UPLOAD_DIR, safeDiskName);
      if (!targetPath.startsWith(QUEUE_UPLOAD_DIR)) {
        throw new BadRequestException('Invalid storage path');
      }
      await fs.writeFile(targetPath, dto.gcodeText, 'utf8');
      storagePath = targetPath;
    }

    return this.prisma.printJob.create({
      data: {
        printerId: dto.printerId ?? null,
        filename: dto.filename,
        storagePath,
        priority: dto.priority,
        estimatedSec: dto.estimatedSec ?? null,
        filamentGrams: dto.filamentGrams ?? null,
        loopTarget: dto.loopTarget,
        loopMode: dto.loopMode,
        ejectionProfileId: dto.ejectionProfileId ?? null,
        loopGroupId: dto.loopGroupId ?? null,
      },
    });
  }

  async dispatch(jobId: string, raw: unknown) {
    const parsed = dispatchJobSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const { printerId, slotIndex } = parsed.data;

    const driver = this.registry.getDriver(printerId);
    if (!driver) {
      throw new ConflictException(`Printer ${printerId} has no active connection`);
    }

    const liveWork = driver.getState().workState;
    if (liveWork === 'printing' || liveWork === 'paused' || liveWork === 'busy') {
      throw new ConflictException(
        `Printer is currently ${liveWork}. Wait for the active print to finish before dispatching.`,
      );
    }

    // Phase 1.3 Mandatory Backend Safety Gate BEFORE dispatch transaction or printer upload!
    // Protects both manual dispatch AND pool auto-dispatch against cross-brand / unsafe G-code or 3MF.
    const [preCheckJob, preCheckPrinter] = await Promise.all([
      this.prisma.printJob.findUnique({ where: { id: jobId } }),
      this.prisma.printer.findUnique({
        where: { id: printerId },
        select: {
          id: true,
          name: true,
          brand: true,
          model: true,
          hardwareSpecs: true,
          bedStatus: true,
          isEnabled: true,
        },
      }),
    ]);
    if (!preCheckJob) throw new NotFoundException(`Job ${jobId} not found`);
    if (!preCheckPrinter) throw new NotFoundException(`Printer ${printerId} not found`);
    let cachedUploadContent: Buffer | null = null;
    if (preCheckJob.storagePath) {
      cachedUploadContent = await fs.readFile(preCheckJob.storagePath);
      this.validatePayloadForPrinter(preCheckJob.filename, cachedUploadContent, preCheckPrinter);
    }

    const job = await this.prisma.$transaction(async (tx) => {
      const [foundJob, printer] = await Promise.all([
        tx.printJob.findUnique({ where: { id: jobId } }),
        tx.printer.findUnique({
          where: { id: printerId },
          select: { id: true, name: true, bedStatus: true, isEnabled: true },
        }),
      ]);

      if (!foundJob) throw new NotFoundException(`Job ${jobId} not found`);
      if (!printer) throw new NotFoundException(`Printer ${printerId} not found`);
      if (!printer.isEnabled) throw new ConflictException(`Printer ${printer.name} is disabled`);
      if (foundJob.status !== 'queued') {
        throw new ConflictException(`Job ${jobId} is not queued (status: ${foundJob.status})`);
      }
      if (printer.bedStatus !== 'clean') {
        throw new ConflictException(
          `Cannot start print: ${printer.name} bed status is "${printer.bedStatus}". Confirm bed is clear first.`,
        );
      }

      const updatedJob = await tx.printJob.update({
        where: { id: jobId },
        data: {
          printerId,
          status: 'dispatched',
          startedAt: new Date(),
        },
      });

      await tx.printer.update({
        where: { id: printerId },
        data: { bedStatus: 'dirty' },
      });

      return updatedJob;
    });

    try {
      if (job.storagePath && driver.uploadAndPrint) {
        const content = cachedUploadContent ?? (await fs.readFile(job.storagePath));
        await driver.uploadAndPrint({
          filename: job.filename,
          content,
          startNow: true,
          autoLevel: true,
          slotIndex,
        });
      } else {
        await driver.startPrint(job.filename);
      }
    } catch (err) {
      await Promise.all([
        this.prisma.printJob.update({
          where: { id: job.id },
          data: {
            status: 'failed',
            errorMessage: (err as Error).message.slice(0, 512),
            finishedAt: new Date(),
          },
        }),
        this.prisma.printer.update({
          where: { id: printerId },
          data: { bedStatus: 'clean' },
        }),
      ]);
      throw new ConflictException(`Failed to dispatch to printer: ${(err as Error).message}`);
    }

    return job;
  }

  async updatePriority(jobId: string, raw: unknown) {
    const schema = z.object({ priority: z.number().int().min(-10).max(100) });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten().fieldErrors);
    const existing = await this.prisma.printJob.findUnique({ where: { id: jobId } });
    if (!existing) throw new NotFoundException(`Job ${jobId} not found`);
    if (existing.status !== 'queued') {
      throw new ConflictException(`Only queued jobs can change priority (current: ${existing.status})`);
    }
    return this.prisma.printJob.update({
      where: { id: jobId },
      data: { priority: parsed.data.priority },
    });
  }

  async assignPrinter(jobId: string, raw: unknown) {
    const schema = z.object({ printerId: z.string().min(1).nullable() });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten().fieldErrors);
    const existing = await this.prisma.printJob.findUnique({ where: { id: jobId } });
    if (!existing) throw new NotFoundException(`Job ${jobId} not found`);
    if (existing.status !== 'queued') {
      throw new ConflictException(`Only queued jobs can be reassigned (current: ${existing.status})`);
    }
    if (parsed.data.printerId) {
      const printer = await this.prisma.printer.findUnique({
        where: { id: parsed.data.printerId },
        select: { id: true, brand: true, model: true, hardwareSpecs: true },
      });
      if (!printer) throw new NotFoundException(`Printer ${parsed.data.printerId} not found`);
      // Phase 1.3 Mandatory Safety Gate on Manual Reassignment: block incompatible brand/thermal G-code
      if (existing.storagePath) {
        const buf = await fs.readFile(existing.storagePath);
        this.validatePayloadForPrinter(existing.filename, buf, printer);
      }
    }
    return this.prisma.printJob.update({
      where: { id: jobId },
      data: { printerId: parsed.data.printerId },
    });
  }

  async retry(jobId: string) {
    const existing = await this.prisma.printJob.findUnique({ where: { id: jobId } });
    if (!existing) throw new NotFoundException(`Job ${jobId} not found`);
    if (!['failed', 'cancelled', 'completed'].includes(existing.status)) {
      throw new ConflictException(`Cannot retry job with status "${existing.status}"`);
    }
    return this.prisma.printJob.create({
      data: {
        printerId: existing.printerId,
        filename: existing.filename,
        storagePath: existing.storagePath,
        priority: existing.priority,
        estimatedSec: existing.estimatedSec,
        filamentGrams: existing.filamentGrams,
        status: 'queued',
      },
    });
  }

  async cancel(jobId: string) {
    const existing = await this.prisma.printJob.findUnique({
      where: { id: jobId },
      select: { id: true, status: true },
    });
    if (!existing) throw new NotFoundException(`Job ${jobId} not found`);

    return this.prisma.printJob.update({
      where: { id: jobId },
      data: { status: 'cancelled', finishedAt: new Date() },
    });
  }
}
