import type { ParamMap } from '../../gcode-analyzer.util';

export type PrinterBrandId = 'elegoo' | 'anycubic' | 'bambu' | 'flashforge';

export type BuiltInMaterialCode = 'PLA' | 'PETG' | 'ABS' | 'TPU';

export interface BuiltInMachinePreset<B extends PrinterBrandId = PrinterBrandId> {
  name: string;
  brand: B;
  values: ParamMap;
}

export interface BuiltInFilamentPreset<B extends PrinterBrandId = PrinterBrandId> {
  name: string;
  brand: B;
  filamentType: string;
  values: ParamMap;
}

export interface BuiltInProcessPreset<B extends PrinterBrandId = PrinterBrandId> {
  name: string;
  brand: B;
  nozzle: string;
  values: ParamMap;
}

export interface BrandPresetPack<B extends PrinterBrandId = PrinterBrandId> {
  readonly brand: B;
  readonly displayName: string;
  readonly machinePresets: BuiltInMachinePreset<B>[];
  readonly filamentPresets: BuiltInFilamentPreset<B>[];
  readonly processPresets: BuiltInProcessPreset<B>[];
  readonly supportedQuickMaterials?: BuiltInMaterialCode[];
  readonly defaultFilamentByMaterial?: Partial<Record<BuiltInMaterialCode, string>>;
  resolveDefaultMachine?(
    modelSlug: string,
    machines: BuiltInMachinePreset<B>[],
  ): BuiltInMachinePreset<B> | undefined;
  resolveDefaultProcess?(
    modelSlug: string,
    processes: BuiltInProcessPreset<B>[],
  ): BuiltInProcessPreset<B> | undefined;
}

/**
 * Factory creating a uniform BrandPresetPack contract.
 * Adding a new printer brand only requires defining a pack file under `data/presets/<brand>.presets.ts`
 * and registering it in `data/presets/index.ts`.
 */
export function createBrandPresetPack<B extends PrinterBrandId>(
  pack: BrandPresetPack<B>,
): BrandPresetPack<B> {
  return pack;
}
