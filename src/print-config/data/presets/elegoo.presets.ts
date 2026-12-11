import * as fs from 'fs';
import * as path from 'path';
import type { ParamMap } from '../../gcode-analyzer.util';
import {
  type BrandPresetPack,
  type BuiltInFilamentPreset,
  type BuiltInMachinePreset,
  type BuiltInProcessPreset,
  createBrandPresetPack,
} from './preset.types';

interface RawElegooPresetsFile {
  machinePresets: Array<{ name: string; values: ParamMap }>;
  filamentPresets: Array<{ name: string; filamentType?: string; values: ParamMap }>;
  processPresets: Array<{ name: string; nozzle?: string; values: ParamMap }>;
}

let cachedPack: BrandPresetPack<'elegoo'> | null = null;

function resolveElegooPresetsPath(): string {
  const localPath = path.join(__dirname, 'elegoo.presets.json');
  if (fs.existsSync(localPath)) return localPath;
  return path.resolve(process.cwd(), 'src', 'print-config', 'data', 'presets', 'elegoo.presets.json');
}

/**
 * Loads Elegoo built-in presets lazily from `elegoo.presets.json` and wraps them into
 * the unified BrandPresetPack<'elegoo'> contract.
 */
export function getElegooPresetPack(): BrandPresetPack<'elegoo'> {
  if (!cachedPack) {
    const raw = JSON.parse(fs.readFileSync(resolveElegooPresetsPath(), 'utf8')) as RawElegooPresetsFile;

    const machinePresets: BuiltInMachinePreset<'elegoo'>[] = raw.machinePresets.map((m) => ({
      name: m.name,
      brand: 'elegoo' as const,
      values: m.values,
    }));

    const filamentPresets: BuiltInFilamentPreset<'elegoo'>[] = raw.filamentPresets.map((f) => ({
      name: f.name,
      brand: 'elegoo' as const,
      filamentType: f.filamentType ?? 'PLA',
      values: f.values,
    }));

    const processPresets: BuiltInProcessPreset<'elegoo'>[] = raw.processPresets.map((p) => ({
      name: p.name,
      brand: 'elegoo' as const,
      nozzle: p.nozzle ?? '0.4',
      values: p.values,
    }));

    cachedPack = createBrandPresetPack({
      brand: 'elegoo',
      displayName: 'Elegoo',
      machinePresets,
      filamentPresets,
      processPresets,
    });
  }
  return cachedPack;
}
