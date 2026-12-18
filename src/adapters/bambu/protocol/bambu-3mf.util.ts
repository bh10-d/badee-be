import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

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

interface ZipEntryInput {
  name: string;
  data: Buffer;
  compress?: boolean;
}

/** Minimal zero-dependency ZIP archive writer (PKZIP 2.0) for Bambu `.gcode.3mf` packages. */
function buildZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);
    const useDeflate = entry.compress !== false && uncompressed.length > 64;
    const compressed = useDeflate ? deflateRawSync(uncompressed, { level: 6 }) : uncompressed;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x21, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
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

/** Extracts embedded base64 PNG thumbnail from G-code header comments (`; thumbnail begin ...`). */
function extractGcodeThumbnailPng(gcodeText: string): Buffer | null {
  const head = gcodeText.slice(0, 250_000);
  const m = /;\s*thumbnail begin\s+\d+x\d+\s+\d+\r?\n([\s\S]*?);\s*thumbnail end/i.exec(head);
  if (!m) return null;
  const b64 = m[1]
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*;\s?/, '').trim())
    .join('');
  if (b64.length < 64) return null;
  try {
    return Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
}

/** Builds minimal BambuStudio `Metadata/slice_info.config` so A1/P1/X1 displays preview, time, weight & filament info. */
function buildBambuSliceInfoXml(gcodeText: string, hasThumbnail: boolean): string {
  const tail = gcodeText.slice(-32768);
  const weightMatch = /;\s*total filament used \[g\]\s*=\s*([0-9.]+)/i.exec(tail);
  const weightG = weightMatch ? Number(weightMatch[1]).toFixed(2) : '0.00';
  const timeMatch = /;\s*estimated printing time[^=]*=\s*([^\r\n]+)/i.exec(tail);
  let predSec = 0;
  if (timeMatch) {
    const t = timeMatch[1];
    const h = /(\d+)\s*h/i.exec(t);
    const m = /(\d+)\s*m/i.exec(t);
    const s = /(\d+)\s*s/i.exec(t);
    predSec = (h ? Number(h[1]) * 3600 : 0) + (m ? Number(m[1]) * 60 : 0) + (s ? Number(s[1]) : 0);
  }
  const matMatch = /;\s*filament_type\s*=\s*([A-Za-z0-9_-]+)/i.exec(tail);
  const filType = matMatch ? matMatch[1] : 'PLA';
  const colMatch = /;\s*filament_colour\s*=\s*(#[0-9a-fA-F]{6})/i.exec(tail);
  const filColor = colMatch ? colMatch[1] : '#1677FF';

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<config>',
    '  <header>',
    '    <header_item key="X-BBL-Client-Type" value="slicer"/>',
    '    <header_item key="X-BBL-Client-Version" value="01.10.01.50"/>',
    '  </header>',
    '  <plate>',
    '    <metadata key="index" value="1"/>',
    `    <metadata key="prediction" value="${predSec}"/>`,
    `    <metadata key="weight" value="${weightG}"/>`,
    hasThumbnail ? '    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>' : '',
    `    <filament id="1" type="${filType}" color="${filColor}" used_m="0" used_g="${weightG}"/>`,
    '  </plate>',
    '</config>',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Wraps a raw `.gcode` buffer into a Bambu Lab `.gcode.3mf` archive (`Metadata/plate_1.gcode`,
 * `Metadata/plate_1.gcode.md5`, `Metadata/plate_1.png`, `Metadata/plate_1_small.png`, and
 * `Metadata/slice_info.config`), enabling `project_file` prints with full AMS / AMS Lite
 * `ams_mapping`, auto bed-leveling, flow calibration, and LCD screen thumbnails.
 */
export function packageGcodeIntoBambu3mf(gcodeContent: Buffer): Buffer {
  const md5Hex = createHash('md5').update(gcodeContent).digest('hex');
  const gcodeTextHead = gcodeContent.subarray(0, 260_000).toString('utf8');
  const gcodeTextTail = gcodeContent.subarray(Math.max(0, gcodeContent.length - 40_000)).toString('utf8');
  const png = extractGcodeThumbnailPng(gcodeTextHead);
  const hasThumbnail = Boolean(png && png.length > 64);

  const entries: ZipEntryInput[] = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="gcode" ContentType="text/x.gcode"/>' +
          '<Default Extension="md5" ContentType="text/plain"/>' +
          '<Default Extension="png" ContentType="image/png"/>' +
          '<Default Extension="config" ContentType="text/xml"/>' +
          '</Types>',
        'utf8',
      ),
    },
    {
      name: 'Metadata/plate_1.gcode',
      data: gcodeContent,
      compress: true,
    },
    {
      name: 'Metadata/plate_1.gcode.md5',
      data: Buffer.from(md5Hex, 'utf8'),
      compress: false,
    },
    {
      name: 'Metadata/slice_info.config',
      data: Buffer.from(buildBambuSliceInfoXml(gcodeTextTail, hasThumbnail), 'utf8'),
      compress: true,
    },
  ];

  if (png && png.length > 64) {
    entries.push(
      {
        name: 'Metadata/plate_1.png',
        data: png,
        compress: false,
      },
      {
        name: 'Metadata/plate_1_small.png',
        data: png,
        compress: false,
      },
    );
  }

  return buildZipBuffer(entries);
}
