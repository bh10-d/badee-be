import type {
  FirmwareDialect,
  ModelGeometryStats,
  PrinterEjectionKinematics,
  ZProfileSlice,
} from './farmloop.types';

export interface ParsedGcodeSections {
  headerLines: string[];
  startLines: string[];
  bodyLines: string[];
  endLines: string[];
  bodyInitialAbsE: boolean;
  bodyInitialE: number;
  geometry: ModelGeometryStats;
}

function parseDurationSeconds(raw: string): number | null {
  let total = 0;
  let matched = false;
  const d = /(\d+)\s*d/i.exec(raw);
  const h = /(\d+)\s*h/i.exec(raw);
  const m = /(\d+)\s*m(?!m)/i.exec(raw);
  const s = /(\d+)\s*s/i.exec(raw);
  if (d) {
    total += Number(d[1]) * 86400;
    matched = true;
  }
  if (h) {
    total += Number(h[1]) * 3600;
    matched = true;
  }
  if (m) {
    total += Number(m[1]) * 60;
    matched = true;
  }
  if (s) {
    total += Number(s[1]);
    matched = true;
  }
  return matched ? total : null;
}

/**
 * Parses a sliced G-code file into Header, Start, Body, and End sections, while computing
 * exact 3D part bounds (excluding purge lines), thermal setpoints, brim/raft/support flags,
 * and sampled 2D toolpath preview segments.
 */
export function parseGcodeSections(gcodeText: string): ParsedGcodeSections {
  const lines = gcodeText.split(/\r?\n/);

  let absPos = true;
  let absE = true;
  let x = 0;
  let y = 0;
  let z = 0;
  let e = 0;

  let maxNozzleTemp = 0;
  let maxBedTemp = 0;
  let estimatedSec: number | null = null;
  let filamentGrams = 0;
  let filamentMeters = 0;
  let layerCount = 0;
  let hasBrimOrRaft = false;
  let hasSupport = false;

  let firstPartIdx = -1;
  let lastPartIdx = -1;
  let currentFeature = '';

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = 0;
  let firstLayerZ = 0.2;

  const zBins = new Map<number, { z: number; minX: number; maxX: number; minY: number; maxY: number }>();
  const rawPreviewSegments: Array<[number, number, number, number]> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith(';')) {
      if (trimmed.startsWith(';LAYER_CHANGE') || trimmed.startsWith('; AFTER_LAYER_CHANGE')) {
        layerCount++;
      } else if (/^;\s*TYPE\s*:/i.test(trimmed)) {
        currentFeature = trimmed.split(':')[1]?.trim().toLowerCase() ?? '';
        if (
          currentFeature.includes('brim') ||
          currentFeature.includes('raft') ||
          currentFeature.includes('skirt')
        ) {
          if (currentFeature.includes('brim') || currentFeature.includes('raft')) {
            hasBrimOrRaft = true;
          }
        }
        if (currentFeature.includes('support')) {
          hasSupport = true;
        }
      } else if (/^;\s*brim_width\s*=/i.test(trimmed)) {
        const bw = Number.parseFloat((trimmed.split('=')[1] ?? '0').trim());
        if (Number.isFinite(bw) && bw > 0) hasBrimOrRaft = true;
      } else if (/^;\s*support_enable\s*=\s*1/i.test(trimmed)) {
        hasSupport = true;
      } else if (estimatedSec === null && /estimated printing time/i.test(trimmed)) {
        const rhs = trimmed.split('=')[1];
        if (rhs) estimatedSec = parseDurationSeconds(rhs);
      } else if (filamentGrams === 0 && /filament used \[g\]/i.test(trimmed)) {
        const parts = (trimmed.split('=')[1] ?? '')
          .split(',')
          .map((v) => Number.parseFloat(v.trim()))
          .filter((v) => Number.isFinite(v) && v >= 0);
        const sum = parts.reduce((a, b) => a + b, 0);
        if (sum > 0) filamentGrams = Math.round(sum * 100) / 100;
      } else if (filamentMeters === 0 && /filament used \[mm\]/i.test(trimmed)) {
        const parts = (trimmed.split('=')[1] ?? '')
          .split(',')
          .map((v) => Number.parseFloat(v.trim()))
          .filter((v) => Number.isFinite(v) && v >= 0);
        const sumMm = parts.reduce((a, b) => a + b, 0);
        if (sumMm > 0) filamentMeters = Math.round((sumMm / 1000) * 100) / 100;
      }
      continue;
    }

    const code = trimmed.split(';')[0].trim();
    if (!code) continue;
    const tokens = code.split(/\s+/);
    const cmd = tokens[0].toUpperCase();

    if (cmd === 'G90') {
      absPos = true;
      continue;
    }
    if (cmd === 'G91') {
      absPos = false;
      continue;
    }
    if (cmd === 'M82') {
      absE = true;
      continue;
    }
    if (cmd === 'M83') {
      absE = false;
      continue;
    }
    if (cmd === 'G92') {
      for (let t = 1; t < tokens.length; t++) {
        if (tokens[t][0]?.toUpperCase() === 'E') {
          const val = Number(tokens[t].slice(1));
          if (Number.isFinite(val)) e = val;
        }
      }
      continue;
    }
    if (cmd === 'M104' || cmd === 'M109') {
      const sTok = tokens.find((t) => t.toUpperCase().startsWith('S'));
      const temp = sTok ? Number(sTok.slice(1)) : Number.NaN;
      if (Number.isFinite(temp) && temp > maxNozzleTemp) maxNozzleTemp = temp;
      continue;
    }
    if (cmd === 'M140' || cmd === 'M190') {
      const sTok = tokens.find((t) => t.toUpperCase().startsWith('S'));
      const temp = sTok ? Number(sTok.slice(1)) : Number.NaN;
      if (Number.isFinite(temp) && temp > maxBedTemp) maxBedTemp = temp;
      continue;
    }

    if (cmd !== 'G0' && cmd !== 'G1') continue;

    let nx = x;
    let ny = y;
    let nz = z;
    let ne = e;
    let hasE = false;

    for (let t = 1; t < tokens.length; t++) {
      const axis = tokens[t][0]?.toUpperCase();
      const val = Number(tokens[t].slice(1));
      if (!Number.isFinite(val)) continue;
      if (axis === 'X') nx = absPos ? val : x + val;
      else if (axis === 'Y') ny = absPos ? val : y + val;
      else if (axis === 'Z') nz = absPos ? val : z + val;
      else if (axis === 'E') {
        ne = absE ? val : e + val;
        hasE = true;
      }
    }

    const deltaE = hasE ? ne - e : 0;
    const isExtruding = deltaE > 0.0001 && (nx !== x || ny !== y);
    // Exclude standard edge purge lines (near Y < 3 or X < 3 when Z <= 0.4)
    const inPartArea = nx >= 3 && ny >= 3;
    const notPurge = inPartArea && !(nz <= 0.4 && (nx < 5 || ny < 5));

    if (isExtruding && notPurge) {
      if (firstPartIdx === -1) {
        firstPartIdx = i;
        if (nz > 0) firstLayerZ = nz;
      }
      lastPartIdx = i;

      if (nx < minX) minX = nx;
      if (nx > maxX) maxX = nx;
      if (x < minX && inPartArea) minX = x;
      if (x > maxX && inPartArea) maxX = x;

      if (ny < minY) minY = ny;
      if (ny > maxY) maxY = ny;
      if (y < minY && inPartArea) minY = y;
      if (y > maxY && inPartArea) maxY = y;

      if (nz > 0 && nz < minZ) minZ = nz;
      if (nz > maxZ) maxZ = nz;

      if (nz > 0) {
        const binKey = Math.round(nz * 2);
        const segMinX = inPartArea ? Math.min(x, nx) : nx;
        const segMaxX = inPartArea ? Math.max(x, nx) : nx;
        const segMinY = inPartArea ? Math.min(y, ny) : ny;
        const segMaxY = inPartArea ? Math.max(y, ny) : ny;
        const existingBin = zBins.get(binKey);
        if (!existingBin) {
          zBins.set(binKey, {
            z: nz,
            minX: segMinX,
            maxX: segMaxX,
            minY: segMinY,
            maxY: segMaxY,
          });
        } else {
          if (nz > existingBin.z) existingBin.z = nz;
          if (segMinX < existingBin.minX) existingBin.minX = segMinX;
          if (segMaxX > existingBin.maxX) existingBin.maxX = segMaxX;
          if (segMinY < existingBin.minY) existingBin.minY = segMinY;
          if (segMaxY > existingBin.maxY) existingBin.maxY = segMaxY;
        }
      }

      if (rawPreviewSegments.length < 400) {
        rawPreviewSegments.push([
          Math.round(x * 10) / 10,
          Math.round(y * 10) / 10,
          Math.round(nx * 10) / 10,
          Math.round(ny * 10) / 10,
        ]);
      }
    }

    x = nx;
    y = ny;
    z = nz;
    e = ne;
  }

  let bodyStart = firstPartIdx;
  if (bodyStart > 0) {
    // Walk back slightly to include the initial positioning travel / ;LAYER_CHANGE right before first extrusion
    for (let k = Math.max(0, firstPartIdx - 6); k < firstPartIdx; k++) {
      const t = lines[k].trim();
      if (t.startsWith(';LAYER_CHANGE') || t.startsWith('G0 ') || t.startsWith('G1 ')) {
        bodyStart = k;
        break;
      }
    }
  } else {
    bodyStart = Math.min(lines.length, 1);
  }

  const bodyEnd = lastPartIdx >= bodyStart ? lastPartIdx : lines.length - 1;

  // Separate top metadata header from executable machine start lines
  let startSplitIdx = 0;
  for (let i = 0; i < bodyStart; i++) {
    const t = lines[i].trim();
    if (t && !t.startsWith(';')) {
      startSplitIdx = i;
      break;
    }
    startSplitIdx = i + 1;
  }

  const headerLines = lines.slice(0, startSplitIdx);
  const startLines = lines.slice(startSplitIdx, bodyStart);
  const bodyLines = lines.slice(bodyStart, bodyEnd + 1);
  const endLines = lines.slice(bodyEnd + 1);

  // Replay extrusion mode (M82/M83) and E position up to bodyStart so body rewriters know initial state
  let bodyInitialAbsE = true;
  let bodyInitialE = 0;
  for (let i = 0; i < bodyStart; i++) {
    const code = lines[i].split(';')[0].trim();
    if (!code) continue;
    const toks = code.split(/\s+/);
    const c = toks[0].toUpperCase();
    if (c === 'M82') bodyInitialAbsE = true;
    else if (c === 'M83') bodyInitialAbsE = false;
    else if (c === 'G92') {
      for (let t = 1; t < toks.length; t++) {
        if (toks[t][0]?.toUpperCase() === 'E') {
          const val = Number(toks[t].slice(1));
          if (Number.isFinite(val)) bodyInitialE = val;
        }
      }
    } else if (c === 'G0' || c === 'G1') {
      for (let t = 1; t < toks.length; t++) {
        if (toks[t][0]?.toUpperCase() === 'E') {
          const val = Number(toks[t].slice(1));
          if (Number.isFinite(val)) bodyInitialE = bodyInitialAbsE ? val : bodyInitialE + val;
        }
      }
    }
  }

  const safeMinX = Number.isFinite(minX) ? Math.round(minX * 10) / 10 : 90;
  const safeMaxX = Number.isFinite(maxX) ? Math.round(maxX * 10) / 10 : 140;
  const safeMinY = Number.isFinite(minY) ? Math.round(minY * 10) / 10 : 90;
  const safeMaxY = Number.isFinite(maxY) ? Math.round(maxY * 10) / 10 : 140;
  const safeMinZ = Number.isFinite(minZ) ? Math.round(minZ * 100) / 100 : 0.2;
  const safeMaxZ = Math.round(maxZ * 100) / 100;
  const widthMm = Math.max(1, Math.round((safeMaxX - safeMinX) * 10) / 10);
  const depthMm = Math.max(1, Math.round((safeMaxY - safeMinY) * 10) / 10);
  const heightMm = Math.max(0.2, Math.round(safeMaxZ * 10) / 10);

  // Build up to 32 contiguous Z-profile silhouette slabs spanning [0 .. safeMaxZ]
  const sortedBins = Array.from(zBins.values()).sort((a, b) => a.z - b.z);
  const zProfileSlices: ZProfileSlice[] = [];
  if (sortedBins.length > 0 && safeMaxZ > 0) {
    const bandCount = Math.min(32, sortedBins.length);
    for (let bi = 0; bi < bandCount; bi++) {
      const startIdx = Math.floor((bi * sortedBins.length) / bandCount);
      const endIdx = Math.max(startIdx + 1, Math.floor(((bi + 1) * sortedBins.length) / bandCount));
      let bMinX = Infinity;
      let bMaxX = -Infinity;
      let bMinY = Infinity;
      let bMaxY = -Infinity;
      let bTopZ = 0;
      for (let idx = startIdx; idx < endIdx && idx < sortedBins.length; idx++) {
        const b = sortedBins[idx];
        if (b.minX < bMinX) bMinX = b.minX;
        if (b.maxX > bMaxX) bMaxX = b.maxX;
        if (b.minY < bMinY) bMinY = b.minY;
        if (b.maxY > bMaxY) bMaxY = b.maxY;
        if (b.z > bTopZ) bTopZ = b.z;
      }
      const prevZMax = zProfileSlices.length > 0 ? zProfileSlices[zProfileSlices.length - 1].zMax : 0;
      const zMax = bi === bandCount - 1 ? safeMaxZ : Math.max(prevZMax + 0.1, Math.round(bTopZ * 100) / 100);
      zProfileSlices.push({
        zMin: prevZMax,
        zMax,
        minX: Math.round(bMinX * 10) / 10,
        maxX: Math.round(bMaxX * 10) / 10,
        minY: Math.round(bMinY * 10) / 10,
        maxY: Math.round(bMaxY * 10) / 10,
      });
    }
  } else {
    zProfileSlices.push({
      zMin: 0,
      zMax: heightMm,
      minX: safeMinX,
      maxX: safeMaxX,
      minY: safeMinY,
      maxY: safeMaxY,
    });
  }

  return {
    headerLines,
    startLines,
    bodyLines,
    endLines,
    bodyInitialAbsE,
    bodyInitialE,
    geometry: {
      minX: safeMinX,
      maxX: safeMaxX,
      minY: safeMinY,
      maxY: safeMaxY,
      minZ: safeMinZ,
      maxZ: safeMaxZ,
      widthMm,
      depthMm,
      heightMm,
      footprintAreaMm2: Math.round(widthMm * depthMm),
      firstLayerZ: Math.round(firstLayerZ * 100) / 100,
      layerCount: Math.max(layerCount, 1),
      maxNozzleTemp,
      maxBedTemp,
      estimatedSec,
      filamentGrams,
      filamentMeters,
      hasBrimOrRaft,
      hasSupport,
      previewSegments: rawPreviewSegments,
      zProfileSlices,
    },
  };
}

/**
 * Generates a fast, safe continuation start block for Loops 2..N:
 * skips redundant full bed-mesh leveling / AMS unload-reload cycles,
 * safely homes XY (preserving Z reference or homing Z cleanly), reheats bed & nozzle,
 * and primes a short purge line.
 */
export function buildLoopContinuationStart(
  dialect: FirmwareDialect,
  nozzleTemp: number,
  bedTemp: number,
  kinematics: PrinterEjectionKinematics,
): string[] {
  const safeNozzle = Math.min(
    kinematics.thermalLimits.maxNozzleTemp,
    Math.max(175, Math.round(nozzleTemp || 205)),
  );
  const safeBed = Math.min(kinematics.thermalLimits.maxBedTemp, Math.max(0, Math.round(bedTemp || 60)));
  const primeXEnd = Math.min(kinematics.buildVolumeMm.x - 25, 130);

  const lines: string[] = [
    '; ===== FARMLOOP LOOP CONTINUATION START (Loops 2..N) =====',
    'G90',
    'M83',
    'M220 S100',
    'M221 S100',
    'M106 S0',
  ];

  if (dialect === 'bambu') {
    if (kinematics.supportsAuxFan) lines.push('M106 P2 S0');
    if (kinematics.supportsCaseFan) lines.push('M106 P3 S0');
  } else if (dialect === 'elegoo_klipper') {
    lines.push('M106 P2 S0', 'M106 P3 S0');
  }

  lines.push(
    `M140 S${safeBed}`,
    `M104 S${Math.max(140, safeNozzle - 40)}`,
    'G28 ; Re-home cleanly after bed clearing',
  );

  if (safeBed > 0) {
    lines.push(`M190 S${safeBed}`);
  }
  lines.push(
    `M109 S${safeNozzle}`,
    'G92 E0',
    'G0 Z2.0 F3000',
    'G0 X18 Y3.0 Z0.28 F9000',
    `G1 X${primeXEnd} Y3.0 Z0.28 E10.0 F1500 ; Loop prime line`,
    'G92 E0',
  );

  return lines;
}
