import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import * as fs from 'fs/promises';
import * as path from 'path';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import type { HardwareSpecsOverride } from '../adapters/core/printer-specs';
import { PrismaService } from '../database/prisma.service';
import { CameraSnapshotService } from '../dataset/camera-snapshot.service';
import { type GcodeValidationResult, GcodeValidatorService } from '../rentals/gcode-validator.service';
import {
  analyzeBedCleanliness,
  decodeJpegToRgba,
  getDefaultBedVisionCalibration,
} from './bed-vision-analyzer.util';
import { buildTargetedResweepGcode } from './detachment-gcode-builder.util';
import {
  bedVisionCalibrationSchema,
  executeResweepSchema,
  visionImageInputSchema,
  visionScanRequestSchema,
} from './farmloop.schemas';
import type { BedVisionCalibration, BedVisionScanResult, PrinterEjectionKinematics } from './farmloop.types';
import { resolvePrinterEjectionKinematics } from './printer-ejection-kinematics';

const VISION_STORAGE_ROOT = path.resolve(process.cwd(), 'storage', 'farmloop');

function safePrinterDir(printerId: string): string {
  const safeId = printerId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new BadRequestException('Invalid printer ID');
  const dir = path.resolve(VISION_STORAGE_ROOT, safeId);
  if (!dir.startsWith(VISION_STORAGE_ROOT)) {
    throw new BadRequestException('Invalid vision storage path');
  }
  return dir;
}

function stripBase64ImagePrefix(raw: string): Buffer {
  const cleaned = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '').trim();
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length < 64) {
    throw new BadRequestException('Uploaded image is empty or invalid');
  }
  return buf;
}

@Injectable()
export class BedVisionService {
  private readonly logger = new Logger(BedVisionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly cameraSnapshot: CameraSnapshotService,
    private readonly gcodeValidator: GcodeValidatorService,
  ) {}

  private resolveCalibration(raw: unknown): BedVisionCalibration {
    if (raw && typeof raw === 'object') {
      const parsed = bedVisionCalibrationSchema.safeParse(raw);
      if (parsed.success) {
        const extra = raw as { baselineCapturedAt?: string | null };
        return {
          ...parsed.data,
          baselineCapturedAt: extra.baselineCapturedAt ?? null,
        };
      }
    }
    return getDefaultBedVisionCalibration();
  }

  private async getPrinterAndKinematics(printerId: string): Promise<{
    printer: {
      id: string;
      name: string;
      brand: string;
      model: string;
      bedStatus: string;
      hardwareSpecs: unknown;
      bedVisionCalibrationJson: unknown;
    };
    kinematics: PrinterEjectionKinematics;
    calibration: BedVisionCalibration;
  }> {
    const printer = await this.prisma.printer.findUnique({
      where: { id: printerId },
      select: {
        id: true,
        name: true,
        brand: true,
        model: true,
        bedStatus: true,
        hardwareSpecs: true,
        bedVisionCalibrationJson: true,
      },
    });
    if (!printer) throw new NotFoundException(`Printer ${printerId} not found`);

    const driver = this.registry.getDriver(printerId);
    const kinematics = resolvePrinterEjectionKinematics(
      printer.brand,
      printer.model,
      (printer.hardwareSpecs as HardwareSpecsOverride | null) ?? driver?.getFirmwareSpecs?.() ?? null,
    );
    const calibration = this.resolveCalibration(printer.bedVisionCalibrationJson);
    return { printer, kinematics, calibration };
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async getVisionStatus(printerId: string) {
    const { printer, kinematics, calibration } = await this.getPrinterAndKinematics(printerId);
    const dir = safePrinterDir(printerId);
    const [hasBaseline, hasLatest] = await Promise.all([
      this.fileExists(path.join(dir, 'baseline.jpg')),
      this.fileExists(path.join(dir, 'latest.jpg')),
    ]);
    return {
      printerId: printer.id,
      printerName: printer.name,
      brand: printer.brand,
      model: printer.model,
      bedStatus: printer.bedStatus,
      kinematics,
      calibration,
      hasBaseline,
      hasLatest,
    };
  }

  async updateCalibration(printerId: string, rawBody: unknown) {
    const parsed = bedVisionCalibrationSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const { calibration } = await this.getPrinterAndKinematics(printerId);
    const next: BedVisionCalibration = {
      ...parsed.data,
      baselineCapturedAt: calibration.baselineCapturedAt ?? null,
    };

    await this.prisma.printer.update({
      where: { id: printerId },
      data: { bedVisionCalibrationJson: next as unknown as Prisma.InputJsonValue },
    });
    return next;
  }

  async captureOrUploadBaseline(printerId: string, rawBody: unknown) {
    const parsed = visionImageInputSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const { calibration } = await this.getPrinterAndKinematics(printerId);

    let frameBuffer: Buffer | null = null;
    if (parsed.data.imageBase64) {
      frameBuffer = stripBase64ImagePrefix(parsed.data.imageBase64);
    } else {
      frameBuffer = await this.cameraSnapshot.captureSingleFrame(printerId, 5000);
      if (!frameBuffer) {
        throw new ConflictException(
          'Unable to capture live JPEG frame from printer camera. Check camera connection or upload a test JPEG image.',
        );
      }
    }

    // Verify JPEG integrity before saving
    const decoded = decodeJpegToRgba(frameBuffer);
    const dir = safePrinterDir(printerId);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'baseline.jpg'), frameBuffer);

    const nextCal: BedVisionCalibration = {
      ...calibration,
      baselineCapturedAt: new Date().toISOString(),
    };
    await this.prisma.printer.update({
      where: { id: printerId },
      data: { bedVisionCalibrationJson: nextCal as unknown as Prisma.InputJsonValue },
    });

    return {
      saved: true,
      width: decoded.width,
      height: decoded.height,
      baselineCapturedAt: nextCal.baselineCapturedAt,
    };
  }

  async scanBed(
    printerId: string,
    rawBody: unknown,
  ): Promise<{
    scan: BedVisionScanResult;
    resweepGcode: string | null;
    validation: GcodeValidationResult | null;
    imageWidth: number;
    imageHeight: number;
  }> {
    const parsed = visionScanRequestSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    const { kinematics, calibration } = await this.getPrinterAndKinematics(printerId);
    const dir = safePrinterDir(printerId);

    let liveBuffer: Buffer | null = null;
    if (dto.imageBase64) {
      liveBuffer = stripBase64ImagePrefix(dto.imageBase64);
    } else {
      liveBuffer = await this.cameraSnapshot.captureSingleFrame(printerId, 5000);
      if (!liveBuffer) {
        throw new ConflictException(
          'Printer camera snapshot unavailable. Upload a test JPEG or verify live camera stream.',
        );
      }
    }

    const liveDecoded = decodeJpegToRgba(liveBuffer);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'latest.jpg'), liveBuffer);

    let baselineDecoded = null;
    if (dto.baselineBase64) {
      baselineDecoded = decodeJpegToRgba(stripBase64ImagePrefix(dto.baselineBase64));
    } else {
      const basePath = path.join(dir, 'baseline.jpg');
      if (await this.fileExists(basePath)) {
        const baseBuf = await fs.readFile(basePath);
        baselineDecoded = decodeJpegToRgba(baseBuf);
      }
    }

    const scan = analyzeBedCleanliness(printerId, liveDecoded, baselineDecoded, calibration, kinematics);

    let resweepGcode: string | null = null;
    let validation: GcodeValidationResult | null = null;

    if (scan.clusters.length > 0) {
      const generated = buildTargetedResweepGcode(kinematics, scan.clusters, {
        pushHeightMm: dto.pushHeightMm,
        pushAccelMmS2: dto.pushAccelMmS2,
        speed: dto.speed,
      });
      resweepGcode = generated.gcodeText;
      validation = this.gcodeValidator.validate(resweepGcode, {
        maxNozzleTemp: kinematics.thermalLimits.maxNozzleTemp,
        maxBedTemp: kinematics.thermalLimits.maxBedTemp,
        buildVolume: kinematics.buildVolumeMm,
        travelLimitsMm: kinematics.travelLimitsMm,
        printerBrand: kinematics.brand,
        printerModel: kinematics.model,
        remainingRentalSec: null,
      });
    }

    return {
      scan,
      resweepGcode,
      validation,
      imageWidth: liveDecoded.width,
      imageHeight: liveDecoded.height,
    };
  }

  /**
   * Executes a previously validated camera-targeted re-sweep on a connected idle printer
   * after enforcing cold-nozzle, cold-bed, and max-2-attempt safety guards.
   */
  async executeTargetedResweep(printerId: string, rawBody: unknown) {
    const parsed = executeResweepSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    if (dto.attempt > 2) {
      throw new ConflictException(
        'Stuck-part safety guard: maximum 2 automated re-sweep attempts reached. Manual inspection required.',
      );
    }

    const { printer, kinematics } = await this.getPrinterAndKinematics(printerId);
    const driver = this.registry.getDriver(printerId);
    if (!driver) {
      throw new ConflictException(`Printer "${printer.name}" is not connected`);
    }

    const state = driver.getState();
    if (state.connectionState !== 'connected' || state.workState !== 'idle') {
      throw new ConflictException(
        `Printer "${printer.name}" must be connected and idle before re-sweep (current: ${state.workState})`,
      );
    }
    if (state.temperatures.nozzle.actual > 70) {
      throw new ConflictException(
        `Hotend too hot for safe push (${state.temperatures.nozzle.actual}°C > 70°C). Wait for cooldown.`,
      );
    }
    if (state.temperatures.bed.actual > 45) {
      throw new ConflictException(
        `Build plate too hot for safe push (${state.temperatures.bed.actual}°C > 45°C). Wait for cooldown.`,
      );
    }

    const validation = this.gcodeValidator.validate(dto.gcodeText, {
      maxNozzleTemp: kinematics.thermalLimits.maxNozzleTemp,
      maxBedTemp: kinematics.thermalLimits.maxBedTemp,
      buildVolume: kinematics.buildVolumeMm,
      travelLimitsMm: kinematics.travelLimitsMm,
      printerBrand: kinematics.brand,
      printerModel: kinematics.model,
      remainingRentalSec: null,
    });
    if (!validation.safe) {
      throw new BadRequestException(
        `Targeted re-sweep blocked by Hardware Safety Gate: ${validation.violations.join('; ')}`,
      );
    }
    if (validation.stats.maxNozzleTemp > 0 || validation.stats.maxBedTemp > 0) {
      throw new BadRequestException('Targeted re-sweep G-code must not enable heaters');
    }

    if (driver.uploadAndPrint) {
      await driver.uploadAndPrint({
        filename: `FL_RESWEEP_ATTEMPT_${dto.attempt}.gcode`,
        content: Buffer.from(dto.gcodeText, 'utf8'),
        startNow: true,
        autoLevel: false,
      });
    } else if (driver.sendRawGcode) {
      await driver.sendRawGcode(dto.gcodeText);
    } else {
      throw new ConflictException('Printer driver does not support sweep execution');
    }

    await this.prisma.printerEvent.create({
      data: {
        printerId,
        level: 'info',
        type: 'farmloop_resweep',
        message: `Executed camera-targeted re-sweep (attempt ${dto.attempt}/2)`,
      },
    });

    this.logger.log(`Triggered targeted re-sweep attempt ${dto.attempt} on "${printer.name}"`);
    return { triggered: true, attempt: dto.attempt };
  }

  async readVisionImage(printerId: string, kind: 'baseline' | 'latest'): Promise<Buffer> {
    const dir = safePrinterDir(printerId);
    const filename = kind === 'baseline' ? 'baseline.jpg' : 'latest.jpg';
    const filePath = path.join(dir, filename);
    if (!(await this.fileExists(filePath))) {
      throw new NotFoundException(`No ${kind} vision image found for printer ${printerId}`);
    }
    return fs.readFile(filePath);
  }
}
