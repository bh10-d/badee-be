import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { BadRequestException } from '@nestjs/common';

const MAX_ZIP_ENTRIES = 500;
const MAX_UNCOMPRESSED_BYTES = 250 * 1024 * 1024; // 250MB zip-bomb cap
const MAX_ENTRY_BYTES = 180 * 1024 * 1024;

export interface ZipArchiveEntry {
  name: string;
  data: Buffer;
  compress: boolean;
}

export interface ExtractedUploadContent {
  fileFormat: 'gcode' | 'threemf';
  gcodeText: string;
  platePath: string | null;
  hasThumbnail: boolean;
  entries: ZipArchiveEntry[];
}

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

function isZipSignature(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function sanitizeZipEntryName(rawName: string): string {
  const cleaned = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('/')) {
    throw new BadRequestException(`Unsafe archive entry path "${rawName}"`);
  }
  return cleaned;
}

export function readZipEntriesSafe(buf: Buffer): ZipArchiveEntry[] {
  if (buf.length < 22) {
    throw new BadRequestException('Invalid .3mf archive: buffer too small');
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
    throw new BadRequestException('Invalid .3mf archive: central directory not found');
  }

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  if (cdCount > MAX_ZIP_ENTRIES) {
    throw new BadRequestException(`Archive exceeds max entry limit (${MAX_ZIP_ENTRIES})`);
  }

  let cdPos = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipArchiveEntry[] = [];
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
    const name = sanitizeZipEntryName(rawName);

    if (uncompSize > MAX_ENTRY_BYTES) {
      throw new BadRequestException(`Archive entry "${name}" exceeds size limit`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new BadRequestException(
        'Archive rejected: uncompressed size exceeds safety limit (zip-bomb guard)',
      );
    }

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      continue;
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new BadRequestException(`Corrupt archive entry "${name}"`);
    }
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      try {
        data = inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch {
        throw new BadRequestException(`Failed to decompress archive entry "${name}"`);
      }
      if (data.length > MAX_ENTRY_BYTES) {
        throw new BadRequestException(`Decompressed entry "${name}" exceeds size limit`);
      }
    } else {
      throw new BadRequestException(`Unsupported ZIP compression method (${method}) for "${name}"`);
    }

    entries.push({
      name,
      data,
      compress: method === 8,
    });
  }

  return entries;
}

export function writeZipEntriesSafe(entries: readonly ZipArchiveEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);
    const useDeflate = entry.compress && uncompressed.length > 64;
    const compressed = useDeflate ? deflateRawSync(uncompressed, { level: 6 }) : uncompressed;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x21, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x21, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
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

/**
 * Extracts sliced G-code from a `.gcode`, `.gco`, or sliced `.gcode.3mf` / `.3mf` upload.
 */
export function extractGcodeFromUpload(filename: string, rawBuffer: Buffer): ExtractedUploadContent {
  const lower = filename.toLowerCase();
  const looksLike3mf = lower.endsWith('.3mf') || isZipSignature(rawBuffer);

  if (!looksLike3mf) {
    const gcodeText = rawBuffer.toString('utf8');
    const hasThumbnail = /;\s*thumbnail begin\b/i.test(gcodeText.slice(0, 300_000));
    return {
      fileFormat: 'gcode',
      gcodeText,
      platePath: null,
      hasThumbnail,
      entries: [],
    };
  }

  const entries = readZipEntriesSafe(rawBuffer);
  const plateEntry =
    entries.find((e) => /^metadata\/plate_1\.gcode$/i.test(e.name)) ??
    entries.find((e) => /^metadata\/plate_\d+\.gcode$/i.test(e.name)) ??
    entries.find((e) => /\.gcode$/i.test(e.name));

  if (!plateEntry) {
    throw new BadRequestException(
      'This .3mf file does not contain sliced G-code (Metadata/plate_1.gcode). Please export a sliced .gcode.3mf or .gcode file.',
    );
  }

  const gcodeText = plateEntry.data.toString('utf8');
  const hasThumbnail =
    entries.some((e) => /^metadata\/plate_\d+\.png$/i.test(e.name)) ||
    /;\s*thumbnail begin\b/i.test(gcodeText.slice(0, 300_000));

  return {
    fileFormat: 'threemf',
    gcodeText,
    platePath: plateEntry.name,
    hasThumbnail,
    entries,
  };
}

/**
 * Replaces the sliced G-code inside an existing `.gcode.3mf` archive and updates its `.md5` signature
 * so Bambu Lab printers accept the modified looped package cleanly.
 */
export function repackage3mfWithGcode(
  originalEntries: readonly ZipArchiveEntry[],
  platePath: string,
  newGcodeText: string,
): { buffer: Buffer; md5Hex: string } {
  const gcodeBuf = Buffer.from(newGcodeText, 'utf8');
  const md5Hex = createHash('md5').update(gcodeBuf).digest('hex');
  const md5Path = `${platePath}.md5`;

  let replacedGcode = false;
  let replacedMd5 = false;

  const nextEntries: ZipArchiveEntry[] = originalEntries.map((entry) => {
    if (entry.name.toLowerCase() === platePath.toLowerCase()) {
      replacedGcode = true;
      return { name: entry.name, data: gcodeBuf, compress: true };
    }
    if (entry.name.toLowerCase() === md5Path.toLowerCase()) {
      replacedMd5 = true;
      return { name: entry.name, data: Buffer.from(md5Hex, 'utf8'), compress: false };
    }
    return entry;
  });

  if (!replacedGcode) {
    nextEntries.push({ name: platePath, data: gcodeBuf, compress: true });
  }
  if (!replacedMd5) {
    nextEntries.push({ name: md5Path, data: Buffer.from(md5Hex, 'utf8'), compress: false });
  }

  return {
    buffer: writeZipEntriesSafe(nextEntries),
    md5Hex,
  };
}
