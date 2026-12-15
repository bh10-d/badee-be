import { describe, expect, it } from 'vitest';
import { resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import { formatZodFieldErrors } from './slicer.schemas';
import { clampSlicerSettingsToHardware, computeSliceCacheKey, slicerSettingsSchema } from './slicer.service';

describe('SlicerService helpers', () => {
  it('clamps nozzle and bed temperatures strictly against printer hardware specs', () => {
    const specs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x', null, {
      thermalLimits: { maxNozzleTemp: 260, maxBedTemp: 95 },
    });
    const settings = slicerSettingsSchema.parse({
      materialCode: 'ABS',
      nozzleTemp: 300,
      bedTemp: 110,
      supportEnabled: true,
      supportType: 'tree',
    });

    const { clamped, warnings } = clampSlicerSettingsToHardware(settings, specs);
    expect(clamped.nozzleTemp).toBe(260);
    expect(clamped.bedTemp).toBe(95);
    expect(warnings).toHaveLength(2);
  });

  it('produces deterministic SHA-256 cache keys sensitive to STL content, printer model, and settings', () => {
    const baseSettings = slicerSettingsSchema.parse({ layerHeightMm: 0.2, infillPercent: 15 });
    const files = [{ filename: 'part.stl', stlBase64: 'c29tZS1zdGwtYnl0ZXM=' }];

    const k1 = computeSliceCacheKey('elegoo', 'cc1', files, baseSettings);
    const k2 = computeSliceCacheKey('elegoo', 'cc1', files, baseSettings);
    const kDiffModel = computeSliceCacheKey('anycubic', 'kobra-x', files, baseSettings);
    const kDiffInfill = computeSliceCacheKey('elegoo', 'cc1', files, {
      ...baseSettings,
      infillPercent: 40,
    });

    expect(k1).toBe(k2);
    expect(k1).not.toBe(kDiffModel);
    expect(k1).not.toBe(kDiffInfill);
  });

  it('accepts Bambu Fast & Smooth payload including widened valid ranges and clamps H2D temps on A1', () => {
    const bambuPayload = {
      materialCode: 'PLA',
      layerHeightMm: 0.2,
      firstLayerHeightMm: 0.2,
      seamPosition: 'aligned',
      wallLoops: 3,
      topShellLayers: 0,
      bottomShellLayers: 3,
      infillPercent: 10,
      infillPattern: 'cubic',
      nozzleTemp: 340,
      bedTemp: 65,
      printSpeedMmS: 60,
      fanSpeedPercent: 100,
      supportEnabled: true,
      supportType: 'tree',
      overhangThresholdDeg: 10,
      supportOnBuildPlateOnly: true,
      brimType: 'none',
      brimWidthMm: 5,
      autoOrient: false,
      autoArrange: true,
      sceneParts: [
        {
          filename: 'part.stl',
          layerRanges: [
            {
              minZ: 74.2,
              maxZ: 75.8,
              overrides: { wall_loops: 7, top_surface_speed: 40 },
            },
          ],
        },
      ],
    };

    const parsed = slicerSettingsSchema.safeParse(bambuPayload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const a1Specs = resolvePrinterHardwareSpecs('bambu', 'a1', null);
    const { clamped } = clampSlicerSettingsToHardware(parsed.data, a1Specs);
    expect(clamped.nozzleTemp).toBe(300);
    expect(parsed.data.overhangThresholdDeg).toBe(10);
  });

  it('formats Zod field errors into a readable summary message', () => {
    const invalid = slicerSettingsSchema.safeParse({ overhangThresholdDeg: 5 });
    expect(invalid.success).toBe(false);
    if (invalid.success) return;

    const formatted = formatZodFieldErrors(invalid.error);
    expect(formatted.message).toContain('overhangThresholdDeg');
    expect(formatted.fieldErrors.overhangThresholdDeg?.length).toBeGreaterThan(0);
  });

  it('preserves per-slot projectFilaments presetName and clamps profileValues against hardware limits', () => {
    const specs = resolvePrinterHardwareSpecs('flashforge', 'creator-5-pro', null, {
      thermalLimits: { maxNozzleTemp: 300, maxBedTemp: 110 },
    });
    const settings = slicerSettingsSchema.parse({
      projectFilaments: [
        {
          id: 1,
          material: 'PLA',
          presetName: 'My Custom PLA',
          colorHex: '#111111',
          nozzleTemp: 215,
          bedTemp: 60,
          profileValues: { nozzle_temperature: 215, fan_min_speed: 80 },
        },
        {
          id: 2,
          material: 'PA-CF',
          presetName: 'My Custom PA-CF',
          colorHex: '#222222',
          nozzleTemp: 330,
          bedTemp: 120,
          enablePressureAdvance: true,
          profileValues: { nozzle_temperature: 330, textured_plate_temp: 120, filament_flow_ratio: 0.96 },
        },
      ],
    });

    const { clamped, warnings } = clampSlicerSettingsToHardware(settings, specs);
    expect(clamped.projectFilaments?.[0]?.presetName).toBe('My Custom PLA');
    expect(clamped.projectFilaments?.[1]?.nozzleTemp).toBe(300);
    expect(clamped.projectFilaments?.[1]?.bedTemp).toBe(110);
    expect(clamped.projectFilaments?.[1]?.profileValues?.nozzle_temperature).toBe(300);
    expect(clamped.projectFilaments?.[1]?.profileValues?.textured_plate_temp).toBe(110);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });
});
