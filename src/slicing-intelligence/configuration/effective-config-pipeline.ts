import { parseGcodeConfigMetadata } from '../../print-config/gcode-analyzer.util';
import {
  auditGcodeFirmwareCompatibility,
  type FirmwareCompatibilityAudit,
} from '../safety/firmware-capability-registry';

/**
 * Explicit Slicing Configuration Pipeline Verification (Master Plan V2 — Phase 1.1).
 *
 * Traces configuration through all 5 stages:
 *   Requested Configuration
 *   -> Resolved Configuration
 *   -> Worker Profile
 *   -> Orca Effective Configuration (parsed from G-code ;CONFIG_BLOCK)
 *   -> Final G-code Executed Commands (G9111 / M104 / M109 / M140 / M190 / M900 / SET_PRESSURE_ADVANCE)
 */

export interface EffectiveConfigDiscrepancy {
  parameter: string;
  severity: 'error' | 'warning';
  requestedValue: unknown;
  effectiveOrcaValue: unknown;
  executedGcodeValue: unknown;
  message: string;
}

export interface ExecutedGcodeCommandsSummary {
  nozzleTempsC: number[];
  bedTempsC: number[];
  chamberTempsC: number[];
  pressureAdvanceK: number[];
  retractionLengthsMm: number[];
  maxAccelMmS2: number | null;
  hasG9111: boolean;
  hasExcludeObject: boolean;
  hasM486: boolean;
  hasArcMoves: boolean;
}

export interface ThreeStagePatchProvenanceDiff {
  patchId: string;
  parameter: string;
  target: 'process' | 'filament' | 'printer' | 'scene';
  previousValue: unknown;
  requestedValue: unknown;
  resolvedValue: unknown;
  effectiveValue: unknown;
  executedGcodeValue: unknown;
  status: 'accepted' | 'clamped' | 'rejected';
  effectiveMatched: boolean | null;
  stageDivergence:
    | 'none'
    | 'clamped_at_resolve'
    | 'rejected_at_resolve'
    | 'diverged_in_orca_effective'
    | 'not_observable_in_gcode';
  source: string;
  evidenceIds: string[];
  reason: string;
}

export interface ConfigurationPipelineVerification {
  verified: boolean;
  requestedSummary: Record<string, unknown>;
  resolvedSummary: Record<string, unknown>;
  orcaEffectiveSummary: Record<string, unknown>;
  executedCommands: ExecutedGcodeCommandsSummary;
  firmwareCompatibility: FirmwareCompatibilityAudit;
  discrepancies: EffectiveConfigDiscrepancy[];
}

function firstScalarNum(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  const raw = Array.isArray(val) ? val[0] : val;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/%/g, '').trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Scans the actual executable G-code commands (not comments/UI) to determine
 * what temperatures, pressure advance, accelerations, and object-cancel commands
 * the printer will genuinely execute.
 */
export function extractExecutedGcodeCommands(gcodeText: string): ExecutedGcodeCommandsSummary {
  const nozzleTemps = new Set<number>();
  const bedTemps = new Set<number>();
  const chamberTemps = new Set<number>();
  const paValues = new Set<number>();
  const retractLengths = new Set<number>();
  let relativeExtrusion = true;
  let lastE = 0;
  let maxAccel: number | null = null;
  let hasG9111 = false;
  let hasExcludeObject = false;
  let hasM486 = false;
  let hasArcMoves = false;

  const lines = gcodeText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || raw.startsWith(';')) continue;
    const code = raw.split(';')[0].trim();
    if (!code) continue;
    const tokens = code.split(/\s+/);
    const cmd = tokens[0].toUpperCase();

    if (cmd === 'G9111') {
      hasG9111 = true;
      for (let t = 1; t < tokens.length; t++) {
        const mExt = /^extruderTemp=([-+]?\d+(?:\.\d+)?)$/i.exec(tokens[t]);
        if (mExt) {
          const v = Number(mExt[1]);
          if (Number.isFinite(v) && v > 0) nozzleTemps.add(v);
        }
        const mBed = /^bedTemp=([-+]?\d+(?:\.\d+)?)$/i.exec(tokens[t]);
        if (mBed) {
          const v = Number(mBed[1]);
          if (Number.isFinite(v) && v > 0) bedTemps.add(v);
        }
      }
      continue;
    }

    if (cmd === 'M104' || cmd === 'M109') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('S') || up.startsWith('R')) {
          const v = Number(up.slice(1));
          if (Number.isFinite(v) && v > 0) nozzleTemps.add(v);
        }
      }
      continue;
    }

    if (cmd === 'M140' || cmd === 'M190') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('S') || up.startsWith('R')) {
          const v = Number(up.slice(1));
          if (Number.isFinite(v) && v > 0) bedTemps.add(v);
        }
      }
      continue;
    }

    if (cmd === 'M141' || cmd === 'M191') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('S') || up.startsWith('R')) {
          const v = Number(up.slice(1));
          if (Number.isFinite(v) && v > 0) chamberTemps.add(v);
        }
      }
      continue;
    }

    if (cmd === 'SET_HEATER_TEMPERATURE') {
      let heater = '';
      let target = Number.NaN;
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('HEATER=')) heater = up.slice('HEATER='.length);
        else if (up.startsWith('TARGET=')) target = Number(up.slice('TARGET='.length));
      }
      if (Number.isFinite(target) && target > 0) {
        if (heater.includes('BED')) bedTemps.add(target);
        else if (heater.includes('CHAMBER')) chamberTemps.add(target);
        else nozzleTemps.add(target);
      }
      continue;
    }

    if (cmd === 'M900') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('K')) {
          const k = Number(up.slice(1));
          if (Number.isFinite(k)) paValues.add(k);
        }
      }
      continue;
    }

    if (cmd === 'SET_PRESSURE_ADVANCE') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('ADVANCE=')) {
          const k = Number(up.slice('ADVANCE='.length));
          if (Number.isFinite(k)) paValues.add(k);
        }
      }
      continue;
    }

    if (cmd === 'M204') {
      for (let t = 1; t < tokens.length; t++) {
        const p = tokens[t][0]?.toUpperCase();
        if (p === 'S' || p === 'P' || p === 'T') {
          const a = Number(tokens[t].slice(1));
          if (Number.isFinite(a) && (maxAccel === null || a > maxAccel)) maxAccel = a;
        }
      }
      continue;
    }

    if (cmd === 'SET_VELOCITY_LIMIT') {
      for (let t = 1; t < tokens.length; t++) {
        const up = tokens[t].toUpperCase();
        if (up.startsWith('ACCEL=')) {
          const a = Number(up.slice('ACCEL='.length));
          if (Number.isFinite(a) && (maxAccel === null || a > maxAccel)) maxAccel = a;
        }
      }
      continue;
    }

    if (cmd === 'M82') {
      relativeExtrusion = false;
      continue;
    }
    if (cmd === 'M83') {
      relativeExtrusion = true;
      continue;
    }
    if (cmd === 'G92') {
      for (let t = 1; t < tokens.length; t++) {
        if (tokens[t][0]?.toUpperCase() === 'E') {
          const v = Number(tokens[t].slice(1));
          if (Number.isFinite(v)) lastE = v;
        }
      }
      continue;
    }
    if (cmd === 'G1' || cmd === 'G0') {
      let hasXY = false;
      let eVal: number | null = null;
      for (let t = 1; t < tokens.length; t++) {
        const ch = tokens[t][0]?.toUpperCase();
        if (ch === 'X' || ch === 'Y') hasXY = true;
        else if (ch === 'E') {
          const v = Number(tokens[t].slice(1));
          if (Number.isFinite(v)) eVal = v;
        }
      }
      if (eVal !== null) {
        const dE = relativeExtrusion ? eVal : eVal - lastE;
        lastE = relativeExtrusion ? lastE + eVal : eVal;
        // Pure negative-E retract move (ignoring large filament-unload/end-gcode > 8mm)
        if (!hasXY && dE < -0.05 && Math.abs(dE) <= 8) {
          retractLengths.add(Math.round(Math.abs(dE) * 100) / 100);
        }
      }
      continue;
    }

    if (cmd === 'EXCLUDE_OBJECT_DEFINE' || cmd === 'EXCLUDE_OBJECT_START') {
      hasExcludeObject = true;
    } else if (cmd === 'M486') {
      hasM486 = true;
    } else if (cmd === 'G2' || cmd === 'G3') {
      hasArcMoves = true;
    }
  }

  return {
    nozzleTempsC: [...nozzleTemps].sort((a, b) => a - b),
    bedTempsC: [...bedTemps].sort((a, b) => a - b),
    chamberTempsC: [...chamberTemps].sort((a, b) => a - b),
    pressureAdvanceK: [...paValues].sort((a, b) => a - b),
    retractionLengthsMm: [...retractLengths].sort((a, b) => a - b),
    maxAccelMmS2: maxAccel,
    hasG9111,
    hasExcludeObject,
    hasM486,
    hasArcMoves,
  };
}

/**
 * Verifies that requested & resolved slicing settings genuinely materialized in both
 * OrcaSlicer's effective `;CONFIG_BLOCK` AND the actual executable G-code commands.
 */
export function verifyEffectiveGcodeConfiguration(opts: {
  requested: {
    nozzleTemp?: number;
    firstLayerNozzleTemp?: number;
    bedTemp?: number;
    layerHeightMm?: number;
    wallLoops?: number;
    outerWallSpeedMmS?: number;
    flowRatio?: number;
    pressureAdvance?: number;
    enablePressureAdvance?: boolean | null;
    retractionLengthMm?: number;
    nozzleDiameterMm?: number;
    maxVolumetricSpeedMm3S?: number;
    materialFamily?: string;
    expectedPrinterModel?: string;
  };
  resolved: Record<string, unknown>;
  gcodeText: string;
  printerBrand?: string | null;
  printerModel?: string | null;
}): ConfigurationPipelineVerification {
  const meta = parseGcodeConfigMetadata(opts.gcodeText);
  const executed = extractExecutedGcodeCommands(opts.gcodeText);
  const firmwareCompatibility = auditGcodeFirmwareCompatibility(
    opts.gcodeText,
    opts.printerBrand,
    opts.printerModel,
  );
  const discrepancies: EffectiveConfigDiscrepancy[] = [];

  // Extract full CONFIG_BLOCK values for complete 11-field verification
  const cfgStr = (key: string): string | null => {
    const m = opts.gcodeText.match(new RegExp(`;\\s*${key}\\s*=\\s*([^\\r\\n]+)`, 'i'));
    return m ? m[1].trim() : null;
  };
  const cfgFirstNum = (key: string): number | null => {
    const s = cfgStr(key);
    return s ? firstScalarNum(s.split(',')[0]) : null;
  };

  const enablePaRaw = cfgStr('enable_pressure_advance');
  const enablePaFirst = enablePaRaw ? enablePaRaw.split(',')[0].trim() : null;
  const orcaEff: Record<string, unknown> = {
    printer_model: cfgStr('printer_model'),
    nozzle_diameter: cfgFirstNum('nozzle_diameter'),
    filament_type: cfgStr('filament_type')?.split(';')[0]?.split(',')[0]?.trim() ?? null,
    nozzle_temperature: meta.extractedConfig.nozzle_temperature ?? meta.nozzleTempC,
    nozzle_temperature_initial_layer: meta.extractedConfig.nozzle_temperature_initial_layer ?? null,
    bed_temperature: meta.bedTempC,
    layer_height: meta.layerHeightMm,
    wall_loops: meta.extractedConfig.wall_loops ?? null,
    outer_wall_speed: meta.outerWallSpeedMmS,
    filament_flow_ratio: meta.extractedConfig.filament_flow_ratio ?? null,
    filament_max_volumetric_speed: cfgFirstNum('filament_max_volumetric_speed'),
    gcode_flavor: meta.extractedConfig.gcode_flavor ?? cfgStr('gcode_flavor'),
    z_hop: meta.extractedConfig.z_hop ?? cfgFirstNum('z_hop'),
    pressure_advance: cfgFirstNum('pressure_advance'),
    enable_pressure_advance: enablePaFirst,
    filament_retraction_length: cfgFirstNum('filament_retraction_length'),
    retraction_length: meta.extractedConfig.retraction_length ?? cfgFirstNum('retraction_length'),
    machine_max_acceleration_x: cfgFirstNum('machine_max_acceleration_x'),
    machine_max_acceleration_y: cfgFirstNum('machine_max_acceleration_y'),
    machine_max_acceleration_travel: cfgFirstNum('machine_max_acceleration_travel'),
    machine_max_speed_x: cfgFirstNum('machine_max_speed_x'),
  };

  // 1. Verify Nozzle Temperature actually executed in G-code
  const targetNozzle = opts.requested.nozzleTemp ?? firstScalarNum(opts.resolved.nozzle_temperature);
  if (targetNozzle !== null && targetNozzle > 0) {
    const effNoz = firstScalarNum(orcaEff.nozzle_temperature);
    const matchesExecuted = executed.nozzleTempsC.some((t) => Math.abs(t - targetNozzle) <= 1);
    const matchesFirstLayerOnly =
      opts.requested.firstLayerNozzleTemp != null &&
      executed.nozzleTempsC.some((t) => Math.abs(t - opts.requested.firstLayerNozzleTemp!) <= 1);

    if (effNoz !== null && Math.abs(effNoz - targetNozzle) > 1) {
      discrepancies.push({
        parameter: 'nozzle_temperature',
        severity: 'error',
        requestedValue: targetNozzle,
        effectiveOrcaValue: effNoz,
        executedGcodeValue: executed.nozzleTempsC,
        message: `Requested nozzle_temperature ${targetNozzle}°C diverged from Orca effective ${effNoz}°C (executed: ${executed.nozzleTempsC.join(', ') || 'none'})`,
      });
    } else if (executed.nozzleTempsC.length > 0 && !matchesExecuted && !matchesFirstLayerOnly) {
      discrepancies.push({
        parameter: 'nozzle_temperature',
        severity: 'error',
        requestedValue: targetNozzle,
        effectiveOrcaValue: effNoz,
        executedGcodeValue: executed.nozzleTempsC,
        message: `Requested nozzle_temperature ${targetNozzle}°C was not emitted in executed G-code commands (${executed.nozzleTempsC.join(', ')}°C)`,
      });
    }
  }

  // 2. Verify Bed Temperature actually executed in G-code
  const targetBed = opts.requested.bedTemp ?? firstScalarNum(opts.resolved.bed_temperature);
  if (targetBed !== null && targetBed > 0) {
    const effBed = firstScalarNum(orcaEff.bed_temperature);
    if (effBed !== null && Math.abs(effBed - targetBed) > 1) {
      discrepancies.push({
        parameter: 'bed_temperature',
        severity: 'error',
        requestedValue: targetBed,
        effectiveOrcaValue: effBed,
        executedGcodeValue: executed.bedTempsC,
        message: `Requested bed_temperature ${targetBed}°C diverged from Orca effective ${effBed}°C`,
      });
    } else if (
      executed.bedTempsC.length > 0 &&
      !executed.bedTempsC.some((t) => Math.abs(t - targetBed) <= 2)
    ) {
      discrepancies.push({
        parameter: 'bed_temperature',
        severity: 'warning',
        requestedValue: targetBed,
        effectiveOrcaValue: effBed,
        executedGcodeValue: executed.bedTempsC,
        message: `Requested bed_temperature ${targetBed}°C did not match executed bed commands (${executed.bedTempsC.join(', ')}°C)`,
      });
    }
  }

  // 3. Verify Layer Height
  const targetLh = opts.requested.layerHeightMm ?? firstScalarNum(opts.resolved.layer_height);
  const effLh = firstScalarNum(orcaEff.layer_height);
  if (targetLh !== null && effLh !== null && Math.abs(effLh - targetLh) > 0.005) {
    discrepancies.push({
      parameter: 'layer_height',
      severity: 'error',
      requestedValue: targetLh,
      effectiveOrcaValue: effLh,
      executedGcodeValue: null,
      message: `Requested layer_height ${targetLh}mm diverged from Orca effective ${effLh}mm`,
    });
  }

  // 4. Verify Wall Loops
  const targetWalls = opts.requested.wallLoops ?? firstScalarNum(opts.resolved.wall_loops);
  const effWalls = firstScalarNum(orcaEff.wall_loops);
  if (targetWalls !== null && effWalls !== null && Math.round(effWalls) !== Math.round(targetWalls)) {
    discrepancies.push({
      parameter: 'wall_loops',
      severity: 'warning',
      requestedValue: targetWalls,
      effectiveOrcaValue: effWalls,
      executedGcodeValue: null,
      message: `Requested wall_loops ${targetWalls} diverged from Orca effective ${effWalls}`,
    });
  }

  // 5. Verify Flow Ratio
  const targetFlow = opts.requested.flowRatio ?? firstScalarNum(opts.resolved.filament_flow_ratio);
  const effFlow = firstScalarNum(orcaEff.filament_flow_ratio);
  if (targetFlow !== null && effFlow !== null && Math.abs(effFlow - targetFlow) > 0.005) {
    discrepancies.push({
      parameter: 'filament_flow_ratio',
      severity: 'error',
      requestedValue: targetFlow,
      effectiveOrcaValue: effFlow,
      executedGcodeValue: null,
      message: `Requested filament_flow_ratio ${targetFlow} diverged from Orca effective ${effFlow}`,
    });
  }

  // 6. Verify Pressure Advance according to scoped enable_pressure_advance policy (Priority 2 #1!)
  const resolvedEnablePaRaw = opts.requested.enablePressureAdvance ?? opts.resolved.enable_pressure_advance;
  const paExplicitlyEnabled =
    resolvedEnablePaRaw === true ||
    resolvedEnablePaRaw === 1 ||
    resolvedEnablePaRaw === '1' ||
    String(resolvedEnablePaRaw ?? '').toLowerCase() === 'true';
  const paExplicitlyDisabled =
    resolvedEnablePaRaw === false ||
    resolvedEnablePaRaw === 0 ||
    resolvedEnablePaRaw === '0' ||
    String(resolvedEnablePaRaw ?? '').toLowerCase() === 'false';
  const effEnablePaOn =
    orcaEff.enable_pressure_advance === '1' ||
    String(orcaEff.enable_pressure_advance ?? '').toLowerCase() === 'true';

  const targetPa = opts.requested.pressureAdvance ?? firstScalarNum(opts.resolved.pressure_advance);
  if (paExplicitlyDisabled && effEnablePaOn) {
    discrepancies.push({
      parameter: 'enable_pressure_advance',
      severity: 'error',
      requestedValue: false,
      effectiveOrcaValue: orcaEff.enable_pressure_advance,
      executedGcodeValue: executed.pressureAdvanceK,
      message:
        'enable_pressure_advance was OFF in OEM/resolved policy but was forced ON in Orca effective config.',
    });
  } else if (
    targetPa !== null &&
    targetPa > 0 &&
    (paExplicitlyEnabled ||
      (!paExplicitlyDisabled && (effEnablePaOn || executed.pressureAdvanceK.length > 0)))
  ) {
    if (paExplicitlyEnabled && orcaEff.enable_pressure_advance !== null && !effEnablePaOn) {
      discrepancies.push({
        parameter: 'enable_pressure_advance',
        severity: 'warning',
        requestedValue: true,
        effectiveOrcaValue: orcaEff.enable_pressure_advance,
        executedGcodeValue: executed.pressureAdvanceK,
        message: 'enable_pressure_advance was ON in resolved policy but disabled in Orca effective config.',
      });
    }
    const effPa = firstScalarNum(orcaEff.pressure_advance);
    const executedMatchesPa = executed.pressureAdvanceK.some((k) => Math.abs(k - targetPa) <= 0.005);
    if (effPa !== null && Math.abs(effPa - targetPa) > 0.005) {
      discrepancies.push({
        parameter: 'pressure_advance',
        severity: 'warning',
        requestedValue: targetPa,
        effectiveOrcaValue: effPa,
        executedGcodeValue: executed.pressureAdvanceK,
        message: `Requested pressure_advance ${targetPa} diverged from Orca effective ${effPa}`,
      });
    } else if (executed.pressureAdvanceK.length > 0 && !executedMatchesPa) {
      discrepancies.push({
        parameter: 'pressure_advance',
        severity: 'warning',
        requestedValue: targetPa,
        effectiveOrcaValue: effPa,
        executedGcodeValue: executed.pressureAdvanceK,
        message: `Requested pressure_advance ${targetPa} did not match executed PA commands (${executed.pressureAdvanceK.join(', ')})`,
      });
    }
  }

  // 7. Verify Effective Retraction Length scoped per (printer, nozzle, filament) (Priority 2 #2!)
  const targetRetract =
    opts.requested.retractionLengthMm ??
    firstScalarNum(opts.resolved.filament_retraction_length) ??
    firstScalarNum(opts.resolved.retraction_length);
  if (targetRetract !== null && targetRetract > 0) {
    const effRetract =
      firstScalarNum(orcaEff.filament_retraction_length) ?? firstScalarNum(orcaEff.retraction_length);
    if (effRetract !== null && Math.abs(effRetract - targetRetract) > 0.15) {
      discrepancies.push({
        parameter: 'effective_retraction_length',
        severity: 'warning',
        requestedValue: targetRetract,
        effectiveOrcaValue: effRetract,
        executedGcodeValue: executed.retractionLengthsMm,
        message: `Requested effective retraction ${targetRetract}mm diverged from Orca effective ${effRetract}mm`,
      });
    } else if (
      executed.retractionLengthsMm.length > 0 &&
      !executed.retractionLengthsMm.some((r) => Math.abs(r - targetRetract) <= 0.25)
    ) {
      discrepancies.push({
        parameter: 'effective_retraction_length',
        severity: 'warning',
        requestedValue: targetRetract,
        effectiveOrcaValue: effRetract,
        executedGcodeValue: executed.retractionLengthsMm,
        message: `Executed G-code retraction strokes (${executed.retractionLengthsMm.slice(0, 6).join(', ')}mm) did not include requested ${targetRetract}mm`,
      });
    }
  }

  // 8. Verify Nozzle Diameter & Max Volumetric Speed (Priority 4 multi-context integrity)
  if (opts.requested.nozzleDiameterMm != null && orcaEff.nozzle_diameter != null) {
    const effNozDia = firstScalarNum(orcaEff.nozzle_diameter);
    if (effNozDia !== null && Math.abs(effNozDia - opts.requested.nozzleDiameterMm) > 0.02) {
      discrepancies.push({
        parameter: 'nozzle_diameter',
        severity: 'error',
        requestedValue: opts.requested.nozzleDiameterMm,
        effectiveOrcaValue: effNozDia,
        executedGcodeValue: null,
        message: `Requested nozzle_diameter ${opts.requested.nozzleDiameterMm}mm diverged from Orca effective ${effNozDia}mm`,
      });
    }
  }
  if (opts.requested.maxVolumetricSpeedMm3S != null && orcaEff.filament_max_volumetric_speed != null) {
    const effVol = firstScalarNum(orcaEff.filament_max_volumetric_speed);
    if (effVol !== null && Math.abs(effVol - opts.requested.maxVolumetricSpeedMm3S) > 0.5) {
      discrepancies.push({
        parameter: 'filament_max_volumetric_speed',
        severity: 'warning',
        requestedValue: opts.requested.maxVolumetricSpeedMm3S,
        effectiveOrcaValue: effVol,
        executedGcodeValue: null,
        message: `Requested filament_max_volumetric_speed ${opts.requested.maxVolumetricSpeedMm3S} diverged from Orca effective ${effVol}`,
      });
    }
  }

  return {
    verified: discrepancies.filter((d) => d.severity === 'error').length === 0,
    requestedSummary: { ...opts.requested },
    resolvedSummary: { ...opts.resolved },
    orcaEffectiveSummary: orcaEff,
    executedCommands: executed,
    firmwareCompatibility,
    discrepancies,
  };
}

function valuesRoughlyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const na = firstScalarNum(a);
  const nb = firstScalarNum(b);
  if (na !== null && nb !== null) return Math.abs(na - nb) <= 0.05;
  const sa = String(a).trim().toLowerCase();
  const sb = String(b).trim().toLowerCase();
  if ((sa === '1' || sa === 'true') && (sb === '1' || sb === 'true')) return true;
  if ((sa === '0' || sa === 'false') && (sb === '0' || sb === 'false')) return true;
  return sa === sb;
}

/**
 * Priority 2 Item #6: Builds 3-stage `requested -> resolved -> effective` provenance diffs
 * for every proposed patch, cross-referencing Orca `;CONFIG_BLOCK` AND executed G-code commands.
 */
export function buildThreeStagePatchProvenanceDiffs(opts: {
  patches: Array<{
    patchId: string;
    parameter: string;
    target: 'process' | 'filament' | 'printer' | 'scene';
    previousValue: unknown;
    requestedValue: unknown;
    resolvedValue: unknown;
    status: 'accepted' | 'clamped' | 'rejected';
    source: string;
    evidenceIds: string[];
    reason: string;
  }>;
  effectiveConfig: Record<string, unknown> | null;
  executedCommands?: ExecutedGcodeCommandsSummary | null;
}): ThreeStagePatchProvenanceDiff[] {
  const eff = opts.effectiveConfig ?? {};
  const exec = opts.executedCommands ?? null;
  return opts.patches.map((p) => {
    const effVal = eff[p.parameter] !== undefined ? eff[p.parameter] : null;
    let execVal: unknown = null;
    if (exec) {
      if (p.parameter === 'nozzle_temperature' || p.parameter === 'nozzle_temperature_initial_layer') {
        execVal = exec.nozzleTempsC;
      } else if (p.parameter.includes('plate_temp') || p.parameter === 'bed_temperature') {
        execVal = exec.bedTempsC;
      } else if (p.parameter === 'pressure_advance') {
        execVal = exec.pressureAdvanceK;
      } else if (p.parameter === 'retraction_length' || p.parameter === 'filament_retraction_length') {
        execVal = exec.retractionLengthsMm;
      }
    }
    const effectiveMatched =
      effVal !== null && p.resolvedValue !== null && p.resolvedValue !== undefined
        ? valuesRoughlyEqual(p.resolvedValue, effVal)
        : null;

    let stageDivergence: ThreeStagePatchProvenanceDiff['stageDivergence'] = 'none';
    if (p.status === 'rejected') stageDivergence = 'rejected_at_resolve';
    else if (p.status === 'clamped') stageDivergence = 'clamped_at_resolve';
    else if (effectiveMatched === false) stageDivergence = 'diverged_in_orca_effective';
    else if (effectiveMatched === null) stageDivergence = 'not_observable_in_gcode';

    return {
      patchId: p.patchId,
      parameter: p.parameter,
      target: p.target,
      previousValue: p.previousValue,
      requestedValue: p.requestedValue,
      resolvedValue: p.resolvedValue,
      effectiveValue: effVal,
      executedGcodeValue: execVal,
      status: p.status,
      effectiveMatched,
      stageDivergence,
      source: p.source,
      evidenceIds: [...p.evidenceIds],
      reason: p.reason,
    };
  });
}
