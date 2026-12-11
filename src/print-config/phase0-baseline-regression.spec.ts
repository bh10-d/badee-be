import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { clampSlicerSettingsToHardware, slicerSettingsSchema } from '../slicer/slicer.schemas';
import { parseGcodeConfigMetadata, parseGcodeForAnalysis } from './gcode-analyzer.util';
import {
  matchesMaterialStrict,
  resolveDetailedMaterialCode,
  resolveEffectiveNozzleType,
} from './knowledge-advisor.util';
import { analyzePrintQuality } from './print-quality-analyzer';

// Typed dynamic imports for ESM slicer-worker modules (Phase 0 baseline characterization)
interface WorkerProfileBuilders {
  buildOrcaProfiles: (payload: Record<string, unknown>) => {
    machine: Record<string, unknown>;
    process: Record<string, unknown>;
    filament: Record<string, unknown>;
    filaments: Array<Record<string, unknown>>;
  };
}
interface WorkerGcodeTemplates {
  applyLayerGcodeInjections: (gcodeText: string, payload: Record<string, unknown>) => string;
  parseGcodeStats: (gcodeText: string) => {
    estimatedSec: number | null;
    filamentGrams: number | null;
    filamentMeters: number | null;
    perFilamentGrams: number[];
    toolchangeCount: number;
    layerCount: number;
  };
}

const loadProfileBuilders = (): Promise<WorkerProfileBuilders> =>
  import(pathToFileURL(path.resolve(__dirname, '../../slicer-worker/profile-builders.mjs')).href);
const loadGcodeTemplates = (): Promise<WorkerGcodeTemplates> =>
  import(pathToFileURL(path.resolve(__dirname, '../../slicer-worker/gcode-templates.mjs')).href);

/**
 * Phase 0 Baseline Regression Suite (Master Plan V2 — Phase 0.2 & 0.3).
 *
 * Each test deterministically reproduces a confirmed P0/P1 defect found during the Phase 0
 * source-code re-audit. As each subsequent phase (Phases 1–5) resolves a defect, its test
 * flips from reproducing the pre-refactor bug to asserting the fixed invariant permanently.
 */
describe('Phase 0 Baseline — Confirmed P0/P1 Defect Reproductions', () => {
  it('BUG-P0-01 [FIXED in Phase 1.1]: stale projectFilaments[0] does NOT overwrite filamentValues nozzle_temperature or initial-layer delta', async () => {
    const { buildOrcaProfiles } = await loadProfileBuilders();
    const res = buildOrcaProfiles({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      buildVolumeMm: { x: 260, y: 260, z: 260 },
      settings: {
        materialCode: 'PLA',
        nozzleTemp: 205,
        bedTemp: 60,
        elegooProfiles: {
          filament: {
            nozzle_temperature: '205',
            nozzle_temperature_initial_layer: '215',
            filament_flow_ratio: '0.96',
          },
        },
        // Stale default projectFilaments[0] must NOT clobber explicit filamentValues!
        projectFilaments: [{ id: 1, material: 'PLA', colorHex: '#00AE42', nozzleTemp: 220, bedTemp: 60 }],
      },
    });

    expect(res.filaments[0].nozzle_temperature).toEqual(['205']);
    expect(res.filaments[0].nozzle_temperature_initial_layer).toEqual(['215']);
    expect(res.filaments[0].filament_flow_ratio).toEqual(['0.96']);
  });

  it('BUG-P0-02 [FIXED in Phase 1.1]: tempTowerSteps.tempC emits valid M104 S<temp> (never NaN) and layerActions.type injects pause', async () => {
    const { applyLayerGcodeInjections } = await loadGcodeTemplates();
    const sampleGcode = [
      ';LAYER_CHANGE',
      ';Z:0.2',
      'G1 X10 Y10 Z0.2 E1.0',
      ';LAYER_CHANGE',
      ';Z:10.2',
      'G1 X20 Y20 Z10.2 E2.0',
    ].join('\n');

    const schemaParsed = slicerSettingsSchema.parse({
      tempTowerSteps: [{ zMm: 10, tempC: 205 }],
      layerActions: [{ layer: 2, type: 'pause' }],
    });

    const injected = applyLayerGcodeInjections(sampleGcode, {
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      settings: schemaParsed,
    });
    expect(injected).not.toContain('NaN');
    expect(injected).toContain('M104 S205');
    expect(injected).toContain('M600');
  });

  it('BUG-P0-03 [FIXED in Phase 1.1]: schema accepts material variants/fields and matches worker bedType/printSequence keys', async () => {
    expect(slicerSettingsSchema.safeParse({ materialCode: 'PLA SILK' }).success).toBe(true);
    expect(slicerSettingsSchema.safeParse({ materialCode: 'ASA' }).success).toBe(true);
    expect(slicerSettingsSchema.safeParse({ seamPosition: 'back' }).success).toBe(true);
    expect(slicerSettingsSchema.safeParse({ brimType: 'outer_only' }).success).toBe(true);

    const { buildOrcaProfiles } = await loadProfileBuilders();
    const parsed = slicerSettingsSchema.parse({
      bedType: 'Textured PEI Plate',
      printSequence: 'by object',
    });
    const res = buildOrcaProfiles({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      buildVolumeMm: { x: 260, y: 260, z: 260 },
      settings: parsed,
    });
    expect(res.process.curr_bed_type).toBe('Textured PEI Plate');
    expect(res.process.print_sequence).toBe('by object');
  });

  it('BUG-P0-04 [FIXED in Phase 1.1]: ORCA_ARRAY_KEYS serializes filament retraction/z_hop/wipe keys as Orca arrays', async () => {
    const { buildOrcaProfiles } = await loadProfileBuilders();
    const res = buildOrcaProfiles({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      buildVolumeMm: { x: 260, y: 260, z: 260 },
      settings: {
        elegooProfiles: {
          filament: {
            filament_retraction_length: '0.8',
            filament_retraction_speed: '35',
            filament_z_hop: '0.2',
            filament_z_hop_types: 'Slope Lift',
          },
        },
      },
    });
    expect(res.filaments[0].filament_retraction_length).toEqual(['0.8']);
    expect(res.filaments[0].filament_retraction_speed).toEqual(['35']);
    expect(res.filaments[0].filament_z_hop).toEqual(['0.2']);
    expect(res.filaments[0].filament_z_hop_types).toEqual(['Slope Lift']);
  });

  it('BUG-P0-05 [FIXED in Phase 1.2]: buildOrcaProfiles preserves Kobra X klipper flavor matching OEM AnycubicSlicerNext', async () => {
    const { buildOrcaProfiles } = await loadProfileBuilders();
    const res = buildOrcaProfiles({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      buildVolumeMm: { x: 260, y: 260, z: 260 },
      settings: {
        elegooProfiles: {
          machine: { gcode_flavor: 'klipper' },
        },
      },
    });
    expect(res.machine.gcode_flavor).toBe('klipper');
  });

  it('BUG-P0-06 [FIXED in Phase 1.3]: GcodeValidatorService blocks NaN, G9111 over-temp, SET_HEATER_TEMPERATURE, and FIRMWARE_RESTART', () => {
    const validator = new GcodeValidatorService();
    const kobraSpecs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x');
    const dangerousGcode = [
      'G9111 bedTemp=999 extruderTemp=999',
      'M104 SNaN',
      'G1 XNaN Y50 Z0.2 E1.0',
      'SET_HEATER_TEMPERATURE HEATER=extruder TARGET=450',
      'FIRMWARE_RESTART',
    ].join('\n');

    const res = validator.validate(dangerousGcode, {
      maxNozzleTemp: kobraSpecs.thermalLimits.maxNozzleTemp,
      maxBedTemp: kobraSpecs.thermalLimits.maxBedTemp,
      maxChamberTemp: kobraSpecs.thermalLimits.maxChamberTemp,
      buildVolume: kobraSpecs.buildVolumeMm,
      travelLimitsMm: kobraSpecs.travelLimitsMm,
      maxAccelMmS2: kobraSpecs.motionLimits.maxAccelMmS2,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      remainingRentalSec: null,
    });

    expect(res.safe).toBe(false);
    expect(res.stats.maxNozzleTemp).toBe(999);
    expect(res.stats.maxBedTemp).toBe(999);
    expect(res.violations.some((v) => v.includes('G9111'))).toBe(true);
    expect(res.violations.some((v) => v.includes('NaN'))).toBe(true);
    expect(res.violations.some((v) => v.includes('SET_HEATER_TEMPERATURE'))).toBe(true);
    expect(res.violations.some((v) => v.includes('FIRMWARE_RESTART'))).toBe(true);
  });

  it('BUG-P0-07 [FIXED in Phase 1.3]: clampSlicerSettingsToHardware clamps elegooProfiles.filament temperatures', () => {
    const specs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x', null, {
      thermalLimits: { maxNozzleTemp: 260, maxBedTemp: 95 },
    });
    const parsed = slicerSettingsSchema.parse({
      nozzleTemp: 210,
      bedTemp: 60,
      elegooProfiles: {
        filament: {
          nozzle_temperature: '340',
          hot_plate_temp: '130',
        },
      },
    });
    const { clamped, warnings } = clampSlicerSettingsToHardware(parsed, specs);
    expect((clamped.elegooProfiles?.filament as Record<string, unknown>)?.nozzle_temperature).toBe('260');
    expect((clamped.elegooProfiles?.filament as Record<string, unknown>)?.hot_plate_temp).toBe('95');
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('BUG-P0-08 [FIXED in Phase 4]: worker parseGcodeStats counts real layers without double-counting AFTER_LAYER_CHANGE', async () => {
    const { parseGcodeStats } = await loadGcodeTemplates();
    const gcode = [
      ';LAYER_CHANGE',
      ';Z:0.2',
      '; AFTER_LAYER_CHANGE',
      'G1 X10 Y10 E1',
      ';LAYER_CHANGE',
      ';Z:0.4',
      '; AFTER_LAYER_CHANGE',
      'G1 X20 Y20 E2',
      ';LAYER_CHANGE',
      ';Z:0.6',
      '; AFTER_LAYER_CHANGE',
      'G1 X30 Y30 E3',
    ].join('\n');

    const stats = parseGcodeStats(gcode);
    expect(stats.layerCount).toBe(3);
  });

  it('BUG-P0-09 [FIXED in Phase 4]: parseGcodeForAnalysis maps untyped purge to Other, uses metadata density, separates layers and object bounds', () => {
    const gcode = [
      'G90',
      'M83',
      '; filament_density = 1.04',
      '; filament_diameter = 1.75',
      'G1 X0 Y0 Z0.3 F3000',
      'G1 X200 Y0 E200 F1200', // Untyped purge line at Z=0.3
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';TYPE:Outer wall',
      'G1 X50 Y50 Z0.2 F3000',
      'G1 X70 Y50 E100 F1800',
      'G1 X70 Y70 E100 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Support',
      'G1 X120 Y120 Z0.4 F3000',
      'G1 X130 Y120 E100 F1800',
    ].join('\n');

    const parsed = parseGcodeForAnalysis(gcode, 500_000);
    // Untyped purge is roleId=13 (Other), NEVER Gap infill (9)
    expect(parsed.featureStats.some((s) => s.roleId === 9)).toBe(false);
    expect(parsed.featureStats.some((s) => s.roleId === 13)).toBe(true);
    // Object bounds strictly reflect 20x20mm object, NOT 200mm purge or 130mm support
    expect(parsed.sizeMm.x).toBe(20);
    expect(parsed.sizeMm.y).toBe(20);
    // Object vs support-only layer separation works
    expect(parsed.objectLayerCount).toBe(1);
    expect(parsed.supportOnlyLayerCount).toBe(1);
    // Uses ABS 1.04 g/cm³ density (500mm * pi * 0.875^2 * 0.00104 = 1.25g, NOT 1.49g PLA)
    const totalGrams = parsed.featureStats.reduce((a, b) => a + b.filamentGrams, 0);
    expect(totalGrams).toBeCloseTo(1.25, 1);
  });

  it('BUG-P0-10 [FIXED in Phase 4]: preview decimation (maxSegments) NEVER corrupts shortLayerStreak on identical G-code', () => {
    const lines: string[] = ['G90', 'M83'];
    for (let l = 1; l <= 25; l++) {
      const z = (l * 0.2).toFixed(2);
      lines.push(';LAYER_CHANGE', `;Z:${z}`, ';TYPE:Outer wall', `G1 X10 Y10 Z${z} F6000`);
      for (let s = 0; s < 200; s++) {
        const x = s % 2 === 0 ? 14 : 10;
        const y = 10 + (s % 10) * 0.4;
        lines.push(`G1 X${x.toFixed(1)} Y${y.toFixed(1)} E0.05 F3600`);
      }
    }
    const gcode = lines.join('\n');
    const full = parseGcodeForAnalysis(gcode, 100_000);
    const decimated = parseGcodeForAnalysis(gcode, 500);

    const cfg = { layer_height: '0.2', outer_wall_speed: '60', wall_loops: '3' };
    const repFull = analyzePrintQuality(full, cfg, {}, {}, 'anycubic', 'kobra-x', 'en');
    const repDec = analyzePrintQuality(decimated, cfg, {}, {}, 'anycubic', 'kobra-x', 'en');

    // Full-res and decimated MUST produce identical shortLayerStreak === 0!
    expect(repFull.features.shortLayerStreak).toBe(0);
    expect(repDec.features.shortLayerStreak).toBe(0);
  });

  it('BUG-P0-11 [FIXED in Phase 5]: quality scorer does NOT reward Spiral Lift when z_hop === 0 and does NOT penalize calibrated flow 0.95', () => {
    const gcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';TYPE:Outer wall',
      'G1 X10 Y10 Z0.2 F3000',
      'G1 X60 Y10 E2.0 F3600',
      'G1 X60 Y60 E2.0 F3600',
      ';TYPE:Support',
      'G1 X80 Y10 Z0.2 F6000',
      'G1 X80 Y40 E1.0 F3600',
    ].join('\n');
    const parsed = parseGcodeForAnalysis(gcode, 50_000);

    const repSpiralZero = analyzePrintQuality(
      parsed,
      { layer_height: '0.2', outer_wall_speed: '60', wall_loops: '3' },
      { filament_flow_ratio: '0.95', nozzle_temperature: '220' },
      { z_hop: '0', z_hop_types: 'Spiral Lift', retraction_length: '0.8', retraction_speed: '35' },
      'anycubic',
      'kobra-x',
      'en',
    );
    const repNormalZero = analyzePrintQuality(
      parsed,
      { layer_height: '0.2', outer_wall_speed: '60', wall_loops: '3' },
      { filament_flow_ratio: '0.98', nozzle_temperature: '220' },
      { z_hop: '0', z_hop_types: 'Normal Lift', retraction_length: '0.8', retraction_speed: '35' },
      'anycubic',
      'kobra-x',
      'en',
    );

    // Fixed A: Spiral Lift gets ZERO bonus when z_hop is 0 (disabled!)
    expect(repSpiralZero.subScores.antiStringing).toBe(repNormalZero.subScores.antiStringing);
    // Fixed B: Calibrated flow 0.95 is NOT penalized vs 0.98
    expect(repSpiralZero.subScores.antiPitting).toBe(repNormalZero.subScores.antiPitting);
  });

  it('BUG-P0-12 [FIXED in Phase 6]: knowledge-advisor isolates PLA SILK from plain PLA and keeps unknown nozzle as unknown', () => {
    const silk = resolveDetailedMaterialCode({
      explicitMaterialCode: 'PLA SILK',
      filament: {},
    });
    const plainPla = resolveDetailedMaterialCode({
      explicitMaterialCode: 'PLA',
      filament: {},
    });
    expect(silk.detailedCode).toBe('PLA SILK');
    expect(matchesMaterialStrict(['PLA'], silk)).toBe(false);
    expect(matchesMaterialStrict(['PLA SILK'], plainPla)).toBe(false);
    expect(matchesMaterialStrict(['PLA SILK'], silk)).toBe(true);
    // Unknown non-Bambu/non-Elegoo printer nozzle MUST NOT silently default to hardened_steel
    expect(resolveEffectiveNozzleType('anycubic', 'kobra-x', {})).toBe('unknown');
  });

  it('BUG-P0-13 [FIXED in Phase 4]: parseGcodeConfigMetadata recognizes FlashForge and parses headers past >32KB thumbnails', () => {
    const bigThumbnail = `; ${'A'.repeat(40_000)}`;
    const bodyPadding = 'G1 X10 Y10 E0.1\n'.repeat(6500);
    const gcode = [
      bigThumbnail,
      '; estimated printing time (normal mode) = 1h 20m 5s',
      '; filament used [g] = 42.5',
      bodyPadding,
      ';CONFIG_BLOCK_START',
      '; printer_model = FlashForge Creator 5 Pro',
      ';CONFIG_BLOCK_END',
    ].join('\n');
    const meta = parseGcodeConfigMetadata(gcode);
    expect(meta.printerBrand).toBe('flashforge');
    expect(meta.printerModel).toBe('creator-5-pro');
    expect(meta.estimatedSec).toBe(4805);
    expect(meta.filamentGrams).toBe(42.5);
  });
});
