import { Injectable } from '@nestjs/common';
import type { PrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import {
  type GcodeValidationLimits,
  type GcodeValidationResult,
  GcodeValidatorService,
} from '../../rentals/gcode-validator.service';
import type { SlicerSettingsDto } from '../../slicer/slicer.schemas';

/**
 * 3-Tier Backend Hardware Safety Gate (Master Plan V2 — Phase 1.3).
 *
 * Strictly separates:
 *   - hardware_absolute_limit   (hard block / safety clamp — NEVER overridable by LLM or community knowledge)
 *   - calibrated_operating_limit (protected calibrated machine/material operating bounds)
 *   - quality_recommendation     (advisory warning — never blocks slicing/printing)
 *
 * Also separates volumetric speeds cleanly:
 *   - presetNominalVolumetricMm3S = layerHeight * lineWidth * presetSpeed
 *   - orcaEffectiveVolumetricMm3S = min(presetNominal, filament_max_volumetric_speed)
 *   - physicalAchievableMm3S      = null unless empirically measured from telemetry/G-code
 *   A configuration is NEVER rejected solely because h*w*v_preset > maxVolumetricFlow when
 *   filament_max_volumetric_speed constrains OrcaSlicer's effective speed below hardware limits.
 */

export type SafetyTier = 'parameter' | 'cross_parameter' | 'final_gcode';
export type SafetyCategory =
  | 'hardware_absolute_limit'
  | 'calibrated_operating_limit'
  | 'quality_recommendation';
export type SafetySeverity = 'block' | 'clamp' | 'warning';

export interface SafetyFinding {
  tier: SafetyTier;
  category: SafetyCategory;
  severity: SafetySeverity;
  code: string;
  parameter?: string;
  message: string;
  measuredValue?: unknown;
  limitValue?: unknown;
}

export interface VolumetricFlowBreakdown {
  presetNominalVolumetricMm3S: number | null;
  orcaMaxVolumetricCapMm3S: number | null;
  orcaEffectiveVolumetricMm3S: number | null;
  hotendAbsoluteMaxVolumetricMm3S: number;
  physicalAchievableMm3S: number | null;
  cappedByOrca: boolean;
}

export interface ThreeTierSafetyReport {
  safe: boolean;
  blocked: boolean;
  findings: SafetyFinding[];
  volumetricBreakdown: VolumetricFlowBreakdown;
  finalGcodeValidation: GcodeValidationResult | null;
}

const DANGEROUS_CUSTOM_GCODE_RE =
  /\b(M500|M502|M301|M303|M304|M997|M112|M906|M907|M92|M206|M428|G29|FIRMWARE_RESTART|RESTART|SAVE_CONFIG|PID_CALIBRATE|SHUTDOWN|SET_TMC_CURRENT|STEPPER_BUZZ|SDCARD_RESET_FILE)\b/i;

function numOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const raw = Array.isArray(v) ? v[0] : v;
  const n = typeof raw === 'number' ? raw : Number(String(raw).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function resolveHotendVolumetricCeiling(brand?: string, model?: string): number {
  const b = (brand ?? '').toLowerCase();
  const m = (model ?? '').toLowerCase();
  if (b === 'anycubic' && m.includes('kobra')) return 24;
  if (b === 'bambu' && (m.startsWith('h2') || m.startsWith('x1') || m.startsWith('p2'))) return 36;
  if (b === 'bambu') return 28;
  if (b === 'flashforge') return 35;
  return 32;
}

@Injectable()
export class HardwareSafetyGateService {
  constructor(private readonly gcodeValidator: GcodeValidatorService) {}

  /**
   * Tier 1: Parameter Validation — validates every requested temperature, speed,
   * acceleration, retraction, layer action, and temp tower step against hardware absolute limits.
   */
  validateParameters(
    settings: SlicerSettingsDto,
    specs: PrinterHardwareSpecs,
    opts?: {
      printerBrand?: string;
      printerModel?: string;
      calibratedLimits?: {
        maxVolumetricMm3S?: number | null;
        optimalNozzleTempC?: number | null;
        optimalBedTempC?: number | null;
      };
    },
  ): SafetyFinding[] {
    const findings: SafetyFinding[] = [];
    const maxNoz = specs.thermalLimits.maxNozzleTemp;
    const maxBed = specs.thermalLimits.maxBedTemp;
    const maxChamber = specs.thermalLimits.maxChamberTemp;
    const maxAccel = specs.motionLimits.maxAccelMmS2;

    const epFil = settings.elegooProfiles?.filament ?? {};
    const epProc = settings.elegooProfiles?.process ?? {};
    const epMach = settings.elegooProfiles?.machine ?? {};

    const checkNoz = (param: string, raw: unknown) => {
      const val = numOf(raw);
      if (raw !== undefined && val === null) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: 'block',
          code: 'MALFORMED_TEMPERATURE',
          parameter: param,
          message: `${param} has non-finite value (${String(raw)})`,
          measuredValue: raw,
        });
        return;
      }
      if (val !== null && (val < 0 || val > maxNoz)) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: val < 0 ? 'block' : 'clamp',
          code: 'NOZZLE_TEMP_EXCEEDS_HARDWARE',
          parameter: param,
          message: `${param} (${val}°C) outside hardware limit [0..${maxNoz}°C]`,
          measuredValue: val,
          limitValue: maxNoz,
        });
      }
    };

    const checkBed = (param: string, raw: unknown) => {
      const val = numOf(raw);
      if (raw !== undefined && val === null) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: 'block',
          code: 'MALFORMED_TEMPERATURE',
          parameter: param,
          message: `${param} has non-finite value (${String(raw)})`,
          measuredValue: raw,
        });
        return;
      }
      if (val !== null && (val < 0 || val > maxBed)) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: val < 0 ? 'block' : 'clamp',
          code: 'BED_TEMP_EXCEEDS_HARDWARE',
          parameter: param,
          message: `${param} (${val}°C) outside hardware limit [0..${maxBed}°C]`,
          measuredValue: val,
          limitValue: maxBed,
        });
      }
    };

    checkNoz('nozzleTemp', settings.nozzleTemp);
    checkNoz('elegooProfiles.filament.nozzle_temperature', epFil.nozzle_temperature);
    checkNoz(
      'elegooProfiles.filament.nozzle_temperature_initial_layer',
      epFil.nozzle_temperature_initial_layer,
    );
    checkBed('bedTemp', settings.bedTemp);
    for (const k of [
      'hot_plate_temp',
      'hot_plate_temp_initial_layer',
      'textured_plate_temp',
      'textured_plate_temp_initial_layer',
      'cool_plate_temp',
      'cool_plate_temp_initial_layer',
      'eng_plate_temp',
      'eng_plate_temp_initial_layer',
      'supertack_plate_temp',
      'supertack_plate_temp_initial_layer',
    ]) {
      checkBed(`elegooProfiles.filament.${k}`, epFil[k]);
    }

    const chamberTemp = numOf(epFil.chamber_temperature);
    if (chamberTemp !== null && chamberTemp > maxChamber) {
      findings.push({
        tier: 'parameter',
        category: 'hardware_absolute_limit',
        severity: maxChamber === 0 ? 'block' : 'clamp',
        code: 'CHAMBER_TEMP_EXCEEDS_HARDWARE',
        parameter: 'elegooProfiles.filament.chamber_temperature',
        message:
          maxChamber === 0
            ? `Chamber heating (${chamberTemp}°C) is unsupported on ${opts?.printerBrand ?? 'target'}/${opts?.printerModel ?? 'printer'}`
            : `Chamber temp (${chamberTemp}°C) exceeds hardware limit (${maxChamber}°C)`,
        measuredValue: chamberTemp,
        limitValue: maxChamber,
      });
    }

    for (const [idx, pf] of (settings.projectFilaments ?? []).entries()) {
      checkNoz(`projectFilaments[${idx}].nozzleTemp`, pf.nozzleTemp);
      checkNoz(`projectFilaments[${idx}].firstNozzleTemp`, pf.firstNozzleTemp);
      checkBed(`projectFilaments[${idx}].bedTemp`, pf.bedTemp);
      checkBed(`projectFilaments[${idx}].firstBedTemp`, pf.firstBedTemp);
    }

    for (const [idx, st] of (settings.tempTowerSteps ?? []).entries()) {
      const tempVal = st.tempC ?? st.nozzleTemp;
      checkNoz(`tempTowerSteps[${idx}].tempC`, tempVal);
      if (!Number.isFinite(st.zMm) || st.zMm < 0 || st.zMm > specs.buildVolumeMm.z) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: 'block',
          code: 'TEMP_TOWER_Z_OUT_OF_BOUNDS',
          parameter: `tempTowerSteps[${idx}].zMm`,
          message: `Temp tower Z=${st.zMm}mm exceeds printable height (${specs.buildVolumeMm.z}mm)`,
          measuredValue: st.zMm,
          limitValue: specs.buildVolumeMm.z,
        });
      }
    }

    // Acceleration ceilings
    for (const k of [
      'default_acceleration',
      'outer_wall_acceleration',
      'inner_wall_acceleration',
      'sparse_infill_acceleration',
      'top_surface_acceleration',
      'travel_acceleration',
      'initial_layer_acceleration',
    ]) {
      const a = numOf(epProc[k]);
      if (a !== null && a > maxAccel) {
        findings.push({
          tier: 'parameter',
          category: 'hardware_absolute_limit',
          severity: 'clamp',
          code: 'ACCEL_EXCEEDS_HARDWARE',
          parameter: `elegooProfiles.process.${k}`,
          message: `${k} (${a} mm/s²) exceeds hardware ceiling (${maxAccel} mm/s²)`,
          measuredValue: a,
          limitValue: maxAccel,
        });
      }
    }

    // Retraction sanity
    const retractLen = numOf(epFil.filament_retraction_length ?? epMach.retraction_length);
    if (retractLen !== null && (retractLen < 0 || retractLen > 12)) {
      findings.push({
        tier: 'parameter',
        category: 'hardware_absolute_limit',
        severity: 'block',
        code: 'RETRACTION_OUT_OF_RANGE',
        parameter: 'retraction_length',
        message: `Retraction length ${retractLen}mm is outside physical bounds [0..12mm]`,
        measuredValue: retractLen,
        limitValue: 12,
      });
    }

    // Layer actions custom G-code sanitization
    for (const [idx, act] of (settings.layerActions ?? []).entries()) {
      const actionType = act.type ?? act.kind;
      if (actionType === 'custom' && typeof act.gcode === 'string') {
        const match = DANGEROUS_CUSTOM_GCODE_RE.exec(act.gcode);
        if (match) {
          findings.push({
            tier: 'parameter',
            category: 'hardware_absolute_limit',
            severity: 'block',
            code: 'DANGEROUS_LAYER_ACTION_GCODE',
            parameter: `layerActions[${idx}].gcode`,
            message: `Custom layer action at layer ${act.layer} contains forbidden command "${match[1].toUpperCase()}"`,
            measuredValue: match[1].toUpperCase(),
          });
        }
      }
    }

    // Calibrated operating bounds comparison (warning, never overwrites hardware limit)
    if (opts?.calibratedLimits?.optimalNozzleTempC != null) {
      const activeNoz = numOf(epFil.nozzle_temperature) ?? settings.nozzleTemp;
      const calNoz = opts.calibratedLimits.optimalNozzleTempC;
      if (Math.abs(activeNoz - calNoz) > 15) {
        findings.push({
          tier: 'parameter',
          category: 'calibrated_operating_limit',
          severity: 'warning',
          code: 'DEVIATES_FROM_CALIBRATED_NOZZLE_TEMP',
          parameter: 'nozzle_temperature',
          message: `Active nozzle temperature (${activeNoz}°C) deviates >15°C from calibrated optimum (${calNoz}°C)`,
          measuredValue: activeNoz,
          limitValue: calNoz,
        });
      }
    }

    return findings;
  }

  /**
   * Tier 2: Cross-Parameter Validation — checks geometric & physical interactions
   * (nozzle vs layer height, nozzle vs line width, material vs enclosure, and Orca-capped volumetric flow).
   */
  validateCrossParameters(
    settings: SlicerSettingsDto,
    specs: PrinterHardwareSpecs,
    opts?: { printerBrand?: string; printerModel?: string },
  ): { findings: SafetyFinding[]; volumetricBreakdown: VolumetricFlowBreakdown } {
    const findings: SafetyFinding[] = [];
    const epMach = settings.elegooProfiles?.machine ?? {};
    const epProc = settings.elegooProfiles?.process ?? {};
    const epFil = settings.elegooProfiles?.filament ?? {};

    const nozzleDia = numOf(epMach.nozzle_diameter) ?? 0.4;
    const layerHeight = numOf(epProc.layer_height) ?? settings.layerHeightMm ?? 0.2;
    const firstLayerHeight =
      numOf(epProc.initial_layer_print_height) ?? settings.firstLayerHeightMm ?? layerHeight;
    const lineWidth = numOf(epProc.line_width) ?? Math.round(nozzleDia * 1.05 * 100) / 100;
    const outerSpeed = numOf(epProc.outer_wall_speed) ?? settings.printSpeedMmS ?? 150;
    const infillSpeed = numOf(epProc.sparse_infill_speed) ?? outerSpeed;
    const maxPresetSpeed = Math.max(outerSpeed, infillSpeed);

    // 1. Layer height vs nozzle diameter (physical extrusion limit <= 80% nozzle diameter)
    const maxSafeLh = Math.round(nozzleDia * 0.8 * 1000) / 1000;
    const minSafeLh = Math.round(nozzleDia * 0.15 * 1000) / 1000;
    if (layerHeight > maxSafeLh + 0.001) {
      findings.push({
        tier: 'cross_parameter',
        category: 'hardware_absolute_limit',
        severity: 'block',
        code: 'LAYER_HEIGHT_EXCEEDS_NOZZLE_RATIO',
        parameter: 'layer_height',
        message: `Layer height ${layerHeight}mm exceeds 80% of ${nozzleDia}mm nozzle (${maxSafeLh}mm max)`,
        measuredValue: layerHeight,
        limitValue: maxSafeLh,
      });
    } else if (layerHeight < minSafeLh - 0.001) {
      findings.push({
        tier: 'cross_parameter',
        category: 'quality_recommendation',
        severity: 'warning',
        code: 'LAYER_HEIGHT_BELOW_NOZZLE_MIN',
        parameter: 'layer_height',
        message: `Layer height ${layerHeight}mm is below recommended minimum ${minSafeLh}mm for ${nozzleDia}mm nozzle`,
        measuredValue: layerHeight,
        limitValue: minSafeLh,
      });
    }

    if (firstLayerHeight > Math.round(nozzleDia * 0.85 * 1000) / 1000 + 0.001) {
      findings.push({
        tier: 'cross_parameter',
        category: 'hardware_absolute_limit',
        severity: 'block',
        code: 'FIRST_LAYER_HEIGHT_EXCEEDS_NOZZLE_RATIO',
        parameter: 'initial_layer_print_height',
        message: `Initial layer height ${firstLayerHeight}mm exceeds 85% of ${nozzleDia}mm nozzle`,
        measuredValue: firstLayerHeight,
        limitValue: Math.round(nozzleDia * 0.85 * 1000) / 1000,
      });
    }

    // 2. Line width vs nozzle diameter
    const minWidth = Math.round(nozzleDia * 0.6 * 100) / 100;
    const maxWidth = Math.round(nozzleDia * 1.8 * 100) / 100;
    if (lineWidth < minWidth || lineWidth > maxWidth) {
      findings.push({
        tier: 'cross_parameter',
        category: 'hardware_absolute_limit',
        severity: 'block',
        code: 'LINE_WIDTH_INCOMPATIBLE_WITH_NOZZLE',
        parameter: 'line_width',
        message: `Line width ${lineWidth}mm is outside safe nozzle envelope [${minWidth}..${maxWidth}mm] for ${nozzleDia}mm nozzle`,
        measuredValue: lineWidth,
        limitValue: [minWidth, maxWidth],
      });
    }

    // 3. Volumetric flow separation: Preset Nominal vs Orca-Capped Effective vs Hotend Absolute
    const hotendCeiling = resolveHotendVolumetricCeiling(opts?.printerBrand, opts?.printerModel);
    const orcaMaxVol = numOf(epFil.filament_max_volumetric_speed);
    const presetNominalVol = Math.round(layerHeight * lineWidth * maxPresetSpeed * 100) / 100;
    const cappedByOrca = orcaMaxVol !== null && presetNominalVol > orcaMaxVol;
    const orcaEffectiveVol = orcaMaxVol !== null ? Math.min(presetNominalVol, orcaMaxVol) : presetNominalVol;

    // Only flag as error/clamp if the configured filament_max_volumetric_speed ITSELF exceeds hotend absolute ceiling
    if (orcaMaxVol !== null && orcaMaxVol > hotendCeiling) {
      findings.push({
        tier: 'cross_parameter',
        category: 'hardware_absolute_limit',
        severity: 'clamp',
        code: 'MAX_VOLUMETRIC_CAP_EXCEEDS_HOTEND',
        parameter: 'filament_max_volumetric_speed',
        message: `Configured filament_max_volumetric_speed (${orcaMaxVol} mm³/s) exceeds hotend ceiling (${hotendCeiling} mm³/s)`,
        measuredValue: orcaMaxVol,
        limitValue: hotendCeiling,
      });
    } else if (orcaMaxVol === null && presetNominalVol > hotendCeiling) {
      // No Orca cap specified and nominal flow exceeds hotend ceiling -> advisory warning, not blind block
      findings.push({
        tier: 'cross_parameter',
        category: 'quality_recommendation',
        severity: 'warning',
        code: 'UNCAPPED_NOMINAL_VOLUMETRIC_FLOW',
        parameter: 'filament_max_volumetric_speed',
        message: `Nominal preset volumetric flow (${presetNominalVol} mm³/s) exceeds ${hotendCeiling} mm³/s without an explicit filament_max_volumetric_speed cap`,
        measuredValue: presetNominalVol,
        limitValue: hotendCeiling,
      });
    }

    // 4. Material vs hardware compatibility (open-frame ABS/ASA/PC/PA warning; abrasive vs brass nozzle)
    const matUpper = String(epFil.filament_type ?? settings.materialCode ?? 'PLA').toUpperCase();
    const isHighTempEnclosed = /\b(ABS|ASA|PC|PA|PAHT|NYLON)\b/.test(matUpper);
    if (isHighTempEnclosed && specs.thermalLimits.maxChamberTemp === 0) {
      findings.push({
        tier: 'cross_parameter',
        category: 'quality_recommendation',
        severity: 'warning',
        code: 'HIGH_TEMP_MATERIAL_ON_UNENCLOSED_PRINTER',
        parameter: 'materialCode',
        message: `Material ${matUpper} typically requires an enclosed/heated chamber; ${opts?.printerBrand ?? 'target'}/${opts?.printerModel ?? 'printer'} has no active chamber heating`,
        measuredValue: matUpper,
      });
    }

    const isAbrasive = /[-_\s](CF|GF)\b|\b(GLOW|WOOD|METAL)\b/.test(matUpper);
    const nozzleType = String(epMach.nozzle_type ?? 'unknown').toLowerCase();
    if (isAbrasive && (nozzleType === 'brass' || nozzleType === 'stainless_steel')) {
      findings.push({
        tier: 'cross_parameter',
        category: 'hardware_absolute_limit',
        severity: 'warning',
        code: 'ABRASIVE_MATERIAL_ON_SOFT_NOZZLE',
        parameter: 'nozzle_type',
        message: `Abrasive filament ${matUpper} will rapidly wear a ${nozzleType} nozzle — switch to hardened_steel`,
        measuredValue: { material: matUpper, nozzleType },
      });
    }

    return {
      findings,
      volumetricBreakdown: {
        presetNominalVolumetricMm3S: presetNominalVol,
        orcaMaxVolumetricCapMm3S: orcaMaxVol,
        orcaEffectiveVolumetricMm3S: orcaEffectiveVol,
        hotendAbsoluteMaxVolumetricMm3S: hotendCeiling,
        physicalAchievableMm3S: null,
        cappedByOrca,
      },
    };
  }

  /**
   * Executes all 3 safety tiers (Parameters -> Cross-Parameters -> optional Final G-code/3MF artifact).
   */
  evaluateFull(opts: {
    settings: SlicerSettingsDto;
    specs: PrinterHardwareSpecs;
    printerBrand?: string;
    printerModel?: string;
    artifact?: { filename: string; content: string | Buffer };
    validationLimits?: GcodeValidationLimits;
    calibratedLimits?: {
      maxVolumetricMm3S?: number | null;
      optimalNozzleTempC?: number | null;
      optimalBedTempC?: number | null;
    };
  }): ThreeTierSafetyReport {
    const t1 = this.validateParameters(opts.settings, opts.specs, {
      printerBrand: opts.printerBrand,
      printerModel: opts.printerModel,
      calibratedLimits: opts.calibratedLimits,
    });
    const { findings: t2, volumetricBreakdown } = this.validateCrossParameters(opts.settings, opts.specs, {
      printerBrand: opts.printerBrand,
      printerModel: opts.printerModel,
    });

    let finalGcodeValidation: GcodeValidationResult | null = null;
    const t3: SafetyFinding[] = [];

    if (opts.artifact) {
      const limits: GcodeValidationLimits = opts.validationLimits ?? {
        maxNozzleTemp: opts.specs.thermalLimits.maxNozzleTemp,
        maxBedTemp: opts.specs.thermalLimits.maxBedTemp,
        maxChamberTemp: opts.specs.thermalLimits.maxChamberTemp,
        buildVolume: opts.specs.buildVolumeMm,
        travelLimitsMm: opts.specs.travelLimitsMm,
        maxAccelMmS2: opts.specs.motionLimits.maxAccelMmS2,
        maxFeedratePct: opts.specs.motionLimits.maxFeedratePct,
        maxFlowPct: opts.specs.motionLimits.maxFlowPct,
        printerBrand: opts.printerBrand,
        printerModel: opts.printerModel,
        remainingRentalSec: null,
      };
      finalGcodeValidation = this.gcodeValidator.validateArtifact(
        opts.artifact.filename,
        opts.artifact.content,
        limits,
      );
      for (const v of finalGcodeValidation.violations) {
        t3.push({
          tier: 'final_gcode',
          category: 'hardware_absolute_limit',
          severity: 'block',
          code: 'GCODE_VIOLATION',
          message: v,
        });
      }
    }

    const findings = [...t1, ...t2, ...t3];
    const blocked = findings.some((f) => f.severity === 'block');
    return {
      safe: !blocked && (finalGcodeValidation ? finalGcodeValidation.safe : true),
      blocked,
      findings,
      volumetricBreakdown,
      finalGcodeValidation,
    };
  }
}
