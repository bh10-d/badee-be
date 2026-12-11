import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { DatasetMediaKind } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';

const STORAGE_ROOT = path.resolve(process.cwd(), 'storage', 'dataset');

const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 300 * 1024 * 1024;
const MAX_PRINT_FILE_BYTES = 80 * 1024 * 1024;

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_VIDEO_MIME = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska']);

@Injectable()
export class DatasetStorageService {
  private readonly logger = new Logger(DatasetStorageService.name);

  getStorageRoot(): string {
    return STORAGE_ROOT;
  }

  private assertInsideRoot(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    if (!resolved.startsWith(STORAGE_ROOT + path.sep) && resolved !== STORAGE_ROOT) {
      throw new BadRequestException('Invalid dataset storage path');
    }
    return resolved;
  }

  private sanitizeExt(filename: string, fallbackExt: string): string {
    const ext = path
      .extname(filename)
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '');
    return ext && ext.length <= 10 ? ext : fallbackExt;
  }

  async saveGcodeGzipped(
    sampleId: string,
    gcodeInput: string | Buffer,
  ): Promise<{ storagePath: string; sha256: string; sizeBytes: number }> {
    const rawBuf = typeof gcodeInput === 'string' ? Buffer.from(gcodeInput, 'utf8') : gcodeInput;
    if (rawBuf.byteLength > MAX_PRINT_FILE_BYTES) {
      throw new BadRequestException('G-code file exceeds 80MB dataset limit');
    }
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');
    const gz = gzipSync(rawBuf, { level: 6 });

    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'samples', sampleId));
    await fs.mkdir(dir, { recursive: true });
    const filePath = this.assertInsideRoot(path.join(dir, 'print.gcode.gz'));
    await fs.writeFile(filePath, gz);

    return { storagePath: filePath, sha256, sizeBytes: gz.byteLength };
  }

  async readGcodeText(storagePath: string): Promise<string> {
    const safePath = this.assertInsideRoot(storagePath);
    const buf = await fs.readFile(safePath);
    if (safePath.endsWith('.gz') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
      return gunzipSync(buf).toString('utf8');
    }
    return buf.toString('utf8');
  }

  classifyAndValidateMedia(
    originalFilename: string,
    mimeType: string,
    sizeBytes: number,
  ): { kind: DatasetMediaKind; normalizedMime: string; ext: string } {
    const lowerMime = (mimeType || '').toLowerCase().split(';')[0].trim();
    const ext = path.extname(originalFilename).toLowerCase();

    if (ALLOWED_IMAGE_MIME.has(lowerMime) || ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
      if (sizeBytes > MAX_PHOTO_BYTES) {
        throw new BadRequestException('Photo exceeds 20MB limit');
      }
      const norm =
        lowerMime === 'image/jpg'
          ? 'image/jpeg'
          : ALLOWED_IMAGE_MIME.has(lowerMime)
            ? lowerMime
            : ext === '.png'
              ? 'image/png'
              : ext === '.webp'
                ? 'image/webp'
                : 'image/jpeg';
      return { kind: 'photo', normalizedMime: norm, ext: this.sanitizeExt(originalFilename, '.jpg') };
    }

    if (ALLOWED_VIDEO_MIME.has(lowerMime) || ['.mp4', '.webm', '.mov', '.mkv'].includes(ext)) {
      if (sizeBytes > MAX_VIDEO_BYTES) {
        throw new BadRequestException('Video exceeds 300MB limit');
      }
      const norm = ALLOWED_VIDEO_MIME.has(lowerMime)
        ? lowerMime
        : ext === '.webm'
          ? 'video/webm'
          : ext === '.mov'
            ? 'video/quicktime'
            : 'video/mp4';
      return { kind: 'video', normalizedMime: norm, ext: this.sanitizeExt(originalFilename, '.mp4') };
    }

    if (ext === '.3mf') {
      if (sizeBytes > MAX_PRINT_FILE_BYTES) throw new BadRequestException('3MF file exceeds 80MB limit');
      return { kind: 'threemf', normalizedMime: 'model/3mf', ext: '.3mf' };
    }
    if (ext === '.stl') {
      if (sizeBytes > MAX_PRINT_FILE_BYTES) throw new BadRequestException('STL file exceeds 80MB limit');
      return { kind: 'stl', normalizedMime: 'model/stl', ext: '.stl' };
    }
    if (ext === '.gcode' || ext === '.gco') {
      if (sizeBytes > MAX_PRINT_FILE_BYTES) throw new BadRequestException('G-code file exceeds 80MB limit');
      return { kind: 'gcode', normalizedMime: 'text/plain', ext: '.gcode' };
    }

    throw new BadRequestException(
      `Unsupported media file "${originalFilename}" (${lowerMime || 'unknown MIME'})`,
    );
  }

  async saveSampleMediaBuffer(
    sampleId: string,
    originalFilename: string,
    mimeType: string,
    buffer: Buffer,
  ): Promise<{
    kind: DatasetMediaKind;
    storagePath: string;
    mimeType: string;
    sizeBytes: number;
    cleanFilename: string;
  }> {
    const info = this.classifyAndValidateMedia(originalFilename, mimeType, buffer.byteLength);
    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'samples', sampleId));
    await fs.mkdir(dir, { recursive: true });

    const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const storedName = `${info.kind}-${token}${info.ext}`;
    const filePath = this.assertInsideRoot(path.join(dir, storedName));
    await fs.writeFile(filePath, buffer);

    const cleanFilename = path.basename(originalFilename).slice(0, 200) || storedName;
    return {
      kind: info.kind,
      storagePath: filePath,
      mimeType: info.normalizedMime,
      sizeBytes: buffer.byteLength,
      cleanFilename,
    };
  }

  async saveKnowledgeMediaBuffer(
    entryId: string,
    originalFilename: string,
    mimeType: string,
    buffer: Buffer,
  ): Promise<{ storagePath: string; mimeType: string; sizeBytes: number; cleanFilename: string }> {
    const info = this.classifyAndValidateMedia(originalFilename, mimeType, buffer.byteLength);
    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'knowledge', entryId));
    await fs.mkdir(dir, { recursive: true });

    const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const storedName = `${info.kind}-${token}${info.ext}`;
    const filePath = this.assertInsideRoot(path.join(dir, storedName));
    await fs.writeFile(filePath, buffer);

    return {
      storagePath: filePath,
      mimeType: info.normalizedMime,
      sizeBytes: buffer.byteLength,
      cleanFilename: path.basename(originalFilename).slice(0, 200) || storedName,
    };
  }

  async saveLiveSnapshot(
    printerId: string,
    jpeg: Buffer,
  ): Promise<{ storagePath: string; filename: string }> {
    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'snapshots'));
    await fs.mkdir(dir, { recursive: true });
    const safePrinter = printerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'printer';
    const filename = `snap-${safePrinter}-${Date.now()}.jpg`;
    const filePath = this.assertInsideRoot(path.join(dir, filename));
    await fs.writeFile(filePath, jpeg);

    // Prune older snapshots (keep latest 40)
    try {
      const entries = await fs.readdir(dir);
      if (entries.length > 40) {
        const sorted = entries.sort();
        for (const old of sorted.slice(0, entries.length - 40)) {
          await fs.unlink(path.join(dir, old)).catch(() => undefined);
        }
      }
    } catch {
      /* ignore prune error */
    }
    return { storagePath: filePath, filename };
  }

  /** Permanently removes the entire sample directory (`.gcode.gz` + all photos/videos) on Discard. */
  async deleteSampleDirectory(sampleId: string): Promise<void> {
    const safeId = sampleId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return;
    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'samples', safeId));
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch (err) {
      this.logger.warn(`Failed removing discarded sample directory "${dir}": ${(err as Error).message}`);
    }
  }

  async deleteKnowledgeDirectory(entryId: string): Promise<void> {
    const safeId = entryId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return;
    const dir = this.assertInsideRoot(path.join(STORAGE_ROOT, 'knowledge', safeId));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  async deleteFileSafe(storagePath: string | null | undefined): Promise<void> {
    if (!storagePath) return;
    try {
      const safe = this.assertInsideRoot(storagePath);
      await fs.unlink(safe).catch(() => undefined);
    } catch {
      /* ignore out-of-root or already deleted */
    }
  }

  resolveSafeFilePath(storagePath: string): string {
    return this.assertInsideRoot(storagePath);
  }
}
