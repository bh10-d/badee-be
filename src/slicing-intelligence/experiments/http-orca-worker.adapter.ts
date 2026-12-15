import { Injectable } from '@nestjs/common';
import { getEnv } from '../../config/env';
import { getBuiltInPresetsBundle } from '../../print-config/data/presets';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import type {
  SlicerAdapterInput,
  SlicerAdapterOutput,
  SlicerExecutionAdapter,
} from './headless-slicing.service';

let sharedRegistrySingleton: AuthoritativeProfileRegistryService | null = null;
const cachedFactoryMachineValues = new Map<string, Record<string, unknown>>();
function getAuthoritativeRegistry(): AuthoritativeProfileRegistryService {
  if (!sharedRegistrySingleton) {
    sharedRegistrySingleton = new AuthoritativeProfileRegistryService();
  }
  return sharedRegistrySingleton;
}

/**
 * Production HTTP Adapter to OrcaSlicer 2.5.3 Docker Worker (Master Plan V2 — Phase 10.5 Task 1 & 7).
 *
 * Calls live `POST ${SLICER_SERVICE_URL}/slice` with full OrcaSlicer process/filament/machine profiles,
 * layer ranges, and scene transforms — ZERO mock output, ZERO Studio/Queue side effects!
 */

function numOr(v: unknown, fallback: number): number {
  if (v === undefined || v === null || typeof v === 'boolean') return fallback;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function strOr(v: unknown, fallback: string): string {
  return v === undefined || v === null ? fallback : String(v);
}

function boolOr(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v === '1' || v.toLowerCase() === 'true';
  if (typeof v === 'number') return v !== 0;
  return fallback;
}

/**
 * Pure canonical builder converting `SlicerAdapterInput` into the exact OrcaSlicer worker payload
 * shared identically by `HttpOrcaWorkerAdapter` (host HTTP worker) and `DirectOrcaCliAdapter`
 * (Portable Offline Lab running `--network none` directly against `slicer-worker/slice-runner.mjs`).
 */
export function buildOrcaWorkerPayload(
  input: SlicerAdapterInput,
  opts?: { inProcessDirect?: boolean },
): Record<string, unknown> {
  const proc = input.resolvedConfig.process ?? {};
  const fil = input.resolvedConfig.filament ?? {};
  const mach = input.resolvedConfig.printer ?? {};
  const scene = input.resolvedConfig.scene ?? {};
  const ctx = input.printContext;

  const layerHeightMm = numOr(proc.layer_height, Math.round(ctx.nozzle.diameterMm * 0.5 * 100) / 100);
  const firstLayerHeightMm = numOr(proc.initial_layer_print_height, Math.max(0.2, layerHeightMm));
  const nozzleTemp = numOr(fil.nozzle_temperature, 210);
  const firstLayerNozzleTemp = numOr(fil.nozzle_temperature_initial_layer, nozzleTemp);
  const bedTemp = numOr(fil.textured_plate_temp ?? fil.hot_plate_temp, 60);
  const rotX = numOr(scene.scene_rotation_x_deg, 0) || (input.sceneSnapshot.transforms?.rotationDeg?.x ?? 0);
  const rotY = numOr(scene.scene_rotation_y_deg, 0) || (input.sceneSnapshot.transforms?.rotationDeg?.y ?? 0);
  const rotZ = input.sceneSnapshot.transforms?.rotationDeg?.z ?? 0;

  const scaleX = (input.sceneSnapshot.transforms?.scalePct?.x ?? 100) / 100;
  const scaleY = (input.sceneSnapshot.transforms?.scalePct?.y ?? 100) / 100;
  const scaleZ = (input.sceneSnapshot.transforms?.scalePct?.z ?? 100) / 100;

  const hasTransforms =
    Math.abs(rotX) > 0.01 ||
    Math.abs(rotY) > 0.01 ||
    Math.abs(rotZ) > 0.01 ||
    Math.abs(scaleX - 1) > 0.001 ||
    Math.abs(scaleY - 1) > 0.001 ||
    Math.abs(scaleZ - 1) > 0.001;

  const layerRanges = (input.sceneSnapshot.layerRanges ?? []).map((r, idx) => ({
    id: `lr_${idx}`,
    minZ: r.minZMm,
    maxZ: r.maxZMm,
    overrides: r.overrides,
  }));

  // Phase 11.2: Authoritative Printer Profile Registry — fail-closed for the 4 managed printers,
  // ZERO silent cross-printer fallback! Only falls back to built-in model-matched pack for
  // non-managed printers (e.g. generic test fixtures).
  const registry = getAuthoritativeRegistry();
  let baseMachineValues: Record<string, unknown> = {};
  let resolvedPaEnabled: boolean | undefined;

  if (registry.isManagedAuthoritativePrinter(ctx.printer.brand, ctx.printer.model)) {
    const authCtx = registry.resolveContextOrThrow(
      ctx.printer.brand,
      ctx.printer.model,
      ctx.nozzle.diameterMm,
      ctx.filament.family,
    );
    let cachedMach = cachedFactoryMachineValues.get(authCtx.contextId);
    if (!cachedMach) {
      const factoryBundle = registry.buildFactoryConfigurationBundle(authCtx);
      cachedMach = { ...factoryBundle.printer };
      cachedFactoryMachineValues.set(authCtx.contextId, cachedMach);
    }
    baseMachineValues = cachedMach;
    const explicitEnablePa =
      fil.enable_pressure_advance !== undefined ? boolOr(fil.enable_pressure_advance, false) : undefined;
    const paDecision = registry.resolvePressureAdvanceDecision(authCtx, {
      explicitEnablePa: explicitEnablePa ?? null,
      explicitPaK: fil.pressure_advance !== undefined ? numOr(fil.pressure_advance, 0) : null,
      calibratedPaK: ctx.calibration.calibratedPressureAdvanceK,
    });
    resolvedPaEnabled = paDecision.enabled;
  } else {
    const brandBundle = getBuiltInPresetsBundle(ctx.printer.brand);
    const modelNorm = ctx.printer.model.trim().toLowerCase();
    const matchingMachinePreset =
      brandBundle.machines.find(
        (m) =>
          m.name.toLowerCase().includes(modelNorm) &&
          Math.abs(Number(m.values.nozzle_diameter ?? 0.4) - ctx.nozzle.diameterMm) < 0.05,
      ) ?? brandBundle.machines.find((m) => m.name.toLowerCase().includes(modelNorm));
    baseMachineValues = matchingMachinePreset
      ? { ...(matchingMachinePreset.values as Record<string, unknown>) }
      : {};
  }

  return {
    files: [
      opts?.inProcessDirect
        ? {
            filename: input.filename,
            stlBuffer: input.stlBuffer,
            stlSha256: input.stlSha256,
          }
        : {
            filename: input.filename,
            stlBase64: input.stlBuffer.toString('base64'),
          },
    ],
    printerBrand: ctx.printer.brand,
    printerModel: ctx.printer.model,
    buildVolumeMm: ctx.printer.buildVolumeMm,
    settings: {
      materialCode: ctx.filament.variant,
      layerHeightMm,
      firstLayerHeightMm,
      wallLoops: Math.round(numOr(proc.wall_loops, 2)),
      topShellLayers: Math.round(numOr(proc.top_shell_layers, 4)),
      bottomShellLayers: Math.round(numOr(proc.bottom_shell_layers, 3)),
      infillDensityPct: numOr(proc.sparse_infill_density, 15),
      infillPattern: strOr(proc.sparse_infill_pattern, 'gyroid'),
      seamPosition: strOr(proc.seam_position, 'aligned'),
      nozzleTemp,
      bedTemp,
      printSpeedMmS: numOr(proc.outer_wall_speed, 120),
      supportEnable: boolOr(proc.enable_support, false),
      supportEnabled: boolOr(proc.enable_support, false),
      supportType: strOr(proc.support_type, 'tree(auto)'),
      brimWidthMm: numOr(proc.brim_width, 0),
      ...(hasTransforms || layerRanges.length > 0
        ? {
            sceneParts: [
              {
                fileIndex: 0,
                filename: input.filename,
                xMm: ctx.printer.buildVolumeMm.x / 2,
                yMm: ctx.printer.buildVolumeMm.y / 2,
                zMm: 0,
                rotXDeg: rotX,
                rotYDeg: rotY,
                rotZDeg: rotZ,
                scaleX,
                scaleY,
                scaleZ,
                extruder: 1,
                ...(layerRanges.length > 0 ? { layerRanges } : {}),
              },
            ],
          }
        : {}),
      elegooProfiles: {
        process: {
          ...proc,
          layer_height: layerHeightMm,
          initial_layer_print_height: firstLayerHeightMm,
        },
        filament: {
          ...fil,
          nozzle_temperature: nozzleTemp,
          nozzle_temperature_initial_layer: firstLayerNozzleTemp,
          textured_plate_temp: bedTemp,
          textured_plate_temp_initial_layer: bedTemp,
          filament_density: ctx.filament.densityGcm3,
          filament_diameter: ctx.filament.diameterMm,
          ...(resolvedPaEnabled !== undefined ? { enable_pressure_advance: resolvedPaEnabled } : {}),
        },
        machine: {
          ...baseMachineValues,
          nozzle_diameter: ctx.nozzle.diameterMm,
          ...mach,
        },
      },
    },
  };
}

@Injectable()
export class HttpOrcaWorkerAdapter implements SlicerExecutionAdapter {
  readonly adapterName = 'http_orca_slicer_2_5_3';

  private workerUrl: string;
  private timeoutMs: number;

  constructor() {
    this.workerUrl = (getEnv().SLICER_SERVICE_URL ?? 'http://127.0.0.1:6010').replace(/\/+$/, '');
    this.timeoutMs = 240_000;
  }

  configure(opts: { workerUrl?: string; timeoutMs?: number }): this {
    if (opts.workerUrl) this.workerUrl = opts.workerUrl.replace(/\/+$/, '');
    if (opts.timeoutMs) this.timeoutMs = opts.timeoutMs;
    return this;
  }

  async checkHealth(): Promise<{
    online: boolean;
    engine: string;
    binaryAvailable: boolean;
    activeJobs: number;
    maxConcurrency: number;
    workerUrl: string;
    error?: string;
  }> {
    try {
      const res = await fetch(`${this.workerUrl}/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = (await res.json()) as Record<string, unknown>;
      return {
        online: true,
        engine: String(d.engine ?? 'unknown'),
        binaryAvailable: Boolean(d.binaryAvailable),
        activeJobs: Number(d.activeJobs ?? 0),
        maxConcurrency: Number(d.maxConcurrency ?? 1),
        workerUrl: this.workerUrl,
      };
    } catch (err) {
      return {
        online: false,
        engine: 'offline',
        binaryAvailable: false,
        activeJobs: 0,
        maxConcurrency: 0,
        workerUrl: this.workerUrl,
        error: (err as Error).message,
      };
    }
  }

  async slice(input: SlicerAdapterInput): Promise<SlicerAdapterOutput> {
    const payload = buildOrcaWorkerPayload(input);

    try {
      const res = await fetch(`${this.workerUrl}/slice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          errorMessage: `Worker HTTP ${res.status} non-JSON response: ${text.slice(0, 300)}`,
        };
      }
      if (!res.ok || typeof data.gcodeText !== 'string' || !data.gcodeText.trim()) {
        return {
          ok: false,
          errorMessage: String(data.error ?? `Worker HTTP ${res.status} returned empty G-code`),
        };
      }
      return { ok: true, gcodeText: data.gcodeText };
    } catch (err) {
      return {
        ok: false,
        errorMessage: `HttpOrcaWorkerAdapter error (${this.workerUrl}): ${(err as Error).message}`,
      };
    }
  }
}
