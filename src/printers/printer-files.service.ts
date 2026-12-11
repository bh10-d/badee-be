import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip as gunzipCb } from 'zlib';
import { z } from 'zod';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import type { AuthTokenPayload } from '../auth/token.util';
import { decryptCredentials } from '../common/crypto.util';
import { validateCameraUrlForPrinter } from '../common/network.util';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';
import { MediaMtxService } from '../media/mediamtx.service';
import { RentalPolicyService } from '../rentals/rental-policy.service';
import { computeRuntimeFromJobs } from './printers.schemas';

const gunzip = promisify(gunzipCb);

@Injectable()
export class PrinterFilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly rentalPolicy: RentalPolicyService,
    private readonly mediaMtx: MediaMtxService,
  ) {}

  async getActiveGcode(id: string, user: AuthTokenPayload) {
    if (user.role === 'renter') {
      const session = await this.rentalPolicy.getActiveSessionForRenterPrinter(user.sub, id);
      if (!session) throw new ForbiddenException('No active rental session for this printer');
    }
    const active = await this.prisma.printJob.findFirst({
      where: { printerId: id, storagePath: { not: null } },
      orderBy: [{ createdAt: 'desc' }],
    });
    if (!active?.storagePath) {
      return { found: false as const, job: null, gcodeText: null };
    }
    try {
      const buf = await fs.readFile(active.storagePath);
      const gcodeText = active.storagePath.endsWith('.gz')
        ? (await gunzip(buf)).toString('utf8')
        : buf.toString('utf8');
      return {
        found: true as const,
        job: {
          id: active.id,
          filename: active.filename,
          status: active.status,
          estimatedSec: active.estimatedSec,
          filamentGrams: active.filamentGrams,
          startedAt: active.startedAt?.toISOString() ?? null,
          finishedAt: active.finishedAt?.toISOString() ?? null,
        },
        gcodeText,
      };
    } catch {
      return { found: false as const, job: null, gcodeText: null };
    }
  }

  async getPrintHistory(id: string, user: AuthTokenPayload, limit = 40) {
    let renterSince: Date | null = null;
    if (user.role === 'renter') {
      const session = await this.rentalPolicy.getActiveSessionForRenterPrinter(user.sub, id);
      if (!session) throw new ForbiddenException('No active rental session for this printer');
      renterSince = session.startsAt;
    }
    const take = Math.max(1, Math.min(100, Number(limit) || 40));
    const allJobs = await this.prisma.printJob.findMany({
      where: {
        printerId: id,
        ...(renterSince ? { createdAt: { gte: renterSince } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const rt = computeRuntimeFromJobs(allJobs);
    return {
      totalPrintSeconds: rt.totalPrintSeconds,
      totalPrintsCount: rt.totalPrintsCount,
      completedPrintsCount: rt.completedPrintsCount,
      jobs: allJobs.slice(0, take).map((j) => {
        const actualSec =
          j.startedAt && j.finishedAt
            ? Math.max(0, Math.round((j.finishedAt.getTime() - j.startedAt.getTime()) / 1000))
            : null;
        return {
          id: j.id,
          filename: j.filename,
          status: j.status,
          estimatedSec: j.estimatedSec,
          actualSec,
          filamentGrams: j.filamentGrams,
          hasGcode: Boolean(j.storagePath),
          errorMessage: j.errorMessage,
          startedAt: j.startedAt?.toISOString() ?? null,
          finishedAt: j.finishedAt?.toISOString() ?? null,
          createdAt: j.createdAt.toISOString(),
        };
      }),
    };
  }

  async resolveCameraStream(
    id: string,
    user: AuthTokenPayload,
  ): Promise<{
    streamUrl: string;
    protocol: 'mjpeg' | 'flv' | 'webrtc' | 'none';
    bambuLocalCamera?: { ip: string; accessCode: string };
  }> {
    const printer = await this.prisma.printer.findUnique({
      where: { id },
      select: {
        id: true,
        brand: true,
        ip: true,
        cameraUrl: true,
        isEnabled: true,
        credentialsEncrypted: true,
      },
    });
    if (!printer?.isEnabled) {
      throw new NotFoundException(`Printer ${id} not found or disabled`);
    }

    if (user.role === 'renter') {
      const session = await this.rentalPolicy.getActiveSessionForRenterPrinter(user.sub, id);
      if (!session) {
        throw new ForbiddenException('You do not have an active rental session for this printer');
      }
    }

    const live = this.registry.getState(id);
    const streamUrl = live?.camera.streamUrl ?? printer.cameraUrl;
    const protocol = live?.camera.protocol ?? 'mjpeg';
    if (!streamUrl) {
      throw new NotFoundException('Camera stream is unavailable for this printer');
    }

    if (streamUrl.startsWith('bambu-local://')) {
      const creds = decryptCredentials(printer.credentialsEncrypted, getEnv().CREDENTIALS_ENCRYPTION_KEY);
      const accessCode = String(creds.accessCode || creds.lanToken || creds.password || '').trim();
      if (!accessCode) {
        throw new BadRequestException('Bambu LAN Access Code is required for local camera stream');
      }
      return { streamUrl, protocol: 'mjpeg', bambuLocalCamera: { ip: printer.ip, accessCode } };
    }

    if (streamUrl.startsWith('bambu-rtsps://')) {
      const creds = decryptCredentials(printer.credentialsEncrypted, getEnv().CREDENTIALS_ENCRYPTION_KEY);
      const accessCode = String(creds.accessCode || creds.lanToken || creds.password || '').trim();
      if (!accessCode) {
        throw new BadRequestException('Bambu LAN Access Code is required for RTSPS camera stream');
      }
      const sourceUrl = `rtsps://bblp:${encodeURIComponent(accessCode)}@${printer.ip}:322/streaming/live/1`;
      await this.mediaMtx.registerPath(printer.id, sourceUrl);
      const { webrtcUrl } = this.mediaMtx.getPlaybackUrls(printer.id);
      if (!webrtcUrl) {
        throw new BadRequestException(
          'MediaMTX WebRTC bridge is not configured (set MEDIAMTX_API_URL & MEDIAMTX_WEBRTC_URL)',
        );
      }
      return { streamUrl: webrtcUrl, protocol: 'webrtc' };
    }

    const safeUrl = validateCameraUrlForPrinter(streamUrl, printer.ip);
    if (!safeUrl) {
      throw new BadRequestException('Invalid camera stream URL');
    }

    return { streamUrl: safeUrl, protocol };
  }

  async listPrinterFiles(id: string, dir = '/', user: AuthTokenPayload) {
    if (user.role === 'renter') {
      throw new ForbiddenException('SD card file browser is restricted to operators and admins');
    }
    const driver = this.registry.getDriver(id);
    if (!driver?.listFiles) {
      throw new BadRequestException('SD card file browsing is not supported by this printer driver');
    }
    const cleanDir = dir.startsWith('/') ? dir : `/${dir}`;
    if (cleanDir.includes('..')) {
      throw new BadRequestException('Invalid directory path');
    }
    const items = await driver.listFiles();
    const filtered =
      cleanDir === '/'
        ? items
        : items.filter(
            (it) => it.path.startsWith(cleanDir) || (cleanDir === '/timelapse' && it.kind === 'timelapse'),
          );
    return { dir: cleanDir, items: filtered };
  }

  async deletePrinterFile(id: string, remotePath: string, user: AuthTokenPayload) {
    if (user.role === 'renter') {
      throw new ForbiddenException('Deleting SD card files is restricted to operators and admins');
    }
    if (!remotePath || remotePath.includes('..')) {
      throw new BadRequestException('Invalid file path');
    }
    const driver = this.registry.getDriver(id);
    if (!driver?.deleteFile) {
      throw new BadRequestException('SD card file deletion is not supported by this printer driver');
    }
    await driver.deleteFile(remotePath);
    return { deleted: true, path: remotePath };
  }

  async downloadPrinterFile(id: string, remotePath: string, user: AuthTokenPayload) {
    if (user.role === 'renter') {
      throw new ForbiddenException('Downloading SD card files is restricted to operators and admins');
    }
    if (!remotePath || remotePath.includes('..')) {
      throw new BadRequestException('Invalid file path');
    }
    const driver = this.registry.getDriver(id);
    if (!driver?.downloadFile) {
      throw new BadRequestException('SD card file download is not supported by this printer driver');
    }
    const buffer = await driver.downloadFile(remotePath);
    const filename = path.posix.basename(remotePath) || 'download.bin';
    return { filename, buffer };
  }

  async startPrinterLocalFile(id: string, raw: unknown, user: AuthTokenPayload) {
    if (user.role === 'renter') {
      throw new ForbiddenException('Reprinting local SD card files is restricted to operators and admins');
    }
    const schema = z.object({
      filename: z.string().trim().min(1).max(255),
      autoLevel: z.boolean().optional().default(true),
      amsMapping: z.array(z.number().int().min(-1).max(15)).max(16).optional(),
      timelapse: z.boolean().optional(),
      flowCali: z.boolean().optional(),
      vibrationCali: z.boolean().optional(),
      useAms: z.boolean().optional(),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const printer = await this.prisma.printer.findUnique({
      where: { id },
      select: { id: true, name: true, bedStatus: true, isEnabled: true },
    });
    if (!printer?.isEnabled) {
      throw new NotFoundException(`Printer ${id} not found or disabled`);
    }
    if (printer.bedStatus !== 'clean') {
      throw new ConflictException(
        `Cannot start print on "${printer.name}": bed status is "${printer.bedStatus}". Confirm Bed Clear first.`,
      );
    }
    const driver = this.registry.getDriver(id);
    if (!driver) throw new NotFoundException(`No active driver for printer ${id}`);

    const cleanFile = parsed.data.filename.replace(/^\/+/, '');
    if (cleanFile.includes('..')) {
      throw new BadRequestException('Invalid filename');
    }
    await (
      driver.startPrint as (
        f: string,
        opts?: {
          autoLevel?: boolean;
          amsMapping?: number[];
          timelapse?: boolean;
          flowCali?: boolean;
          vibrationCali?: boolean;
          useAms?: boolean;
        },
      ) => Promise<void>
    )(cleanFile, {
      autoLevel: parsed.data.autoLevel,
      amsMapping: parsed.data.amsMapping,
      timelapse: parsed.data.timelapse,
      flowCali: parsed.data.flowCali,
      vibrationCali: parsed.data.vibrationCali,
      useAms: parsed.data.useAms,
    });

    await this.prisma.printer.update({ where: { id }, data: { bedStatus: 'dirty' } });
    await this.prisma.printerEvent.create({
      data: {
        printerId: id,
        level: 'info',
        type: 'reprint_sd',
        message: `Started SD card print: ${cleanFile}`,
      },
    });
    return { started: true, filename: cleanFile };
  }
}
