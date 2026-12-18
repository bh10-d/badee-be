import type { ParamMap } from '../../gcode-analyzer.util';
import * as fs from 'fs';
import * as path from 'path';
const elegooCcProcessesRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'elegoo-cc-processes.generated.json'), 'utf8'));
const elegooPresetsRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'elegoo.presets.json'), 'utf8'));
import {
  type BrandPresetPack,
  type BuiltInFilamentPreset,
  type BuiltInMachinePreset,
  type BuiltInProcessPreset,
  createBrandPresetPack,
} from './preset.types';

interface RawElegooPresetsJson {
  processPresets: Array<{ name: string; nozzle: string; values: ParamMap }>;
  filamentPresets: Array<{ name: string; filamentType: string; values: ParamMap }>;
  machinePresets: Array<{ name: string; values: ParamMap }>;
}

const RAW_ELEGOO = elegooPresetsRaw as unknown as RawElegooPresetsJson;

export const ELEGOO_MACHINE_PRESETS: BuiltInMachinePreset<'elegoo'>[] = RAW_ELEGOO.machinePresets.map(
  (m) => ({
    ...m,
    brand: 'elegoo' as const,
  }),
);

export const ELEGOO_FILAMENT_PRESETS: BuiltInFilamentPreset<'elegoo'>[] = [
  ...RAW_ELEGOO.filamentPresets.map((f) => ({
    ...f,
    brand: 'elegoo' as const,
  })),
  {
    name: 'Generic TPU @ECC',
    brand: 'elegoo',
    filamentType: 'TPU',
    values: {
      filament_type: 'TPU',
      filament_density: 1.21,
      filament_flow_ratio: 0.99,
      filament_max_volumetric_speed: 4.5,
      filament_retraction_length: 0.5,
      nozzle_temperature_initial_layer: 230,
      nozzle_temperature: 228,
      hot_plate_temp_initial_layer: 45,
      hot_plate_temp: 45,
      fan_min_speed: 60,
      fan_max_speed: 90,
      overhang_fan_speed: 100,
      close_fan_the_first_x_layers: 1,
      pressure_advance: 0.035,
      enable_pressure_advance: false,
    },
  },
];

const OEM_ECC_PROCESSES = elegooCcProcessesRaw as unknown as BuiltInProcessPreset<'elegoo'>[];

export const ELEGOO_PROCESS_PRESETS: BuiltInProcessPreset<'elegoo'>[] = OEM_ECC_PROCESSES;

export const ELEGOO_PRESET_PACK: BrandPresetPack<'elegoo'> = createBrandPresetPack({
  brand: 'elegoo',
  displayName: 'Elegoo',
  machinePresets: ELEGOO_MACHINE_PRESETS,
  filamentPresets: ELEGOO_FILAMENT_PRESETS,
  processPresets: ELEGOO_PROCESS_PRESETS,
  supportedQuickMaterials: ['PLA', 'PETG', 'ABS', 'TPU'],
  defaultFilamentByMaterial: {
    PLA: 'Elegoo PLA+ @ECC',
    PETG: 'Elegoo PETG @ECC',
    ABS: 'Elegoo ABS @ECC',
    TPU: 'Generic TPU @ECC',
  },
});

export function getElegooPresetPack(): BrandPresetPack<'elegoo'> {
  return ELEGOO_PRESET_PACK;
}
