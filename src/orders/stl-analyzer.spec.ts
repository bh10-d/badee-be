import { describe, expect, it } from 'vitest';
import { StlAnalyzerService } from './stl-analyzer.service';

/** Helper to construct a valid Binary STL Buffer from a list of triangles (9 floats each). */
function buildBinaryStl(
  tris: Array<[number, number, number, number, number, number, number, number, number]>,
): Buffer {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const t of tris) {
    off += 12; // normal (recomputed by analyzer)
    for (let i = 0; i < 9; i++) {
      buf.writeFloatLE(t[i], off);
      off += 4;
    }
    off += 2;
  }
  return buf;
}

/** Builds a closed axis-aligned box [x0..x1, y0..y1, z0..z1] with outward-pointing normals. */
function makeBoxTris(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): Array<[number, number, number, number, number, number, number, number, number]> {
  return [
    // Bottom (normal -Z)
    [x0, y0, z0, x0, y1, z0, x1, y1, z0],
    [x0, y0, z0, x1, y1, z0, x1, y0, z0],
    // Top (normal +Z)
    [x0, y0, z1, x1, y1, z1, x0, y1, z1],
    [x0, y0, z1, x1, y0, z1, x1, y1, z1],
    // Front -Y
    [x0, y0, z0, x1, y0, z0, x1, y0, z1],
    [x0, y0, z0, x1, y0, z1, x0, y0, z1],
    // Back +Y
    [x0, y1, z0, x1, y1, z1, x1, y1, z0],
    [x0, y1, z0, x0, y1, z1, x1, y1, z1],
    // Left -X
    [x0, y0, z0, x0, y0, z1, x0, y1, z1],
    [x0, y0, z0, x0, y1, z1, x0, y1, z0],
    // Right +X
    [x1, y0, z0, x1, y1, z1, x1, y0, z1],
    [x1, y0, z0, x1, y1, z0, x1, y1, z1],
  ];
}

describe('StlAnalyzerService', () => {
  const analyzer = new StlAnalyzerService();

  it('classifies a flat stable cube as auto_ready with zero overhangs', () => {
    const stl = buildBinaryStl(makeBoxTris(0, 40, 0, 40, 0, 20));
    const res = analyzer.analyze('flat_cube.stl', stl, { presetCode: 'standard' });

    expect(res.riskLevel).toBe('auto_ready');
    expect(res.overhangPercent).toBe(0);
    expect(res.needsSupport).toBe(false);
    expect(res.needsBrim).toBe(false);
    expect(res.sizeMm).toEqual({ x: 40, y: 40, z: 20 });
    expect(res.volumeCm3).toBeCloseTo(32, 0);
  });

  it('detects overhangs on an inverted T-shape and enables automatic Tree Support', () => {
    // Stem 10x10x30 on bed + wide floating roof 50x50 from z=30..35
    const stl = buildBinaryStl([...makeBoxTris(20, 30, 20, 30, 0, 30), ...makeBoxTris(0, 50, 0, 50, 30, 35)]);
    const res = analyzer.analyze('inverted_t.stl', stl, { presetCode: 'strong' });

    expect(res.needsSupport).toBe(true);
    expect(res.supportType).toBe('tree');
    expect(res.overhangPercent).toBeGreaterThan(10);
    expect(res.supportExtraGrams).toBeGreaterThan(0);
    expect(res.recommendedOrientation.shouldRotate).toBe(true);
    expect(res.presetCode).toBe('strong');
  });

  it('flags a tall narrow unstable tower as needs_review with Brim recommendation', () => {
    const stl = buildBinaryStl(makeBoxTris(0, 10, 0, 10, 0, 160));
    const res = analyzer.analyze('tall_tower.stl', stl);

    expect(res.needsBrim).toBe(true);
    expect(res.brimWidthMm).toBe(8);
    expect(res.stabilityRatio).toBe(16);
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});
