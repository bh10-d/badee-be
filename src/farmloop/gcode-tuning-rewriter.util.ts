import type { FarmLoopSettings, FirmwareDialect } from './farmloop.types';
import type { ParsedGcodeSections } from './gcode-section-parser.util';

/**
 * Rewrites non-zero bed temperature commands (`M140 S<t>` / `M190 S<t>`) when `bedTempOverrideC`
 * is specified, clamped to hardware thermal limits. Zero-temp off commands (`S0`) are preserved.
 */
export function rewriteBedTemperatures(
  lines: readonly string[],
  bedTempOverrideC: number | null,
  maxBedTemp: number,
): string[] {
  if (bedTempOverrideC === null || !Number.isFinite(bedTempOverrideC)) {
    return [...lines];
  }
  const safeTarget = Math.max(0, Math.min(maxBedTemp, Math.round(bedTempOverrideC)));

  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';')) return line;
    const match = /^(\s*)(M140|M190)\s+([SR])(\d+(?:\.\d+)?)(.*)$/i.exec(line);
    if (!match) return line;
    const val = Number(match[4]);
    if (!Number.isFinite(val) || val <= 0) return line;
    return `${match[1]}${match[2].toUpperCase()} ${match[3].toUpperCase()}${safeTarget}${match[5]}`;
  });
}

/**
 * Scales positive extrusion (`dE > 0`) ONLY during Layer 1 or explicit `;TYPE:Bottom surface`
 * / `;TYPE:Bottom shell` blocks to tune first-layer adhesion without corrupting retractions
 * or cumulative E tracking in `M82` absolute-E mode.
 */
export function applyBottomSurfaceFlow(
  bodyLines: readonly string[],
  bottomSurfaceFlow: number,
  initialState?: { absE?: boolean; prevE?: number },
): string[] {
  if (Math.abs(bottomSurfaceFlow - 1.0) < 0.001) {
    return [...bodyLines];
  }
  const factor = Math.max(0.88, Math.min(1.02, bottomSurfaceFlow));

  let absE = initialState?.absE ?? true;
  let logicalLayer = 1;
  let currentType = '';
  let prevOrigE = initialState?.prevE ?? 0;
  let prevOutE = initialState?.prevE ?? 0;

  const out: string[] = [];

  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(';')) {
      if (trimmed.startsWith(';LAYER_CHANGE') || trimmed.startsWith('; AFTER_LAYER_CHANGE')) {
        // First `;LAYER_CHANGE` in body starts layer 1; subsequent ones increment
        if (out.some((l) => l.trim().startsWith(';LAYER_CHANGE'))) {
          logicalLayer++;
          currentType = '';
        }
      } else if (/^;\s*TYPE\s*:/i.test(trimmed)) {
        currentType = trimmed.split(':')[1]?.trim().toLowerCase() ?? '';
      }
      out.push(line);
      continue;
    }

    const hashSplitIdx = line.indexOf(';');
    const codePart = (hashSplitIdx >= 0 ? line.slice(0, hashSplitIdx) : line).trim();
    const commentPart = hashSplitIdx >= 0 ? ` ${line.slice(hashSplitIdx)}` : '';
    if (!codePart) {
      out.push(line);
      continue;
    }

    const tokens = codePart.split(/\s+/);
    const cmd = tokens[0].toUpperCase();

    if (cmd === 'M82') {
      absE = true;
      out.push(line);
      continue;
    }
    if (cmd === 'M83') {
      absE = false;
      out.push(line);
      continue;
    }
    if (cmd === 'G92') {
      for (let t = 1; t < tokens.length; t++) {
        if (tokens[t][0]?.toUpperCase() === 'E') {
          const v = Number(tokens[t].slice(1));
          if (Number.isFinite(v)) {
            prevOrigE = v;
            prevOutE = v;
          }
        }
      }
      out.push(line);
      continue;
    }

    if (cmd !== 'G0' && cmd !== 'G1' && cmd !== 'G2' && cmd !== 'G3') {
      out.push(line);
      continue;
    }

    const eIdx = tokens.findIndex((t) => t[0]?.toUpperCase() === 'E');
    if (eIdx < 0) {
      out.push(line);
      continue;
    }

    const rawE = Number(tokens[eIdx].slice(1));
    if (!Number.isFinite(rawE)) {
      out.push(line);
      continue;
    }

    const deltaE = absE ? rawE - prevOrigE : rawE;
    prevOrigE = absE ? rawE : prevOrigE + rawE;

    const isBottomLayer =
      logicalLayer === 1 || currentType.includes('bottom surface') || currentType.includes('bottom shell');

    // Only scale positive forward extrusion on bottom surface; NEVER scale retractions (deltaE < 0)
    const scaledDelta = isBottomLayer && deltaE > 0.0001 ? deltaE * factor : deltaE;

    if (absE) {
      const nextOutE = prevOutE + scaledDelta;
      prevOutE = nextOutE;
      tokens[eIdx] = `E${Number(nextOutE.toFixed(5))}`;
    } else {
      tokens[eIdx] = `E${Number(scaledDelta.toFixed(5))}`;
    }

    out.push(`${tokens.join(' ')}${commentPart}`);
  }

  return out;
}

export function buildZOffsetAdjustLine(dialect: FirmwareDialect, zOffsetMm: number): string | null {
  const clamped = Math.max(-0.1, Math.min(0.1, Math.round(zOffsetMm * 1000) / 1000));
  if (Math.abs(clamped) < 0.001) return null;
  const sign = clamped > 0 ? '+' : '';
  if (dialect === 'elegoo_klipper') {
    return `SET_GCODE_OFFSET Z_ADJUST=${clamped.toFixed(3)} MOVE=0 ; FarmLoop Z-offset`;
  }
  if (dialect === 'bambu') {
    return `G29.1 Z${clamped.toFixed(3)} ; FarmLoop Z-offset (${sign}${clamped.toFixed(3)}mm)`;
  }
  if (dialect === 'anycubic') {
    return `M290 Z${clamped.toFixed(3)} ; FarmLoop baby-step Z-offset`;
  }
  return `M290 Z${clamped.toFixed(3)} ; FarmLoop Z-offset`;
}

export function buildZOffsetResetLine(dialect: FirmwareDialect, zOffsetMm: number): string | null {
  if (Math.abs(zOffsetMm) < 0.001) return null;
  if (dialect === 'elegoo_klipper') {
    return 'SET_GCODE_OFFSET Z=0 MOVE=0 ; Reset FarmLoop Z-offset';
  }
  if (dialect === 'bambu') {
    return 'G29.1 Z0 ; Reset FarmLoop Z-offset';
  }
  return 'M290 Z0 ; Reset FarmLoop Z-offset';
}

/**
 * Applies Bed Temp Override, Z-Offset adjustment, and Bottom Surface Flow tuning
 * cleanly to parsed G-code sections.
 */
export function applyDetachmentTuning(
  sections: ParsedGcodeSections,
  settings: FarmLoopSettings,
  dialect: FirmwareDialect,
  maxBedTemp: number,
): { startLines: string[]; bodyLines: string[]; endLines: string[] } {
  const tunedStart = rewriteBedTemperatures(sections.startLines, settings.bedTempOverrideC, maxBedTemp);
  const startWithZ = [...tunedStart];
  const zLine = buildZOffsetAdjustLine(dialect, settings.zOffsetMm);
  if (zLine) {
    startWithZ.push(zLine);
  }

  const flowBody = applyBottomSurfaceFlow(sections.bodyLines, settings.bottomSurfaceFlow, {
    absE: sections.bodyInitialAbsE,
    prevE: sections.bodyInitialE,
  });
  const tunedBody = rewriteBedTemperatures(flowBody, settings.bedTempOverrideC, maxBedTemp);

  const endLines = [...sections.endLines];
  const zReset = buildZOffsetResetLine(dialect, settings.zOffsetMm);
  if (zReset) {
    endLines.unshift(zReset);
  }

  return {
    startLines: startWithZ,
    bodyLines: tunedBody,
    endLines,
  };
}
