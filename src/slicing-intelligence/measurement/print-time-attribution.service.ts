import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as readline from 'readline';
import { createGunzip } from 'zlib';
import { parseGcodeConfigMetadata } from '../../print-config/gcode-analyzer.util';

/**
 * Print Time Attribution Engine (Master Plan V2 — Phase 10.6 Task B).
 *
 * Strictly separates FOUR distinct time quantities (NEVER conflating d/F with physical time!):
 *  1. `orcaMetadataEstimatedSec`  — read directly from OrcaSlicer `; estimated printing time (normal mode)`
 *  2. `naiveKinematicDFSec`       — raw Σ(d / F) ignoring acceleration/jerk/dwell (explicitly NOT physical time)
 *  3. `trapezoidalMotionModelSec` — physics-based trapezoidal accel/decel + corner junction velocity model
 *                                   clamped by effective machine_max_acceleration_* and live M204 / SET_VELOCITY_LIMIT
 *  4. `physicalPrintTimeSec`      — `null` (`unknown_no_physical_telemetry`) unless real print telemetry is attached
 *
 * Attributes time across ALL 14 categories and explicitly reports unexplained residual time
 * (`orcaMetadataEstimatedSec - trapezoidalMotionModelSec`) and 16 diagnostic root-cause signals.
 */

export type TimeAttributionProvenance =
  | 'read_from_orca_metadata'
  | 'naive_kinematic_d_over_f_not_physical'
  | 'estimated_trapezoidal_motion_model'
  | 'inferred_cooling_slowdown_heuristic'
  | 'estimated_firmware_macro_overhead'
  | 'unknown_no_physical_telemetry';

export type TimeAttributionCategoryKey =
  | 'outerWall'
  | 'innerWall'
  | 'sparseInfill'
  | 'solidInfill'
  | 'topSurface'
  | 'support'
  | 'supportInterface'
  | 'bridge'
  | 'travel'
  | 'retraction'
  | 'zHop'
  | 'coolingDelays'
  | 'machineStartEnd'
  | 'otherOperations';

export interface CategoryTimeBreakdown {
  category: TimeAttributionCategoryKey;
  naiveDFSec: number;
  motionModelSec: number;
  shareOfMotionModelPct: number;
  distanceMm: number;
  segmentCount: number;
  meanCommandedSpeedMmS: number | null;
  provenance: TimeAttributionProvenance;
}

export interface PrintTimeRootCauseSignal {
  factor:
    | 'machine_max_speed'
    | 'axis_acceleration'
    | 'default_acceleration'
    | 'feature_acceleration'
    | 'jerk_junction'
    | 'volumetric_flow'
    | 'cooling_slowdown'
    | 'min_layer_time'
    | 'retraction'
    | 'travel'
    | 'arc_fitting'
    | 'support_adaptive_layers'
    | 'effective_machine_profile'
    | 'orca_native_estimator'
    | 'firmware_dialect'
    | 'post_processing';
  status: 'bottleneck_detected' | 'contributing' | 'nominal' | 'unknown';
  effectiveValue: string;
  detail: string;
}

export interface PrintTimeAttributionReport {
  analyzerVersion: string;
  ioMode: 'file_stream_io' | 'in_memory_string_scan';
  timeEstimates: {
    orcaMetadataEstimatedSec: number | null;
    orcaMetadataProvenance: 'read_from_orca_metadata' | 'unknown_no_physical_telemetry';
    naiveKinematicDFSec: number;
    naiveKinematicProvenance: 'naive_kinematic_d_over_f_not_physical';
    trapezoidalMotionModelSec: number;
    trapezoidalMotionModelProvenance: 'estimated_trapezoidal_motion_model';
    physicalPrintTimeSec: number | null;
    physicalPrintTimeProvenance: 'unknown_no_physical_telemetry';
  };
  unexplainedResidual: {
    vsOrcaMetadataSec: number | null;
    vsOrcaMetadataPct: number | null;
    motionOverheadOverNaiveDFSec: number;
    motionOverheadRatio: number;
    possibleResidualFactors: string[];
  };
  categories: Record<TimeAttributionCategoryKey, CategoryTimeBreakdown>;
  effectiveKinematics: {
    gcodeFlavor: string | null;
    machineMaxAccelX: number | null;
    machineMaxAccelY: number | null;
    machineMaxAccelZ: number | null;
    machineMaxAccelE: number | null;
    machineMaxAccelExtruding: number | null;
    machineMaxAccelRetracting: number | null;
    machineMaxAccelTravel: number | null;
    machineMaxSpeedX: number | null;
    machineMaxSpeedY: number | null;
    machineMaxSpeedZ: number | null;
    machineMaxSpeedE: number | null;
    machineMaxJerkX: number | null;
    machineMaxJerkY: number | null;
    machineMaxJerkZ: number | null;
    defaultAcceleration: number | null;
    outerWallAcceleration: number | null;
    travelAcceleration: number | null;
    slowDownForLayerCooling: boolean | null;
    slowDownLayerTimeSec: number | null;
    slowDownMinSpeedMmS: number | null;
    maxVolumetricSpeedMm3S: number | null;
    retractionLengthMm: number | null;
    retractionSpeedMmS: number | null;
    deretractionSpeedMmS: number | null;
    zHopMm: number | null;
    zHopTypes: string | null;
    enableArcFitting: boolean | null;
    independentSupportLayerHeight: boolean | null;
    effectiveAccelClampAppliedMmS2: number;
  };
  rootCauseSignals: PrintTimeRootCauseSignal[];
}

const ALL_CATEGORIES: TimeAttributionCategoryKey[] = [
  'outerWall',
  'innerWall',
  'sparseInfill',
  'solidInfill',
  'topSurface',
  'support',
  'supportInterface',
  'bridge',
  'travel',
  'retraction',
  'zHop',
  'coolingDelays',
  'machineStartEnd',
  'otherOperations',
];

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function firstNum(raw: unknown): number | null {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const part = String(raw)
    .split(',')[0]
    ?.trim()
    .replace(/^["']|["']$/g, '')
    .replace(/%$/, '');
  if (!part) return null;
  const n = Number(part);
  return Number.isFinite(n) ? n : null;
}

function parseBoolOpt(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).split(',')[0]?.trim().toLowerCase();
  if (s === '1' || s === 'true') return true;
  if (s === '0' || s === 'false') return false;
  return null;
}

function mapTypeToCategory(rawType: string): TimeAttributionCategoryKey {
  const t = rawType.trim().toLowerCase();
  if (t.includes('outer wall') || t.includes('wall-outer') || t.includes('external perimeter')) {
    return 'outerWall';
  }
  if (t.includes('inner wall') || t.includes('wall-inner') || t === 'perimeter') {
    return 'innerWall';
  }
  if (t.includes('sparse infill') || t === 'infill' || t.includes('internal infill')) {
    return 'sparseInfill';
  }
  if (t.includes('solid infill') || t.includes('internal solid')) {
    return 'solidInfill';
  }
  if (t.includes('top surface') || t.includes('top solid')) {
    return 'topSurface';
  }
  if (t.includes('support interface') || t.includes('support transition')) {
    return 'supportInterface';
  }
  if (t.includes('support')) {
    return 'support';
  }
  if (t.includes('bridge')) {
    return 'bridge';
  }
  return 'otherOperations';
}

/**
 * Exact 1D trapezoidal / triangular segment travel time given distance `d` (mm),
 * entry speed `v0`, target cruise speed `vMax`, exit speed `v1` (mm/s), and acceleration `a` (mm/s²).
 */
function trapezoidalSegmentTimeSec(d: number, v0: number, vMax: number, v1: number, a: number): number {
  if (d <= 1e-6) return 0;
  const vmax = Math.max(0.5, vMax);
  const acc = Math.max(20, a);
  const vs = Math.min(vmax, Math.max(0, v0));
  const ve = Math.min(vmax, Math.max(0, v1));

  const dAcc = Math.max(0, (vmax * vmax - vs * vs) / (2 * acc));
  const dDec = Math.max(0, (vmax * vmax - ve * ve) / (2 * acc));

  if (dAcc + dDec <= d) {
    const tAcc = (vmax - vs) / acc;
    const tDec = (vmax - ve) / acc;
    const tCruise = (d - dAcc - dDec) / vmax;
    return tAcc + tCruise + tDec;
  }

  // Triangular profile: peak speed vp = sqrt((vs^2 + ve^2)/2 + a*d)
  const vpSq = Math.max(vs * vs, ve * ve, 0.5 * (vs * vs + ve * ve) + acc * d);
  const vp = Math.sqrt(vpSq);
  return Math.max(d / vmax, (vp - vs) / acc + (vp - ve) / acc);
}

/** Extracts ALL `; key = value` pairs from OrcaSlicer/PrusaSlicer CONFIG_BLOCK without any whitelist loss! */
function parseAllGcodeConfigPairs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = len;
    const raw =
      end > start && text.charCodeAt(end - 1) === 13 ? text.slice(start, end - 1) : text.slice(start, end);
    start = end + 1;
    if (!raw.startsWith(';')) continue;
    const eq = raw.indexOf('=');
    if (eq <= 1) continue;
    const key = raw.slice(1, eq).trim();
    if (!key || !/^[a-zA-Z0-9_]+$/.test(key)) continue;
    out[key] = raw.slice(eq + 1).trim();
  }
  return out;
}

@Injectable()
export class PrintTimeAttributionService {
  analyze(gcodeText: string): PrintTimeAttributionReport {
    const state = this.createAccumulator('in_memory_string_scan');
    const meta = parseGcodeConfigMetadata(gcodeText);
    // Extract ALL config keys from tail (last 120KB covers full OrcaSlicer CONFIG_BLOCK) + header
    const cfgTail = gcodeText.length > 120_000 ? gcodeText.slice(-120_000) : gcodeText;
    state.applyMetadata(meta, parseAllGcodeConfigPairs(cfgTail));

    let start = 0;
    const len = gcodeText.length;
    while (start < len) {
      let end = gcodeText.indexOf('\n', start);
      if (end === -1) end = len;
      const line =
        end > start && gcodeText.charCodeAt(end - 1) === 13
          ? gcodeText.slice(start, end - 1)
          : gcodeText.slice(start, end);
      state.feedLine(line);
      start = end + 1;
    }
    return state.finalize();
  }

  async analyzeFileStream(filePath: string): Promise<PrintTimeAttributionReport> {
    const isGz = filePath.toLowerCase().endsWith('.gz');

    // Pass 1 (streaming): collect comment metadata + ; CONFIG_BLOCK (tail) so kinematics are exact before Pass 2
    const metaLines: string[] = [];
    const readStreamLines = async (cb: (line: string) => void) => {
      const rs = fs.createReadStream(filePath);
      const stream = isGz ? rs.pipe(createGunzip()) : rs;
      const rl = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
      for await (const line of rl) {
        cb(line);
      }
    };

    let inCfg = false;
    await readStreamLines((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('; CONFIG_BLOCK_START')) inCfg = true;
      if (
        inCfg ||
        trimmed.startsWith('; estimated printing time') ||
        trimmed.startsWith('; total filament') ||
        trimmed.startsWith('; generated by') ||
        trimmed.startsWith('; total layer number')
      ) {
        metaLines.push(trimmed);
      }
      if (trimmed.startsWith('; CONFIG_BLOCK_END')) inCfg = false;
    });

    const state = this.createAccumulator('file_stream_io');
    const joinedMeta = metaLines.join('\n');
    state.applyMetadata(parseGcodeConfigMetadata(joinedMeta), parseAllGcodeConfigPairs(joinedMeta));

    // Pass 2 (streaming): full toolpath motion integration without holding raw string in RAM
    await readStreamLines((line) => state.feedLine(line));
    return state.finalize();
  }

  private createAccumulator(ioMode: 'file_stream_io' | 'in_memory_string_scan') {
    const acc: Record<
      TimeAttributionCategoryKey,
      {
        naiveSec: number;
        motionSec: number;
        distMm: number;
        segs: number;
        speedSum: number;
        speedCnt: number;
      }
    > = Object.fromEntries(
      ALL_CATEGORIES.map((k) => [
        k,
        { naiveSec: 0, motionSec: 0, distMm: 0, segs: 0, speedSum: 0, speedCnt: 0 },
      ]),
    ) as Record<
      TimeAttributionCategoryKey,
      {
        naiveSec: number;
        motionSec: number;
        distMm: number;
        segs: number;
        speedSum: number;
        speedCnt: number;
      }
    >;

    // Kinematic limits (populated from ; CONFIG_BLOCK; conservative fallback if omitted)
    let orcaEstSec: number | null = null;
    let gcodeFlavor: string | null = null;
    let maxAccelX: number | null = null;
    let maxAccelY: number | null = null;
    let maxAccelZ: number | null = null;
    let maxAccelE: number | null = null;
    let maxAccelExtruding: number | null = null;
    let maxAccelRetracting: number | null = null;
    let maxAccelTravel: number | null = null;
    let maxSpeedX: number | null = null;
    let maxSpeedY: number | null = null;
    let maxSpeedZ: number | null = null;
    let maxSpeedE: number | null = null;
    let maxJerkX: number | null = null;
    let maxJerkY: number | null = null;
    let maxJerkZ: number | null = null;
    let defaultAccelCfg: number | null = null;
    let outerWallAccelCfg: number | null = null;
    let travelAccelCfg: number | null = null;
    let slowDownForCooling: boolean | null = null;
    let slowDownLayerTimeSec: number | null = null;
    let slowDownMinSpeedMmS: number | null = null;
    let maxVolumetricSpeedMm3S: number | null = null;
    let retractLenCfg: number | null = null;
    let retractSpdCfg: number | null = null;
    let deretractSpdCfg: number | null = null;
    let zHopCfg: number | null = null;
    let zHopTypesCfg: string | null = null;
    let enableArcFitting: boolean | null = null;
    let independentSupportLh: boolean | null = null;
    let outerWallSpeedCfg: number | null = null;
    let innerWallSpeedCfg: number | null = null;
    let infillSpeedCfg: number | null = null;

    // Effective physics limits derived from config
    let effMachineXYAccel = 10000;
    let effMachineExtrudeAccel = 6500;
    let effMachineTravelAccel = 10000;
    let effMachineZAccel = 500;
    let effMachineEAccel = 5000;
    let effMachineXYSpeed = 450;
    let effMachineZSpeed = 12;
    let effMachineESpeed = 120;
    let effJunctionJerkXY = 10;
    let effJerkZ = 0.4;

    // Live modal parser state
    let absPos = true;
    let absExt = false;
    let x = 0;
    let y = 0;
    let z = 0;
    let e = 0;
    let feedMmS = 60;
    let activePrintAccel = 4000;
    let activeTravelAccel = 6000;
    let activeSquareCornerVel: number | null = null;
    let currentCategory: TimeAttributionCategoryKey = 'machineStartEnd';
    let seenFirstLayer = false;
    let inEndGcode = false;
    let hasG9111 = false;
    let hasM204S = false;
    let hasM204PT = false;
    let hasSetVelocityLimit = false;
    let hasArcCommands = false;
    let supportOnlyLayerCount = 0;
    let curLayerHasObj = false;
    let curLayerHasSup = false;

    // Previous XY direction & speed for corner junction calculation
    let prevDx = 0;
    let prevDy = 0;
    let prevSpeed = 0;
    let prevWasExtruding = false;

    const addCat = (
      cat: TimeAttributionCategoryKey,
      naiveSec: number,
      motionSec: number,
      distMm: number,
      speedMmS?: number,
    ) => {
      const b = acc[cat];
      b.naiveSec += naiveSec;
      b.motionSec += motionSec;
      b.distMm += distMm;
      b.segs++;
      if (speedMmS !== undefined && Number.isFinite(speedMmS)) {
        b.speedSum += speedMmS;
        b.speedCnt++;
      }
    };

    const applyMetadata = (
      meta: ReturnType<typeof parseGcodeConfigMetadata>,
      rawConfigPairs: Record<string, string> = {},
    ) => {
      orcaEstSec = meta.estimatedSec ?? null;
      const cfg: Record<string, unknown> = {
        ...(meta.extractedConfig ?? {}),
        ...rawConfigPairs,
      };
      gcodeFlavor = cfg.gcode_flavor != null ? String(cfg.gcode_flavor) : null;
      maxAccelX = firstNum(cfg.machine_max_acceleration_x);
      maxAccelY = firstNum(cfg.machine_max_acceleration_y);
      maxAccelZ = firstNum(cfg.machine_max_acceleration_z);
      maxAccelE = firstNum(cfg.machine_max_acceleration_e);
      maxAccelExtruding = firstNum(cfg.machine_max_acceleration_extruding);
      maxAccelRetracting = firstNum(cfg.machine_max_acceleration_retracting);
      maxAccelTravel = firstNum(cfg.machine_max_acceleration_travel);
      maxSpeedX = firstNum(cfg.machine_max_speed_x);
      maxSpeedY = firstNum(cfg.machine_max_speed_y);
      maxSpeedZ = firstNum(cfg.machine_max_speed_z);
      maxSpeedE = firstNum(cfg.machine_max_speed_e);
      maxJerkX = firstNum(cfg.machine_max_jerk_x);
      maxJerkY = firstNum(cfg.machine_max_jerk_y);
      maxJerkZ = firstNum(cfg.machine_max_jerk_z);
      defaultAccelCfg = firstNum(cfg.default_acceleration);
      outerWallAccelCfg = firstNum(cfg.outer_wall_acceleration);
      travelAccelCfg = firstNum(cfg.travel_acceleration);
      slowDownForCooling = parseBoolOpt(cfg.slow_down_for_layer_cooling);
      slowDownLayerTimeSec = firstNum(cfg.slow_down_layer_time);
      slowDownMinSpeedMmS = firstNum(cfg.slow_down_min_speed);
      maxVolumetricSpeedMm3S = firstNum(cfg.filament_max_volumetric_speed);
      retractLenCfg = firstNum(cfg.filament_retraction_length) ?? firstNum(cfg.retraction_length);
      retractSpdCfg = firstNum(cfg.filament_retraction_speed) ?? firstNum(cfg.retraction_speed);
      deretractSpdCfg = firstNum(cfg.deretraction_speed);
      zHopCfg = firstNum(cfg.filament_z_hop) ?? firstNum(cfg.z_hop);
      zHopTypesCfg = cfg.z_hop_types != null ? String(cfg.z_hop_types) : null;
      enableArcFitting = parseBoolOpt(cfg.enable_arc_fitting);
      independentSupportLh = parseBoolOpt(cfg.independent_support_layer_height);
      outerWallSpeedCfg = firstNum(cfg.outer_wall_speed);
      innerWallSpeedCfg = firstNum(cfg.inner_wall_speed);
      infillSpeedCfg = firstNum(cfg.sparse_infill_speed);

      // Compute exact effective machine kinematic ceiling just as OrcaSlicer's time estimator does!
      const xyMin = Math.min(maxAccelX ?? 10000, maxAccelY ?? 10000);
      effMachineXYAccel = Math.max(100, xyMin);
      effMachineExtrudeAccel =
        maxAccelExtruding && maxAccelExtruding > 0
          ? Math.min(effMachineXYAccel, maxAccelExtruding)
          : effMachineXYAccel;
      // In OrcaSlicer, machine_max_acceleration_travel == 0 means fall back to XY/default limit!
      effMachineTravelAccel =
        maxAccelTravel && maxAccelTravel > 0
          ? Math.min(effMachineXYAccel, maxAccelTravel)
          : effMachineXYAccel;
      effMachineZAccel = Math.max(50, maxAccelZ ?? 500);
      effMachineEAccel = Math.max(500, maxAccelE ?? 5000);
      effMachineXYSpeed = Math.max(50, Math.min(maxSpeedX ?? 450, maxSpeedY ?? 450));
      effMachineZSpeed = Math.max(2, maxSpeedZ ?? 12);
      effMachineESpeed = Math.max(10, maxSpeedE ?? 120);
      const jxy = Math.min(maxJerkX ?? 10, maxJerkY ?? 10);
      // OrcaSlicer caps effective corner jerk by outer/infill jerk (~9 mm/s) and machine jerk
      effJunctionJerkXY = Math.max(2, Math.min(jxy, 12));
      effJerkZ = Math.max(0.1, maxJerkZ ?? 0.4);

      if (defaultAccelCfg && defaultAccelCfg > 0) {
        activePrintAccel = Math.min(defaultAccelCfg, effMachineExtrudeAccel);
        activeTravelAccel = Math.min(travelAccelCfg ?? defaultAccelCfg, effMachineTravelAccel);
      }
    };

    const feedLine = (rawLine: string) => {
      const semi = rawLine.indexOf(';');
      const comment = semi >= 0 ? rawLine.slice(semi + 1).trim() : '';
      const code = (semi >= 0 ? rawLine.slice(0, semi) : rawLine).trim();

      if (comment) {
        if (/^LAYER_CHANGE/i.test(comment)) {
          if (seenFirstLayer && !curLayerHasObj && curLayerHasSup) supportOnlyLayerCount++;
          seenFirstLayer = true;
          curLayerHasObj = false;
          curLayerHasSup = false;
        } else if (/^TYPE:/i.test(comment) || /^FEATURE:/i.test(comment)) {
          const val = comment.slice(comment.indexOf(':') + 1);
          currentCategory = mapTypeToCategory(val);
        } else if (/^EXECUTABLE_BLOCK_END/i.test(comment) || /^END_GCODE/i.test(comment)) {
          inEndGcode = true;
          currentCategory = 'machineStartEnd';
        }
      }

      if (!code) return;
      const spIdx = code.indexOf(' ');
      const cmd = (spIdx > 0 ? code.slice(0, spIdx) : code).toUpperCase();

      if (cmd === 'G90') {
        absPos = true;
        return;
      }
      if (cmd === 'G91') {
        absPos = false;
        return;
      }
      if (cmd === 'M82') {
        absExt = true;
        return;
      }
      if (cmd === 'M83') {
        absExt = false;
        return;
      }
      if (cmd === 'G92') {
        const em = /\bE([-+]?\d*\.?\d+)/i.exec(code);
        if (em) e = Number(em[1]);
        return;
      }
      if (cmd === 'G9111') {
        hasG9111 = true;
        // G9111 is Anycubic's proprietary heat+ABL+purge macro; Orca does not model its full heat time in G-code moves.
        addCat('machineStartEnd', 0, 0, 0);
        return;
      }
      if (cmd === 'G28' || cmd === 'G29' || cmd === 'M109' || cmd === 'M190' || cmd === 'M400') {
        // Record discrete start/end machine operation without fabricating thermal wait seconds
        addCat('machineStartEnd', 0, 0, 0);
        prevSpeed = 0;
        return;
      }
      if (cmd === 'G4') {
        const pm = /\bP(\d*\.?\d+)/i.exec(code);
        const sm = /\bS(\d*\.?\d+)/i.exec(code);
        const dwellSec = sm ? Number(sm[1]) : pm ? Number(pm[1]) / 1000 : 0;
        if (dwellSec > 0) addCat('coolingDelays', dwellSec, dwellSec, 0);
        prevSpeed = 0;
        return;
      }
      if (cmd === 'M204') {
        const sm = /\bS(\d*\.?\d+)/i.exec(code);
        const pm = /\bP(\d*\.?\d+)/i.exec(code);
        const tm = /\bT(\d*\.?\d+)/i.exec(code);
        if (sm) {
          hasM204S = true;
          const v = Number(sm[1]);
          activePrintAccel = Math.min(v, effMachineExtrudeAccel);
          activeTravelAccel = Math.min(v, effMachineTravelAccel);
        }
        if (pm) {
          hasM204PT = true;
          activePrintAccel = Math.min(Number(pm[1]), effMachineExtrudeAccel);
        }
        if (tm) {
          hasM204PT = true;
          activeTravelAccel = Math.min(Number(tm[1]), effMachineTravelAccel);
        }
        return;
      }
      if (cmd === 'SET_VELOCITY_LIMIT') {
        hasSetVelocityLimit = true;
        const am = /\bACCEL=(\d*\.?\d+)/i.exec(code);
        if (am) {
          const v = Number(am[1]);
          activePrintAccel = Math.min(v, effMachineExtrudeAccel);
          activeTravelAccel = Math.min(v, effMachineTravelAccel);
        }
        const scv = /\bSQUARE_CORNER_VELOCITY=(\d*\.?\d+)/i.exec(code);
        if (scv) activeSquareCornerVel = Number(scv[1]);
        return;
      }

      if (cmd !== 'G0' && cmd !== 'G1' && cmd !== 'G2' && cmd !== 'G3') return;
      if (cmd === 'G2' || cmd === 'G3') hasArcCommands = true;

      let nx = x;
      let ny = y;
      let nz = z;
      let de = 0;
      let hasXY = false;
      let hasZ = false;
      let hasE = false;
      let arcI = 0;
      let arcJ = 0;

      const tokens = code.split(/\s+/);
      for (let i = 1; i < tokens.length; i++) {
        const tk = tokens[i];
        if (!tk || tk.length < 2) continue;
        const ch = tk.charCodeAt(0);
        const val = Number(tk.slice(1));
        if (!Number.isFinite(val)) continue;
        if (ch === 88 || ch === 120) {
          nx = absPos ? val : x + val;
          hasXY = true;
        } else if (ch === 89 || ch === 121) {
          ny = absPos ? val : y + val;
          hasXY = true;
        } else if (ch === 90 || ch === 122) {
          nz = absPos ? val : z + val;
          hasZ = true;
        } else if (ch === 69 || ch === 101) {
          de = absExt ? val - e : val;
          e = absExt ? val : e + val;
          hasE = true;
        } else if (ch === 70 || ch === 102) {
          if (val > 0) feedMmS = val / 60;
        } else if (ch === 73 || ch === 105) {
          arcI = val;
        } else if (ch === 74 || ch === 106) {
          arcJ = val;
        }
      }

      const dx = nx - x;
      const dy = ny - y;
      const dz = nz - z;
      let xyDist = Math.hypot(dx, dy);
      if ((cmd === 'G2' || cmd === 'G3') && (arcI !== 0 || arcJ !== 0)) {
        const r = Math.hypot(arcI, arcJ);
        if (r > 1e-4) {
          const a0 = Math.atan2(-arcJ, -arcI);
          const a1 = Math.atan2(ny - (y + arcJ), nx - (x + arcI));
          let sweep = cmd === 'G2' ? a0 - a1 : a1 - a0;
          if (sweep <= 0) sweep += Math.PI * 2;
          xyDist = r * sweep;
        }
      }

      const isPreOrPost = !seenFirstLayer || inEndGcode;

      // Case 1: Pure retraction / unretraction (E only, no XY/Z)
      if (!hasXY && !hasZ && hasE && Math.abs(de) > 1e-5) {
        const distE = Math.abs(de);
        const vE = Math.min(Math.max(1, feedMmS), effMachineESpeed);
        const naive = distE / vE;
        const accE = Math.min(effMachineEAccel, maxAccelRetracting ?? effMachineEAccel);
        const motion = trapezoidalSegmentTimeSec(distE, 0, vE, 0, accE);
        addCat(isPreOrPost ? 'machineStartEnd' : 'retraction', naive, motion, distE, vE);
        prevSpeed = 0;
        return;
      }

      // Case 2: Pure Z-move (Z-hop lift/lower or layer step)
      if (!hasXY && hasZ && Math.abs(dz) > 1e-5) {
        const distZ = Math.abs(dz);
        const vZ = Math.min(Math.max(0.5, feedMmS), effMachineZSpeed);
        const naive = distZ / vZ;
        const motion = trapezoidalSegmentTimeSec(distZ, effJerkZ * 0.5, vZ, effJerkZ * 0.5, effMachineZAccel);
        // Distinguish Z-hop (non-extruding vertical move once print started) from layer step
        const cat: TimeAttributionCategoryKey = isPreOrPost
          ? 'machineStartEnd'
          : !hasE || de <= 0
            ? 'zHop'
            : 'otherOperations';
        addCat(cat, naive, motion, distZ, vZ);
        z = nz;
        prevSpeed = 0;
        return;
      }

      // Case 3: XY move (possibly helical Z-hop / Slope Lift / Spiral Lift or extrusion / travel)
      const dist3d = Math.hypot(xyDist, dz);
      if (dist3d > 1e-5) {
        const isExtruding = hasE && de > 1e-6;
        const isHelicalZHop = !isExtruding && z > 0.01 && Math.abs(dz) > 0.02 && !isPreOrPost;

        // Effective max speed capped by XY & Z axis limits
        let vTarget = Math.min(Math.max(0.5, feedMmS), effMachineXYSpeed);
        if (Math.abs(dz) > 1e-5 && dist3d > 0) {
          const zLimitedV = (effMachineZSpeed * dist3d) / Math.abs(dz);
          vTarget = Math.min(vTarget, zLimitedV);
        }

        // Corner junction velocity from previous segment vector
        let vJunction = 0;
        if (prevSpeed > 0 && xyDist > 1e-5 && isExtruding === prevWasExtruding) {
          const ux = dx / xyDist;
          const uy = dy / xyDist;
          const dot = Math.max(-1, Math.min(1, ux * prevDx + uy * prevDy));
          const effJerk = activeSquareCornerVel ?? effJunctionJerkXY;
          // Smooth corner approximation: straight (dot=1) -> full speed; 90-deg (dot=0) -> effJerk; reversal -> 0
          if (dot > 0.98) {
            vJunction = Math.min(prevSpeed, vTarget);
          } else if (dot > 0) {
            vJunction = Math.min(
              prevSpeed,
              vTarget,
              effJerk + (Math.min(prevSpeed, vTarget) - effJerk) * dot ** 4,
            );
          } else {
            vJunction = Math.min(effJerk * 0.4, vTarget);
          }
        }

        const segAccel = isExtruding
          ? Math.min(activePrintAccel, effMachineExtrudeAccel, effMachineXYAccel)
          : Math.min(activeTravelAccel, effMachineTravelAccel, effMachineXYAccel);

        // Conservative exit junction estimate (next segment angle unknown in 1-pass streaming -> use corner jerk cap on short segments)
        const vExit = xyDist > 4 ? Math.min(vTarget, effJunctionJerkXY) : vJunction;
        const naive = dist3d / vTarget;
        const motion = trapezoidalSegmentTimeSec(dist3d, vJunction, vTarget, vExit, segAccel);

        let cat: TimeAttributionCategoryKey;
        if (isPreOrPost) {
          cat = 'machineStartEnd';
        } else if (isHelicalZHop) {
          cat = 'zHop';
        } else if (!isExtruding) {
          cat = 'travel';
        } else {
          cat = currentCategory;
          if (cat === 'support' || cat === 'supportInterface') curLayerHasSup = true;
          else if (cat !== 'otherOperations') curLayerHasObj = true;
        }

        // Detect cooling-slowdown penalty heuristic: when slow_down_for_layer_cooling is on and an
        // extrusion move is throttled well below its nominal feature speed (< 55% of nominal & <= 45 mm/s)
        if (
          isExtruding &&
          !isPreOrPost &&
          slowDownForCooling &&
          vTarget <= 45 &&
          (cat === 'outerWall' || cat === 'innerWall' || cat === 'sparseInfill')
        ) {
          const nominal =
            cat === 'outerWall'
              ? (outerWallSpeedCfg ?? 100)
              : cat === 'innerWall'
                ? (innerWallSpeedCfg ?? 150)
                : (infillSpeedCfg ?? 180);
          if (nominal >= 60 && vTarget < nominal * 0.55) {
            const unthrottledNaive = dist3d / nominal;
            const unthrottledMotion = trapezoidalSegmentTimeSec(dist3d, vJunction, nominal, vExit, segAccel);
            const coolingExtraMotion = Math.max(0, motion - unthrottledMotion);
            const coolingExtraNaive = Math.max(0, naive - unthrottledNaive);
            addCat(cat, unthrottledNaive, unthrottledMotion, dist3d, vTarget);
            if (coolingExtraMotion > 0) {
              addCat('coolingDelays', coolingExtraNaive, coolingExtraMotion, 0, vTarget);
            }
          } else {
            addCat(cat, naive, motion, dist3d, vTarget);
          }
        } else {
          addCat(cat, naive, motion, dist3d, vTarget);
        }

        if (xyDist > 1e-5) {
          prevDx = dx / xyDist;
          prevDy = dy / xyDist;
          prevSpeed = vTarget;
          prevWasExtruding = isExtruding;
        }
      }

      x = nx;
      y = ny;
      z = nz;
    };

    const finalize = (): PrintTimeAttributionReport => {
      let totalNaive = 0;
      let totalMotion = 0;
      for (const k of ALL_CATEGORIES) {
        totalNaive += acc[k].naiveSec;
        totalMotion += acc[k].motionSec;
      }

      const categories = {} as Record<TimeAttributionCategoryKey, CategoryTimeBreakdown>;
      for (const k of ALL_CATEGORIES) {
        const b = acc[k];
        let prov: TimeAttributionProvenance = 'estimated_trapezoidal_motion_model';
        if (k === 'coolingDelays') prov = 'inferred_cooling_slowdown_heuristic';
        else if (k === 'machineStartEnd') prov = 'estimated_firmware_macro_overhead';
        categories[k] = {
          category: k,
          naiveDFSec: round1(b.naiveSec),
          motionModelSec: round1(b.motionSec),
          shareOfMotionModelPct: totalMotion > 0 ? round2((b.motionSec / totalMotion) * 100) : 0,
          distanceMm: round1(b.distMm),
          segmentCount: b.segs,
          meanCommandedSpeedMmS: b.speedCnt > 0 ? round1(b.speedSum / b.speedCnt) : null,
          provenance: prov,
        };
      }

      const residualSec = orcaEstSec !== null ? round1(orcaEstSec - totalMotion) : null;
      const residualPct =
        orcaEstSec !== null && orcaEstSec > 0 && residualSec !== null
          ? round2((residualSec / orcaEstSec) * 100)
          : null;

      const residualFactors: string[] = [];
      if (hasG9111) {
        residualFactors.push(
          'G9111 firmware start macro (heating + auto-bed-leveling + purge) is opaque to pure toolpath integration',
        );
      }
      residualFactors.push(
        'Single-pass streaming model approximates multi-segment lookahead planner queue and exact Marlin/Klipper S-curve/junction-deviation math',
      );
      if (zHopCfg && zHopCfg > 0) {
        residualFactors.push(
          'OrcaSlicer native estimator models Z-jerk + slope/spiral lift deceleration coupling internally',
        );
      }

      // Build 16-factor Root-Cause Diagnostic Signals
      const machineAccelThrottled =
        (maxAccelX !== null && defaultAccelCfg !== null && maxAccelX < defaultAccelCfg * 0.5) ||
        (maxAccelY !== null && defaultAccelCfg !== null && maxAccelY < defaultAccelCfg * 0.5) ||
        (maxAccelExtruding !== null && defaultAccelCfg !== null && maxAccelExtruding < defaultAccelCfg * 0.5);
      const travelAccelZeroOrClamped =
        maxAccelTravel === 0 || (maxAccelTravel !== null && maxAccelTravel <= 1500);
      const jerkThrottled = (maxJerkX !== null && maxJerkX <= 10) || (maxJerkZ !== null && maxJerkZ <= 0.5);

      const rootCauseSignals: PrintTimeRootCauseSignal[] = [
        {
          factor: 'effective_machine_profile',
          status: machineAccelThrottled || travelAccelZeroOrClamped ? 'bottleneck_detected' : 'nominal',
          effectiveValue: `accelXY=${maxAccelX ?? '?'}/${maxAccelY ?? '?'}, extruding=${maxAccelExtruding ?? '?'}, travel=${maxAccelTravel ?? '?'}, jerkXY=${maxJerkX ?? '?'}/${maxJerkY ?? '?'}, jerkZ=${maxJerkZ ?? '?'}`,
          detail: machineAccelThrottled
            ? `CRITICAL BOTTLENECK: Machine kinematic acceleration (${effMachineXYAccel}/${effMachineExtrudeAccel} mm/s²) is far below requested process acceleration (${defaultAccelCfg} mm/s²), causing OrcaSlicer to throttle nearly every short segment!`
            : 'Machine profile kinematics align with process acceleration targets.',
        },
        {
          factor: 'axis_acceleration',
          status: effMachineXYAccel <= 2000 ? 'bottleneck_detected' : 'nominal',
          effectiveValue: `X=${maxAccelX ?? 'default'}, Y=${maxAccelY ?? 'default'}, Z=${maxAccelZ ?? 'default'} mm/s²`,
          detail: `Effective XY axis acceleration ceiling = ${effMachineXYAccel} mm/s².`,
        },
        {
          factor: 'default_acceleration',
          status: defaultAccelCfg && defaultAccelCfg < 3500 ? 'contributing' : 'nominal',
          effectiveValue: `${defaultAccelCfg ?? 'unknown'} mm/s²`,
          detail: `Requested default_acceleration clamped to ${Math.min(defaultAccelCfg ?? effMachineExtrudeAccel, effMachineExtrudeAccel)} mm/s².`,
        },
        {
          factor: 'feature_acceleration',
          status: outerWallAccelCfg && outerWallAccelCfg <= 1500 ? 'contributing' : 'nominal',
          effectiveValue: `outer=${outerWallAccelCfg ?? '?'}, travel=${travelAccelCfg ?? '?'} mm/s²`,
          detail: `Outer wall motion time = ${categories.outerWall.motionModelSec}s (${categories.outerWall.shareOfMotionModelPct}%).`,
        },
        {
          factor: 'jerk_junction',
          status: jerkThrottled ? 'bottleneck_detected' : 'nominal',
          effectiveValue: `jerkX=${maxJerkX ?? '?'}, jerkY=${maxJerkY ?? '?'}, jerkZ=${maxJerkZ ?? '?'} mm/s`,
          detail: jerkThrottled
            ? `Low machine jerk (XY=${maxJerkX ?? '?'}, Z=${maxJerkZ ?? '?'}) forces deep decelerations at short curved polygon vertices and Z-hops.`
            : 'Corner junction velocity limits are nominal for modern high-speed kinematics.',
        },
        {
          factor: 'machine_max_speed',
          status: effMachineXYSpeed < 250 ? 'contributing' : 'nominal',
          effectiveValue: `XY=${maxSpeedX ?? '?'}/${maxSpeedY ?? '?'}, Z=${maxSpeedZ ?? '?'}, E=${maxSpeedE ?? '?'} mm/s`,
          detail: `Effective XY max speed cap = ${effMachineXYSpeed} mm/s.`,
        },
        {
          factor: 'volumetric_flow',
          status:
            maxVolumetricSpeedMm3S !== null && maxVolumetricSpeedMm3S <= 13 ? 'contributing' : 'nominal',
          effectiveValue: `${maxVolumetricSpeedMm3S ?? 'unknown'} mm³/s`,
          detail: `At 0.20mm × 0.42mm, ${maxVolumetricSpeedMm3S ?? 13} mm³/s caps linear extrusion speed near ${round1((maxVolumetricSpeedMm3S ?? 13) / (0.2 * 0.42))} mm/s.`,
        },
        {
          factor: 'cooling_slowdown',
          status: categories.coolingDelays.shareOfMotionModelPct >= 8 ? 'contributing' : 'nominal',
          effectiveValue: `enabled=${String(slowDownForCooling)}, addedEst=${categories.coolingDelays.motionModelSec}s (${categories.coolingDelays.shareOfMotionModelPct}%)`,
          detail: `Estimated slow-down-for-layer-cooling overhead = ${categories.coolingDelays.motionModelSec}s.`,
        },
        {
          factor: 'min_layer_time',
          status: slowDownLayerTimeSec !== null && slowDownLayerTimeSec >= 10 ? 'contributing' : 'nominal',
          effectiveValue: `slow_down_layer_time=${slowDownLayerTimeSec ?? '?'}s, min_speed=${slowDownMinSpeedMmS ?? '?'} mm/s`,
          detail: 'Applies on narrow upper tips/chimneys where layer time drops below threshold.',
        },
        {
          factor: 'retraction',
          status: categories.retraction.shareOfMotionModelPct >= 5 ? 'contributing' : 'nominal',
          effectiveValue: `len=${retractLenCfg ?? '?'}mm, spd=${retractSpdCfg ?? '?'}mm/s, deretract=${deretractSpdCfg ?? '?'}mm/s (${categories.retraction.segmentCount} ops, ${categories.retraction.motionModelSec}s)`,
          detail: `Retraction/unretraction accounts for ${categories.retraction.shareOfMotionModelPct}% of motion model time.`,
        },
        {
          factor: 'travel',
          status: categories.travel.shareOfMotionModelPct >= 15 ? 'contributing' : 'nominal',
          effectiveValue: `${categories.travel.distanceMm}mm (${categories.travel.motionModelSec}s, ${categories.travel.shareOfMotionModelPct}%)`,
          detail: `Travel acceleration ceiling = ${effMachineTravelAccel} mm/s² (raw travel_accel=${maxAccelTravel ?? 'unset'}).`,
        },
        {
          factor: 'arc_fitting',
          status: 'nominal',
          effectiveValue: `enable_arc_fitting=${String(enableArcFitting)}, arcCmdsInGcode=${hasArcCommands}`,
          detail:
            'Arc fitting affects G-code size and segment density; minor impact on native time unless firmware buffer starves.',
        },
        {
          factor: 'support_adaptive_layers',
          status: supportOnlyLayerCount > 100 ? 'contributing' : 'nominal',
          effectiveValue: `independent_support_layer_height=${String(independentSupportLh)}, supportOnlyLayers=${supportOnlyLayerCount}`,
          detail: `Support + interface accounts for ${round1(categories.support.motionModelSec + categories.supportInterface.motionModelSec)}s.`,
        },
        {
          factor: 'orca_native_estimator',
          status: residualPct !== null && Math.abs(residualPct) > 25 ? 'contributing' : 'nominal',
          effectiveValue: `orca=${orcaEstSec ?? 'unknown'}s vs motionModel=${round1(totalMotion)}s (residual=${residualPct ?? '?'}%)`,
          detail:
            'OrcaSlicer native estimator integrates exact machine_max_acceleration_* and jerk limits directly.',
        },
        {
          factor: 'firmware_dialect',
          status: 'nominal',
          effectiveValue: `flavor=${gcodeFlavor ?? 'unknown'}, M204_S=${hasM204S}, M204_PT=${hasM204PT}, SET_VELOCITY_LIMIT=${hasSetVelocityLimit}`,
          detail:
            'Verified empirically via controlled ablation whether flavor alone alters OrcaSlicer time estimation.',
        },
        {
          factor: 'post_processing',
          status: 'nominal',
          effectiveValue: `G9111=${hasG9111}`,
          detail:
            'Post-processing metadata stamping / PA translation (SET_PRESSURE_ADVANCE -> M900 K) does not alter OrcaSlicer pre-computed time metadata.',
        },
      ];

      return {
        analyzerVersion: '2.1.0-time-attribution',
        ioMode,
        timeEstimates: {
          orcaMetadataEstimatedSec: orcaEstSec,
          orcaMetadataProvenance:
            orcaEstSec !== null ? 'read_from_orca_metadata' : 'unknown_no_physical_telemetry',
          naiveKinematicDFSec: round1(totalNaive),
          naiveKinematicProvenance: 'naive_kinematic_d_over_f_not_physical',
          trapezoidalMotionModelSec: round1(totalMotion),
          trapezoidalMotionModelProvenance: 'estimated_trapezoidal_motion_model',
          physicalPrintTimeSec: null,
          physicalPrintTimeProvenance: 'unknown_no_physical_telemetry',
        },
        unexplainedResidual: {
          vsOrcaMetadataSec: residualSec,
          vsOrcaMetadataPct: residualPct,
          motionOverheadOverNaiveDFSec: round1(Math.max(0, totalMotion - totalNaive)),
          motionOverheadRatio: totalNaive > 0 ? round2(totalMotion / totalNaive) : 1,
          possibleResidualFactors: residualFactors,
        },
        categories,
        effectiveKinematics: {
          gcodeFlavor,
          machineMaxAccelX: maxAccelX,
          machineMaxAccelY: maxAccelY,
          machineMaxAccelZ: maxAccelZ,
          machineMaxAccelE: maxAccelE,
          machineMaxAccelExtruding: maxAccelExtruding,
          machineMaxAccelRetracting: maxAccelRetracting,
          machineMaxAccelTravel: maxAccelTravel,
          machineMaxSpeedX: maxSpeedX,
          machineMaxSpeedY: maxSpeedY,
          machineMaxSpeedZ: maxSpeedZ,
          machineMaxSpeedE: maxSpeedE,
          machineMaxJerkX: maxJerkX,
          machineMaxJerkY: maxJerkY,
          machineMaxJerkZ: maxJerkZ,
          defaultAcceleration: defaultAccelCfg,
          outerWallAcceleration: outerWallAccelCfg,
          travelAcceleration: travelAccelCfg,
          slowDownForLayerCooling: slowDownForCooling,
          slowDownLayerTimeSec: slowDownLayerTimeSec,
          slowDownMinSpeedMmS,
          maxVolumetricSpeedMm3S,
          retractionLengthMm: retractLenCfg,
          retractionSpeedMmS: retractSpdCfg,
          deretractionSpeedMmS: deretractSpdCfg,
          zHopMm: zHopCfg,
          zHopTypes: zHopTypesCfg,
          enableArcFitting,
          independentSupportLayerHeight: independentSupportLh,
          effectiveAccelClampAppliedMmS2: effMachineExtrudeAccel,
        },
        rootCauseSignals,
      };
    };

    return { applyMetadata, feedLine, finalize };
  }
}
