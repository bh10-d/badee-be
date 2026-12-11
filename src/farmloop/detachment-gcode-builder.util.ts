import type {
  DetachmentRiskWarning,
  DirtyCluster,
  FarmLoopSettings,
  FirmwareDialect,
  ModelGeometryStats,
  PrinterEjectionKinematics,
  SimulatedSweepSegment,
  SweepPass,
  SweepSpeedPreset,
} from './farmloop.types';
import { clampXOutOfKeepOut, isPointInKeepOutZone } from './printer-ejection-kinematics';

const MIN_SAFE_PUSH_HEIGHT_MM = 2.0;

function fmt(n: number): string {
  return Number(n.toFixed(2)).toString();
}

export function speedPresetToFeedrate(speed: SweepSpeedPreset): number {
  switch (speed) {
    case 'slow':
      return 900; // 15 mm/s
    case 'fast':
      return 2400; // 40 mm/s
    default:
      return 1500; // 25 mm/s
  }
}

function buildDwellLines(dialect: FirmwareDialect, seconds: number, comment: string): string[] {
  const sec = Math.max(0, Math.round(seconds));
  if (sec <= 0) return [];
  if (dialect === 'bambu') {
    return [`M400 S${sec} ; ${comment}`];
  }
  if (dialect === 'elegoo_klipper') {
    // Split long dwells into 60s chunks for responsive Klipper status
    const out: string[] = [];
    let rem = sec;
    while (rem > 0) {
      const chunk = Math.min(60, rem);
      out.push(`G4 P${chunk * 1000} ; ${comment}`);
      rem -= chunk;
    }
    return out;
  }
  return [`G4 S${sec} ; ${comment}`];
}

function buildCooldownFanLines(
  dialect: FirmwareDialect,
  kinematics: PrinterEjectionKinematics,
  on: boolean,
): string[] {
  const spd = on ? 255 : 0;
  const lines = [`M106 S${spd}`];
  if (dialect === 'elegoo_klipper') {
    lines.push(`M106 P2 S${spd}`, `M106 P3 S${spd}`);
  } else if (dialect === 'bambu') {
    if (kinematics.supportsAuxFan) lines.push(`M106 P2 S${spd}`);
    if (kinematics.supportsCaseFan) lines.push(`M106 P3 S${spd}`);
  }
  // Anycubic Kobra X forbids M106 P2/P3 in GcodeValidatorService — emit M106 S... only.
  return lines;
}

function buildCooldownLines(
  kinematics: PrinterEjectionKinematics,
  settings: FarmLoopSettings,
  warnings: DetachmentRiskWarning[],
): string[] {
  const dialect = kinematics.firmwareDialect;
  const lines: string[] = [
    '; ----- 1. MANDATORY COLD-NOZZLE & BED COOLDOWN -----',
    'M400 ; Wait for print moves to finish',
    'M104 S0 ; Turn off hotend before touching part',
    'M140 S0 ; Turn off heated bed',
  ];

  if (settings.naturalCooldownMin > 0) {
    lines.push(...buildCooldownFanLines(dialect, kinematics, false));
    lines.push(
      ...buildDwellLines(
        dialect,
        settings.naturalCooldownMin * 60,
        `Natural chamber cooldown (${settings.naturalCooldownMin}m)`,
      ),
    );
  }

  if (settings.cooldownFansOff) {
    lines.push(...buildCooldownFanLines(dialect, kinematics, false));
  } else {
    lines.push(...buildCooldownFanLines(dialect, kinematics, true));
  }

  if (settings.cooldownPlateLift && dialect === 'bambu') {
    const liftZ = Math.min(kinematics.travelLimitsMm.maxZ, 220);
    lines.push(`G90`, `G0 Z${fmt(liftZ)} F1500 ; Cooldown plate lift`);
  }

  if (settings.cooldownType === 'time') {
    lines.push(...buildDwellLines(dialect, settings.cooldownDurationSec, 'Timed bed cooldown'));
  } else {
    const targetC = Math.max(20, Math.min(65, Math.round(settings.cooldownTargetTempC)));
    const mat = settings.materialCode.toUpperCase();
    if ((mat.includes('PLA') && targetC > 42) || (mat.includes('PETG') && targetC > 52)) {
      warnings.push({
        code: 'high_cooldown_temp',
        severity: 'warn',
        messageVi: `Nhiệt độ chờ nguội (${targetC}°C) hơi cao đối với ${mat}: nhựa có thể vẫn bám chặt hoặc mềm khi đẩy.`,
        messageEn: `Cooldown target (${targetC}°C) is high for ${mat}: part may still adhere strongly or deform during push.`,
      });
    }

    if (dialect === 'elegoo_klipper') {
      lines.push(
        'TEMPERATURE_WAIT SENSOR=extruder MAXIMUM=65 ; Ensure cold nozzle',
        `TEMPERATURE_WAIT SENSOR=heater_bed MAXIMUM=${targetC} ; Wait bed <= ${targetC}C`,
      );
    } else if (dialect === 'bambu') {
      // NEVER emit M190 R on Bambu (causes HMS error). Use M190 S + safety dwell when < 40C.
      lines.push(`M190 S${targetC} ; Wait bed cooling (Bambu M190 S)`);
      if (targetC < 40) {
        lines.push('M400 S240 ; Safety dwell (Bambu exits M190 S early near 40-45C)');
      }
      lines.push('M140 S0 ; Ensure bed heater stays off');
    } else if (dialect === 'anycubic') {
      lines.push(`M190 R${targetC} ; Wait bed cool down`);
      lines.push('M140 S0');
    } else {
      lines.push(`M190 R${targetC}`, 'M140 S0');
    }
  }

  // Turn cooling fans back off after cooldown finishes
  lines.push(...buildCooldownFanLines(dialect, kinematics, false));
  return lines;
}

/**
 * Generates the safe 5-step kinematic push/sweep sequence + optional clearing passes.
 * Every lane lifts to `safeClearZ` BEFORE moving XY, descends into empty air behind the model,
 * switches to reduced acceleration (`M204 S800`), sweeps forward in Y, and lifts back to `safeClearZ`.
 */
function buildSweepMoves(
  kinematics: PrinterEjectionKinematics,
  passes: readonly SweepPass[],
  clearings: number,
  pushAccelMmS2: number,
  approachClearanceZMm: number,
  modelMaxZ: number,
  warnings: DetachmentRiskWarning[],
): { lines: string[]; simulatedPaths: SimulatedSweepSegment[] } {
  const lines: string[] = [];
  const simulatedPaths: SimulatedSweepSegment[] = [];
  const accel = Math.max(300, Math.min(2000, Math.round(pushAccelMmS2)));

  lines.push(
    '; ----- 2. SAFE 5-STEP TOOLHEAD PUSH SEQUENCE -----',
    'G90 ; Absolute positioning',
    'M83 ; Relative extruder',
    `M204 S${accel} ; Reduced safe acceleration for gentle push`,
  );

  const safeMaxZ = kinematics.travelLimitsMm.maxZ - 2;
  let laneCounter = 0;

  const emitSingleLane = (
    laneXRaw: number,
    startYRaw: number,
    endYRaw: number,
    pushZRaw: number,
    feedrate: number,
    passType: 'push' | 'clearing',
  ) => {
    const clampedZ = Math.max(
      MIN_SAFE_PUSH_HEIGHT_MM,
      Math.min(safeMaxZ - 5, Math.round(pushZRaw * 10) / 10),
    );
    if (pushZRaw < MIN_SAFE_PUSH_HEIGHT_MM) {
      warnings.push({
        code: 'push_height_clamped',
        severity: 'warn',
        messageVi: `Chiều cao đẩy ${pushZRaw}mm thấp hơn ngưỡng an toàn ${MIN_SAFE_PUSH_HEIGHT_MM}mm — đã tự động nâng lên ${clampedZ}mm.`,
        messageEn: `Push height ${pushZRaw}mm below safety floor ${MIN_SAFE_PUSH_HEIGHT_MM}mm — clamped to ${clampedZ}mm.`,
      });
    }

    const startY = Math.max(
      kinematics.safeSweepBoxMm.minY + 10,
      Math.min(kinematics.safeSweepBoxMm.maxY, startYRaw),
    );
    const endY = Math.max(kinematics.safeSweepBoxMm.minY, Math.min(startY - 8, endYRaw));

    const hitStart = isPointInKeepOutZone(laneXRaw, startY, kinematics.keepOutZonesMm);
    const hitEnd = isPointInKeepOutZone(laneXRaw, endY, kinematics.keepOutZonesMm);
    const safeX = clampXOutOfKeepOut(laneXRaw, endY, kinematics);
    if ((hitStart || hitEnd) && Math.abs(safeX - laneXRaw) > 0.5) {
      warnings.push({
        code: 'keep_out_overlap',
        severity: 'warn',
        messageVi: `Làn quét X=${laneXRaw}mm chạm vùng cấm (${(hitStart ?? hitEnd)?.label}) — đã tự dịch sang X=${safeX}mm.`,
        messageEn: `Sweep lane X=${laneXRaw}mm overlapped keep-out zone (${(hitStart ?? hitEnd)?.label}) — shifted to X=${safeX}mm.`,
      });
    }

    const safeClearZ = Math.min(safeMaxZ, Math.max(modelMaxZ + approachClearanceZMm, clampedZ + 20));

    // Step 1: Lift Z to safeClearZ BEFORE any XY motion
    lines.push(
      `; Lane ${laneCounter + 1} (${passType}) X=${fmt(safeX)} Z=${fmt(clampedZ)}`,
      `G0 Z${fmt(safeClearZ)} F3000`,
      // Step 2: Move XY behind part high in the air
      `G0 X${fmt(safeX)} Y${fmt(startY)} F9000`,
      // Step 3: Descend slowly into empty space behind part
      `G0 Z${fmt(clampedZ)} F1200`,
      // Step 4: Gentle forward sweep in Y
      `G1 X${fmt(safeX)} Y${fmt(endY)} F${feedrate}`,
      // Step 5: Slight Y retract then lift back to safeClearZ before next X move
      `G0 Y${fmt(Math.min(kinematics.safeSweepBoxMm.maxY, endY + 8))} F3000`,
      `G0 Z${fmt(safeClearZ)} F3000`,
    );

    simulatedPaths.push(
      {
        laneIndex: laneCounter,
        passType: 'approach',
        x1: safeX,
        y1: startY,
        z1: safeClearZ,
        x2: safeX,
        y2: startY,
        z2: safeClearZ,
        feedrateMmMin: 9000,
      },
      {
        laneIndex: laneCounter,
        passType: 'descend',
        x1: safeX,
        y1: startY,
        z1: safeClearZ,
        x2: safeX,
        y2: startY,
        z2: clampedZ,
        feedrateMmMin: 1200,
      },
      {
        laneIndex: laneCounter,
        passType: passType,
        x1: safeX,
        y1: startY,
        z1: clampedZ,
        x2: safeX,
        y2: endY,
        z2: clampedZ,
        feedrateMmMin: feedrate,
      },
      {
        laneIndex: laneCounter,
        passType: 'retract_lift',
        x1: safeX,
        y1: endY,
        z1: clampedZ,
        x2: safeX,
        y2: Math.min(kinematics.safeSweepBoxMm.maxY, endY + 8),
        z2: safeClearZ,
        feedrateMmMin: 3000,
      },
    );

    laneCounter++;
  };

  for (const pass of passes) {
    const feed = speedPresetToFeedrate(pass.speed);
    const startY = pass.startY ?? kinematics.safeSweepBoxMm.maxY;
    const endY = pass.endY ?? kinematics.safeSweepBoxMm.minY;
    for (const laneX of pass.xPositions) {
      emitSingleLane(laneX, startY, endY, pass.heightMm, feed, 'push');
    }
  }

  // Clearing passes (full-bed front-sweep using primary push height + fast-medium speed)
  if (clearings > 0 && passes.length > 0) {
    const baseHeight = Math.max(MIN_SAFE_PUSH_HEIGHT_MM, passes[0].heightMm);
    const uniqueLanes = Array.from(new Set(passes.flatMap((p) => p.xPositions)));
    for (let c = 0; c < clearings; c++) {
      for (const laneX of uniqueLanes) {
        emitSingleLane(
          laneX,
          kinematics.safeSweepBoxMm.maxY,
          kinematics.safeSweepBoxMm.minY,
          baseHeight,
          1800,
          'clearing',
        );
      }
    }
  }

  // Restore standard safe acceleration & optionally park at camera inspection spot
  lines.push('M204 S5000 ; Restore default acceleration');
  return { lines, simulatedPaths };
}

export function buildCooldownAndEjectionBlock(params: {
  kinematics: PrinterEjectionKinematics;
  settings: FarmLoopSettings;
  geometry: Pick<ModelGeometryStats, 'minX' | 'maxX' | 'minY' | 'maxY' | 'maxZ'>;
  includeRehomeForNextLoop?: boolean;
}): {
  lines: string[];
  warnings: DetachmentRiskWarning[];
  simulatedPaths: SimulatedSweepSegment[];
} {
  const { kinematics, settings, geometry, includeRehomeForNextLoop } = params;
  const warnings: DetachmentRiskWarning[] = [];

  if (settings.detachmentMode === 'lift' && !kinematics.supportsLiftMode) {
    throw new Error(
      `Lift mode is only supported on bed-slinger Bambu A-series printers, not ${kinematics.brand}/${kinematics.model}`,
    );
  }

  const lines: string[] = [
    '; ================================================================',
    `; FARMLOOP AUTO-EJECTION BLOCK (${settings.stage.toUpperCase()} / ${settings.detachmentMode.toUpperCase()})`,
    '; ================================================================',
  ];

  // 1. Cooldown
  lines.push(...buildCooldownLines(kinematics, settings, warnings));

  // 2. Optional Stage 1 / Stage 2 hardware actuation preamble
  if (settings.stage === 'stage_2') {
    const pressDepth = Math.max(0, Math.min(3.0, settings.triggerCalibrationMm));
    const triggerY = Math.max(kinematics.safeSweepBoxMm.minY, kinematics.safeSweepBoxMm.maxY - 2);
    const triggerX = clampXOutOfKeepOut(kinematics.buildVolumeMm.x - 10, triggerY, kinematics);
    const pressZ = Math.min(kinematics.travelLimitsMm.maxZ - 2, Math.max(20, geometry.maxZ + 25));
    lines.push(
      '; ----- STAGE 2 MECHANICAL LIMIT-SWITCH TRIGGER -----',
      'G90',
      `G0 Z${fmt(pressZ)} F3000`,
      `G0 X${fmt(triggerX)} Y${fmt(triggerY)} F9000`,
      `G0 Y${fmt(Math.min(kinematics.travelLimitsMm.maxY, triggerY + pressDepth))} F900 ; Trigger calibration +${fmt(pressDepth)}mm`,
      ...buildDwellLines(kinematics.firmwareDialect, 12, 'Wait Stage 2 door & plate bender cycle'),
    );
  }

  // 3. Toolhead Push or A-series Lift Sweep
  const passes: SweepPass[] =
    settings.sweepConfig.pushes.length > 0
      ? settings.sweepConfig.pushes
      : [
          {
            xPositions: [clampXOutOfKeepOut((geometry.minX + geometry.maxX) / 2, geometry.minY, kinematics)],
            heightMm: Math.max(MIN_SAFE_PUSH_HEIGHT_MM, settings.pushHeightMm),
            speed: 'medium',
            startY: Math.min(
              kinematics.safeSweepBoxMm.maxY,
              geometry.maxY + kinematics.toolheadBackClearanceMm,
            ),
            endY: kinematics.safeSweepBoxMm.minY,
          },
        ];

  const sweep = buildSweepMoves(
    kinematics,
    passes,
    settings.sweepConfig.clearings,
    settings.sweepConfig.pushAccelMmS2,
    settings.sweepConfig.approachClearanceZMm,
    geometry.maxZ,
    warnings,
  );
  lines.push(...sweep.lines);

  if (includeRehomeForNextLoop && settings.rehomeXYAfterEject) {
    lines.push('G28 X Y ; Re-home XY before next loop');
  } else {
    // Park head at rear center so built-in camera has unobstructed view of the build plate
    lines.push(
      `G0 X${fmt(kinematics.cameraParkPosMm.x)} Y${fmt(kinematics.cameraParkPosMm.y)} F9000 ; Park out of camera view`,
    );
  }

  lines.push('; ================================================================');
  return { lines, warnings, simulatedPaths: sweep.simulatedPaths };
}

/**
 * Generates a ZERO-HEATER Dry-Run sweep G-code file so operators can physically test
 * XY/Z push clearance on an empty bed before running real loops.
 */
export function buildDryRunSweepGcode(
  kinematics: PrinterEjectionKinematics,
  settings: FarmLoopSettings,
  geometry?: Pick<ModelGeometryStats, 'maxZ'>,
): string {
  const warnings: DetachmentRiskWarning[] = [];
  const sweep = buildSweepMoves(
    kinematics,
    settings.sweepConfig.pushes,
    settings.sweepConfig.clearings,
    settings.sweepConfig.pushAccelMmS2,
    settings.sweepConfig.approachClearanceZMm,
    geometry?.maxZ ?? settings.pushHeightMm + 10,
    warnings,
  );

  return [
    `; badee_target_brand = ${kinematics.brand}`,
    `; badee_target_model = ${kinematics.model}`,
    '; FARMLOOP DRY-RUN MECHANICAL SWEEP TEST (ZERO HEATERS)',
    'M104 S0 ; Safety: hotend OFF',
    'M140 S0 ; Safety: bed OFF',
    'G90',
    'M83',
    'G28 ; Home all axes before dry-run',
    ...sweep.lines,
    `G0 X${fmt(kinematics.cameraParkPosMm.x)} Y${fmt(kinematics.cameraParkPosMm.y)} F9000`,
    'M84 ; Disable steppers',
  ].join('\n');
}

/**
 * Generates a targeted cold-bed re-sweep G-code focused ONLY on dirty clusters
 * detected by the printer camera, with keep-out clamping and camera-park finish.
 */
export function buildTargetedResweepGcode(
  kinematics: PrinterEjectionKinematics,
  dirtyClusters: readonly DirtyCluster[],
  opts: { pushHeightMm: number; pushAccelMmS2: number; speed: SweepSpeedPreset },
): { gcodeText: string; passes: SweepPass[]; warnings: DetachmentRiskWarning[] } {
  const warnings: DetachmentRiskWarning[] = [];
  const safeHeight = Math.max(MIN_SAFE_PUSH_HEIGHT_MM, opts.pushHeightMm);

  const passes: SweepPass[] = dirtyClusters.slice(0, 6).map((cluster) => {
    const halfW = cluster.widthMm / 2;
    const laneStep = Math.max(18, Math.round(kinematics.toolheadPusherWidthMm * 0.75));
    const lanes: number[] = [];
    if (cluster.widthMm <= kinematics.toolheadPusherWidthMm * 0.85) {
      lanes.push(clampXOutOfKeepOut(cluster.centerXMm, cluster.minYMm, kinematics));
    } else {
      const startX = cluster.centerXMm - halfW + 10;
      const endX = cluster.centerXMm + halfW - 10;
      const count = Math.min(4, Math.max(2, Math.ceil((endX - startX) / laneStep) + 1));
      for (let i = 0; i < count; i++) {
        const t = i / (count - 1);
        const x = clampXOutOfKeepOut(startX + (endX - startX) * t, cluster.minYMm, kinematics);
        if (!lanes.some((l) => Math.abs(l - x) < 6)) lanes.push(x);
      }
    }

    const startY = Math.min(
      kinematics.safeSweepBoxMm.maxY,
      cluster.maxYMm + kinematics.toolheadBackClearanceMm,
    );
    const endY = kinematics.safeSweepBoxMm.minY;

    return {
      xPositions: lanes,
      heightMm: safeHeight,
      speed: opts.speed,
      startY: Math.round(startY * 10) / 10,
      endY: Math.round(endY * 10) / 10,
    };
  });

  const sweep = buildSweepMoves(
    kinematics,
    passes,
    0,
    opts.pushAccelMmS2,
    kinematics.approachClearanceZMm,
    safeHeight + 12,
    warnings,
  );

  const gcodeText = [
    `; badee_target_brand = ${kinematics.brand}`,
    `; badee_target_model = ${kinematics.model}`,
    `; FARMLOOP CAMERA-TARGETED RE-SWEEP (${passes.length} dirty cluster(s))`,
    'M104 S0 ; Safety: hotend OFF',
    'M140 S0 ; Safety: bed OFF',
    'G90',
    'M83',
    'G28 X Y ; Home XY before targeted sweep',
    ...sweep.lines,
    `G0 X${fmt(kinematics.cameraParkPosMm.x)} Y${fmt(kinematics.cameraParkPosMm.y)} F9000 ; Park out of camera view`,
    'M84',
  ].join('\n');

  return { gcodeText, passes, warnings };
}
