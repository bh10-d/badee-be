import { z } from 'zod';
import { BAMBU_MODELS } from '../bambu/bambu-catalog';
import { FLASHFORGE_MODELS } from '../flashforge/flashforge-catalog';
import type { PrinterBrand } from './printer-driver.interface';

export interface PrinterHardwareSpecs {
  buildVolumeMm: {
    x: number;
    y: number;
    z: number;
  };
  /** Mechanical travel envelope including purge line / nozzle wipe / poop chute clearance. */
  travelLimitsMm: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
  thermalLimits: {
    maxNozzleTemp: number;
    maxBedTemp: number;
    /** 0 means printer has no active chamber heater. */
    maxChamberTemp: number;
    minExtrudeTemp: number;
  };
  motionLimits: {
    maxAccelMmS2: number;
    maxFeedratePct: number;
    maxFlowPct: number;
    maxJogStepMm: number;
  };
  nozzleDiameterMm: number;
  source: 'catalog' | 'firmware' | 'override';
}

export const hardwareSpecsOverrideSchema = z
  .object({
    buildVolumeMm: z
      .object({
        x: z.number().min(50).max(1000).optional(),
        y: z.number().min(50).max(1000).optional(),
        z: z.number().min(50).max(1000).optional(),
      })
      .optional(),
    travelLimitsMm: z
      .object({
        minX: z.number().min(-100).max(0).optional(),
        maxX: z.number().min(50).max(1100).optional(),
        minY: z.number().min(-100).max(0).optional(),
        maxY: z.number().min(50).max(1100).optional(),
        minZ: z.number().min(-10).max(0).optional(),
        maxZ: z.number().min(50).max(1100).optional(),
      })
      .optional(),
    thermalLimits: z
      .object({
        maxNozzleTemp: z.number().int().min(100).max(350).optional(),
        maxBedTemp: z.number().int().min(0).max(140).optional(),
        maxChamberTemp: z.number().int().min(0).max(90).optional(),
        minExtrudeTemp: z.number().int().min(140).max(240).optional(),
      })
      .optional(),
    motionLimits: z
      .object({
        maxAccelMmS2: z.number().int().min(500).max(50000).optional(),
        maxFeedratePct: z.number().int().min(50).max(200).optional(),
        maxFlowPct: z.number().int().min(50).max(180).optional(),
        maxJogStepMm: z.number().int().min(1).max(100).optional(),
      })
      .optional(),
    nozzleDiameterMm: z.number().min(0.1).max(2.0).optional(),
  })
  .strict();

export type HardwareSpecsOverride = z.infer<typeof hardwareSpecsOverrideSchema>;

const SAFE_FALLBACK_SPECS: Omit<PrinterHardwareSpecs, 'source'> = {
  buildVolumeMm: { x: 220, y: 220, z: 220 },
  travelLimitsMm: { minX: -15, maxX: 235, minY: -15, maxY: 235, minZ: -2, maxZ: 225 },
  thermalLimits: { maxNozzleTemp: 260, maxBedTemp: 100, maxChamberTemp: 0, minExtrudeTemp: 170 },
  motionLimits: { maxAccelMmS2: 10000, maxFeedratePct: 150, maxFlowPct: 140, maxJogStepMm: 50 },
  nozzleDiameterMm: 0.4,
};

const HARDWARE_SPEC_CATALOG: Record<string, Omit<PrinterHardwareSpecs, 'source'>> = {
  'elegoo:cc1': {
    buildVolumeMm: { x: 256, y: 256, z: 256 },
    // Front purge line at Y=-3mm, rear cutter/chute clearance; passive enclosure (OEM support_chamber_temp_control=0)
    travelLimitsMm: { minX: -15, maxX: 266, minY: -15, maxY: 268, minZ: -2, maxZ: 260 },
    thermalLimits: { maxNozzleTemp: 320, maxBedTemp: 110, maxChamberTemp: 0, minExtrudeTemp: 170 },
    motionLimits: { maxAccelMmS2: 20000, maxFeedratePct: 160, maxFlowPct: 150, maxJogStepMm: 50 },
    nozzleDiameterMm: 0.4,
  },
  'elegoo:cc2': {
    buildVolumeMm: { x: 256, y: 256, z: 256 },
    travelLimitsMm: { minX: -15, maxX: 266, minY: -15, maxY: 268, minZ: -2, maxZ: 260 },
    thermalLimits: { maxNozzleTemp: 320, maxBedTemp: 110, maxChamberTemp: 65, minExtrudeTemp: 170 },
    motionLimits: { maxAccelMmS2: 20000, maxFeedratePct: 160, maxFlowPct: 150, maxJogStepMm: 50 },
    nozzleDiameterMm: 0.4,
  },
  'anycubic:kobra-x': {
    buildVolumeMm: { x: 260, y: 260, z: 260 },
    // Left poop-chute/wiper park at X=-17.5mm, rear park at Y=260mm
    travelLimitsMm: { minX: -25, maxX: 270, minY: -15, maxY: 270, minZ: -2, maxZ: 265 },
    thermalLimits: { maxNozzleTemp: 300, maxBedTemp: 110, maxChamberTemp: 0, minExtrudeTemp: 170 },
    motionLimits: { maxAccelMmS2: 10000, maxFeedratePct: 160, maxFlowPct: 150, maxJogStepMm: 50 },
    nozzleDiameterMm: 0.4,
  },
  ...Object.fromEntries(BAMBU_MODELS.map((m) => [`bambu:${m.slug}`, m.specs])),
  ...Object.fromEntries(FLASHFORGE_MODELS.map((m) => [`flashforge:${m.slug}`, m.specs])),
};

/** Parses SDCP `XYZsize` strings such as `"256x256x256"` or `"256*256*256"`. */
export function parseXyzSizeString(raw: unknown): { x: number; y: number; z: number } | null {
  if (typeof raw !== 'string') return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*[xX*×]\s*(\d+(?:\.\d+)?)\s*[xX*×]\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
  if (!match) return null;
  const x = Math.round(Number(match[1]));
  const y = Math.round(Number(match[2]));
  const z = Math.round(Number(match[3]));
  if (x < 50 || y < 50 || z < 50 || x > 1000 || y > 1000 || z > 1000) return null;
  return { x, y, z };
}

/**
 * Resolves effective hardware specs by layering:
 *   1. Model catalog baseline
 *   2. Live firmware-reported geometry (if driver reported it)
 *   3. Admin DB overrides (strictest/custom workshop hardware configuration)
 */
export function resolvePrinterHardwareSpecs(
  brand: PrinterBrand | string,
  model: string,
  firmwareSpecs?: HardwareSpecsOverride | null,
  dbOverrideRaw?: unknown,
): PrinterHardwareSpecs {
  const key = `${brand.toLowerCase()}:${model.toLowerCase()}`;
  const base = HARDWARE_SPEC_CATALOG[key] ?? SAFE_FALLBACK_SPECS;

  let merged: PrinterHardwareSpecs = {
    buildVolumeMm: { ...base.buildVolumeMm },
    travelLimitsMm: { ...base.travelLimitsMm },
    thermalLimits: { ...base.thermalLimits },
    motionLimits: { ...base.motionLimits },
    nozzleDiameterMm: base.nozzleDiameterMm,
    source: 'catalog',
  };

  if (firmwareSpecs) {
    merged = applySpecsLayer(merged, firmwareSpecs, 'firmware');
  }

  if (dbOverrideRaw && typeof dbOverrideRaw === 'object') {
    const parsed = hardwareSpecsOverrideSchema.safeParse(dbOverrideRaw);
    if (parsed.success && Object.keys(parsed.data).length > 0) {
      merged = applySpecsLayer(merged, parsed.data, 'override');
    }
  }

  return merged;
}

function applySpecsLayer(
  base: PrinterHardwareSpecs,
  patch: HardwareSpecsOverride,
  source: 'firmware' | 'override',
): PrinterHardwareSpecs {
  const nextBuild = {
    x: patch.buildVolumeMm?.x ?? base.buildVolumeMm.x,
    y: patch.buildVolumeMm?.y ?? base.buildVolumeMm.y,
    z: patch.buildVolumeMm?.z ?? base.buildVolumeMm.z,
  };
  return {
    buildVolumeMm: nextBuild,
    travelLimitsMm: {
      minX: patch.travelLimitsMm?.minX ?? base.travelLimitsMm.minX,
      maxX: patch.travelLimitsMm?.maxX ?? Math.max(base.travelLimitsMm.maxX, nextBuild.x + 10),
      minY: patch.travelLimitsMm?.minY ?? base.travelLimitsMm.minY,
      maxY: patch.travelLimitsMm?.maxY ?? Math.max(base.travelLimitsMm.maxY, nextBuild.y + 10),
      minZ: patch.travelLimitsMm?.minZ ?? base.travelLimitsMm.minZ,
      maxZ: patch.travelLimitsMm?.maxZ ?? Math.max(base.travelLimitsMm.maxZ, nextBuild.z + 5),
    },
    thermalLimits: {
      maxNozzleTemp: patch.thermalLimits?.maxNozzleTemp ?? base.thermalLimits.maxNozzleTemp,
      maxBedTemp: patch.thermalLimits?.maxBedTemp ?? base.thermalLimits.maxBedTemp,
      maxChamberTemp: patch.thermalLimits?.maxChamberTemp ?? base.thermalLimits.maxChamberTemp,
      minExtrudeTemp: patch.thermalLimits?.minExtrudeTemp ?? base.thermalLimits.minExtrudeTemp,
    },
    motionLimits: {
      maxAccelMmS2: patch.motionLimits?.maxAccelMmS2 ?? base.motionLimits.maxAccelMmS2,
      maxFeedratePct: patch.motionLimits?.maxFeedratePct ?? base.motionLimits.maxFeedratePct,
      maxFlowPct: patch.motionLimits?.maxFlowPct ?? base.motionLimits.maxFlowPct,
      maxJogStepMm: patch.motionLimits?.maxJogStepMm ?? base.motionLimits.maxJogStepMm,
    },
    nozzleDiameterMm: patch.nozzleDiameterMm ?? base.nozzleDiameterMm,
    source,
  };
}
