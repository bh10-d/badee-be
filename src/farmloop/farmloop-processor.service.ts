import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { HardwareSpecsOverride } from '../adapters/core/printer-specs';
import type { AuthTokenPayload } from '../auth/token.util';
import { PrismaService } from '../database/prisma.service';
import { PrintersService } from '../printers/printers.service';
import { QueueService } from '../queue/queue.service';
import { type GcodeValidationResult, GcodeValidatorService } from '../rentals/gcode-validator.service';
import { buildCooldownAndEjectionBlock, buildDryRunSweepGcode } from './detachment-gcode-builder.util';
import { inspectFarmLoopSchema, previewFarmLoopSchema, processFarmLoopSchema } from './farmloop.schemas';
import type {
  DetachmentRiskWarning,
  FarmLoopInspectResult,
  FarmLoopSettings,
  PrinterEjectionKinematics,
  SimulatedSweepSegment,
} from './farmloop.types';
import { buildLoopContinuationStart, parseGcodeSections } from './gcode-section-parser.util';
import { applyDetachmentTuning } from './gcode-tuning-rewriter.util';
import { computeSafeAutoSweepPlan, resolvePrinterEjectionKinematics } from './printer-ejection-kinematics';
import { extractGcodeFromUpload, repackage3mfWithGcode } from './threemf-archive.util';

@Injectable()
export class FarmLoopProcessorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gcodeValidator: GcodeValidatorService,
    private readonly queueService: QueueService,
    private readonly printersService: PrintersService,
  ) {}

  private async resolveTargetKinematics(opts: {
    printerId?: string;
    brand?: string;
    model?: string;
  }): Promise<{ kinematics: PrinterEjectionKinematics; printerId?: string }> {
    if (opts.printerId) {
      const printer = await this.prisma.printer.findUnique({
        where: { id: opts.printerId },
        select: { id: true, brand: true, model: true, hardwareSpecs: true },
      });
      if (!printer) throw new NotFoundException(`Printer ${opts.printerId} not found`);
      return {
        printerId: printer.id,
        kinematics: resolvePrinterEjectionKinematics(
          printer.brand,
          printer.model,
          (printer.hardwareSpecs as HardwareSpecsOverride | null) ?? null,
        ),
      };
    }

    return {
      kinematics: resolvePrinterEjectionKinematics(opts.brand ?? 'elegoo', opts.model ?? 'cc1', null),
    };
  }

  async inspectFile(rawBody: unknown): Promise<FarmLoopInspectResult> {
    const parsed = inspectFarmLoopSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    const rawBuffer = Buffer.from(dto.fileBase64, 'base64');
    const extracted = extractGcodeFromUpload(dto.filename, rawBuffer);
    const sections = parseGcodeSections(extracted.gcodeText);

    const { kinematics } = await this.resolveTargetKinematics({
      printerId: dto.printerId,
      brand: dto.brand,
      model: dto.model,
    });

    const { settings, warnings } = computeSafeAutoSweepPlan(
      kinematics,
      sections.geometry,
      'push_only',
      dto.materialCode ?? 'PLA',
    );

    return {
      filename: dto.filename,
      fileFormat: extracted.fileFormat,
      geometry: sections.geometry,
      kinematics,
      recommendedSettings: settings,
      warnings,
      hasThumbnail: extracted.hasThumbnail,
    };
  }

  async previewGcode(rawBody: unknown): Promise<{
    kinematics: PrinterEjectionKinematics;
    ejectionBlockText: string;
    dryRunGcodeText: string;
    simulatedPaths: SimulatedSweepSegment[];
    warnings: DetachmentRiskWarning[];
    validation: GcodeValidationResult;
  }> {
    const parsed = previewFarmLoopSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    const { kinematics } = await this.resolveTargetKinematics({
      printerId: dto.printerId,
      brand: dto.brand,
      model: dto.model,
    });

    const geom = dto.geometry ?? {
      minX: Math.round(kinematics.buildVolumeMm.x * 0.35),
      maxX: Math.round(kinematics.buildVolumeMm.x * 0.65),
      minY: Math.round(kinematics.buildVolumeMm.y * 0.35),
      maxY: Math.round(kinematics.buildVolumeMm.y * 0.65),
      maxZ: Math.max(12, dto.settings.pushHeightMm + 8),
    };

    const block = buildCooldownAndEjectionBlock({
      kinematics,
      settings: dto.settings,
      geometry: geom,
      includeRehomeForNextLoop: true,
    });

    const dryRunGcodeText = buildDryRunSweepGcode(kinematics, dto.settings, geom);
    const validation = this.gcodeValidator.validate(dryRunGcodeText, {
      maxNozzleTemp: kinematics.thermalLimits.maxNozzleTemp,
      maxBedTemp: kinematics.thermalLimits.maxBedTemp,
      buildVolume: kinematics.buildVolumeMm,
      travelLimitsMm: kinematics.travelLimitsMm,
      printerBrand: kinematics.brand,
      printerModel: kinematics.model,
      remainingRentalSec: null,
    });

    return {
      kinematics,
      ejectionBlockText: block.lines.join('\n'),
      dryRunGcodeText,
      simulatedPaths: block.simulatedPaths,
      warnings: block.warnings,
      validation,
    };
  }

  async processBatch(
    rawBody: unknown,
    user: AuthTokenPayload,
  ): Promise<{
    outputFilename: string;
    outputFormat: 'gcode' | 'threemf';
    totalLoops: number;
    totalEstimatedSec: number;
    totalFilamentGrams: number;
    warnings: DetachmentRiskWarning[];
    validation: GcodeValidationResult;
    simulatedPaths: SimulatedSweepSegment[];
    fileBase64: string;
    md5Hex: string | null;
    queuedJobIds?: string[];
    startedOnPrinter?: boolean;
  }> {
    const parsed = processFarmLoopSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    const { kinematics, printerId } = await this.resolveTargetKinematics({
      printerId: dto.printerId,
      brand: dto.brand,
      model: dto.model,
    });

    const totalLoops = dto.items.reduce((s, it) => s + it.copies, 0);
    if (totalLoops > 99) {
      throw new BadRequestException('Total combined loop count across batch cannot exceed 99 cycles');
    }

    const allWarnings: DetachmentRiskWarning[] = [];
    let allSimulatedPaths: SimulatedSweepSegment[] = [];
    let totalEstimatedSec = 0;
    let totalFilamentGrams = 0;

    // Extract & parse every item in batch
    const extractedItems = dto.items.map((item) => {
      const buf = Buffer.from(item.fileBase64, 'base64');
      const extracted = extractGcodeFromUpload(item.filename, buf);
      const sections = parseGcodeSections(extracted.gcodeText);
      const itemSettings: FarmLoopSettings = item.settings ?? dto.settings;
      if (sections.geometry.heightMm < 3.0) {
        allWarnings.push({
          code: 'flat_part_too_thin',
          severity: 'critical',
          messageVi: `"${item.filename}" quá mỏng (${sections.geometry.heightMm}mm < 3.0mm) — từ chối tự đẩy để tránh cào bàn/gãy đầu phun.`,
          messageEn: `"${item.filename}" is too thin (${sections.geometry.heightMm}mm < 3.0mm) — auto-push blocked for safety.`,
        });
      }
      return { item, extracted, sections, settings: itemSettings };
    });

    const criticalBlock = allWarnings.find((w) => w.severity === 'critical');
    if (criticalBlock) {
      throw new BadRequestException(criticalBlock.messageEn);
    }

    // Queue-cycle mode: enqueue individual single-cycle tuned files and let QueueService loop them
    if (dto.outputAction === 'enqueue' && dto.loopMode === 'queue_cycle') {
      const first = extractedItems[0];
      const tuned = applyDetachmentTuning(
        first.sections,
        first.settings,
        kinematics.firmwareDialect,
        kinematics.thermalLimits.maxBedTemp,
      );
      const ejectBlock = buildCooldownAndEjectionBlock({
        kinematics,
        settings: first.settings,
        geometry: first.sections.geometry,
        includeRehomeForNextLoop: false,
      });
      allWarnings.push(...ejectBlock.warnings);
      allSimulatedPaths = ejectBlock.simulatedPaths;

      const singleGcode = [
        `; badee_target_brand = ${kinematics.brand}`,
        `; badee_target_model = ${kinematics.model}`,
        `; badee_farmloop_stage = ${first.settings.stage}`,
        ...first.sections.headerLines,
        ...tuned.startLines,
        ...tuned.bodyLines,
        ...ejectBlock.lines,
        ...tuned.endLines,
      ].join('\n');

      const validation = this.gcodeValidator.validate(singleGcode, {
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
          `Safety Gate blocked FarmLoop output: ${validation.violations.join('; ')}`,
        );
      }

      const stageTag = first.settings.stage === 'stage_2' ? 'FL_S2' : 'FL_S1';
      const baseName = first.item.filename.replace(/\.(gcode\.3mf|3mf|gcode|gco)$/i, '');
      const outName = `${stageTag}_${baseName}.gcode`;
      const estSec = first.sections.geometry.estimatedSec ?? 0;
      const grams = first.sections.geometry.filamentGrams ?? 0;

      const loopGroupId = randomUUID();
      const job = await this.queueService.enqueue({
        printerId: printerId ?? null,
        filename: outName,
        gcodeText: singleGcode,
        estimatedSec: estSec > 0 ? estSec + 180 : undefined,
        filamentGrams: grams > 0 ? grams : undefined,
        loopTarget: totalLoops,
        loopMode: 'queue_cycle',
        ejectionProfileId: dto.ejectionProfileId,
        loopGroupId,
      });

      return {
        outputFilename: outName,
        outputFormat: 'gcode',
        totalLoops,
        totalEstimatedSec: (estSec + 180) * totalLoops,
        totalFilamentGrams: Math.round(grams * totalLoops * 10) / 10,
        warnings: allWarnings,
        validation,
        simulatedPaths: allSimulatedPaths,
        fileBase64: Buffer.from(singleGcode, 'utf8').toString('base64'),
        md5Hex: null,
        queuedJobIds: [job.id],
      };
    }

    // Mode A: Single-File Looper (combines all items & copies into 1 continuous G-code / .gcode.3mf)
    const combinedLines: string[] = [
      `; badee_target_brand = ${kinematics.brand}`,
      `; badee_target_model = ${kinematics.model}`,
      `; badee_farmloop_stage = ${dto.settings.stage}`,
      `; badee_farmloop_loops = ${totalLoops}`,
      ...extractedItems[0].sections.headerLines,
    ];

    let globalCycle = 0;
    let lastEndLines: string[] = extractedItems[0].sections.endLines;

    for (const entry of extractedItems) {
      const tuned = applyDetachmentTuning(
        entry.sections,
        entry.settings,
        kinematics.firmwareDialect,
        kinematics.thermalLimits.maxBedTemp,
      );
      lastEndLines = tuned.endLines;

      for (let c = 0; c < entry.item.copies; c++) {
        globalCycle++;
        const isFirstCycle = globalCycle === 1;
        const isLastCycle = globalCycle === totalLoops;

        combinedLines.push(
          `; ==================== FARMLOOP CYCLE ${globalCycle}/${totalLoops}: ${entry.item.filename} ====================`,
        );

        if (isFirstCycle) {
          combinedLines.push(...tuned.startLines);
        } else {
          const contStart = buildLoopContinuationStart(
            kinematics.firmwareDialect,
            entry.sections.geometry.maxNozzleTemp,
            entry.settings.bedTempOverrideC ?? entry.sections.geometry.maxBedTemp,
            kinematics,
          );
          combinedLines.push(...contStart);
        }

        combinedLines.push(...tuned.bodyLines);

        const ejectBlock = buildCooldownAndEjectionBlock({
          kinematics,
          settings: entry.settings,
          geometry: entry.sections.geometry,
          includeRehomeForNextLoop: !isLastCycle,
        });
        if (isFirstCycle) {
          allWarnings.push(...ejectBlock.warnings);
          allSimulatedPaths = ejectBlock.simulatedPaths;
        }
        combinedLines.push(...ejectBlock.lines);

        totalEstimatedSec += (entry.sections.geometry.estimatedSec ?? 0) + 180;
        totalFilamentGrams += entry.sections.geometry.filamentGrams ?? 0;
      }
    }

    combinedLines.push(...lastEndLines);
    const finalGcodeText = combinedLines.join('\n');

    const validation = this.gcodeValidator.validate(finalGcodeText, {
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
        `Hardware Safety Gate blocked FarmLoop output: ${validation.violations.join('; ')}`,
      );
    }

    const firstExtracted = extractedItems[0].extracted;
    const stageTag = dto.settings.stage === 'stage_2' ? 'FL_S2' : 'FL_S1';
    const baseName = extractedItems[0].item.filename
      .replace(/\.(gcode\.3mf|3mf|gcode|gco)$/i, '')
      .replace(/[^a-zA-Z0-9._-]/g, '_');

    let outputBuffer: Buffer;
    let outputFilename: string;
    let outputFormat: 'gcode' | 'threemf' = 'gcode';
    let md5Hex: string | null = null;

    if (
      firstExtracted.fileFormat === 'threemf' &&
      firstExtracted.platePath &&
      dto.outputAction === 'download'
    ) {
      const packed = repackage3mfWithGcode(firstExtracted.entries, firstExtracted.platePath, finalGcodeText);
      outputBuffer = packed.buffer;
      md5Hex = packed.md5Hex;
      outputFormat = 'threemf';
      outputFilename = `${stageTag}_${baseName}_x${totalLoops}.gcode.3mf`;
    } else {
      outputBuffer = Buffer.from(finalGcodeText, 'utf8');
      outputFormat = 'gcode';
      outputFilename = `${stageTag}_${baseName}_x${totalLoops}.gcode`;
    }

    let queuedJobIds: string[] | undefined;
    let startedOnPrinter: boolean | undefined;

    if (dto.outputAction === 'enqueue') {
      const job = await this.queueService.enqueue({
        printerId: printerId ?? null,
        filename: outputFilename.replace(/\.3mf$/i, '.gcode'),
        gcodeText: finalGcodeText,
        estimatedSec: totalEstimatedSec > 0 ? totalEstimatedSec : undefined,
        filamentGrams: totalFilamentGrams > 0 ? Math.round(totalFilamentGrams * 10) / 10 : undefined,
        loopTarget: totalLoops,
        loopMode: 'single_file',
        ejectionProfileId: dto.ejectionProfileId,
      });
      queuedJobIds = [job.id];
    } else if (dto.outputAction === 'upload_and_print') {
      if (!printerId) {
        throw new BadRequestException('printerId is required for upload_and_print');
      }
      await this.printersService.uploadAndPrint(
        printerId,
        {
          filename: outputFilename.replace(/\.3mf$/i, '.gcode'),
          gcodeText: finalGcodeText,
          startNow: true,
          autoLevel: true,
          slotIndex: dto.slotIndex,
        },
        user,
      );
      startedOnPrinter = true;
    }

    return {
      outputFilename,
      outputFormat,
      totalLoops,
      totalEstimatedSec,
      totalFilamentGrams: Math.round(totalFilamentGrams * 10) / 10,
      warnings: allWarnings,
      validation,
      simulatedPaths: allSimulatedPaths,
      fileBase64: outputBuffer.toString('base64'),
      md5Hex,
      queuedJobIds,
      startedOnPrinter,
    };
  }
}
