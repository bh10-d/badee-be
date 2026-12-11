import { Injectable } from '@nestjs/common';
import * as zlib from 'zlib';
import {
  auditGcodeFirmwareCompatibility,
  type FirmwareCompatibilityAudit,
} from '../slicing-intelligence/safety/firmware-capability-registry';

export interface TrustedOemMacroProvenance {
  authoritativeContextId: string;
  registryDigest: string;
  expectedStartTemplateSha256: string;
  resolvedStartTemplateSha256: string;
  templateHashVerified: boolean;
}

export interface GcodeValidationLimits {
  maxNozzleTemp: number;
  maxBedTemp: number;
  maxChamberTemp?: number;
  buildVolume: { x: number; y: number; z: number };
  /** Exact mechanical travel envelope (including purge/wipe zones). Falls back to buildVolume margins. */
  travelLimitsMm?: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
  maxAccelMmS2?: number;
  maxFeedratePct?: number;
  maxFlowPct?: number;
  /** Target printer brand ('elegoo' | 'anycubic' | 'bambu' | 'flashforge') to block cross-brand hardware macros & wrong-printer stamps. */
  printerBrand?: string;
  /** Target printer model ('cc1' | 'cc2' | 'kobra-x' | 'a1' | ...) to verify `badee_target_model` stamp. */
  printerModel?: string;
  /** Remaining rental duration in seconds (null for admin/operator = unlimited). */
  remainingRentalSec: number | null;
  /**
   * Cryptographic provenance binding for internally sliced verified OEM start templates
   * (Phase 11.2 Final Gate — Section 2). NEVER set for renter uploads or external G-code!
   * Permits Bambu OEM `M622 J1 ... G29 A1 / M500 ... M623` pre-Layer-0 block ONLY when
   * `templateHashVerified === true` AND `expectedStartTemplateSha256 === resolvedStartTemplateSha256`.
   */
  trustedOemMacroProvenance?: TrustedOemMacroProvenance | null;
}

export interface GcodeValidationResult {
  safe: boolean;
  violations: string[];
  metadata: {
    estimatedSec: number | null;
    filamentGrams: number | null;
    targetStamp?: { brand: string | null; model: string | null };
  };
  stats: {
    maxNozzleTemp: number;
    maxBedTemp: number;
    maxChamberTemp: number;
    boundsMm: { minX: number; maxX: number; minY: number; maxY: number; maxZ: number };
    lineCount: number;
  };
  firmwareCompatibility?: FirmwareCompatibilityAudit;
}

/** Destructive / firmware / calibration commands blocked for untrusted G-code (Marlin + Klipper). */
const FORBIDDEN_COMMANDS = new Map<string, string>([
  ['M500', 'EEPROM write (M500) is forbidden'],
  ['M502', 'Factory reset (M502) is forbidden'],
  ['M301', 'Hotend PID overwrite (M301) is forbidden'],
  ['M303', 'PID autotune (M303) is forbidden'],
  ['M304', 'Bed PID overwrite (M304) is forbidden'],
  ['M997', 'Firmware update/reset (M997) is forbidden'],
  ['M112', 'Raw emergency kill (M112) in G-code is forbidden'],
  ['M906', 'Motor current override (M906) is forbidden'],
  ['M907', 'Motor current override (M907) is forbidden'],
  ['M92', 'Axis steps/mm override (M92) is forbidden'],
  ['M206', 'Home offset overwrite (M206) is forbidden'],
  ['M428', 'Home offset overwrite (M428) is forbidden'],
  ['G29', 'Uncontrolled bed-mesh probe (G29) is forbidden for renter jobs'],
  // Dangerous Klipper host/MCU commands
  ['FIRMWARE_RESTART', 'Klipper MCU reboot (FIRMWARE_RESTART) is forbidden in G-code'],
  ['RESTART', 'Klipper host restart (RESTART) is forbidden in G-code'],
  ['SAVE_CONFIG', 'Klipper config write (SAVE_CONFIG) is forbidden in G-code'],
  ['PID_CALIBRATE', 'Klipper heater autotune (PID_CALIBRATE) is forbidden in G-code'],
  ['SHUTDOWN', 'Controller shutdown (SHUTDOWN) is forbidden in G-code'],
  ['SET_TMC_CURRENT', 'Stepper motor current override (SET_TMC_CURRENT) is forbidden in G-code'],
  ['STEPPER_BUZZ', 'Diagnostic stepper motion (STEPPER_BUZZ) is forbidden in G-code'],
  ['SDCARD_RESET_FILE', 'Active print state reset (SDCARD_RESET_FILE) is forbidden in G-code'],
]);

const MALFORMED_NUM_TOKEN_RE = /(?:^|[^A-Za-z])(NaN|Infinity|-Infinity)(?:$|[^A-Za-z])/i;

function parseDurationToSeconds(raw: string): number | null {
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
 * Extracts embedded `.gcode` entries (e.g. `Metadata/plate_1.gcode`) from a `.3mf` ZIP buffer
 * using pure Node.js ZIP Central Directory + `zlib.inflateRawSync` (zero external dependencies).
 */
export function extractEmbeddedGcodesFrom3mf(buf: Buffer): Array<{ entryName: string; gcodeText: string }> {
  const results: Array<{ entryName: string; gcodeText: string }> = [];
  if (buf.length < 22) return results;

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail (max comment 64KB)
  const searchStart = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return results;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;

  for (let e = 0; e < totalEntries && ptr + 46 <= buf.length; e++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const entryName = buf.subarray(ptr + 46, ptr + 46 + fileNameLen).toString('utf8');
    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (!/\.gcode$/i.test(entryName)) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const slice = buf.subarray(dataStart, dataEnd);
    try {
      if (compressionMethod === 0) {
        results.push({ entryName, gcodeText: slice.toString('utf8') });
      } else if (compressionMethod === 8) {
        const inflated = zlib.inflateRawSync(slice);
        results.push({ entryName, gcodeText: inflated.toString('utf8') });
      }
    } catch {
      // Ignore corrupt entry; caller treats unreadable 3MF G-code conservatively if needed
    }
  }
  return results;
}

/**
 * Fast, streaming-style G-code safety scanner (< 50ms, 0% slicing overhead).
 * Tier 3 Hardware Safety Gate: protects physical printers from malformed, malicious,
 * over-temperature, out-of-bounds, or cross-brand `.gcode` and `.3mf` files.
 */
@Injectable()
export class GcodeValidatorService {
  /**
   * Validates either raw `.gcode`/`.gco` text/Buffer OR a `.3mf` archive containing embedded
   * `Metadata/plate_*.gcode` files.
   */
  validateArtifact(
    filename: string,
    content: string | Buffer,
    limits: GcodeValidationLimits,
  ): GcodeValidationResult {
    const is3mf = /\.3mf$/i.test(filename);
    if (is3mf) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const plates = extractEmbeddedGcodesFrom3mf(buf);
      if (plates.length === 0) {
        return {
          safe: false,
          violations: [
            `3MF file "${filename}" contains no extractable embedded G-code (Metadata/plate_*.gcode) for safety verification`,
          ],
          metadata: { estimatedSec: null, filamentGrams: null },
          stats: {
            maxNozzleTemp: 0,
            maxBedTemp: 0,
            maxChamberTemp: 0,
            boundsMm: { minX: 0, maxX: 0, minY: 0, maxY: 0, maxZ: 0 },
            lineCount: 0,
          },
        };
      }
      const allViolations: string[] = [];
      let totalEstSec = 0;
      let hasEst = false;
      let totalGrams = 0;
      let hasGrams = false;
      let maxNoz = 0;
      let maxBed = 0;
      let maxCh = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let maxZ = 0;
      let lineCount = 0;
      let lastStamp: { brand: string | null; model: string | null } | undefined;
      let lastFw: FirmwareCompatibilityAudit | undefined;

      for (const plate of plates) {
        const res = this.validate(plate.gcodeText, limits);
        for (const v of res.violations) {
          allViolations.push(`[${plate.entryName}] ${v}`);
        }
        if (res.metadata.estimatedSec != null) {
          totalEstSec += res.metadata.estimatedSec;
          hasEst = true;
        }
        if (res.metadata.filamentGrams != null) {
          totalGrams += res.metadata.filamentGrams;
          hasGrams = true;
        }
        if (res.metadata.targetStamp) lastStamp = res.metadata.targetStamp;
        if (res.firmwareCompatibility) lastFw = res.firmwareCompatibility;
        maxNoz = Math.max(maxNoz, res.stats.maxNozzleTemp);
        maxBed = Math.max(maxBed, res.stats.maxBedTemp);
        maxCh = Math.max(maxCh, res.stats.maxChamberTemp);
        if (res.stats.lineCount > 0) {
          minX = Math.min(minX, res.stats.boundsMm.minX);
          maxX = Math.max(maxX, res.stats.boundsMm.maxX);
          minY = Math.min(minY, res.stats.boundsMm.minY);
          maxY = Math.max(maxY, res.stats.boundsMm.maxY);
          maxZ = Math.max(maxZ, res.stats.boundsMm.maxZ);
        }
        lineCount += res.stats.lineCount;
      }

      return {
        safe: allViolations.length === 0,
        violations: allViolations,
        metadata: {
          estimatedSec: hasEst ? totalEstSec : null,
          filamentGrams: hasGrams ? Math.round(totalGrams * 10) / 10 : null,
          ...(lastStamp ? { targetStamp: lastStamp } : {}),
        },
        stats: {
          maxNozzleTemp: maxNoz,
          maxBedTemp: maxBed,
          maxChamberTemp: maxCh,
          boundsMm: {
            minX: Number.isFinite(minX) ? minX : 0,
            maxX: Number.isFinite(maxX) ? maxX : 0,
            minY: Number.isFinite(minY) ? minY : 0,
            maxY: Number.isFinite(maxY) ? maxY : 0,
            maxZ,
          },
          lineCount,
        },
        firmwareCompatibility: lastFw,
      };
    }

    const text = Buffer.isBuffer(content) ? content.toString('utf8') : content;
    return this.validate(text, limits);
  }

  validate(gcodeText: string, limits: GcodeValidationLimits): GcodeValidationResult {
    const violations: string[] = [];
    const seenViolations = new Set<string>();
    const addViolation = (msg: string) => {
      if (!seenViolations.has(msg)) {
        seenViolations.add(msg);
        violations.push(msg);
      }
    };

    const lines = gcodeText.split(/\r?\n/);
    let maxNozzleTemp = 0;
    let maxBedTemp = 0;
    let maxChamberTemp = 0;
    let estimatedSec: number | null = null;
    let filamentGrams: number | null = null;

    const travel = limits.travelLimitsMm ?? {
      minX: -25,
      maxX: limits.buildVolume.x + 20,
      minY: -25,
      maxY: limits.buildVolume.y + 20,
      minZ: -2,
      maxZ: limits.buildVolume.z + 5,
    };
    const maxChamberLimit = limits.maxChamberTemp ?? 65;
    const maxAccelLimit = limits.maxAccelMmS2 ?? 20000;
    const maxFeedratePct = limits.maxFeedratePct ?? 160;
    const maxFlowPct = limits.maxFlowPct ?? 150;
    const targetBrand = (limits.printerBrand ?? '').toLowerCase();
    const targetModel = (limits.printerModel ?? '').toLowerCase();
    let stampedBrand: string | null = null;
    let stampedModel: string | null = null;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let maxZ = 0;
    let absPos = true;
    let curX = 0;
    let curY = 0;
    let curZ = 0;
    let seenLayerChange = false;
    let inBambuM622J1Block = false;

    const checkNozzleTempValue = (temp: number, rawToken: string, cmdName: string) => {
      if (!Number.isFinite(temp) || temp < 0) {
        addViolation(`Malformed nozzle temperature (${cmdName} ${rawToken}) is forbidden`);
        return;
      }
      if (temp > maxNozzleTemp) maxNozzleTemp = temp;
      if (temp > limits.maxNozzleTemp) {
        addViolation(
          `Nozzle temperature ${temp}°C (${cmdName}) exceeds safety limit (${limits.maxNozzleTemp}°C)`,
        );
      }
    };

    const checkBedTempValue = (temp: number, rawToken: string, cmdName: string) => {
      if (!Number.isFinite(temp) || temp < 0) {
        addViolation(`Malformed bed temperature (${cmdName} ${rawToken}) is forbidden`);
        return;
      }
      if (temp > maxBedTemp) maxBedTemp = temp;
      if (temp > limits.maxBedTemp) {
        addViolation(`Bed temperature ${temp}°C (${cmdName}) exceeds safety limit (${limits.maxBedTemp}°C)`);
      }
    };

    const checkChamberTempValue = (temp: number, rawToken: string, cmdName: string) => {
      if (!Number.isFinite(temp) || temp < 0) {
        addViolation(`Malformed chamber temperature (${cmdName} ${rawToken}) is forbidden`);
        return;
      }
      if (temp > maxChamberTemp) maxChamberTemp = temp;
      if (temp > maxChamberLimit) {
        addViolation(
          maxChamberLimit === 0
            ? `Chamber heating (${temp}°C, ${cmdName}) is not supported on this printer`
            : `Chamber temperature ${temp}°C (${cmdName}) exceeds safety limit (${maxChamberLimit}°C)`,
        );
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // 1. Parse slicer metadata comments (OrcaSlicer / ElegooSlicer / PrusaSlicer / Anycubic / Badee Stamp)
      if (line.startsWith(';')) {
        if (!seenLayerChange && /^;\s*LAYER_CHANGE\b/i.test(line)) {
          seenLayerChange = true;
          inBambuM622J1Block = false;
        }
        if (stampedBrand === null && /;\s*badee_target_brand\s*=/i.test(line)) {
          const val = (line.split('=')[1] ?? '').trim().toLowerCase();
          if (val) stampedBrand = val;
        } else if (stampedModel === null && /;\s*badee_target_model\s*=/i.test(line)) {
          const val = (line.split('=')[1] ?? '').trim().toLowerCase();
          if (val) stampedModel = val;
        } else if (estimatedSec === null && /estimated printing time/i.test(line)) {
          const rhs = line.split('=')[1];
          if (rhs) estimatedSec = parseDurationToSeconds(rhs);
        } else if (estimatedSec === null && /total estimated time\s*:/i.test(line)) {
          const m = /total estimated time\s*:\s*([^;]+)/i.exec(line);
          if (m) estimatedSec = parseDurationToSeconds(m[1]);
        } else if (filamentGrams === null && /filament used \[g\]/i.test(line)) {
          const rhs = line.split('=')[1];
          const val = rhs ? Number.parseFloat(rhs.trim()) : Number.NaN;
          if (Number.isFinite(val) && val > 0) filamentGrams = Math.round(val * 10) / 10;
        }
        continue;
      }

      const codePart = line.split(';')[0].trim();
      if (!codePart) continue;

      // 1b. Malformed NaN / Infinity detection on ANY executable G-code line
      if (MALFORMED_NUM_TOKEN_RE.test(codePart)) {
        addViolation(`Malformed G-code command containing NaN/Infinity: "${codePart.slice(0, 80)}"`);
        continue;
      }

      const tokens = codePart.split(/\s+/);
      const cmd = tokens[0].toUpperCase();

      // Track Bambu OEM firmware-conditional `M622 J1 ... M623` start block before Layer 0
      if (targetBrand === 'bambu' && !seenLayerChange) {
        if (cmd === 'M622' && tokens.some((t) => t.toUpperCase() === 'J1')) {
          inBambuM622J1Block = true;
        } else if (cmd === 'M623') {
          inBambuM622J1Block = false;
        }
      }

      // 2. Check forbidden command blacklist (Marlin + Klipper)
      const prov = limits.trustedOemMacroProvenance;
      const provenanceCryptographicallyValid =
        Boolean(prov) &&
        prov!.templateHashVerified === true &&
        prov!.authoritativeContextId.startsWith('bambu:') &&
        prov!.registryDigest.length === 64 &&
        prov!.expectedStartTemplateSha256.length === 64 &&
        prov!.expectedStartTemplateSha256 === prov!.resolvedStartTemplateSha256;
      const isTrustedBambuOemBedLevelCmd =
        provenanceCryptographicallyValid &&
        targetBrand === 'bambu' &&
        !seenLayerChange &&
        inBambuM622J1Block &&
        ((cmd === 'G29' && tokens[1]?.toUpperCase() === 'A1') || cmd === 'M500');
      const forbiddenReason = isTrustedBambuOemBedLevelCmd ? undefined : FORBIDDEN_COMMANDS.get(cmd);
      if (forbiddenReason) {
        addViolation(forbiddenReason);
        continue;
      }

      // 2b. Cross-brand hardware macro isolation (Elegoo / Anycubic / Bambu / FlashForge)
      if (targetBrand === 'anycubic') {
        if (cmd === 'M6211' || cmd === 'M729' || cmd === 'M749') {
          addViolation(
            `Cross-brand Elegoo macro (${cmd}) is forbidden on Anycubic printers — re-slice for Kobra X`,
          );
          continue;
        }
        if (cmd === 'M620' || cmd === 'M621' || cmd === 'M1002') {
          addViolation(
            `Cross-brand Bambu macro (${cmd}) is forbidden on Anycubic printers — re-slice for Kobra X`,
          );
          continue;
        }
        if (cmd === 'M106') {
          const pTok = tokens.find((t) => t.toUpperCase().startsWith('P'));
          const pIdx = pTok ? Number(pTok.slice(1)) : 0;
          if (pIdx === 2 || pIdx === 3) {
            addViolation(
              `Elegoo auxiliary/chamber fan command (M106 P${pIdx}) is not supported on Anycubic Kobra X`,
            );
            continue;
          }
        }
      } else if (targetBrand === 'elegoo') {
        if (cmd === 'G9111') {
          addViolation(
            'Cross-brand Anycubic macro (G9111) is forbidden on Elegoo printers — re-slice for Elegoo CC',
          );
          continue;
        }
        if (cmd === 'M620' || cmd === 'M621' || cmd === 'M1002') {
          addViolation(
            `Cross-brand Bambu macro (${cmd}) is forbidden on Elegoo printers — re-slice for Elegoo CC`,
          );
          continue;
        }
      } else if (targetBrand === 'bambu') {
        if (cmd === 'G9111' || cmd === 'M6211' || cmd === 'M729' || cmd === 'M749') {
          addViolation(
            `Cross-brand macro (${cmd}) is forbidden on Bambu Lab printers — re-slice for target model`,
          );
          continue;
        }
      } else if (targetBrand === 'flashforge') {
        if (
          cmd === 'M6211' ||
          cmd === 'M729' ||
          cmd === 'M749' ||
          cmd === 'G9111' ||
          cmd === 'M620' ||
          cmd === 'M621' ||
          cmd === 'M1002'
        ) {
          addViolation(
            `Cross-brand macro (${cmd}) is forbidden on FlashForge printers — re-slice for Creator 5`,
          );
          continue;
        }
      }

      // 2c. Anycubic G9111 startup macro thermal ceiling check (bedTemp=..., extruderTemp=...)
      if (cmd === 'G9111') {
        for (let t = 1; t < tokens.length; t++) {
          const tok = tokens[t];
          const eqIdx = tok.indexOf('=');
          if (eqIdx <= 0) continue;
          const k = tok.slice(0, eqIdx).trim().toLowerCase();
          const vStr = tok.slice(eqIdx + 1).trim();
          const val = Number(vStr);
          if (k === 'extrudertemp' || k === 'nozzletemp') {
            checkNozzleTempValue(val, tok, 'G9111');
          } else if (k === 'bedtemp') {
            checkBedTempValue(val, tok, 'G9111');
          }
        }
        continue;
      }

      // 2d. Klipper SET_HEATER_TEMPERATURE thermal ceiling check
      if (cmd === 'SET_HEATER_TEMPERATURE') {
        let heater = '';
        let targetRaw = '';
        let targetVal = Number.NaN;
        for (let t = 1; t < tokens.length; t++) {
          const up = tokens[t].toUpperCase();
          if (up.startsWith('HEATER=')) heater = up.slice('HEATER='.length);
          else if (up.startsWith('TARGET=')) {
            targetRaw = tokens[t];
            targetVal = Number(up.slice('TARGET='.length));
          }
        }
        if (targetRaw) {
          if (heater.includes('BED')) {
            checkBedTempValue(targetVal, targetRaw, 'SET_HEATER_TEMPERATURE');
          } else if (heater.includes('CHAMBER')) {
            checkChamberTempValue(targetVal, targetRaw, 'SET_HEATER_TEMPERATURE');
          } else {
            checkNozzleTempValue(targetVal, targetRaw, 'SET_HEATER_TEMPERATURE');
          }
        }
        continue;
      }

      // 2e. Klipper SET_VELOCITY_LIMIT ACCEL ceiling check
      if (cmd === 'SET_VELOCITY_LIMIT') {
        for (let t = 1; t < tokens.length; t++) {
          const upper = tokens[t].toUpperCase();
          if (upper.startsWith('ACCEL=')) {
            const accel = Number(upper.slice('ACCEL='.length));
            if (!Number.isFinite(accel) || accel < 0) {
              addViolation(`Malformed Klipper acceleration (${tokens[t]}) is forbidden`);
            } else if (accel > maxAccelLimit) {
              addViolation(
                `Klipper acceleration ${accel} mm/s² (SET_VELOCITY_LIMIT) exceeds hardware limit (${maxAccelLimit} mm/s²)`,
              );
            }
          }
        }
        continue;
      }

      if (cmd === 'G90') {
        absPos = true;
        continue;
      }
      if (cmd === 'G91') {
        absPos = false;
        continue;
      }

      // 3. Thermal ceiling checks (supports both S<temp> and R<temp>)
      if (cmd === 'M104' || cmd === 'M109') {
        const tempTok = tokens.find((t) => {
          const u = t.toUpperCase();
          return u.startsWith('S') || u.startsWith('R');
        });
        if (tempTok) {
          const temp = Number(tempTok.slice(1));
          checkNozzleTempValue(temp, tempTok, cmd);
        }
        continue;
      }

      if (cmd === 'M140' || cmd === 'M190') {
        const tempTok = tokens.find((t) => {
          const u = t.toUpperCase();
          return u.startsWith('S') || u.startsWith('R');
        });
        if (tempTok) {
          const temp = Number(tempTok.slice(1));
          checkBedTempValue(temp, tempTok, cmd);
        }
        continue;
      }

      if (cmd === 'M141' || cmd === 'M191') {
        const tempTok = tokens.find((t) => {
          const u = t.toUpperCase();
          return u.startsWith('S') || u.startsWith('R');
        });
        if (tempTok) {
          const temp = Number(tempTok.slice(1));
          checkChamberTempValue(temp, tempTok, cmd);
        }
        continue;
      }

      // 3b. Motion / Speed / Flow safety ceiling checks
      if (cmd === 'M201' || cmd === 'M204') {
        for (let t = 1; t < tokens.length; t++) {
          const axis = tokens[t][0]?.toUpperCase();
          if (axis === 'X' || axis === 'Y' || axis === 'P' || axis === 'T' || axis === 'S') {
            const accel = Number(tokens[t].slice(1));
            if (!Number.isFinite(accel) || accel < 0) {
              addViolation(`Malformed acceleration parameter (${cmd} ${tokens[t]}) is forbidden`);
            } else if (accel > maxAccelLimit) {
              addViolation(
                `Acceleration ${accel} mm/s² (${cmd}) exceeds hardware limit (${maxAccelLimit} mm/s²)`,
              );
            }
          }
        }
        continue;
      }

      if (cmd === 'M220') {
        const sTok = tokens.find((t) => t.toUpperCase().startsWith('S'));
        if (sTok) {
          const pct = Number(sTok.slice(1));
          if (!Number.isFinite(pct) || pct <= 0) {
            addViolation(`Malformed speed override (${cmd} ${sTok}) is forbidden`);
          } else if (pct > maxFeedratePct) {
            addViolation(`Speed override M220 S${pct}% exceeds hardware limit (${maxFeedratePct}%)`);
          }
        }
        continue;
      }

      if (cmd === 'M221') {
        const sTok = tokens.find((t) => t.toUpperCase().startsWith('S'));
        if (sTok) {
          const pct = Number(sTok.slice(1));
          if (!Number.isFinite(pct) || pct <= 0) {
            addViolation(`Malformed flow override (${cmd} ${sTok}) is forbidden`);
          } else if (pct > maxFlowPct) {
            addViolation(`Flow override M221 S${pct}% exceeds hardware limit (${maxFlowPct}%)`);
          }
        }
        continue;
      }

      // 4. Build volume bounds check on G0/G1 linear moves AND G2/G3 arc moves (including swept arc extrema!)
      if (cmd === 'G0' || cmd === 'G1' || cmd === 'G2' || cmd === 'G3') {
        const prevX = curX;
        const prevY = curY;
        let nx = curX;
        let ny = curY;
        let nz = curZ;
        let arcI = 0;
        let arcJ = 0;
        let hasArcIJ = false;
        let moved = false;
        for (let t = 1; t < tokens.length; t++) {
          const axis = tokens[t][0]?.toUpperCase();
          if (
            axis !== 'X' &&
            axis !== 'Y' &&
            axis !== 'Z' &&
            axis !== 'I' &&
            axis !== 'J' &&
            axis !== 'E' &&
            axis !== 'F'
          ) {
            continue;
          }
          const rawVal = tokens[t].slice(1);
          const val = Number(rawVal);
          if (!Number.isFinite(val)) {
            addViolation(`Malformed motion coordinate (${cmd} ${tokens[t]}) is forbidden`);
            continue;
          }
          if (axis === 'X') {
            nx = absPos ? val : curX + val;
            moved = true;
          } else if (axis === 'Y') {
            ny = absPos ? val : curY + val;
            moved = true;
          } else if (axis === 'Z') {
            nz = absPos ? val : curZ + val;
            moved = true;
          } else if (axis === 'I') {
            arcI = val;
            hasArcIJ = true;
          } else if (axis === 'J') {
            arcJ = val;
            hasArcIJ = true;
          }
        }
        if ((cmd === 'G2' || cmd === 'G3') && hasArcIJ) {
          const cx = prevX + arcI;
          const cy = prevY + arcJ;
          const radius = Math.hypot(arcI, arcJ);
          if (radius > 1e-4) {
            const isFullCircle = Math.hypot(nx - prevX, ny - prevY) < 1e-3;
            const startAng = Math.atan2(prevY - cy, prevX - cx);
            const endAng = Math.atan2(ny - cy, nx - cx);
            const TWO_PI = Math.PI * 2;
            const norm = (a: number) => ((a % TWO_PI) + TWO_PI) % TWO_PI;
            const sNorm = norm(startAng);
            const eNorm = norm(endAng);
            const angleOnArc = (cand: number): boolean => {
              if (isFullCircle) return true;
              const c = norm(cand);
              if (cmd === 'G3') {
                // CCW sweep from sNorm to eNorm
                return sNorm <= eNorm ? c >= sNorm && c <= eNorm : c >= sNorm || c <= eNorm;
              }
              // G2 CW sweep from sNorm down to eNorm
              return eNorm <= sNorm ? c >= eNorm && c <= sNorm : c >= eNorm || c <= sNorm;
            };
            const extremaPoints: Array<[number, number]> = [];
            if (angleOnArc(0)) extremaPoints.push([cx + radius, cy]);
            if (angleOnArc(Math.PI / 2)) extremaPoints.push([cx, cy + radius]);
            if (angleOnArc(Math.PI)) extremaPoints.push([cx - radius, cy]);
            if (angleOnArc((3 * Math.PI) / 2)) extremaPoints.push([cx, cy - radius]);
            for (const [ex, ey] of extremaPoints) {
              if (ex < minX) minX = ex;
              if (ex > maxX) maxX = ex;
              if (ey < minY) minY = ey;
              if (ey > maxY) maxY = ey;
              if (ex < travel.minX || ex > travel.maxX || ey < travel.minY || ey > travel.maxY) {
                addViolation(
                  `Arc sweep (${cmd} extremum ${ex.toFixed(1)}, ${ey.toFixed(1)}) exceeds build volume (${limits.buildVolume.x}×${limits.buildVolume.y}×${limits.buildVolume.z}mm; travel X[${travel.minX}..${travel.maxX}] Y[${travel.minY}..${travel.maxY}])`,
                );
              }
            }
          }
        }
        if (moved) {
          curX = nx;
          curY = ny;
          curZ = nz;
          if (nx < minX) minX = nx;
          if (nx > maxX) maxX = nx;
          if (ny < minY) minY = ny;
          if (ny > maxY) maxY = ny;
          if (nz > maxZ) maxZ = nz;

          if (
            nx < travel.minX ||
            nx > travel.maxX ||
            ny < travel.minY ||
            ny > travel.maxY ||
            nz < travel.minZ ||
            nz > travel.maxZ
          ) {
            addViolation(
              `Toolhead move (${nx.toFixed(1)}, ${ny.toFixed(1)}, ${nz.toFixed(1)}) exceeds build volume (${limits.buildVolume.x}×${limits.buildVolume.y}×${limits.buildVolume.z}mm; travel X[${travel.minX}..${travel.maxX}] Y[${travel.minY}..${travel.maxY}] Z[${travel.minZ}..${travel.maxZ}])`,
            );
          }
        }
      }
    }

    // 4b. Target printer stamp verification (blocks cross-printer G-code uploads)
    if (stampedBrand && targetBrand && stampedBrand !== targetBrand) {
      addViolation(
        `Wrong target printer: G-code was sliced for "${stampedBrand}${stampedModel ? `/${stampedModel}` : ''}" and cannot be printed on "${targetBrand}${targetModel ? `/${targetModel}` : ''}"`,
      );
    } else if (stampedModel && targetModel && stampedModel !== targetModel) {
      addViolation(
        `Wrong target model: G-code was sliced for "${stampedBrand ?? targetBrand}/${stampedModel}" and cannot be printed on "${targetBrand}/${targetModel}"`,
      );
    }

    // 5. Rental remaining duration check
    if (
      limits.remainingRentalSec !== null &&
      estimatedSec !== null &&
      estimatedSec > limits.remainingRentalSec
    ) {
      const estMin = Math.ceil(estimatedSec / 60);
      const remMin = Math.floor(limits.remainingRentalSec / 60);
      addViolation(`Estimated print duration (${estMin}m) exceeds remaining rental window (${remMin}m)`);
    }

    const firmwareCompatibility = auditGcodeFirmwareCompatibility(
      gcodeText,
      limits.printerBrand,
      limits.printerModel,
    );

    return {
      safe: violations.length === 0,
      violations,
      metadata: {
        estimatedSec,
        filamentGrams,
        ...(stampedBrand || stampedModel
          ? { targetStamp: { brand: stampedBrand, model: stampedModel } }
          : {}),
      },
      stats: {
        maxNozzleTemp,
        maxBedTemp,
        maxChamberTemp,
        boundsMm: {
          minX: Number.isFinite(minX) ? Math.round(minX * 10) / 10 : 0,
          maxX: Number.isFinite(maxX) ? Math.round(maxX * 10) / 10 : 0,
          minY: Number.isFinite(minY) ? Math.round(minY * 10) / 10 : 0,
          maxY: Number.isFinite(maxY) ? Math.round(maxY * 10) / 10 : 0,
          maxZ: Math.round(maxZ * 10) / 10,
        },
        lineCount: lines.length,
      },
      firmwareCompatibility,
    };
  }
}
