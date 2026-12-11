import { ANYCUBIC_PRESET_PACK } from './anycubic.presets';
import { BAMBU_PRESET_PACK } from './bambu.presets';
import { getElegooPresetPack } from './elegoo.presets';
import { FLASHFORGE_PRESET_PACK } from './flashforge.presets';
import type {
  BrandPresetPack,
  BuiltInFilamentPreset,
  BuiltInMachinePreset,
  BuiltInProcessPreset,
} from './preset.types';

export {
  ANYCUBIC_FILAMENT_PRESETS,
  ANYCUBIC_MACHINE_PRESETS,
  ANYCUBIC_PRESET_PACK,
  ANYCUBIC_PROCESS_PRESETS,
} from './anycubic.presets';
export {
  BAMBU_FILAMENT_PRESETS,
  BAMBU_MACHINE_PRESETS,
  BAMBU_PRESET_PACK,
  BAMBU_PROCESS_PRESETS,
} from './bambu.presets';
export { getElegooPresetPack } from './elegoo.presets';
export {
  FLASHFORGE_FILAMENT_PRESETS,
  FLASHFORGE_MACHINE_PRESETS,
  FLASHFORGE_PRESET_PACK,
  FLASHFORGE_PROCESS_PRESETS,
} from './flashforge.presets';
export * from './preset.types';

/**
 * Central Backend Brand Preset Registry.
 * To add a new printer vendor (e.g. Creality, Prusa, Qidi), create `<brand>.presets.ts`
 * implementing `BrandPresetPack` and append it to `getBrandPresetPacks()`.
 */
export function getBrandPresetPacks(): BrandPresetPack[] {
  return [getElegooPresetPack(), ANYCUBIC_PRESET_PACK, BAMBU_PRESET_PACK, FLASHFORGE_PRESET_PACK];
}

export function getBrandPresetPack(brand?: string | null): BrandPresetPack | undefined {
  const normalized = (brand ?? '').toLowerCase().trim();
  if (!normalized) return undefined;
  return getBrandPresetPacks().find((pack) => pack.brand === normalized);
}

export function getBuiltInPresetsBundle(brand?: string | null): {
  machines: BuiltInMachinePreset[];
  filaments: BuiltInFilamentPreset[];
  processes: BuiltInProcessPreset[];
} {
  const normalized = (brand ?? '').toLowerCase().trim();
  const packs = normalized
    ? (() => {
        const matched = getBrandPresetPack(normalized);
        return matched ? [matched] : [getElegooPresetPack()];
      })()
    : getBrandPresetPacks();

  return {
    machines: packs.flatMap((pack) => pack.machinePresets),
    filaments: packs.flatMap((pack) => pack.filamentPresets),
    processes: packs.flatMap((pack) => pack.processPresets),
  };
}
