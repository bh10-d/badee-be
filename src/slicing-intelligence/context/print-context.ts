import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { getPrinterCapabilityProfile } from '../../print-config/printer-capabilities.util';
import { resolveFirmwareCapabilityProfile } from '../safety/firmware-capability-registry';
import type { GeometryFeatureVector } from './geometry-analysis.service';

/**
 * Unified PrintContext & Hardware/Material Contexts (Master Plan V2 — Phase 3.3 & 3.4).
 *
 * Strictly preserves `unknown` / `null` for missing facts:
 *  - Never assumes organic mesh === decorative or mechanical mesh === load-bearing.
 *  - Never defaults unknown nozzle material to `hardened_steel`.
 *  - Separates material family (PLA) from variant (PLA SILK, PLA MATTE, PLA+, PLA-CF, PLA-GLOW).
 */

export type PrintPurpose = 'decorative' | 'functional' | 'precision_mechanical' | 'prototype' | 'unknown';

export type PrinterKinematicsType = 'bed_slinger' | 'corexy' | 'delta' | 'unknown';
export type ExtruderArchitecture = 'direct_drive' | 'bowden' | 'unknown';
export type NozzleMaterialType =
  | 'brass'
  | 'stainless_steel'
  | 'hardened_steel'
  | 'ruby_or_carbide'
  | 'unknown';

export interface PrinterContext {
  printerId: string | null;
  brand: string;
  model: string;
  kinematics: PrinterKinematicsType;
  extruderType: ExtruderArchitecture;
  hotendMaxTempC: number;
  bedMaxTempC: number;
  chamberMaxTempC: number;
  maxAccelMmS2: number;
  hotendMaxVolumetricMm3S: number;
  coolingCapability: {
    hasPartCoolingFan: boolean;
    hasAuxFan: boolean;
    hasChamberFiltration: boolean;
  };
  enclosure: 'open_frame' | 'enclosed_passive' | 'enclosed_heated' | 'unknown';
  firmwareProfileId: string;
  firmwareVersion: string | null;
  buildVolumeMm: { x: number; y: number; z: number };
}

export interface NozzleContext {
  diameterMm: number;
  material: NozzleMaterialType;
  maxRecommendedLayerHeightMm: number;
  minRecommendedLayerHeightMm: number;
  /** Recommended operating line width envelope (0.90–1.40× nozzle) for optimal quality & adhesion. */
  recommendedLineWidthRangeMm: [number, number];
  /** Hard safety validation envelope (0.85–1.60× nozzle), synchronized with Canonical Parameter Registry. */
  hardValidationLineWidthRangeMm: [number, number];
}

export interface FilamentContext {
  filamentId: string | null;
  family: string;
  variant: string;
  brand: string | null;
  densityGcm3: number;
  diameterMm: number;
  isAbrasive: boolean;
  requiresEnclosure: boolean;
  isFlexible: boolean;
}

export interface CalibrationContext {
  hasPrinterTunedProfile: boolean;
  /** Distinguishes exact (printerInstance + nozzle + filament identity) match vs family fallback vs uncalibrated. */
  scopeMatch: 'exact_instance_nozzle_filament' | 'printer_material_family_fallback' | 'uncalibrated';
  calibratedPrinterId: string | null;
  calibratedNozzleDiameterMm: number | null;
  calibratedFilamentId: string | null;
  calibratedFilamentBrand: string | null;
  calibratedMaterialVariant: string | null;
  calibratedNozzleTempC: number | null;
  calibratedBedTempC: number | null;
  calibratedFlowRatio: number | null;
  calibratedTopFlowRatio: number | null;
  calibratedPressureAdvanceK: number | null;
  calibratedRetractLengthMm: number | null;
  calibratedRetractSpeedMmS: number | null;
  calibratedVolumetricFlowMm3S: number | null;
  verifiedAt: string | null;
}

export interface PrintContext {
  schemaVersion: string;
  geometry: GeometryFeatureVector | null;
  printer: PrinterContext;
  filament: FilamentContext;
  nozzle: NozzleContext;
  calibration: CalibrationContext;
  purpose: PrintPurpose;
  objective: {
    qualityPriority: number;
    speedPriority: number;
    materialPriority: number;
    strengthPriority: number;
    reliabilityPriority: number;
  };
  requirements: {
    minimumStrength?: number;
    dimensionalToleranceMm?: number;
    maximumPrintTimeSec?: number;
    maximumMaterialGrams?: number;
  };
}

const MATERIAL_DEFAULT_DENSITY: Record<string, number> = {
  PLA: 1.24,
  PETG: 1.27,
  ABS: 1.04,
  ASA: 1.07,
  TPU: 1.21,
  PA: 1.14,
  PC: 1.2,
  PVA: 1.23,
  HIPS: 1.04,
};

/**
 * Parses material family AND variant cleanly without collapsing PLA SILK / PLA MATTE / PLA+
 * into plain PLA.
 */
export function parseMaterialClassification(rawMaterial: string | null | undefined): {
  family: string;
  variant: string;
  isAbrasive: boolean;
  requiresEnclosure: boolean;
  isFlexible: boolean;
  defaultDensityGcm3: number;
} {
  const upper = (rawMaterial ?? '').trim().toUpperCase();
  if (!upper) {
    return {
      family: 'UNKNOWN',
      variant: 'unknown',
      isAbrasive: false,
      requiresEnclosure: false,
      isFlexible: false,
      defaultDensityGcm3: 1.24,
    };
  }

  const hasGlow = /\bGLOW\b|DẠ\s*QUANG|DA\s*QUANG|\bLUMINOUS\b/.test(upper);
  const hasCf = /[-_\s]CF\b|\bCARBON\b/.test(upper);
  const hasGf = /[-_\s]GF\b|\bGLASS\b/.test(upper);
  const hasWood = /\bWOOD\b/.test(upper);
  const hasMetal = /\bMETAL\b/.test(upper);
  const hasSilk = /\bSILK\b/.test(upper);
  const hasMatte = /\bMATTE\b/.test(upper);
  const hasPlus = /\bPLA\s*\+|PLA\s*PRO\b/.test(upper);
  const hasHighSpeed = /\b(HS|RAPID|HIGH\s*SPEED|HYPER)\b/.test(upper);

  let family = 'UNKNOWN';
  let variant = 'standard';

  if (/\bTPU\b/.test(upper)) {
    family = 'TPU';
    const shore = /\b(\d{2}[AD])\b/.exec(upper);
    variant = shore ? `TPU ${shore[1]}` : 'TPU';
  } else if (/\bPAHT\b|\bPA-?CF\b|\bNYLON\b|\bPA\d/.test(upper)) {
    family = 'PA';
    variant = hasCf ? 'PA-CF' : hasGf ? 'PA-GF' : 'PA';
  } else if (/\bASA\b/.test(upper)) {
    family = 'ASA';
    variant = hasCf ? 'ASA-CF' : 'ASA';
  } else if (/\bABS\b/.test(upper)) {
    family = 'ABS';
    variant = hasGf ? 'ABS-GF' : hasCf ? 'ABS-CF' : 'ABS';
  } else if (/\bPC\b/.test(upper)) {
    family = 'PC';
    variant = hasCf ? 'PC-CF' : 'PC';
  } else if (/\bPETG\b/.test(upper)) {
    family = 'PETG';
    variant = hasCf ? 'PETG-CF' : hasGf ? 'PETG-GF' : hasHighSpeed ? 'PETG HS' : 'PETG';
  } else if (/\bPLA\b/.test(upper)) {
    family = 'PLA';
    if (hasGlow) variant = 'PLA-GLOW';
    else if (hasCf) variant = 'PLA-CF';
    else if (hasGf) variant = 'PLA-GF';
    else if (hasWood) variant = 'PLA-WOOD';
    else if (hasMetal) variant = 'PLA-METAL';
    else if (hasSilk) variant = 'PLA SILK';
    else if (hasMatte) variant = 'PLA MATTE';
    else if (hasPlus) variant = 'PLA+';
    else if (hasHighSpeed) variant = 'PLA HS';
    else variant = 'PLA';
  } else {
    family = upper.split(/[\s-_]+/)[0] || 'UNKNOWN';
    variant = upper;
  }

  const isAbrasive = hasGlow || hasCf || hasGf || hasWood || hasMetal;
  const requiresEnclosure = family === 'ABS' || family === 'ASA' || family === 'PC' || family === 'PA';
  const isFlexible = family === 'TPU';
  const defaultDensityGcm3 = MATERIAL_DEFAULT_DENSITY[family] ?? 1.24;

  return { family, variant, isAbrasive, requiresEnclosure, isFlexible, defaultDensityGcm3 };
}

function resolveNozzleMaterial(
  explicitNozzleType: string | null | undefined,
  brand: string,
  model: string,
): NozzleMaterialType {
  const raw = (explicitNozzleType ?? '').trim().toLowerCase();
  if (raw === 'brass') return 'brass';
  if (raw === 'stainless_steel') return 'stainless_steel';
  if (raw === 'hardened_steel') return 'hardened_steel';
  if (raw === 'ruby' || raw === 'tungsten_carbide' || raw === 'ruby_or_carbide') {
    return 'ruby_or_carbide';
  }

  const b = brand.toLowerCase();
  const m = model.toLowerCase();
  if (b === 'bambu') {
    if (m === 'a1' || m === 'a1-mini' || m === 'a2l' || m === 'p1p' || m === 'p1s') {
      return 'stainless_steel';
    }
    if (m === 'x1' || m === 'x1c' || m === 'x1e' || m.startsWith('h2')) return 'hardened_steel';
  }
  if (b === 'elegoo' && (m === 'cc1' || m === 'cc2')) return 'hardened_steel';
  // Phase 3.4: NEVER blindly assume hardened_steel for unknown printers!
  return 'unknown';
}

export function buildPrintContext(input: {
  geometry?: GeometryFeatureVector | null;
  printerId?: string | null;
  printerBrand?: string | null;
  printerModel?: string | null;
  firmwareVersion?: string | null;
  extruderType?: ExtruderArchitecture;
  nozzleDiameterMm?: number | null;
  nozzleMaterial?: string | null;
  filamentId?: string | null;
  materialCode?: string | null;
  filamentBrand?: string | null;
  filamentDensityGcm3?: number | null;
  filamentDiameterMm?: number | null;
  calibration?: Partial<CalibrationContext> | null;
  purpose?: PrintPurpose;
  objective?: Partial<PrintContext['objective']>;
  requirements?: PrintContext['requirements'];
}): PrintContext {
  const brand = (input.printerBrand ?? 'generic').trim().toLowerCase();
  const model = (input.printerModel ?? 'generic').trim().toLowerCase();
  const hwSpecs = resolvePrinterHardwareSpecs(brand, model);
  const cap = getPrinterCapabilityProfile(brand, model);
  const fw = resolveFirmwareCapabilityProfile(brand, model);

  const kinematics: PrinterKinematicsType =
    cap.kinematics === 'corexy' ? 'corexy' : cap.kinematics === 'i3' ? 'bed_slinger' : 'unknown';

  const extruderType: ExtruderArchitecture =
    input.extruderType ??
    (brand === 'anycubic' || brand === 'elegoo' || brand === 'bambu' || brand === 'flashforge'
      ? 'direct_drive'
      : 'unknown');

  const enclosure: PrinterContext['enclosure'] =
    hwSpecs.thermalLimits.maxChamberTemp > 0
      ? 'enclosed_heated'
      : cap.hasAuxFan || cap.hasAirFiltration
        ? 'enclosed_passive'
        : kinematics === 'bed_slinger'
          ? 'open_frame'
          : 'unknown';

  const nozzleDia =
    input.nozzleDiameterMm != null && Number.isFinite(input.nozzleDiameterMm) && input.nozzleDiameterMm > 0
      ? input.nozzleDiameterMm
      : hwSpecs.nozzleDiameterMm;

  const mat = parseMaterialClassification(input.materialCode);

  const cal = input.calibration ?? null;
  const hasCal = Boolean(
    cal &&
      (cal.calibratedNozzleTempC != null ||
        cal.calibratedBedTempC != null ||
        cal.calibratedFlowRatio != null ||
        cal.calibratedPressureAdvanceK != null ||
        cal.calibratedRetractLengthMm != null ||
        cal.calibratedVolumetricFlowMm3S != null),
  );

  // Normalize objectives (default balanced neutral weights)
  const objective = {
    qualityPriority: input.objective?.qualityPriority ?? 0.3,
    speedPriority: input.objective?.speedPriority ?? 0.2,
    materialPriority: input.objective?.materialPriority ?? 0.15,
    strengthPriority: input.objective?.strengthPriority ?? 0.15,
    reliabilityPriority: input.objective?.reliabilityPriority ?? 0.2,
  };

  return {
    schemaVersion: '2.0.0',
    geometry: input.geometry ?? null,
    printer: {
      printerId: input.printerId ?? null,
      brand,
      model,
      kinematics,
      extruderType,
      hotendMaxTempC: hwSpecs.thermalLimits.maxNozzleTemp,
      bedMaxTempC: hwSpecs.thermalLimits.maxBedTemp,
      chamberMaxTempC: hwSpecs.thermalLimits.maxChamberTemp,
      maxAccelMmS2: hwSpecs.motionLimits.maxAccelMmS2,
      hotendMaxVolumetricMm3S: cap.maxVolumetricMm3S,
      coolingCapability: {
        hasPartCoolingFan: true,
        hasAuxFan: cap.hasAuxFan,
        hasChamberFiltration: cap.hasAirFiltration,
      },
      enclosure,
      firmwareProfileId: fw.id,
      firmwareVersion: input.firmwareVersion ?? null,
      buildVolumeMm: { ...hwSpecs.buildVolumeMm },
    },
    filament: {
      filamentId: input.filamentId ?? null,
      family: mat.family,
      variant: mat.variant,
      brand: input.filamentBrand ?? null,
      densityGcm3:
        input.filamentDensityGcm3 != null && Number.isFinite(input.filamentDensityGcm3)
          ? input.filamentDensityGcm3
          : mat.defaultDensityGcm3,
      diameterMm:
        input.filamentDiameterMm != null && Number.isFinite(input.filamentDiameterMm)
          ? input.filamentDiameterMm
          : 1.75,
      isAbrasive: mat.isAbrasive,
      requiresEnclosure: mat.requiresEnclosure,
      isFlexible: mat.isFlexible,
    },
    nozzle: {
      diameterMm: nozzleDia,
      material: resolveNozzleMaterial(input.nozzleMaterial, brand, model),
      minRecommendedLayerHeightMm: Math.round(nozzleDia * 0.2 * 1000) / 1000,
      maxRecommendedLayerHeightMm: Math.round(nozzleDia * 0.75 * 1000) / 1000,
      recommendedLineWidthRangeMm: [
        Math.round(nozzleDia * 0.9 * 100) / 100,
        Math.round(nozzleDia * 1.4 * 100) / 100,
      ],
      hardValidationLineWidthRangeMm: [
        Math.round(nozzleDia * 0.85 * 100) / 100,
        Math.round(nozzleDia * 1.6 * 100) / 100,
      ],
    },
    calibration: {
      hasPrinterTunedProfile: hasCal,
      scopeMatch:
        cal?.scopeMatch ??
        (!hasCal
          ? 'uncalibrated'
          : cal?.calibratedNozzleDiameterMm != null &&
              Math.abs(cal.calibratedNozzleDiameterMm - nozzleDia) <= 0.02 &&
              (cal.calibratedFilamentId != null ||
                (cal.calibratedMaterialVariant != null &&
                  cal.calibratedMaterialVariant.toUpperCase() === mat.variant.toUpperCase()))
            ? 'exact_instance_nozzle_filament'
            : 'printer_material_family_fallback'),
      calibratedPrinterId: cal?.calibratedPrinterId ?? (hasCal ? (input.printerId ?? null) : null),
      calibratedNozzleDiameterMm: cal?.calibratedNozzleDiameterMm ?? null,
      calibratedFilamentId: cal?.calibratedFilamentId ?? null,
      calibratedFilamentBrand: cal?.calibratedFilamentBrand ?? null,
      calibratedMaterialVariant: cal?.calibratedMaterialVariant ?? null,
      calibratedNozzleTempC: cal?.calibratedNozzleTempC ?? null,
      calibratedBedTempC: cal?.calibratedBedTempC ?? null,
      calibratedFlowRatio: cal?.calibratedFlowRatio ?? null,
      calibratedTopFlowRatio: cal?.calibratedTopFlowRatio ?? null,
      calibratedPressureAdvanceK: cal?.calibratedPressureAdvanceK ?? null,
      calibratedRetractLengthMm: cal?.calibratedRetractLengthMm ?? null,
      calibratedRetractSpeedMmS: cal?.calibratedRetractSpeedMmS ?? null,
      calibratedVolumetricFlowMm3S: cal?.calibratedVolumetricFlowMm3S ?? null,
      verifiedAt: cal?.verifiedAt ?? null,
    },
    // Phase 3.3: Never guess purpose from mesh class; default strictly to 'unknown'
    purpose: input.purpose ?? 'unknown',
    objective,
    requirements: { ...(input.requirements ?? {}) },
  };
}
