import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { z } from 'zod';
import type { PrinterHardwareSpecs } from '../adapters/core/printer-specs';
import type { GcodeValidationResult } from '../rentals/gcode-validator.service';

const SAFE_MATERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9\s._+-]{0,31}$/;

const DANGEROUS_LAYER_GCODE_RE =
  /\b(M500|M502|M301|M303|M304|M997|M112|M906|M907|M92|M206|M428|G29|FIRMWARE_RESTART|RESTART|SAVE_CONFIG|PID_CALIBRATE|SHUTDOWN|SET_TMC_CURRENT|STEPPER_BUZZ|SDCARD_RESET_FILE)\b/i;

export const slicerSettingsSchema = z.object({
  materialCode: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(SAFE_MATERIAL_RE, 'Unsupported material code characters')
    .default('PLA'),
  layerHeightMm: z.number().min(0.04).max(0.6).default(0.2),
  firstLayerHeightMm: z.number().min(0.08).max(0.6).default(0.2),
  seamPosition: z.enum(['aligned', 'rear', 'back', 'random', 'nearest']).default('aligned'),
  wallLoops: z.number().int().min(1).max(16).default(2),
  topShellLayers: z.number().int().min(0).max(16).default(4),
  bottomShellLayers: z.number().int().min(0).max(16).default(3),
  infillPercent: z.number().int().min(0).max(100).default(15),
  infillPattern: z
    .enum([
      'gyroid',
      'grid',
      'cubic',
      'triangles',
      'rectilinear',
      'alignedrectilinear',
      'monotonic',
      'monotonicline',
      'concentric',
      'hilbertcurve',
      'archimedeanchords',
      'octagramspiral',
      'supportcubic',
      'adaptivecubic',
      'lightning',
      'crosshatch',
      '3dhoneycomb',
      'honeycomb',
      'line',
      'zig-zag',
    ])
    .default('gyroid'),
  nozzleTemp: z.number().int().min(160).max(350).default(210),
  bedTemp: z.number().int().min(0).max(130).default(60),
  printSpeedMmS: z.number().int().min(15).max(600).default(150),
  fanSpeedPercent: z.number().int().min(0).max(100).default(100),
  supportEnabled: z.boolean().default(false),
  supportType: z.enum(['tree', 'normal']).default('tree'),
  overhangThresholdDeg: z.number().int().min(10).max(80).default(45),
  supportOnBuildPlateOnly: z.boolean().default(true),
  brimType: z
    .enum(['none', 'no_brim', 'outer', 'outer_only', 'inner_only', 'outer_and_inner', 'auto'])
    .default('none'),
  brimWidthMm: z.number().min(0).max(30).default(5),
  autoOrient: z.boolean().default(false),
  autoArrange: z.boolean().default(true),
  bedType: z
    .enum([
      'Textured PEI Plate',
      'High Temp Plate',
      'Cool Plate',
      'SuperTack Plate',
      'Supertack Plate',
      'Engineering Plate',
      'textured_pei',
      'smooth_pei',
      'cool_plate',
      'supertack',
      'engineering',
    ])
    .optional(),
  printSequence: z.enum(['by layer', 'by object', 'by_layer', 'by_object']).optional(),
  preservePlacement: z.boolean().optional(),
  enableTimelapse: z.boolean().optional(),
  enablePrimeTower: z.boolean().optional(),
  primeTowerWidthMm: z.number().min(10).max(80).optional(),
  primeVolumeMm3: z.number().min(5).max(150).optional(),
  primeTowerPos: z.object({ x: z.number().min(-400).max(400), y: z.number().min(-400).max(400) }).optional(),
  flushIntoInfill: z.boolean().optional(),
  flushIntoSupport: z.boolean().optional(),
  flushVolumesMatrix: z.array(z.number().min(0).max(1200)).max(256).optional(),
  projectFilaments: z
    .array(
      z.object({
        id: z.number().int().min(1).max(16),
        material: z.string().trim().min(1).max(32).optional(),
        materialCode: z.string().trim().min(1).max(32).optional(),
        presetName: z.string().trim().max(120).optional(),
        colorHex: z.string().trim().max(16),
        nozzleTemp: z.number().min(160).max(350).optional(),
        bedTemp: z.number().min(0).max(130).optional(),
        firstNozzleTemp: z.number().min(160).max(350).optional(),
        firstBedTemp: z.number().min(0).max(130).optional(),
        maxVolSpeed: z.number().min(2).max(45).optional(),
        flowRatio: z.number().min(0.7).max(1.3).optional(),
        pressureAdvance: z.number().min(0).max(0.3).optional(),
        enablePressureAdvance: z.boolean().optional(),
        profileValues: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        explicitOverride: z.boolean().optional(),
      }),
    )
    .max(16)
    .optional(),
  sceneParts: z
    .array(
      z.object({
        filename: z.string().trim().min(1).max(200),
        objectGroupId: z.string().max(80).nullable().optional(),
        groupName: z.string().max(120).optional(),
        role: z.enum(['normal', 'negative', 'modifier']).optional(),
        extruder: z.number().int().min(1).max(16).optional(),
        placement: z.object({ x: z.number(), y: z.number(), z: z.number().optional() }).nullable().optional(),
        localOffsetMm: z.object({ x: z.number(), y: z.number(), z: z.number() }).nullable().optional(),
        overrides: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        layerRanges: z
          .array(
            z.object({
              minZ: z.number().min(0),
              maxZ: z.number().min(0),
              extruder: z.number().int().min(1).max(16).optional(),
              overrides: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
            }),
          )
          .max(32)
          .optional(),
        paintColor: z.record(z.string(), z.number().int().min(0).max(16)).nullable().optional(),
        paintSupport: z.record(z.string(), z.number().int().min(0).max(2)).nullable().optional(),
        paintSeam: z.record(z.string(), z.number().int().min(0).max(2)).nullable().optional(),
      }),
    )
    .max(64)
    .optional(),
  tempTowerSteps: z
    .array(
      z
        .object({
          zMm: z.number().min(0).max(400),
          tempC: z.number().min(160).max(350).optional(),
          nozzleTemp: z.number().min(160).max(350).optional(),
        })
        .refine(
          (st) => st.tempC !== undefined || st.nozzleTemp !== undefined,
          'tempTowerSteps entry requires tempC or nozzleTemp',
        ),
    )
    .max(30)
    .optional(),
  layerActions: z
    .array(
      z
        .object({
          layer: z.number().int().min(1).max(10000),
          type: z.enum(['pause', 'filament_change', 'custom']).optional(),
          kind: z.enum(['pause', 'filament_change', 'custom']).optional(),
          extruder: z.number().int().min(1).max(16).optional(),
          gcode: z.string().max(500).optional(),
        })
        .refine(
          (act) => act.type !== undefined || act.kind !== undefined,
          'layerActions entry requires type or kind',
        ),
    )
    .max(40)
    .optional(),
  elegooProfiles: z
    .object({
      process: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      filament: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      machine: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      objectOverrides: z
        .record(z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])))
        .optional(),
    })
    .optional(),
  thumbnailPngBase64: z.string().max(450_000).optional(),
});

export type SlicerSettingsDto = z.infer<typeof slicerSettingsSchema>;

export function formatZodFieldErrors(error: z.ZodError): {
  message: string;
  fieldErrors: Record<string, string[] | undefined>;
} {
  const flat = error.flatten();
  const fieldErrors = flat.fieldErrors as Record<string, string[] | undefined>;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fieldErrors)) {
    if (Array.isArray(v) && v.length > 0) {
      parts.push(`${k}: ${v.join(', ')}`);
    }
  }
  const summary =
    parts.length > 0
      ? parts.join('; ')
      : flat.formErrors.length > 0
        ? flat.formErrors.join('; ')
        : error.issues
            .slice(0, 4)
            .map((iss) => `${iss.path.join('.') || 'settings'}: ${iss.message}`)
            .join('; ');
  return {
    message: summary || 'Invalid slicer settings',
    fieldErrors,
  };
}

export const createSliceJobSchema = z.object({
  printerId: z.string().min(1),
  replaceQueued: z.boolean().optional(),
  files: z
    .array(
      z.object({
        filename: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine((f) => /\.stl$/i.test(f), 'Only .stl files can be sliced'),
        stlBase64: z
          .string()
          .min(16)
          .max(70 * 1024 * 1024),
      }),
    )
    .min(1)
    .max(32),
  settings: slicerSettingsSchema,
});

export type SliceJobStatus = 'queued' | 'slicing' | 'completed' | 'failed' | 'cancelled';

export interface SliceJobRecord {
  id: string;
  cacheKey: string;
  cacheHit: boolean;
  printerId: string;
  printerName: string;
  status: SliceJobStatus;
  queuePosition: number;
  estimatedWaitSec: number | null;
  settings: SlicerSettingsDto;
  clampedWarnings: string[];
  createdAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  error: string | null;
  result: {
    filename: string;
    filamentGrams: number;
    filamentMeters: number;
    perFilamentGrams?: number[];
    toolchangeCount?: number;
    estimatedSec: number | null;
    layerCount: number;
    validation: GcodeValidationResult;
    sliceRecordId?: string;
  } | null;
}

export interface StoredSliceJob extends Omit<SliceJobRecord, 'queuePosition' | 'estimatedWaitSec'> {
  userId: string | null;
  gcodeGzPath: string | null;
}

export interface CachedSliceOutput {
  filename: string;
  gcodeGzPath: string;
  stats: {
    filamentGrams: number;
    filamentMeters: number;
    perFilamentGrams?: number[];
    toolchangeCount?: number;
    estimatedSec: number | null;
    layerCount: number;
  };
  validations: Map<string, GcodeValidationResult>;
}

export interface SpooledInputFile {
  filename: string;
  localPath: string;
  relPath: string;
  sha256: string;
}

export interface PendingQueueEntry {
  jobId: string;
  userId: string | null;
  run: () => Promise<void>;
  cancel: () => Promise<void>;
}

const NOZZLE_TEMP_KEYS = [
  'nozzle_temperature',
  'nozzle_temperature_initial_layer',
  'nozzle_temperature_range_high',
] as const;

const BED_TEMP_KEYS = [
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
] as const;

const PROCESS_ACCEL_KEYS = [
  'default_acceleration',
  'outer_wall_acceleration',
  'inner_wall_acceleration',
  'sparse_infill_acceleration',
  'top_surface_acceleration',
  'travel_acceleration',
  'initial_layer_acceleration',
] as const;

function clampScalarMapValue(
  map: Record<string, string | number | boolean>,
  key: string,
  maxVal: number,
  label: string,
  warnings: string[],
): void {
  const raw = map[key];
  if (raw === undefined || typeof raw === 'boolean') return;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return;
  if (num > maxVal) {
    warnings.push(`${label} (${key}) clamped from ${num} to hardware limit ${maxVal}`);
    map[key] = typeof raw === 'number' ? maxVal : String(maxVal);
  }
}

export function clampSlicerSettingsToHardware(
  settings: SlicerSettingsDto,
  specs: PrinterHardwareSpecs,
): { clamped: SlicerSettingsDto; warnings: string[] } {
  const warnings: string[] = [];
  const maxNoz = specs.thermalLimits.maxNozzleTemp;
  const maxBed = specs.thermalLimits.maxBedTemp;
  const maxChamber = specs.thermalLimits.maxChamberTemp;
  const maxAccel = specs.motionLimits.maxAccelMmS2;

  let nozzleTemp = settings.nozzleTemp;
  let bedTemp = settings.bedTemp;

  if (nozzleTemp > maxNoz) {
    warnings.push(`Nozzle temp clamped from ${nozzleTemp}°C to hardware limit ${maxNoz}°C`);
    nozzleTemp = maxNoz;
  }
  if (bedTemp > maxBed) {
    warnings.push(`Bed temp clamped from ${bedTemp}°C to hardware limit ${maxBed}°C`);
    bedTemp = maxBed;
  }

  const clampFilamentProfileMap = (
    fil: Record<string, string | number | boolean>,
    label: string,
  ) => {
    for (const k of NOZZLE_TEMP_KEYS) {
      clampScalarMapValue(fil, k, maxNoz, label, warnings);
    }
    for (const k of BED_TEMP_KEYS) {
      clampScalarMapValue(fil, k, maxBed, label, warnings);
    }
    clampScalarMapValue(fil, 'chamber_temperature', maxChamber, label, warnings);
    clampScalarMapValue(fil, 'chamber_minimal_temperature', maxChamber, label, warnings);
  };

  const projectFilaments = settings.projectFilaments?.map((f, idx) => {
    const out = { ...f };
    if (out.nozzleTemp !== undefined && out.nozzleTemp > maxNoz) {
      warnings.push(`Spool #${idx + 1} nozzleTemp clamped from ${out.nozzleTemp}°C to ${maxNoz}°C`);
      out.nozzleTemp = maxNoz;
    }
    if (out.firstNozzleTemp !== undefined && out.firstNozzleTemp > maxNoz) {
      warnings.push(`Spool #${idx + 1} firstNozzleTemp clamped from ${out.firstNozzleTemp}°C to ${maxNoz}°C`);
      out.firstNozzleTemp = maxNoz;
    }
    if (out.bedTemp !== undefined && out.bedTemp > maxBed) {
      warnings.push(`Spool #${idx + 1} bedTemp clamped from ${out.bedTemp}°C to ${maxBed}°C`);
      out.bedTemp = maxBed;
    }
    if (out.firstBedTemp !== undefined && out.firstBedTemp > maxBed) {
      warnings.push(`Spool #${idx + 1} firstBedTemp clamped from ${out.firstBedTemp}°C to ${maxBed}°C`);
      out.firstBedTemp = maxBed;
    }
    if (out.profileValues) {
      out.profileValues = { ...out.profileValues };
      clampFilamentProfileMap(out.profileValues, `Spool #${idx + 1} profile`);
    }
    return out;
  });

  const tempTowerSteps = settings.tempTowerSteps?.map((st) => {
    const rawTemp = st.tempC ?? st.nozzleTemp ?? nozzleTemp;
    const clampedTemp = Math.min(rawTemp, maxNoz);
    if (clampedTemp < rawTemp) {
      warnings.push(`Temp tower Z=${st.zMm}mm clamped from ${rawTemp}°C to hardware limit ${maxNoz}°C`);
    }
    return {
      zMm: Math.min(st.zMm, specs.buildVolumeMm.z),
      tempC: clampedTemp,
    };
  });

  // Clamp elegooProfiles.{filament, process, machine, objectOverrides} against hardware envelope
  let elegooProfiles = settings.elegooProfiles;
  if (elegooProfiles) {
    const fil = elegooProfiles.filament ? { ...elegooProfiles.filament } : undefined;
    const proc = elegooProfiles.process ? { ...elegooProfiles.process } : undefined;
    const mach = elegooProfiles.machine ? { ...elegooProfiles.machine } : undefined;
    const objOv = elegooProfiles.objectOverrides
      ? Object.fromEntries(Object.entries(elegooProfiles.objectOverrides).map(([k, v]) => [k, { ...v }]))
      : undefined;

    if (fil) {
      clampFilamentProfileMap(fil, 'Filament profile');
    }

    if (proc) {
      for (const k of PROCESS_ACCEL_KEYS) {
        clampScalarMapValue(proc, k, maxAccel, 'Process profile', warnings);
      }
    }

    if (mach) {
      clampScalarMapValue(mach, 'machine_max_acceleration_x', maxAccel, 'Machine profile', warnings);
      clampScalarMapValue(mach, 'machine_max_acceleration_y', maxAccel, 'Machine profile', warnings);
      clampScalarMapValue(mach, 'machine_max_acceleration_travel', maxAccel, 'Machine profile', warnings);
    }

    if (objOv) {
      for (const [objName, ov] of Object.entries(objOv)) {
        for (const k of PROCESS_ACCEL_KEYS) {
          clampScalarMapValue(ov, k, maxAccel, `Object "${objName}"`, warnings);
        }
      }
    }

    elegooProfiles = {
      ...(proc ? { process: proc } : {}),
      ...(fil ? { filament: fil } : {}),
      ...(mach ? { machine: mach } : {}),
      ...(objOv ? { objectOverrides: objOv } : {}),
    };
  }

  // Clamp sceneParts overrides & layerRanges accelerations
  const sceneParts = settings.sceneParts?.map((sp) => {
    const overrides = sp.overrides ? { ...sp.overrides } : undefined;
    if (overrides) {
      for (const k of PROCESS_ACCEL_KEYS) {
        clampScalarMapValue(overrides, k, maxAccel, `Scene part "${sp.filename}"`, warnings);
      }
    }
    const layerRanges = sp.layerRanges?.map((lr) => {
      const lrOv = { ...lr.overrides };
      for (const k of PROCESS_ACCEL_KEYS) {
        clampScalarMapValue(lrOv, k, maxAccel, `Layer range Z[${lr.minZ}..${lr.maxZ}]`, warnings);
      }
      return { ...lr, overrides: lrOv };
    });
    return {
      ...sp,
      ...(overrides ? { overrides } : {}),
      ...(layerRanges ? { layerRanges } : {}),
    };
  });

  // Sanitize dangerous custom layerActions at parameter clamping layer
  const layerActions = settings.layerActions?.filter((act) => {
    const actionType = act.type ?? act.kind;
    if (actionType === 'custom' && typeof act.gcode === 'string') {
      const m = DANGEROUS_LAYER_GCODE_RE.exec(act.gcode);
      if (m) {
        warnings.push(
          `Blocked dangerous custom layer action at layer ${act.layer} containing forbidden command "${m[1].toUpperCase()}"`,
        );
        return false;
      }
    }
    return true;
  });

  return {
    clamped: {
      ...settings,
      nozzleTemp,
      bedTemp,
      ...(projectFilaments ? { projectFilaments } : {}),
      ...(tempTowerSteps ? { tempTowerSteps } : {}),
      ...(elegooProfiles ? { elegooProfiles } : {}),
      ...(sceneParts ? { sceneParts } : {}),
      ...(layerActions ? { layerActions } : {}),
    },
    warnings,
  };
}

export function computeSliceCacheKey(
  brand: string,
  model: string,
  files: Array<{ filename: string; stlBase64: string }>,
  settings: SlicerSettingsDto,
): string {
  const h = createHash('sha256');
  h.update(`v2:${brand}:${model}|`);
  h.update(JSON.stringify(settings));
  for (const f of files) {
    h.update(`|${f.filename}:${createHash('sha256').update(f.stlBase64).digest('hex')}`);
  }
  return h.digest('hex');
}

export function computeSpooledCacheKey(
  brand: string,
  model: string,
  files: Array<{ filename: string; sha256: string }>,
  settings: SlicerSettingsDto,
): string {
  const h = createHash('sha256');
  h.update(`v2:bin:${brand}:${model}|`);
  h.update(JSON.stringify(settings));
  for (const f of files) {
    h.update(`|${f.filename}:${f.sha256}`);
  }
  return h.digest('hex');
}

export async function sha256FileStream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
