import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { deflateRawSync, inflateRawSync } from 'zlib';

/**
 * Pure Node Zero-Dependency ZIP Reader/Writer + SHA-256 Checksum Verifier
 * (Phase 11 — Portable Offline Virtual Slicing Lab).
 *
 * Strictly NestJS-free so it runs identically in Host Backend AND Standalone Offline Lab CLI.
 * Enforces path-traversal protection and zip-bomb uncompressed-size guards.
 */

export interface PortableZipEntry {
  name: string;
  data: Buffer;
  /** Default true; set false for already-compressed `.gz` / `.gcode.gz` entries! */
  compress?: boolean;
}

export interface ReadPortableZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalUncompressedBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB safety guard

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sanitizePortableZipPath(rawName: string): string {
  const cleaned = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('/') || cleaned.includes('\0')) {
    throw new Error(`Unsafe ZIP archive entry path "${rawName}"`);
  }
  return cleaned;
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256String(str: string): string {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

/**
 * Generates standard `sha256sum` formatted manifest covering every entry except `checksums.sha256`.
 */
export function buildChecksumsManifest(entries: readonly PortableZipEntry[]): string {
  const lines = entries
    .filter((e) => sanitizePortableZipPath(e.name) !== 'checksums.sha256')
    .map((e) => {
      const cleanName = sanitizePortableZipPath(e.name);
      return `${sha256Buffer(e.data)}  ${cleanName}`;
    })
    .sort((a, b) => a.localeCompare(b));
  return `${lines.join('\n')}\n`;
}

export interface ChecksumVerificationResult {
  valid: boolean;
  checkedFiles: number;
  missingFiles: string[];
  mismatchedFiles: Array<{ file: string; expected: string; actual: string }>;
  unexpectedFiles: string[];
}

/**
 * Verifies every file listed in `checksums.sha256` against extracted ZIP entries,
 * flagging missing, mismatched, OR unlisted extra files (detecting tampering/corruption!).
 */
export function verifyChecksumsManifest(entries: readonly PortableZipEntry[]): ChecksumVerificationResult {
  const map = new Map<string, Buffer>();
  for (const e of entries) {
    map.set(sanitizePortableZipPath(e.name), e.data);
  }
  const checksumBuf = map.get('checksums.sha256');
  if (!checksumBuf) {
    return {
      valid: false,
      checkedFiles: 0,
      missingFiles: ['checksums.sha256'],
      mismatchedFiles: [],
      unexpectedFiles: [],
    };
  }

  const listed = new Map<string, string>();
  const lines = checksumBuf.toString('utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match) {
      return {
        valid: false,
        checkedFiles: 0,
        missingFiles: [],
        mismatchedFiles: [{ file: 'checksums.sha256', expected: 'valid sha256 line', actual: trimmed }],
        unexpectedFiles: [],
      };
    }
    listed.set(sanitizePortableZipPath(match[2].trim()), match[1].toLowerCase());
  }

  const missingFiles: string[] = [];
  const mismatchedFiles: Array<{ file: string; expected: string; actual: string }> = [];
  const unexpectedFiles: string[] = [];

  for (const [file, expected] of listed.entries()) {
    const actualBuf = map.get(file);
    if (!actualBuf) {
      missingFiles.push(file);
      continue;
    }
    const actual = sha256Buffer(actualBuf);
    if (actual !== expected) {
      mismatchedFiles.push({ file, expected, actual });
    }
  }

  for (const file of map.keys()) {
    if (file === 'checksums.sha256') continue;
    if (!listed.has(file)) {
      unexpectedFiles.push(file);
    }
  }

  return {
    valid:
      missingFiles.length === 0 &&
      mismatchedFiles.length === 0 &&
      unexpectedFiles.length === 0 &&
      listed.size > 0,
    checkedFiles: listed.size,
    missingFiles,
    mismatchedFiles,
    unexpectedFiles,
  };
}

export function writePortableZipBuffer(entries: readonly PortableZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = sanitizePortableZipPath(entry.name);
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);
    const shouldCompress =
      entry.compress !== undefined ? entry.compress : !/\.(gz|zip|png|jpg|jpeg|webp)$/i.test(cleanName);
    const method = shouldCompress ? 8 : 0;
    const compressed = shouldCompress ? deflateRawSync(uncompressed, { level: 6 }) : uncompressed;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12); // deterministic DOS date for reproducible zips
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function writePortableZipFile(
  filePath: string,
  entries: readonly PortableZipEntry[],
): {
  bytesWritten: number;
  sha256: string;
} {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = writePortableZipBuffer(entries);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, filePath);
  return { bytesWritten: buf.length, sha256: sha256Buffer(buf) };
}

export function readPortableZipBuffer(buf: Buffer, opts?: ReadPortableZipOptions): PortableZipEntry[] {
  const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = opts?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts?.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive: buffer too small');
  }
  let eocdOffset = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: end-of-central-directory signature not found');
  }

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  if (cdCount > maxEntries) {
    throw new Error(`ZIP archive exceeds max entry count (${maxEntries})`);
  }

  let cdPos = buf.readUInt32LE(eocdOffset + 16);
  const entries: PortableZipEntry[] = [];
  let totalUncompressed = 0;

  for (let i = 0; i < cdCount && cdPos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(cdPos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cdPos + 10);
    const compSize = buf.readUInt32LE(cdPos + 20);
    const uncompSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const extraLen = buf.readUInt16LE(cdPos + 30);
    const commentLen = buf.readUInt16LE(cdPos + 32);
    const localOff = buf.readUInt32LE(cdPos + 42);

    const rawName = buf.subarray(cdPos + 46, cdPos + 46 + nameLen).toString('utf8');
    cdPos += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith('/')) continue;

    const name = sanitizePortableZipPath(rawName);
    if (uncompSize > maxEntryBytes) {
      throw new Error(`ZIP entry "${name}" exceeds max uncompressed entry size (${maxEntryBytes})`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP archive rejected: uncompressed size exceeds safety cap (${maxTotalBytes})`);
    }
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ZIP entry "${name}"`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new Error(`Truncated ZIP entry "${name}"`);
    }

    const rawSlice = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: maxEntryBytes });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} on "${name}"`);
    }

    entries.push({ name, data, compress: method === 8 });
  }

  return entries;
}

export function readPortableZipFile(filePath: string, opts?: ReadPortableZipOptions): PortableZipEntry[] {
  return readPortableZipBuffer(fs.readFileSync(filePath), opts);
}
