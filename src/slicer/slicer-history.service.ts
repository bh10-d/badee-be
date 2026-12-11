import { Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip as gunzipCb } from 'zlib';
import { PrismaService } from '../database/prisma.service';
import type { SlicerSettingsDto } from './slicer.schemas';

const gunzip = promisify(gunzipCb);

@Injectable()
export class SlicerHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  private getHistoryDir(): string {
    return path.resolve(process.cwd(), 'uploads', 'slice-history');
  }

  async readGcodeFromDisk(gcodeGzPath: string): Promise<string> {
    try {
      const gz = await fs.readFile(gcodeGzPath);
      return (await gunzip(gz)).toString('utf8');
    } catch {
      throw new NotFoundException('Cached G-code file has expired from disk; please re-slice');
    }
  }

  async persistSliceRecord(opts: {
    printerId: string;
    printerName: string;
    printerBrand: string;
    printerModel: string;
    filename: string;
    gzBuf: Buffer;
    materialCode: string;
    layerHeightMm: number;
    estimatedSec: number;
    filamentGrams: number;
    filamentMeters: number;
    layerCount: number;
    settings: SlicerSettingsDto;
  }): Promise<string | null> {
    try {
      await fs.mkdir(this.getHistoryDir(), { recursive: true });
      const fileId = `sl_${Date.now()}_${randomBytes(4).toString('hex')}`;
      const storagePath = path.join(this.getHistoryDir(), `${fileId}.gcode.gz`);
      await fs.writeFile(storagePath, opts.gzBuf);
      const rec = await this.prisma.sliceRecord.create({
        data: {
          printerId: opts.printerId,
          printerName: opts.printerName,
          printerBrand: opts.printerBrand,
          printerModel: opts.printerModel,
          filename: opts.filename,
          storagePath,
          materialCode: opts.materialCode || 'PLA',
          layerHeightMm: opts.layerHeightMm || 0.2,
          estimatedSec: Math.max(0, Math.round(opts.estimatedSec || 0)),
          filamentGrams: opts.filamentGrams || 0,
          filamentMeters: opts.filamentMeters || 0,
          layerCount: opts.layerCount || 0,
          settingsJson: {
            materialCode: opts.settings.materialCode,
            layerHeightMm: opts.settings.layerHeightMm,
            wallLoops: opts.settings.wallLoops,
            infillPercent: opts.settings.infillPercent,
            infillPattern: opts.settings.infillPattern,
            nozzleTemp: opts.settings.nozzleTemp,
            bedTemp: opts.settings.bedTemp,
            printSpeedMmS: opts.settings.printSpeedMmS,
            supportEnabled: opts.settings.supportEnabled,
            supportType: opts.settings.supportType,
          },
        },
        select: { id: true },
      });
      return rec.id;
    } catch {
      return null;
    }
  }

  async listHistory(printerId?: string, limit = 50) {
    const take = Math.max(1, Math.min(100, Number(limit) || 50));
    const rows = await this.prisma.sliceRecord.findMany({
      where: printerId ? { printerId } : undefined,
      orderBy: { createdAt: 'desc' },
      take,
    });
    return rows.map((r) => ({
      id: r.id,
      printerId: r.printerId,
      printerName: r.printerName,
      printerBrand: r.printerBrand,
      printerModel: r.printerModel,
      filename: r.filename,
      thumbnailBase64: r.thumbnailBase64,
      materialCode: r.materialCode,
      layerHeightMm: r.layerHeightMm,
      estimatedSec: r.estimatedSec,
      filamentGrams: r.filamentGrams,
      filamentMeters: r.filamentMeters,
      layerCount: r.layerCount,
      qualityScore: r.qualityScore,
      settingsJson: r.settingsJson,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async getHistoryGcode(id: string) {
    const rec = await this.prisma.sliceRecord.findUnique({ where: { id } });
    if (!rec) throw new NotFoundException(`Slice record ${id} not found`);
    const gcodeText = await this.readGcodeFromDisk(rec.storagePath);
    return {
      id: rec.id,
      filename: rec.filename,
      printerId: rec.printerId,
      printerName: rec.printerName,
      printerBrand: rec.printerBrand,
      printerModel: rec.printerModel,
      estimatedSec: rec.estimatedSec,
      filamentGrams: rec.filamentGrams,
      filamentMeters: rec.filamentMeters,
      layerCount: rec.layerCount,
      gcodeText,
    };
  }

  async updateHistoryMetadata(id: string, payload: { thumbnailBase64?: string; qualityScore?: number }) {
    const rec = await this.prisma.sliceRecord.findUnique({ where: { id } });
    if (!rec) throw new NotFoundException(`Slice record ${id} not found`);
    const data: { thumbnailBase64?: string; qualityScore?: number } = {};
    if (
      typeof payload.thumbnailBase64 === 'string' &&
      payload.thumbnailBase64.length > 50 &&
      payload.thumbnailBase64.length < 300_000
    ) {
      data.thumbnailBase64 = payload.thumbnailBase64;
    }
    if (typeof payload.qualityScore === 'number' && Number.isFinite(payload.qualityScore)) {
      data.qualityScore = Math.max(0, Math.min(100, Math.round(payload.qualityScore)));
    }
    if (Object.keys(data).length > 0) {
      await this.prisma.sliceRecord.update({ where: { id }, data });
    }
    return { ok: true, id };
  }

  async deleteHistoryRecord(id: string) {
    const rec = await this.prisma.sliceRecord.findUnique({ where: { id } });
    if (!rec) throw new NotFoundException(`Slice record ${id} not found`);
    await this.prisma.sliceRecord.delete({ where: { id } });
    await fs.unlink(rec.storagePath).catch(() => {});
    return { deleted: true, id };
  }
}
