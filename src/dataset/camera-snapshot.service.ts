import { Injectable, Logger } from '@nestjs/common';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import {
  buildBambuCameraAuthPacket,
  extractBambuCameraFrames,
} from '../adapters/bambu/protocol/bambu-camera.util';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import { decryptCredentials } from '../common/crypto.util';
import { validateCameraUrlForPrinter } from '../common/network.util';
import { getEnv } from '../config/env';
import { PrismaService } from '../database/prisma.service';

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

@Injectable()
export class CameraSnapshotService {
  private readonly logger = new Logger(CameraSnapshotService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
  ) {}

  /**
   * Captures a single JPEG frame from a printer's live camera (Bambu TLS:6000 or HTTP MJPEG/JPEG).
   * Returns `null` gracefully if camera is offline, unsupported protocol (e.g. raw FLV), or times out.
   */
  async captureSingleFrame(printerId: string, timeoutMs = 4500): Promise<Buffer | null> {
    const printer = await this.prisma.printer.findUnique({ where: { id: printerId } });
    if (!printer) return null;

    const liveState = this.registry.getState(printerId);

    // 1. Bambu Lab A1 / P1 TLS:6000 JPEG frame stream
    if (printer.brand === 'bambu') {
      const creds = printer.credentialsEncrypted
        ? decryptCredentials<Record<string, string>>(
            printer.credentialsEncrypted,
            getEnv().CREDENTIALS_ENCRYPTION_KEY,
          )
        : null;
      const accessCode = creds?.accessCode?.trim() || creds?.lanAccessCode?.trim() || '';
      if (accessCode) {
        const frame = await this.captureBambuTls6000Frame(printer.ip, accessCode, timeoutMs);
        if (frame) return frame;
      }
    }

    // 2. HTTP / HTTPS MJPEG or direct JPEG snapshot URL (Elegoo CC1/CC2 & HTTP cameras)
    const rawUrl = printer.cameraUrl ?? liveState?.camera?.streamUrl ?? null;
    if (!rawUrl || rawUrl.startsWith('bambu-') || rawUrl.toLowerCase().includes('.flv')) {
      return null;
    }

    let safeUrl: string | null = null;
    try {
      safeUrl = validateCameraUrlForPrinter(rawUrl, printer.ip);
    } catch {
      return null;
    }
    if (!safeUrl) return null;

    return this.captureHttpMjpegFrame(safeUrl, timeoutMs);
  }

  private captureBambuTls6000Frame(
    ip: string,
    accessCode: string,
    timeoutMs: number,
  ): Promise<Buffer | null> {
    return new Promise((resolve) => {
      let settled = false;
      let acc: Buffer = Buffer.alloc(0);

      const finish = (buf: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(buf);
      };

      const socket = tls.connect(
        { host: ip, port: 6000, rejectUnauthorized: false, servername: undefined },
        () => {
          socket.write(buildBambuCameraAuthPacket(accessCode));
        },
      );

      const timer = setTimeout(() => finish(null), timeoutMs);

      socket.on('data', (chunk: Buffer) => {
        if (settled) return;
        acc = acc.length === 0 ? chunk : Buffer.concat([acc, chunk]);
        const { frames, remaining } = extractBambuCameraFrames(acc);
        acc = remaining;
        if (frames.length > 0) {
          finish(frames[0]);
        } else if (acc.length > 2 * 1024 * 1024) {
          finish(null);
        }
      });

      socket.on('error', (err) => {
        this.logger.debug(`Bambu snapshot ${ip}:6000 failed: ${err.message}`);
        finish(null);
      });
      socket.on('close', () => finish(null));
    });
  }

  private captureHttpMjpegFrame(url: string, timeoutMs: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      let settled = false;
      let acc: Buffer = Buffer.alloc(0);
      const client = url.startsWith('https://') ? https : http;

      const finish = (buf: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        resolve(buf);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);

      const req = client.get(url, { timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
        if (!res.statusCode || res.statusCode >= 400) {
          res.resume();
          finish(null);
          return;
        }
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          acc = acc.length === 0 ? chunk : Buffer.concat([acc, chunk]);
          const soi = acc.indexOf(JPEG_SOI);
          if (soi !== -1) {
            const eoi = acc.indexOf(JPEG_EOI, soi + 2);
            if (eoi !== -1) {
              finish(Buffer.from(acc.subarray(soi, eoi + 2)));
              return;
            }
          }
          if (acc.length > 2 * 1024 * 1024) {
            finish(null);
          }
        });
        res.on('end', () => finish(null));
        res.on('error', () => finish(null));
      });

      req.on('error', () => finish(null));
      req.on('timeout', () => finish(null));
    });
  }
}
