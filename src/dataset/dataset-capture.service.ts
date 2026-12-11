import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import * as fs from 'fs/promises';
import { gunzipSync } from 'zlib';
import type { UnifiedPrinterState } from '../adapters/core/printer-driver.interface';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import { PrismaService } from '../database/prisma.service';
import {
  type ParamMap,
  parseGcodeConfigMetadata,
  parseGcodeForAnalysis,
} from '../print-config/gcode-analyzer.util';
import { analyzePrintQuality } from '../print-config/print-quality-analyzer';
import { CameraSnapshotService } from './camera-snapshot.service';
import { DatasetStorageService } from './dataset-storage.service';

@Injectable()
export class DatasetCaptureService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatasetCaptureService.name);
  private readonly lastWorkState = new Map<string, string>();
  private readonly recentCaptureGuard = new Map<string, number>();
  private stateListener: ((state: UnifiedPrinterState) => void) | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly storage: DatasetStorageService,
    private readonly cameraSnapshot: CameraSnapshotService,
  ) {}

  onModuleInit(): void {
    this.stateListener = (state: UnifiedPrinterState) => {
      void this.handleStateTransition(state);
    };
    this.registry.on('state', this.stateListener);
  }

  onModuleDestroy(): void {
    if (this.stateListener) {
      this.registry.off('state', this.stateListener);
      this.stateListener = null;
    }
  }

  private async handleStateTransition(state: UnifiedPrinterState): Promise<void> {
    const prev = this.lastWorkState.get(state.printerId);
    this.lastWorkState.set(state.printerId, state.workState);

    if (!prev || prev === state.workState) return;
    const wasActive = prev === 'printing' || prev === 'paused';
    const nowEnded = state.workState === 'idle' || state.workState === 'error' || state.workState === 'estop';
    if (!wasActive || !nowEnded) return;

    const filename = state.print?.filename || 'unknown_print.gcode';
    const dedupKey = `${state.printerId}:${filename}`;
    const lastMs = this.recentCaptureGuard.get(dedupKey) ?? 0;
    if (Date.now() - lastMs < 120_000) return;
    this.recentCaptureGuard.set(dedupKey, Date.now());

    try {
      await this.captureCompletedRun(state);
    } catch (err) {
      this.logger.warn(
        `Auto-capture draft sample failed for printer ${state.printerId}: ${(err as Error).message}`,
      );
    }
  }

  private async captureCompletedRun(state: UnifiedPrinterState): Promise<void> {
    const printer = await this.prisma.printer.findUnique({ where: { id: state.printerId } });
    if (!printer) return;

    // Locate latest PrintJob for this printer to avoid duplicates via unique printJobId
    const latestJob = await this.prisma.printJob.findFirst({
      where: {
        printerId: printer.id,
        status: { in: ['printing', 'completed', 'failed', 'dispatched', 'paused'] },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (latestJob) {
      const already = await this.prisma.printDatasetSample.findUnique({
        where: { printJobId: latestJob.id },
        select: { id: true },
      });
      if (already) return;
    }

    const filename = state.print?.filename || latestJob?.filename || `${printer.name}_print.gcode`;
    const matchingSlice = await this.prisma.sliceRecord.findFirst({
      where: {
        OR: [{ printerId: printer.id, filename }, { filename }],
      },
      orderBy: { createdAt: 'desc' },
    });

    // Load G-code text if stored on server (from PrintJob or SliceRecord)
    let gcodeText: string | null = null;
    const sourcePath = latestJob?.storagePath || matchingSlice?.storagePath || null;
    if (sourcePath) {
      try {
        const buf = await fs.readFile(sourcePath);
        gcodeText = sourcePath.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
      } catch {
        gcodeText = null;
      }
    }

    const metadata = gcodeText ? parseGcodeConfigMetadata(gcodeText) : null;
    const sliceSettings = (matchingSlice?.settingsJson as Record<string, unknown> | null) ?? null;

    const ep = (sliceSettings?.elegooProfiles as Record<string, unknown> | undefined) ?? undefined;
    const savedProcess = (ep?.process ?? sliceSettings?.process) as ParamMap | undefined;
    const savedFilament = (ep?.filament ?? sliceSettings?.filament) as ParamMap | undefined;
    const savedMachine = (ep?.machine ?? sliceSettings?.machine) as ParamMap | undefined;

    let featureVectorJson: Prisma.InputJsonValue | undefined;
    let analyzerScore: number | null = matchingSlice?.qualityScore ?? null;
    if (gcodeText) {
      const gcodeParsed = parseGcodeForAnalysis(gcodeText, 200_000);
      const report = analyzePrintQuality(
        gcodeParsed,
        {
          ...(savedProcess ?? {}),
          ...(metadata?.extractedConfig ?? {}),
        },
        {
          ...(savedFilament ?? {}),
          ...(metadata?.extractedConfig ?? {}),
        },
        {
          ...(savedMachine ?? {}),
          ...(metadata?.extractedConfig ?? {}),
        },
        printer.brand,
        printer.model,
        'vi',
      );
      featureVectorJson = report.features as unknown as Prisma.InputJsonValue;
      analyzerScore = report.score;
    }

    const effectiveConfig: Record<string, unknown> = {
      ...(sliceSettings ?? {}),
      ...(metadata?.extractedConfig ?? {}),
    };

    const telemetrySummary = {
      workStateAtEnd: state.workState,
      statusText: state.statusText,
      progressPct: state.print?.progress ?? 0,
      currentLayer: state.print?.currentLayer ?? null,
      totalLayers: state.print?.totalLayers ?? null,
      nozzleTempC: state.temperatures.nozzle.actual,
      nozzleTargetC: state.temperatures.nozzle.target,
      bedTempC: state.temperatures.bed.actual,
      bedTargetC: state.temperatures.bed.target,
      chamberTempC: state.temperatures.chamber.actual,
      hmsAlerts: state.hmsAlerts ?? [],
      capturedAt: new Date().toISOString(),
    };

    const sample = await this.prisma.printDatasetSample.create({
      data: {
        title: filename.replace(/\.(gcode|gco|3mf)$/i, '').slice(0, 180),
        sourceType: matchingSlice ? 'system_sliced' : 'customer_gcode',
        status: 'draft',
        outcome: 'unreviewed',
        printerId: printer.id,
        printerName: printer.name,
        printerBrand: printer.brand,
        printerModel: printer.model,
        nozzleMm: metadata?.nozzleMm ?? 0.4,
        materialCode: metadata?.materialCode ?? matchingSlice?.materialCode ?? 'PLA',
        bedType: metadata?.bedType ?? '',
        layerHeightMm: metadata?.layerHeightMm ?? matchingSlice?.layerHeightMm ?? null,
        nozzleTempC: metadata?.nozzleTempC ?? (Math.round(state.temperatures.nozzle.target) || null),
        bedTempC: metadata?.bedTempC ?? (Math.round(state.temperatures.bed.target) || null),
        outerWallSpeedMmS: metadata?.outerWallSpeedMmS ?? null,
        estimatedSec:
          metadata?.estimatedSec ?? matchingSlice?.estimatedSec ?? latestJob?.estimatedSec ?? null,
        filamentGrams:
          metadata?.filamentGrams ?? matchingSlice?.filamentGrams ?? latestJob?.filamentGrams ?? null,
        analyzerScore,
        printJobId: latestJob?.id ?? null,
        sliceRecordId: matchingSlice?.id ?? null,
        gcodeFilename: filename,
        effectiveConfigJson:
          Object.keys(effectiveConfig).length > 0 ? (effectiveConfig as Prisma.InputJsonValue) : undefined,
        featureVectorJson,
        telemetrySummaryJson: telemetrySummary as unknown as Prisma.InputJsonValue,
      },
    });

    // Save compressed .gcode.gz into local dataset storage
    if (gcodeText) {
      const saved = await this.storage.saveGcodeGzipped(sample.id, gcodeText);
      await this.prisma.printDatasetSample.update({
        where: { id: sample.id },
        data: { gcodeStoragePath: saved.storagePath, gcodeSha256: saved.sha256 },
      });
    }

    // Auto-capture 1 JPEG frame from the printer's camera (non-blocking best-effort)
    const frame = await this.cameraSnapshot.captureSingleFrame(printer.id, 4500);
    if (frame && frame.byteLength > 512) {
      const storedPhoto = await this.storage.saveSampleMediaBuffer(
        sample.id,
        `camera_end_${Date.now()}.jpg`,
        'image/jpeg',
        frame,
      );
      await this.prisma.datasetMedia.create({
        data: {
          sampleId: sample.id,
          kind: 'photo',
          angleTag: 'camera_auto',
          filename: storedPhoto.cleanFilename,
          storagePath: storedPhoto.storagePath,
          mimeType: storedPhoto.mimeType,
          sizeBytes: storedPhoto.sizeBytes,
          caption: `Auto-captured from ${printer.name} camera (${state.workState})`,
        },
      });
    }

    this.logger.log(
      `Auto-captured Dataset Draft "${sample.title}" (${sample.id}) from ${printer.name} [gcode=${Boolean(gcodeText)}, photo=${Boolean(frame)}]`,
    );
  }
}
