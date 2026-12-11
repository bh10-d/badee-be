import { getBambuModelDef } from '../adapters/bambu/bambu-catalog';
import { type HardwareSpecsOverride, resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import type {
  DetachmentRiskWarning,
  EjectionStage,
  FarmLoopSettings,
  FirmwareDialect,
  KeepOutZoneMm,
  ModelGeometryStats,
  PrinterEjectionKinematics,
} from './farmloop.types';

const DEFAULT_PUSHER_WIDTH_MM = 36;
const DEFAULT_BACK_CLEARANCE_MM = 28;
const DEFAULT_APPROACH_CLEARANCE_Z_MM = 25;

export function resolveFirmwareDialect(brand: string, model: string): FirmwareDialect {
  const b = brand.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (b === 'elegoo') return 'elegoo_klipper';
  if (b === 'bambu') return 'bambu';
  if (b === 'anycubic' || m.includes('kobra')) return 'anycubic';
  if (b === 'flashforge' || m.includes('creator-5')) return 'flashforge';
  return 'generic';
}

/**
 * Resolves exact kinematics, keep-out zones, fan capabilities, and safe XY push boundaries
 * for a printer model using Hardware Specs + Bambu Catalog as the Single Source of Truth.
 */
export function resolvePrinterEjectionKinematics(
  brand: string,
  model: string,
  hwSpecsOverride?: HardwareSpecsOverride | null,
): PrinterEjectionKinematics {
  const normBrand = brand.trim().toLowerCase();
  const normModel = model.trim().toLowerCase();
  const specs = resolvePrinterHardwareSpecs(normBrand, normModel, null, hwSpecsOverride);
  const dialect = resolveFirmwareDialect(normBrand, normModel);
  const bx = specs.buildVolumeMm.x;
  const by = specs.buildVolumeMm.y;

  let arch: 'i3' | 'core_xy' = 'core_xy';
  let enclosed = true;
  let supportsLiftMode = false;
  let supportsAuxFan = true;
  let supportsCaseFan = true;
  let stage1MaxPartHeightMm: number | null = 200;
  const keepOutZonesMm: KeepOutZoneMm[] = [];

  if (dialect === 'bambu') {
    const def = getBambuModelDef(normModel);
    arch = def.arch;
    enclosed = def.enclosed;
    supportsLiftMode = def.series === 'a';
    supportsAuxFan = def.capabilities.auxFan;
    supportsCaseFan = def.capabilities.caseFan;
    stage1MaxPartHeightMm = def.series === 'p' || def.series === 'x' ? 200 : null;
    if (def.series === 'p' || def.series === 'x') {
      keepOutZonesMm.push({
        id: 'bambu_cutter_front_left',
        label: 'Filament cutter lever (front-left)',
        minX: -10,
        maxX: 28,
        minY: -10,
        maxY: 28,
      });
    }
    if (def.series === 'a') {
      keepOutZonesMm.push({
        id: 'bambu_a_wipe_rear',
        label: 'Nozzle wiper & purge flick zone',
        minX: -50,
        maxX: 25,
        minY: by - 12,
        maxY: by + 15,
      });
    }
  } else if (dialect === 'elegoo_klipper') {
    arch = 'core_xy';
    enclosed = true;
    supportsLiftMode = false;
    supportsAuxFan = true;
    supportsCaseFan = true;
    stage1MaxPartHeightMm = 200;
    keepOutZonesMm.push(
      {
        id: 'elegoo_front_purge',
        label: 'Front purge strip clearance',
        minX: 0,
        maxX: 20,
        minY: -10,
        maxY: 12,
      },
      {
        id: 'elegoo_rear_chute',
        label: 'Rear cutter / poop chute',
        minX: bx - 70,
        maxX: bx + 10,
        minY: by - 16,
        maxY: by + 15,
      },
    );
  } else if (dialect === 'anycubic') {
    arch = 'i3';
    enclosed = false;
    supportsLiftMode = false;
    supportsAuxFan = false;
    supportsCaseFan = false;
    stage1MaxPartHeightMm = null;
    keepOutZonesMm.push({
      id: 'anycubic_left_wiper',
      label: 'Left poop-chute / wiper park',
      minX: -25,
      maxX: 18,
      minY: -15,
      maxY: 45,
    });
  } else if (dialect === 'flashforge') {
    arch = 'core_xy';
    enclosed = normModel !== 'creator-5';
    supportsLiftMode = false;
    supportsAuxFan = true;
    supportsCaseFan = true;
    stage1MaxPartHeightMm = 200;
    keepOutZonesMm.push({
      id: 'flashforge_toolchanger_rear_dock',
      label: 'Multi-toolhead rear dock & wiper clearance',
      minX: 0,
      maxX: bx,
      minY: by - 14,
      maxY: by + 15,
    });
  } else {
    arch = 'core_xy';
    enclosed = false;
    supportsAuxFan = false;
    supportsCaseFan = false;
    stage1MaxPartHeightMm = null;
  }

  const safeSweepBoxMm = {
    minX: Math.max(8, Math.round(bx * 0.04)),
    maxX: Math.min(bx - 8, Math.round(bx * 0.96)),
    minY: 2,
    maxY: Math.min(specs.travelLimitsMm.maxY, by - 4),
  };

  return {
    brand: normBrand,
    model: normModel,
    arch,
    enclosed,
    firmwareDialect: dialect,
    buildVolumeMm: { ...specs.buildVolumeMm },
    travelLimitsMm: { ...specs.travelLimitsMm },
    safeSweepBoxMm,
    keepOutZonesMm,
    toolheadPusherWidthMm: DEFAULT_PUSHER_WIDTH_MM,
    toolheadBackClearanceMm: DEFAULT_BACK_CLEARANCE_MM,
    approachClearanceZMm: DEFAULT_APPROACH_CLEARANCE_Z_MM,
    cameraParkPosMm: {
      x: Math.round(bx * 0.5),
      y: Math.min(safeSweepBoxMm.maxY, Math.round(by * 0.92)),
      zOffsetMm: 35,
    },
    supportsLiftMode,
    supportsAuxFan,
    supportsCaseFan,
    stage1MaxPartHeightMm,
    thermalLimits: {
      maxNozzleTemp: specs.thermalLimits.maxNozzleTemp,
      maxBedTemp: specs.thermalLimits.maxBedTemp,
    },
  };
}

export function isPointInKeepOutZone(
  x: number,
  y: number,
  zones: readonly KeepOutZoneMm[],
): KeepOutZoneMm | null {
  for (const z of zones) {
    if (x >= z.minX && x <= z.maxX && y >= z.minY && y <= z.maxY) {
      return z;
    }
  }
  return null;
}

export function clampXOutOfKeepOut(x: number, y: number, kinematics: PrinterEjectionKinematics): number {
  let clamped = Math.max(kinematics.safeSweepBoxMm.minX, Math.min(kinematics.safeSweepBoxMm.maxX, x));
  const hit = isPointInKeepOutZone(clamped, y, kinematics.keepOutZonesMm);
  if (hit) {
    const candidates: number[] = [];
    const leftCand = hit.minX - 2;
    const rightCand = hit.maxX + 2;
    if (
      leftCand >= kinematics.safeSweepBoxMm.minX &&
      !isPointInKeepOutZone(leftCand, y, kinematics.keepOutZonesMm)
    ) {
      candidates.push(leftCand);
    }
    if (
      rightCand <= kinematics.safeSweepBoxMm.maxX &&
      !isPointInKeepOutZone(rightCand, y, kinematics.keepOutZonesMm)
    ) {
      candidates.push(rightCand);
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => Math.abs(a - clamped) - Math.abs(b - clamped));
      clamped = candidates[0];
    }
  }
  return Math.round(clamped * 10) / 10;
}

/**
 * Generates safe default X sweep lanes, push height, cooldown target, and hardware risk warnings
 * tailored to the model's real 3D footprint and the target printer's kinematics.
 */
export function computeSafeAutoSweepPlan(
  kinematics: PrinterEjectionKinematics,
  geometry: Pick<
    ModelGeometryStats,
    | 'minX'
    | 'maxX'
    | 'minY'
    | 'maxY'
    | 'maxZ'
    | 'widthMm'
    | 'depthMm'
    | 'heightMm'
    | 'footprintAreaMm2'
    | 'hasBrimOrRaft'
  >,
  stage: EjectionStage = 'push_only',
  materialCode = 'PLA',
): { settings: FarmLoopSettings; warnings: DetachmentRiskWarning[] } {
  const warnings: DetachmentRiskWarning[] = [];
  const mat = materialCode.trim().toUpperCase();

  if (geometry.heightMm < 3.0) {
    warnings.push({
      code: 'flat_part_too_thin',
      severity: 'critical',
      messageVi: `Mẫu quá mỏng (${geometry.heightMm.toFixed(1)}mm < 3.0mm): đầu đẩy có nguy cơ trượt qua đỉnh hoặc cào tấm PEI. Không nên đẩy tự động.`,
      messageEn: `Part is too thin (${geometry.heightMm.toFixed(1)}mm < 3.0mm): pusher risks riding over or scraping PEI. Do not auto-eject.`,
    });
  }

  if (geometry.hasBrimOrRaft) {
    warnings.push({
      code: 'brim_or_raft_detected',
      severity: 'warn',
      messageVi: 'Phát hiện Brim/Raft trong G-code: lực bám bàn cao, dễ kẹt khi đẩy chỉ bằng đầu in.',
      messageEn: 'Brim/Raft detected in G-code: stronger bed adhesion increases ejection jam risk.',
    });
  }

  if (geometry.footprintAreaMm2 > 14_000 && stage === 'push_only') {
    warnings.push({
      code: 'large_footprint_adhesion',
      severity: 'warn',
      messageVi: `Diện tích đáy lớn (~${Math.round(geometry.footprintAreaMm2 / 100)} cm²): cần chờ bàn nguội hẳn (<=30°C với PLA) trước khi đẩy.`,
      messageEn: `Large base footprint (~${Math.round(geometry.footprintAreaMm2 / 100)} cm²): wait for full bed cooldown (<=30°C PLA) before pushing.`,
    });
  }

  if (
    stage === 'stage_1' &&
    kinematics.stage1MaxPartHeightMm !== null &&
    geometry.maxZ > kinematics.stage1MaxPartHeightMm
  ) {
    warnings.push({
      code: 'exceeds_stage1_height',
      severity: 'critical',
      messageVi: `Chiều cao mẫu (${geometry.maxZ.toFixed(1)}mm) vượt giới hạn Stage 1 (${kinematics.stage1MaxPartHeightMm}mm) trên dòng ${kinematics.model.toUpperCase()}.`,
      messageEn: `Model height (${geometry.maxZ.toFixed(1)}mm) exceeds Stage 1 limit (${kinematics.stage1MaxPartHeightMm}mm) on ${kinematics.model.toUpperCase()}.`,
    });
  }

  const desiredStagingY = geometry.maxY + kinematics.toolheadBackClearanceMm;
  if (desiredStagingY > kinematics.safeSweepBoxMm.maxY) {
    warnings.push({
      code: 'rear_clearance_tight',
      severity: 'warn',
      messageVi: `Mẫu đặt sát mép sau (maxY=${geometry.maxY.toFixed(1)}mm): khoảng trống hạ đầu đẩy phía sau hẹp, cần kiểm tra bằng Dry-Run.`,
      messageEn: `Model sits near rear edge (maxY=${geometry.maxY.toFixed(1)}mm): tight rear approach clearance — verify with Dry-Run.`,
    });
  }

  // Safe push height: hard floor 2.0mm, normally 35% of model height capped at [2.5 .. min(maxZ - 1.5, 25)]
  const upperSafe = Math.max(2.5, Math.min(25, geometry.maxZ - 1.5));
  const rawPushZ = Math.round(geometry.maxZ * 0.35 * 2) / 2;
  const pushHeightMm = Math.max(2.5, Math.min(upperSafe, rawPushZ));

  // Compute centered X sweep lanes covering [minX..maxX] with 75% pusher width overlap
  const stepX = Math.max(18, Math.round(kinematics.toolheadPusherWidthMm * 0.75));
  const centerX = (geometry.minX + geometry.maxX) / 2;
  const xPositions: number[] = [];

  if (geometry.widthMm <= kinematics.toolheadPusherWidthMm * 0.9) {
    xPositions.push(clampXOutOfKeepOut(centerX, geometry.minY, kinematics));
  } else {
    const startX = geometry.minX + kinematics.toolheadPusherWidthMm * 0.35;
    const endX = geometry.maxX - kinematics.toolheadPusherWidthMm * 0.35;
    const lanesCount = Math.min(5, Math.max(2, Math.ceil((endX - startX) / stepX) + 1));
    for (let i = 0; i < lanesCount; i++) {
      const t = lanesCount === 1 ? 0.5 : i / (lanesCount - 1);
      const rawX = startX + (endX - startX) * t;
      const safeX = clampXOutOfKeepOut(rawX, Math.max(2, geometry.minY), kinematics);
      if (!xPositions.some((p) => Math.abs(p - safeX) < 8)) {
        xPositions.push(safeX);
      }
    }
    if (xPositions.length === 0) {
      xPositions.push(clampXOutOfKeepOut(centerX, Math.max(2, geometry.minY), kinematics));
    }
  }

  const startY = Math.min(
    kinematics.safeSweepBoxMm.maxY,
    Math.max(geometry.maxY + kinematics.toolheadBackClearanceMm, geometry.maxY + 12),
  );
  const endY = Math.max(kinematics.safeSweepBoxMm.minY, Math.min(10, Math.round(geometry.minY * 0.5)));

  const defaultCooldownTemp = mat.includes('PETG')
    ? 38
    : mat.includes('ABS') || mat.includes('ASA')
      ? 45
      : 30;
  if (kinematics.firmwareDialect === 'bambu' && defaultCooldownTemp < 40) {
    warnings.push({
      code: 'bambu_early_m190_exit',
      severity: 'info',
      messageVi:
        'Firmware Bambu có thể thoát M190 sớm ở ~40–45°C — hệ thống tự chèn thêm thời gian chờ nguội M400 S240 để bảo vệ đầu đẩy.',
      messageEn:
        'Bambu firmware may exit M190 early around 40–45°C — an extra M400 S240 cooldown dwell is injected automatically.',
    });
  }

  const settings: FarmLoopSettings = {
    stage,
    detachmentMode: 'push',
    materialCode: mat,
    cooldownType: 'temperature',
    cooldownTargetTempC: defaultCooldownTemp,
    cooldownDurationSec: 240,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm,
    sweepConfig: {
      pushes: [
        {
          xPositions,
          heightMm: pushHeightMm,
          speed: 'medium',
          startY: Math.round(startY * 10) / 10,
          endY: Math.round(endY * 10) / 10,
        },
      ],
      clearings: 1,
      pushAccelMmS2: 800,
      approachClearanceZMm: kinematics.approachClearanceZMm,
    },
    bedTempOverrideC: null,
    zOffsetMm: 0,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    rehomeXYAfterEject: true,
  };

  return { settings, warnings };
}
