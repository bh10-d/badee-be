export type PrintPresetCode = 'draft' | 'standard' | 'fine' | 'strong';

export interface PrintPresetSpec {
  code: PrintPresetCode;
  name: string;
  description: string;
  layerHeightMm: number;
  infillPercent: number;
  infillPattern: 'grid' | 'gyroid';
  wallLoops: number;
  weightMultiplier: number;
  timeMultiplier: number;
}

export const PRINT_PRESETS: readonly PrintPresetSpec[] = [
  {
    code: 'draft',
    name: 'Draft / Prototype',
    description: 'Fast student draft & fit-check — 0.28mm layers, 15% infill, lowest cost.',
    layerHeightMm: 0.28,
    infillPercent: 15,
    infillPattern: 'grid',
    wallLoops: 2,
    weightMultiplier: 0.92,
    timeMultiplier: 0.72,
  },
  {
    code: 'standard',
    name: 'Standard / Visual',
    description: 'Balanced surface finish & strength — 0.20mm layers, 15% Gyroid, 2 walls.',
    layerHeightMm: 0.2,
    infillPercent: 15,
    infillPattern: 'gyroid',
    wallLoops: 2,
    weightMultiplier: 1.0,
    timeMultiplier: 1.0,
  },
  {
    code: 'fine',
    name: 'Fine / Detailed',
    description: 'Smooth miniatures & high-detail models — 0.12mm layers, 15% Gyroid, 3 walls.',
    layerHeightMm: 0.12,
    infillPercent: 15,
    infillPattern: 'gyroid',
    wallLoops: 3,
    weightMultiplier: 1.06,
    timeMultiplier: 1.55,
  },
  {
    code: 'strong',
    name: 'Strong / Mechanical',
    description: 'Load-bearing brackets, gears & mounts — 0.20mm layers, 40% Gyroid, 4 walls.',
    layerHeightMm: 0.2,
    infillPercent: 40,
    infillPattern: 'gyroid',
    wallLoops: 4,
    weightMultiplier: 1.45,
    timeMultiplier: 1.35,
  },
] as const;

export function getPrintPreset(code?: string | null): PrintPresetSpec {
  const norm = (code ?? 'standard').toLowerCase();
  return PRINT_PRESETS.find((p) => p.code === norm) ?? PRINT_PRESETS[1];
}
