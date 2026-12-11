import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { GeometryAnalysisService } from './geometry-analysis.service';
import { buildPrintContext, parseMaterialClassification } from './print-context';

/** Generates a watertight binary STL rectangular prism of dimensions (wx, wy, wz) starting at origin. */
function buildBoxStl(wx: number, wy: number, wz: number): Buffer {
  const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [
    // Bottom (Z=0, normal -Z)
    [
      [0, 0, 0],
      [0, wy, 0],
      [wx, wy, 0],
    ],
    [
      [0, 0, 0],
      [wx, wy, 0],
      [wx, 0, 0],
    ],
    // Top (Z=wz, normal +Z)
    [
      [0, 0, wz],
      [wx, 0, wz],
      [wx, wy, wz],
    ],
    [
      [0, 0, wz],
      [wx, wy, wz],
      [0, wy, wz],
    ],
    // Front (Y=0, normal -Y)
    [
      [0, 0, 0],
      [wx, 0, 0],
      [wx, 0, wz],
    ],
    [
      [0, 0, 0],
      [wx, 0, wz],
      [0, 0, wz],
    ],
    // Back (Y=wy, normal +Y)
    [
      [0, wy, 0],
      [0, wy, wz],
      [wx, wy, wz],
    ],
    [
      [0, wy, 0],
      [wx, wy, wz],
      [wx, wy, 0],
    ],
    // Left (X=0, normal -X)
    [
      [0, 0, 0],
      [0, 0, wz],
      [0, wy, wz],
    ],
    [
      [0, 0, 0],
      [0, wy, wz],
      [0, wy, 0],
    ],
    // Right (X=wx, normal +X)
    [
      [wx, 0, 0],
      [wx, wy, 0],
      [wx, wy, wz],
    ],
    [
      [wx, 0, 0],
      [wx, wy, wz],
      [wx, 0, wz],
    ],
  ];

  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const [v1, v2, v3] of tris) {
    off += 12; // normal skipped by parser
    for (const v of [v1, v2, v3]) {
      buf.writeFloatLE(v[0], off);
      buf.writeFloatLE(v[1], off + 4);
      buf.writeFloatLE(v[2], off + 8);
      off += 12;
    }
    off += 2;
  }
  return buf;
}

describe('Phase 3 — Pre-Slicing GeometryFeatureVector & PrintContext', () => {
  const geo = new GeometryAnalysisService();

  it('computes exact watertight manifold fundamentals, CoM, and deterministic geometryHash on transformed box', () => {
    const box50 = buildBoxStl(20, 20, 50);
    const r1 = geo.analyzeStl('box50.stl', box50);
    const r2 = geo.analyzeStl('box50.stl', box50);

    expect(r1.geometryHash).toBe(r2.geometryHash);
    expect(r1.fundamentals.boundingBoxMm).toEqual({ x: 20, y: 20, z: 50 });
    expect(r1.fundamentals.volumeCm3).toBeCloseTo(20.0, 1);
    expect(r1.fundamentals.surfaceAreaCm2).toBeCloseTo(48.0, 1);
    expect(r1.fundamentals.watertight).toBe(true);
    expect(r1.fundamentals.manifoldStatus).toBe('manifold_watertight');
    expect(r1.fundamentals.connectedComponents).toBe(1);
    expect(r1.shape.centerOfMassMm).toEqual({ x: 10, y: 10, z: 25 });
    expect(r1.shape.bedContactAreaMm2).toBeCloseTo(400, 0);

    // Apply 90° Y rotation -> height 50 becomes X span 50, Z becomes 20!
    const rotated = geo.analyzeStl('box50.stl', box50, {
      transform: { rotationDeg: { y: 90 } },
    });
    expect(rotated.fundamentals.boundingBoxMm.x).toBeCloseTo(50, 0);
    expect(rotated.fundamentals.boundingBoxMm.z).toBeCloseTo(20, 0);
    expect(rotated.geometryHash).not.toBe(r1.geometryHash);
  });

  it('produces distinct PrintContext for 50mm vs 200mm models, preserves unknown purpose/nozzle, and isolates PLA SILK', () => {
    const smallGeo = geo.analyzeStl('mini.stl', buildBoxStl(20, 20, 50));
    const largeGeo = geo.analyzeStl('tall.stl', buildBoxStl(50, 50, 200));

    const ctx50 = buildPrintContext({
      geometry: smallGeo,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA SILK',
    });
    const ctx200 = buildPrintContext({
      geometry: largeGeo,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.6,
      materialCode: 'PLA',
    });

    expect(ctx50.geometry?.fundamentals.modelScaleClass).toBe('miniature_under_60mm');
    expect(ctx200.geometry?.fundamentals.modelScaleClass).toBe('large_over_150mm');
    expect(ctx50.purpose).toBe('unknown');
    expect(ctx50.nozzle.material).toBe('unknown'); // Never blindly hardened_steel for unknown nozzle
    expect(ctx50.filament.family).toBe('PLA');
    expect(ctx50.filament.variant).toBe('PLA SILK');
    expect(ctx200.filament.variant).toBe('PLA');
    expect(ctx200.nozzle.maxRecommendedLayerHeightMm).toBe(0.45);
    expect(ctx50.nozzle.maxRecommendedLayerHeightMm).toBe(0.3);

    expect(parseMaterialClassification('PLA-CF').isAbrasive).toBe(true);
    expect(parseMaterialClassification('ABS').requiresEnclosure).toBe(true);
    expect(parseMaterialClassification('TPU 95A').isFlexible).toBe(true);
  });

  it('analyzes real golden Jesus STL cleanly before slicing (no support/brim contamination, detects overhangs & floating islands)', () => {
    const jesusStlPath = path.resolve(
      __dirname,
      '../../../gpt-opt-v1/jesus-in-prayer_1778879932_generate.stl',
    );
    if (!fs.existsSync(jesusStlPath)) return;
    const buf = fs.readFileSync(jesusStlPath);
    const vec = geo.analyzeStl('jesus-in-prayer.stl', buf, {
      buildVolumeMm: { x: 260, y: 260, z: 260 },
    });

    expect(vec.fundamentals.boundingBoxMm.x).toBeCloseTo(70.5, 0);
    expect(vec.fundamentals.boundingBoxMm.y).toBeCloseTo(66.8, 0);
    expect(vec.fundamentals.boundingBoxMm.z).toBeCloseTo(200, 0);
    expect(vec.fundamentals.modelScaleClass).toBe('large_over_150mm');
    expect(vec.printability.overhangAreaTotalMm2).toBeGreaterThan(500);
    expect(vec.printability.unsupportedRegionsCount).toBeGreaterThan(5);
    expect(vec.printability.stabilityIndicators.heightToBaseRatio).toBeCloseTo(2.99, 1);
    expect(['medium', 'high']).toContain(vec.printability.stabilityIndicators.tippingRisk);
    expect(vec.orientation.candidates).toHaveLength(6);
    expect(vec.provenance['fundamentals.boundingBoxMm']).toBe('directly_measured_stl');
    expect(vec.provenance['orientation.aestheticZonesProtected']).toBe('unknown');
  });
});
