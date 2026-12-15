import type { PrinterCapabilities } from '../core/printer-driver.interface';
import type { PrinterHardwareSpecs } from '../core/printer-specs';

export interface FlashForgeModelDefinition {
  slug: string;
  displayName: string;
  arch: 'core_xy';
  enclosed: boolean;
  extruderCount: number;
  httpOnly: true;
  defaultApiPort: 8898;
  defaultCameraPort: 8080;
  capabilities: Omit<PrinterCapabilities, 'camera'>;
  specs: Omit<PrinterHardwareSpecs, 'source'>;
}

/**
 * FlashForge Creator 5 series hardware catalog (HTTP-only LAN API on `:8898`,
 * 4 independent toolheads `T1`-`T4`, 256×256×256 CoreXY, 320°C nozzle, 120°C bed).
 */
export const FLASHFORGE_MODELS: readonly FlashForgeModelDefinition[] = [
  {
    slug: 'creator-5-pro',
    displayName: 'FlashForge Creator 5 Pro',
    arch: 'core_xy',
    enclosed: true,
    extruderCount: 4,
    httpOnly: true,
    defaultApiPort: 8898,
    defaultCameraPort: 8080,
    capabilities: {
      pause: true,
      resume: true,
      stop: true,
      emergencyStop: true,
      setTemperature: true,
      home: false,
      axisJog: false,
      light: true,
      multiMaterial: true,
      filamentLoadUnload: false,
      calibration: false,
      speedMode: true,
      chamberSensor: true,
      auxFan: true,
      caseFan: true,
    },
    specs: {
      buildVolumeMm: { x: 256, y: 256, z: 256 },
      travelLimitsMm: { minX: -10, maxX: 266, minY: -10, maxY: 266, minZ: -2, maxZ: 260 },
      thermalLimits: {
        maxNozzleTemp: 320,
        maxBedTemp: 120,
        maxChamberTemp: 65,
        minExtrudeTemp: 170,
      },
      motionLimits: {
        maxAccelMmS2: 30000,
        maxFeedratePct: 160,
        maxFlowPct: 150,
        maxJogStepMm: 50,
      },
      nozzleDiameterMm: 0.4,
    },
  },
  {
    slug: 'creator-5',
    displayName: 'FlashForge Creator 5',
    arch: 'core_xy',
    enclosed: false,
    extruderCount: 4,
    httpOnly: true,
    defaultApiPort: 8898,
    defaultCameraPort: 8080,
    capabilities: {
      pause: true,
      resume: true,
      stop: true,
      emergencyStop: true,
      setTemperature: true,
      home: false,
      axisJog: false,
      light: true,
      multiMaterial: true,
      filamentLoadUnload: false,
      calibration: false,
      speedMode: true,
      chamberSensor: false,
      auxFan: true,
      caseFan: false,
    },
    specs: {
      buildVolumeMm: { x: 256, y: 256, z: 256 },
      travelLimitsMm: { minX: -10, maxX: 266, minY: -10, maxY: 266, minZ: -2, maxZ: 260 },
      thermalLimits: {
        maxNozzleTemp: 320,
        maxBedTemp: 120,
        maxChamberTemp: 0,
        minExtrudeTemp: 170,
      },
      motionLimits: {
        maxAccelMmS2: 30000,
        maxFeedratePct: 160,
        maxFlowPct: 150,
        maxJogStepMm: 50,
      },
      nozzleDiameterMm: 0.4,
    },
  },
] as const;

export const FLASHFORGE_SUPPORTED_SLUGS: readonly string[] = FLASHFORGE_MODELS.map((m) => m.slug);

const BY_SLUG = new Map<string, FlashForgeModelDefinition>(FLASHFORGE_MODELS.map((m) => [m.slug, m]));

export function getFlashForgeModelDef(slugOrName?: string | null): FlashForgeModelDefinition {
  if (!slugOrName) return BY_SLUG.get('creator-5-pro')!;
  const norm = slugOrName.trim().toLowerCase();
  return (
    BY_SLUG.get(norm) ??
    (norm.includes('creator') && !norm.includes('pro')
      ? BY_SLUG.get('creator-5')!
      : BY_SLUG.get('creator-5-pro')!)
  );
}

export function resolveFlashForgeModel(nameOrModel?: string | null): FlashForgeModelDefinition {
  return getFlashForgeModelDef(nameOrModel);
}
