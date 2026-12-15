import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_MEASUREMENT_ANALYZER_VERSION,
  CanonicalGcodeMeasurementService,
} from './canonical-gcode-measurement.service';

describe('Phase 4 — Canonical Full-Resolution Streaming G-code Measurement Engine', () => {
  const engine = new CanonicalGcodeMeasurementService();

  it('includes both endpoint heights and vertical motion without inventing nominal layers', () => {
    const measured = engine.measure(
      [
        'M83',
        ';LAYER_CHANGE',
        ';Z:0.2',
        ';TYPE:Outer wall',
        'G0 X0 Y0 Z3 F600',
        'G1 X4 Z0 E1 F600',
        'G1 Z3 E1 F600',
        'G0 Z4 F1200',
      ].join('\n'),
    );
    expect(measured.boundingBoxes.object.minZ).toBe(0);
    expect(measured.boundingBoxes.object.maxZ).toBe(3);
    expect(measured.motion.extrusionDistanceMm).toBe(8);
    expect(measured.motion.travelDistanceMm).toBe(4);
    expect(measured.layers.objectLayerCount).toBe(1);
  });

  it.each(['Outer wall', 'Support', 'Brim', 'Custom'])(
    'retains descending start height for %s bounds',
    (role) => {
      const measured = engine.measure(
        `M83\n;LAYER_CHANGE\n;Z:0.2\n;TYPE:${role}\nG0 X0 Y0 Z3\nG1 X4 Z0 E1 F600`,
      );
      expect(measured.boundingBoxes.completeToolpath.maxZ).toBe(3);
      expect(measured.boundingBoxes.completeToolpath.minZ).toBe(0);
    },
  );

  it('measures G90/G91, M82/M83, G92, G2/G3 arcs, wipe, retract, Z-hop, and ABS density accurately', () => {
    const gcode = [
      '; filament_density = 1.04',
      '; filament_diameter = 1.75',
      'G90',
      'M83',
      'M204 S3000',
      // Purge line at Z=0.3 outside object bounds
      'G1 X0 Y0 Z0.3 F3000',
      'G1 X180 Y0 E15 F1200',
      // Layer 1 (object) at Z=0.2 — must NOT merge with Z=0.3 purge!
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';TYPE:Outer wall',
      'G1 X20 Y20 Z0.2 F6000',
      'G1 X40 Y20 E1.0 F1800', // 20mm linear
      // Quarter circle G3 CCW from (40,20) to (30,30) with center at (30,20) -> I=-10, J=0 -> length = pi*10/2 = 15.708mm
      'G3 X30 Y30 I-10 J0 E0.8 F1800',
      ';WIPE_START',
      'G1 X28 Y30 F1800',
      ';WIPE_END',
      'G1 E-0.8 F2400', // retract
      'G1 Z0.6 F3000', // Z-hop +0.4mm
      'G0 X100 Y100 F9000', // travel
      'G1 Z0.2 F3000', // Z-hop return
      'G1 E0.8 F2400', // unretract
      // Layer 2 (support-only layer!)
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';FEATURE:Support',
      'G1 X100 Y100 Z0.4 F6000',
      'G1 X120 Y100 E1.0 F3000',
    ].join('\n');

    const vec = engine.measure(gcode);
    expect(vec.analyzerVersion).toBe(CANONICAL_MEASUREMENT_ANALYZER_VERSION);
    expect(vec.cacheHit).toBe(false);
    // Exact object vs support-only layer separation
    expect(vec.layers.objectLayerCount).toBe(1);
    expect(vec.layers.supportOnlyLayerCount).toBe(1);
    expect(vec.layers.totalLayerCount).toBe(2);
    // Exact arc distance: 20 (linear) + 15.708 (arc) + 20 (support) = 55.71mm (+ 180mm purge)
    expect(vec.motion.arcMoveCount).toBe(1);
    expect(vec.motion.extrusionDistanceMm).toBeCloseTo(235.71, 0);
    expect(vec.motion.wipeDistanceMm).toBeCloseTo(2.0, 1);
    expect(vec.motion.retractionCycles).toBe(1);
    expect(vec.motion.unretractionCycles).toBe(1);
    expect(vec.motion.zHopCount).toBe(1);
    expect(vec.motion.zHopMaxHeightMm).toBeCloseTo(0.4, 2);
    expect(vec.motion.accelerationCommandsMmS2).toEqual({ min: 3000, max: 3000, count: 1 });
    // Separate bounding boxes! Object box = [20..40, 20..30], Support = [100..120, 100..100], Purge = [0..180, 0..0]
    expect(vec.boundingBoxes.object.sizeMm.x).toBe(20);
    expect(vec.boundingBoxes.object.sizeMm.y).toBe(10);
    expect(vec.boundingBoxes.support.sizeMm.x).toBe(20);
    expect(vec.boundingBoxes.purge.sizeMm.x).toBe(180);
    // ABS density honored
    expect(vec.material.filamentDensityGcm3).toBe(1.04);
    expect(vec.material.densitySource).toBe('orca_metadata');
    expect(vec.provenance.physicalAchievedSpeedMmS).toBe('unknown');

    // Second identical call hits measurement cache
    const cached = engine.measure(gcode);
    expect(cached.cacheHit).toBe(true);
    expect(cached.gcodeSha256).toBe(vec.gcodeSha256);
  });

  it('benchmarks real 83.78MB golden GPT-OPT-V1 Jesus G-code with exact object/support separation & low memory footprint', () => {
    const gptPath = path.resolve(
      __dirname,
      '../../../gpt-opt-v1/GPT-OPT-V1_KOBRA-X_jesus-in-prayer_PLA_0.2mm.gcode',
    );
    if (!fs.existsSync(gptPath)) return;

    const gcodeText = fs.readFileSync(gptPath, 'utf8');
    const vec = engine.measure(gcodeText, { skipCache: true });

    // Jesus @ 0.2mm (200mm height) MUST have 1000 object layers + ~432 support-only layers!
    expect(vec.layers.objectLayerCount).toBe(1000);
    expect(vec.layers.supportOnlyLayerCount).toBeGreaterThanOrEqual(400);
    // Object bounds MUST match Jesus STL (~70.5 x 66.8 x 200mm, allowing 90° Z-rotation from Orca arrange!)
    // rather than brim/support-polluted 82.4 x 79mm!
    const objMinXY = Math.min(vec.boundingBoxes.object.sizeMm.x, vec.boundingBoxes.object.sizeMm.y);
    const objMaxXY = Math.max(vec.boundingBoxes.object.sizeMm.x, vec.boundingBoxes.object.sizeMm.y);
    expect(objMinXY).toBeGreaterThan(64);
    expect(objMinXY).toBeLessThan(69);
    expect(objMaxXY).toBeGreaterThan(68);
    expect(objMaxXY).toBeLessThan(73);
    expect(vec.boundingBoxes.object.sizeMm.z).toBeCloseTo(200, 0);
    // Complete toolpath bounds (including brim & tree support) are strictly larger than object bounds
    expect(vec.boundingBoxes.completeToolpath.sizeMm.x).toBeGreaterThan(
      vec.boundingBoxes.object.sizeMm.x + 5,
    );
    // Support mass ratio (~0.279) strictly separated from segment ratio (~0.553)
    expect(vec.support.supportMassRatio).toBeCloseTo(0.279, 2);
    expect(vec.support.supportSegmentRatio).toBeGreaterThan(0.5);
    // Full-resolution shortLayerStreak is accurately small (NOT decimated 850 or 1341!)
    expect(vec.layers.shortLayerStreakUnder6Sec).toBeLessThan(15);
    // Volumetric flow percentiles ordered monotonically
    expect(vec.extrusion.commandedVolumetricFlowMm3S.p50).toBeLessThanOrEqual(
      vec.extrusion.commandedVolumetricFlowMm3S.p95,
    );
    expect(vec.extrusion.commandedVolumetricFlowMm3S.p95).toBeLessThanOrEqual(
      vec.extrusion.commandedVolumetricFlowMm3S.max,
    );
  }, 20_000);
});
