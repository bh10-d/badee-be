import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type BedClearPolicy,
  type BedStatus,
  type PrinterBrand,
  type PrinterMode,
  Prisma,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { gzip as gzipCb } from 'zlib';
import { z } from 'zod';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import {
  type HardwareSpecsOverride,
  type PrinterHardwareSpecs,
  resolvePrinterHardwareSpecs,
} from '../adapters/core/printer-specs';
import { type LanDiscoveryResult, LanDiscoveryService } from '../adapters/discovery/lan-discovery.service';
import type { AuthTokenPayload } from '../auth/token.util';
import { encryptCredentials } from '../common/crypto.util';
import { isAllowedPrinterIp, validateCameraUrlForPrinter } from '../common/network.util';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { RentalPolicyService } from '../rentals/rental-policy.service';
import { PrinterFilesService } from './printer-files.service';
import {
  type CreatePrinterDto,
  computeRuntimeFromJobs,
  createPrinterSchema,
  type PrinterCommandDto,
  printerCommandSchema,
  SAFE_PRINTER_SELECT,
  type UpdatePrinterDto,
  updatePrinterSchema,
} from './printers.schemas';

export {
  type CreatePrinterDto,
  computeRuntimeFromJobs,
  createPrinterSchema,
  type PrinterCommandDto,
  printerCommandSchema,
  type UpdatePrinterDto,
  updatePrinterSchema,
};

const gzip = promisify(gzipCb);

@Injectable()
export class PrintersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly discovery: LanDiscoveryService,
    private readonly rentalPolicy: RentalPolicyService,
    private readonly gcodeValidator: GcodeValidatorService,
    private readonly filesService: PrinterFilesService,
  ) {}

  async discoverLanPrinters(raw: unknown) {
    const schema = z
      .object({
        subnet: z.string().trim().max(32).optional(),
        timeoutMs: z.number().int().min(1000).max(5000).optional(),
      })
      .optional();
    const parsed = schema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    let result: LanDiscoveryResult;
    try {
      result = await this.discovery.scan(parsed.data ?? {});
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }

    // Cross-reference discovered printers against PostgreSQL in 1 single query (zero N+1)
    const existing = await this.prisma.printer.findMany({
      select: { id: true, ip: true, serialNumber: true },
    });
    const byIp = new Map(existing.map((p) => [p.ip, p.id]));
    const bySn = new Map(existing.filter((p) => p.serialNumber).map((p) => [p.serialNumber!, p.id]));

    return {
      scannedSubnets: result.scannedSubnets,
      durationMs: result.durationMs,
      printers: result.printers.map((p) => {
        const existingPrinterId =
          byIp.get(p.ip) ?? (p.serialNumber ? bySn.get(p.serialNumber) : undefined) ?? null;
        return {
          ...p,
          alreadyRegistered: existingPrinterId !== null,
          existingPrinterId,
        };
      }),
    };
  }

  getCatalog() {
    return this.registry.getSupportedCatalog();
  }

  async findAll(user: AuthTokenPayload) {
    let allowedIds: string[] | undefined;
    if (user.role === 'renter') {
      allowedIds = await this.rentalPolicy.getActivePrinterIdsForRenter(user.sub);
      if (allowedIds.length === 0) return [];
    }

    // Single query with aggregated queued job count — zero N+1 queries.
    const rows = await this.prisma.printer.findMany({
      where: allowedIds ? { id: { in: allowedIds } } : undefined,
      select: {
        ...SAFE_PRINTER_SELECT,
        _count: {
          select: {
            jobs: { where: { status: 'queued' } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Batch runtime aggregation across all visible printers in 1 query (zero N+1)
    const printerIds = rows.map((r) => r.id);
    const runtimeJobs =
      printerIds.length > 0
        ? await this.prisma.printJob.findMany({
            where: {
              printerId: { in: printerIds },
              status: { in: ['completed', 'printing', 'paused', 'failed', 'cancelled'] },
            },
            select: {
              printerId: true,
              status: true,
              startedAt: true,
              finishedAt: true,
              estimatedSec: true,
            },
          })
        : [];
    const jobsByPrinter = new Map<string, typeof runtimeJobs>();
    for (const j of runtimeJobs) {
      if (!j.printerId) continue;
      const arr = jobsByPrinter.get(j.printerId) ?? [];
      arr.push(j);
      jobsByPrinter.set(j.printerId, arr);
    }

    const liveStates = this.registry.getAllStates();
    return rows.map((row) => {
      const driver = this.registry.getDriver(row.id);
      const rt = computeRuntimeFromJobs(jobsByPrinter.get(row.id) ?? []);
      return {
        ...row,
        queuedJobs: row._count.jobs,
        _count: undefined,
        totalPrintSeconds: rt.totalPrintSeconds,
        totalPrintsCount: rt.totalPrintsCount,
        completedPrintsCount: rt.completedPrintsCount,
        live: liveStates.get(row.id) ?? null,
        capabilities: driver?.getCapabilities() ?? null,
        specs: this.resolveSpecs(row, driver?.getFirmwareSpecs?.() ?? null),
      };
    });
  }

  private resolveSpecs(
    row: { brand: string; model: string; hardwareSpecs?: unknown },
    firmwareSpecs?: HardwareSpecsOverride | null,
  ): PrinterHardwareSpecs {
    return resolvePrinterHardwareSpecs(row.brand, row.model, firmwareSpecs, row.hardwareSpecs);
  }

  async findOne(id: string, user: AuthTokenPayload) {
    let renterSince: Date | null = null;
    if (user.role === 'renter') {
      const session = await this.rentalPolicy.getActiveSessionForRenterPrinter(user.sub, id);
      if (!session) {
        throw new ForbiddenException('You do not have an active rental session for this printer');
      }
      renterSince = session.startsAt;
    }
    // Single query fetching printer + tenant-scoped events & jobs (no N+1, no cross-tenant leak).
    const row = await this.prisma.printer.findUnique({
      where: { id },
      select: {
        ...SAFE_PRINTER_SELECT,
        events: {
          where: renterSince ? { createdAt: { gte: renterSince } } : undefined,
          orderBy: { createdAt: 'desc' },
          take: 25,
          select: {
            id: true,
            level: true,
            type: true,
            message: true,
            createdAt: true,
          },
        },
        jobs:
          user.role === 'renter'
            ? false
            : {
                where: { status: { in: ['queued', 'dispatched', 'printing', 'paused'] } },
                orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
                take: 20,
                select: {
                  id: true,
                  filename: true,
                  status: true,
                  priority: true,
                  estimatedSec: true,
                  filamentGrams: true,
                  createdAt: true,
                },
              },
      },
    });

    if (!row) throw new NotFoundException(`Printer ${id} not found`);

    const driver = this.registry.getDriver(row.id);
    return {
      ...row,
      live: this.registry.getState(row.id),
      capabilities: driver?.getCapabilities() ?? null,
      specs: this.resolveSpecs(row, driver?.getFirmwareSpecs?.() ?? null),
    };
  }

  async create(raw: unknown) {
    const parsed = createPrinterSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    if (!this.registry.isSupported(dto.brand, dto.model)) {
      throw new BadRequestException(`Unsupported model "${dto.model}" for brand "${dto.brand}"`);
    }
    if (!isAllowedPrinterIp(dto.ip)) {
      throw new BadRequestException(
        'Invalid or disallowed IPv4 address (loopback/metadata/multicast blocked)',
      );
    }

    let safeCameraUrl: string | null = null;
    try {
      safeCameraUrl = validateCameraUrlForPrinter(dto.cameraUrl, dto.ip);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }

    const existing = await this.prisma.printer.findUnique({
      where: { ip: dto.ip },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(`A printer with IP ${dto.ip} already exists`);
    }

    const credentialsEncrypted =
      Object.keys(dto.credentials).length > 0
        ? encryptCredentials(dto.credentials, getEnv().CREDENTIALS_ENCRYPTION_KEY)
        : null;

    const created = await this.prisma.printer.create({
      data: {
        name: dto.name,
        brand: dto.brand as PrinterBrand,
        model: dto.model.toLowerCase(),
        ip: dto.ip,
        serialNumber: dto.serialNumber?.trim() || null,
        cameraUrl: safeCameraUrl,
        mode: dto.mode as PrinterMode,
        isEnabled: dto.isEnabled,
        credentialsEncrypted,
      },
    });

    this.registry.registerAndConnect(created);

    const { credentialsEncrypted: _hidden, ...safe } = created;
    return { ...safe, live: this.registry.getState(created.id) };
  }

  async update(id: string, raw: unknown) {
    const parsed = updatePrinterSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    const existing = await this.prisma.printer.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Printer ${id} not found`);

    const nextIp = dto.ip ?? existing.ip;
    if (dto.ip) {
      if (!isAllowedPrinterIp(dto.ip)) {
        throw new BadRequestException('Invalid or disallowed IPv4 address');
      }
      if (dto.ip !== existing.ip) {
        const conflict = await this.prisma.printer.findUnique({
          where: { ip: dto.ip },
          select: { id: true },
        });
        if (conflict) {
          throw new ConflictException(`A printer with IP ${dto.ip} already exists`);
        }
      }
    }

    let nextCameraUrl = existing.cameraUrl;
    if (dto.cameraUrl !== undefined) {
      try {
        nextCameraUrl = validateCameraUrlForPrinter(dto.cameraUrl, nextIp);
      } catch (err) {
        throw new BadRequestException((err as Error).message);
      }
    }

    const credentialsEncrypted = dto.credentials
      ? encryptCredentials(dto.credentials, getEnv().CREDENTIALS_ENCRYPTION_KEY)
      : undefined;

    if (dto.ejectionProfileId) {
      const profile = await this.prisma.ejectionProfile.findUnique({
        where: { id: dto.ejectionProfileId },
        select: { id: true },
      });
      if (!profile) {
        throw new NotFoundException(`Ejection profile ${dto.ejectionProfileId} not found`);
      }
    }

    const updated = await this.prisma.printer.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.ip !== undefined ? { ip: dto.ip } : {}),
        ...(dto.serialNumber !== undefined ? { serialNumber: dto.serialNumber?.trim() || null } : {}),
        ...(dto.cameraUrl !== undefined ? { cameraUrl: nextCameraUrl } : {}),
        ...(dto.mode !== undefined ? { mode: dto.mode as PrinterMode } : {}),
        ...(dto.bedStatus !== undefined ? { bedStatus: dto.bedStatus as BedStatus } : {}),
        ...(dto.isEnabled !== undefined ? { isEnabled: dto.isEnabled } : {}),
        ...(dto.autoEjectEnabled !== undefined ? { autoEjectEnabled: dto.autoEjectEnabled } : {}),
        ...(dto.ejectionProfileId !== undefined ? { ejectionProfileId: dto.ejectionProfileId } : {}),
        ...(dto.bedClearPolicy !== undefined ? { bedClearPolicy: dto.bedClearPolicy as BedClearPolicy } : {}),
        ...(credentialsEncrypted !== undefined ? { credentialsEncrypted } : {}),
        ...(dto.hardwareSpecs !== undefined
          ? {
              hardwareSpecs:
                dto.hardwareSpecs === null ? Prisma.DbNull : (dto.hardwareSpecs as Prisma.InputJsonValue),
            }
          : {}),
      },
    });

    // Reconnect only when connection-relevant fields changed
    if (
      dto.ip !== undefined ||
      dto.serialNumber !== undefined ||
      dto.cameraUrl !== undefined ||
      dto.isEnabled !== undefined ||
      dto.credentials !== undefined
    ) {
      this.registry.registerAndConnect(updated);
    }

    const driver = this.registry.getDriver(updated.id);
    const { credentialsEncrypted: _hidden, ...safe } = updated;
    return {
      ...safe,
      live: this.registry.getState(updated.id),
      capabilities: driver?.getCapabilities() ?? null,
      specs: this.resolveSpecs(updated, driver?.getFirmwareSpecs?.() ?? null),
    };
  }

  async confirmBedClear(id: string) {
    const existing = await this.prisma.printer.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException(`Printer ${id} not found`);

    const liveWork = this.registry.getState(id)?.workState;
    if (liveWork === 'printing' || liveWork === 'paused' || liveWork === 'busy') {
      throw new ConflictException(
        `Cannot confirm bed clear while printer is ${liveWork}. Wait for the print to finish or stop it first.`,
      );
    }

    const updated = await this.prisma.printer.update({
      where: { id },
      data: { bedStatus: 'clean' },
      select: SAFE_PRINTER_SELECT,
    });
    await this.prisma.printerEvent.create({
      data: {
        printerId: id,
        level: 'info',
        type: 'bed_cleared',
        message: 'Operator confirmed print bed is clear',
      },
    });
    return updated;
  }

  async remove(id: string) {
    const existing = await this.prisma.printer.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException(`Printer ${id} not found`);

    this.registry.unregister(id);
    await this.prisma.printer.delete({ where: { id } });
    return { deleted: true, id };
  }

  async sendCommand(id: string, raw: unknown, user: AuthTokenPayload) {
    const parsed = printerCommandSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const cmd = parsed.data;

    if (user.role === 'renter') {
      await this.rentalPolicy.assertRenterCanCommand(user.sub, id, cmd);
    }

    const driver = this.registry.getDriver(id);
    if (!driver) {
      throw new NotFoundException(`No active driver for printer ${id}`);
    }

    // Enforce per-printer hardware safety limits (nozzle/bed temp ceilings, max jog step)
    if (cmd.action === 'temperature' || cmd.action === 'move') {
      const printerRow = await this.prisma.printer.findUnique({
        where: { id },
        select: { brand: true, model: true, hardwareSpecs: true },
      });
      if (printerRow) {
        const specs = this.resolveSpecs(printerRow, driver.getFirmwareSpecs?.() ?? null);
        if (cmd.action === 'temperature') {
          if (cmd.nozzle !== undefined && cmd.nozzle > specs.thermalLimits.maxNozzleTemp) {
            throw new BadRequestException(
              `Nozzle target ${cmd.nozzle}°C exceeds printer hardware limit (${specs.thermalLimits.maxNozzleTemp}°C)`,
            );
          }
          if (cmd.bed !== undefined && cmd.bed > specs.thermalLimits.maxBedTemp) {
            throw new BadRequestException(
              `Bed target ${cmd.bed}°C exceeds printer hardware limit (${specs.thermalLimits.maxBedTemp}°C)`,
            );
          }
          if (cmd.chamber !== undefined) {
            if (specs.thermalLimits.maxChamberTemp <= 0) {
              throw new BadRequestException('This printer does not have an active chamber heater');
            }
            if (cmd.chamber > specs.thermalLimits.maxChamberTemp) {
              throw new BadRequestException(
                `Chamber target ${cmd.chamber}°C exceeds hardware limit (${specs.thermalLimits.maxChamberTemp}°C)`,
              );
            }
          }
        } else if (cmd.action === 'move' && Math.abs(cmd.deltaMm) > specs.motionLimits.maxJogStepMm) {
          throw new BadRequestException(
            `Jog step ${cmd.deltaMm}mm exceeds printer safety limit (±${specs.motionLimits.maxJogStepMm}mm)`,
          );
        }
      }
    }

    // Safety interlock: lock motion, homing, filament changes, and calibration while a print is active.
    const liveWorkState = driver.getState().workState;
    const isPrintActive =
      liveWorkState === 'printing' || liveWorkState === 'paused' || liveWorkState === 'busy';
    const lockedActions = new Set(['move', 'home', 'filament', 'filament_slot', 'maintenance']);
    if (isPrintActive && lockedActions.has(cmd.action)) {
      throw new ConflictException(
        `Action "${cmd.action}" is locked while printer is ${liveWorkState}. Stop the print first.`,
      );
    }

    try {
      switch (cmd.action) {
        case 'pause':
          await driver.pause();
          break;
        case 'resume':
          await driver.resume();
          break;
        case 'stop':
          await driver.stop();
          break;
        case 'emergency_stop':
          await driver.emergencyStop();
          break;
        case 'home':
          await driver.home(cmd.axes);
          break;
        case 'light':
          await driver.setLight(cmd.on);
          break;
        case 'temperature':
          await driver.setTemperature({
            nozzle: cmd.nozzle,
            bed: cmd.bed,
            chamber: cmd.chamber,
          });
          break;
        case 'move':
          if (!driver.move) throw new BadRequestException('Axis jog not supported by this driver');
          await driver.move(cmd.axis, cmd.deltaMm);
          break;
        case 'fan':
          if (!driver.setFan) throw new BadRequestException('Fan control not supported by this driver');
          await driver.setFan(cmd.fan, cmd.speedPercent);
          break;
        case 'speed_mode':
          if (!driver.setSpeedMode) {
            throw new BadRequestException('Speed mode not supported by this driver');
          }
          await driver.setSpeedMode(cmd.mode);
          break;
        case 'maintenance':
          if (!driver.runMaintenance) {
            throw new BadRequestException('Maintenance routines not supported by this driver');
          }
          await driver.runMaintenance(cmd.task);
          break;
        case 'filament':
          if (!driver.filamentOp) {
            throw new BadRequestException('Filament load/unload not supported by this driver');
          }
          await driver.filamentOp(cmd.op, cmd.slot);
          break;
        case 'filament_slot': {
          if (!driver.setFilamentSlot) {
            throw new BadRequestException('Multi-slot filament editing not supported by this driver');
          }
          const rack = driver.getState().filamentRack;
          const maxSupported = Math.max(1, rack?.totalSlots ?? driver.getState().filamentSlots?.length ?? 4);
          if (rack?.source === 'telemetry' && !rack.supportsSlotEdit) {
            throw new BadRequestException('Printer reported read-only / single external filament slot');
          }
          if (cmd.slot > maxSupported) {
            throw new BadRequestException(
              `Slot ${cmd.slot} exceeds printer detected slot count (${maxSupported})`,
            );
          }
          await driver.setFilamentSlot(cmd.slot, cmd.material, cmd.colorHex);
          break;
        }
        case 'skip_objects': {
          if (!driver.skipObjects) {
            throw new BadRequestException('Skip objects is not supported by this printer driver');
          }
          await driver.skipObjects(cmd.objectIds);
          break;
        }
        case 'raw_gcode': {
          if (user.role === 'renter') {
            throw new ForbiddenException('Raw G-code terminal is restricted to operators and admins');
          }
          if (!driver.sendRawGcode) {
            throw new BadRequestException('Raw G-code terminal is not supported by this printer driver');
          }
          const forbiddenRaw = /\b(M997|M999|M502|M500|M112|M303|FIRMWARE_RESTART|SAVE_CONFIG|SHUTDOWN)\b/i;
          if (forbiddenRaw.test(cmd.gcode)) {
            throw new BadRequestException('Blocked dangerous firmware/system G-code command');
          }
          const printerRow = await this.prisma.printer.findUnique({
            where: { id },
            select: { brand: true, model: true, hardwareSpecs: true },
          });
          if (printerRow) {
            const specs = this.resolveSpecs(printerRow, driver.getFirmwareSpecs?.() ?? null);
            const v = this.gcodeValidator.validate(cmd.gcode, {
              maxNozzleTemp: specs.thermalLimits.maxNozzleTemp,
              maxBedTemp: specs.thermalLimits.maxBedTemp,
              maxChamberTemp: specs.thermalLimits.maxChamberTemp,
              buildVolume: specs.buildVolumeMm,
              travelLimitsMm: specs.travelLimitsMm,
              maxAccelMmS2: specs.motionLimits.maxAccelMmS2,
              maxFeedratePct: specs.motionLimits.maxFeedratePct,
              maxFlowPct: specs.motionLimits.maxFlowPct,
              printerBrand: printerRow.brand,
              printerModel: printerRow.model,
              remainingRentalSec: null,
            });
            if (!v.safe) {
              throw new BadRequestException(`G-code blocked by safety policy: ${v.violations.join('; ')}`);
            }
          }
          await driver.sendRawGcode(cmd.gcode);
          break;
        }
      }
    } catch (err) {
      await this.prisma.printerEvent
        .create({
          data: {
            printerId: id,
            level: 'warn',
            type: 'cmd_failed',
            message: `Command ${cmd.action} failed: ${(err as Error).message}`.slice(0, 512),
          },
        })
        .catch(() => {});
      throw err;
    }

    await this.prisma.printerEvent.create({
      data: {
        printerId: id,
        level: cmd.action === 'emergency_stop' ? 'warn' : 'info',
        type: `cmd_${cmd.action}`,
        message: `Command dispatched: ${cmd.action}`,
      },
    });

    return { ok: true, action: cmd.action };
  }

  async validateGcode(id: string, raw: unknown, user: AuthTokenPayload) {
    const schema = z.object({
      filename: z.string().trim().min(1).max(255),
      gcodeText: z
        .string()
        .min(1)
        .max(50 * 1024 * 1024, 'G-code payload exceeds 50MB validation limit'),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const printer = await this.prisma.printer.findUnique({
      where: { id },
      select: { id: true, brand: true, model: true, hardwareSpecs: true },
    });
    if (!printer) throw new NotFoundException(`Printer ${id} not found`);

    const driver = this.registry.getDriver(id);
    const specs = this.resolveSpecs(printer, driver?.getFirmwareSpecs?.() ?? null);

    let maxNozzleTemp = specs.thermalLimits.maxNozzleTemp;
    let maxBedTemp = specs.thermalLimits.maxBedTemp;
    let remainingRentalSec: number | null = null;

    if (user.role === 'renter') {
      const session = await this.rentalPolicy.getActiveSessionForRenterPrinter(user.sub, id);
      if (!session) {
        throw new ForbiddenException('You do not have an active rental session for this printer');
      }
      // Effective safety ceiling is ALWAYS the stricter of hardware limit and rental session limit
      maxNozzleTemp = Math.min(specs.thermalLimits.maxNozzleTemp, session.maxNozzleTemp);
      maxBedTemp = Math.min(specs.thermalLimits.maxBedTemp, session.maxBedTemp);
      remainingRentalSec = Math.max(0, Math.floor((session.endsAt.getTime() - Date.now()) / 1000));
    }

    return this.gcodeValidator.validateArtifact(parsed.data.filename, parsed.data.gcodeText, {
      maxNozzleTemp,
      maxBedTemp,
      maxChamberTemp: specs.thermalLimits.maxChamberTemp,
      buildVolume: specs.buildVolumeMm,
      travelLimitsMm: specs.travelLimitsMm,
      maxAccelMmS2: specs.motionLimits.maxAccelMmS2,
      maxFeedratePct: specs.motionLimits.maxFeedratePct,
      maxFlowPct: specs.motionLimits.maxFlowPct,
      printerBrand: printer.brand,
      printerModel: printer.model,
      remainingRentalSec,
    });
  }

  /**
   * Validates a `.gcode` payload with `GcodeValidatorService` (<50ms), enforces bed-clear safety
   * before starting a physical print, uploads directly to the printer over LAN, and triggers print.
   */
  async uploadAndPrint(id: string, raw: unknown, user: AuthTokenPayload) {
    const schema = z.object({
      filename: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine(
          (f) => /\.(gcode|gco|3mf)$/i.test(f),
          'Only .gcode, .gco, or .3mf files can be printed directly',
        ),
      gcodeText: z
        .string()
        .min(1)
        .max(50 * 1024 * 1024, 'G-code file exceeds 50MB upload limit'),
      startNow: z.boolean().optional().default(true),
      autoLevel: z.boolean().optional().default(true),
      slotIndex: z.number().int().min(0).max(15).optional().default(0),
      amsMapping: z.array(z.number().int().min(-1).max(15)).max(16).optional(),
      timelapse: z.boolean().optional(),
      flowCali: z.boolean().optional(),
      vibrationCali: z.boolean().optional(),
      useAms: z.boolean().optional(),
      estimatedSec: z.number().int().min(0).nullish(),
      filamentGrams: z.number().min(0).nullish(),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    const printer = await this.prisma.printer.findUnique({
      where: { id },
      select: { id: true, name: true, brand: true, model: true, bedStatus: true, isEnabled: true },
    });
    if (!printer?.isEnabled) {
      throw new NotFoundException(`Printer ${id} not found or disabled`);
    }

    // 1. Run mandatory G-code safety validation (thermal caps, build bounds, forbidden cmds, rental window)
    const validation = await this.validateGcode(
      id,
      { filename: dto.filename, gcodeText: dto.gcodeText },
      user,
    );
    if (!validation.safe) {
      throw new BadRequestException(`G-code blocked by safety policy: ${validation.violations.join('; ')}`);
    }

    // 2. Enforce bed-clear safety gate before physically starting a print
    if (dto.startNow && printer.bedStatus !== 'clean') {
      throw new ConflictException(
        `Cannot start print on "${printer.name}": bed status is "${printer.bedStatus}". Confirm Bed Clear first.`,
      );
    }

    const driver = this.registry.getDriver(id);
    if (!driver?.uploadAndPrint) {
      throw new BadRequestException(
        `Direct G-code upload is not supported by driver ${printer.brand}/${printer.model}`,
      );
    }

    const liveWork = driver.getState().workState;
    if (dto.startNow && (liveWork === 'printing' || liveWork === 'paused' || liveWork === 'busy')) {
      throw new ConflictException(
        `Printer "${printer.name}" is currently ${liveWork}. Stop the active job before starting a new print.`,
      );
    }

    const result = await driver.uploadAndPrint({
      filename: dto.filename,
      content: Buffer.from(dto.gcodeText, 'utf8'),
      startNow: dto.startNow,
      autoLevel: dto.autoLevel,
      slotIndex: dto.slotIndex,
      ...(dto.amsMapping ? { amsMapping: dto.amsMapping } : {}),
      ...(dto.timelapse !== undefined ? { timelapse: dto.timelapse } : {}),
      ...(dto.flowCali !== undefined ? { flowCali: dto.flowCali } : {}),
      ...(dto.vibrationCali !== undefined ? { vibrationCali: dto.vibrationCali } : {}),
      ...(dto.useAms !== undefined ? { useAms: dto.useAms } : {}),
    });

    if (result.started) {
      await this.prisma.printer.update({
        where: { id },
        data: { bedStatus: 'dirty' },
      });
    }

    // Persist uploaded G-code permanently to disk & create PrintJob history record
    // so PrinterConsoleView can auto-load the active G-code and track total machine runtime.
    let printJobId: string | null = null;
    try {
      const histDir = path.resolve(process.cwd(), 'uploads', 'print-history');
      await fs.mkdir(histDir, { recursive: true });
      const storagePath = path.join(histDir, `pj_${Date.now()}_${randomBytes(4).toString('hex')}.gcode.gz`);
      const gz = await gzip(Buffer.from(dto.gcodeText, 'utf8'), { level: 3 });
      await fs.writeFile(storagePath, gz);

      // Close any stale 'printing' job on this printer before recording the new one
      await this.prisma.printJob.updateMany({
        where: { printerId: id, status: { in: ['printing', 'paused', 'dispatched'] } },
        data: { status: 'completed', finishedAt: new Date() },
      });

      const parsedGramsMatch = /;\s*(?:total\s+)?filament used \[g\]\s*=\s*([0-9.]+)/i.exec(
        dto.gcodeText.slice(-12000),
      );
      const estGrams =
        dto.filamentGrams ?? (parsedGramsMatch ? Number.parseFloat(parsedGramsMatch[1]) : null);
      const pj = await this.prisma.printJob.create({
        data: {
          printerId: id,
          filename: result.filename,
          storagePath,
          status: result.started ? 'printing' : 'completed',
          estimatedSec: dto.estimatedSec ?? null,
          filamentGrams: estGrams && Number.isFinite(estGrams) ? estGrams : null,
          startedAt: new Date(),
          finishedAt: result.started ? null : new Date(),
        },
        select: { id: true },
      });
      printJobId = pj.id;
    } catch {
      // Non-fatal: physical print already started cleanly
    }

    await this.prisma.printerEvent.create({
      data: {
        printerId: id,
        level: 'info',
        type: 'upload_print',
        message: result.started
          ? `Uploaded & started print: ${result.filename}`
          : `Uploaded G-code to printer: ${result.filename}`,
      },
    });

    return { ...result, printJobId, validation };
  }

  getActiveGcode(id: string, user: AuthTokenPayload) {
    return this.filesService.getActiveGcode(id, user);
  }

  getPrintHistory(id: string, user: AuthTokenPayload, limit = 40) {
    return this.filesService.getPrintHistory(id, user, limit);
  }

  resolveCameraStream(id: string, user: AuthTokenPayload) {
    return this.filesService.resolveCameraStream(id, user);
  }

  listPrinterFiles(id: string, dir = '/', user: AuthTokenPayload) {
    return this.filesService.listPrinterFiles(id, dir, user);
  }

  deletePrinterFile(id: string, remotePath: string, user: AuthTokenPayload) {
    return this.filesService.deletePrinterFile(id, remotePath, user);
  }

  downloadPrinterFile(id: string, remotePath: string, user: AuthTokenPayload) {
    return this.filesService.downloadPrinterFile(id, remotePath, user);
  }

  startPrinterLocalFile(id: string, raw: unknown, user: AuthTokenPayload) {
    return this.filesService.startPrinterLocalFile(id, raw, user);
  }
}
