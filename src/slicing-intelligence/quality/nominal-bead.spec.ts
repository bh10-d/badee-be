import { describe, expect, it } from 'vitest';
import type { DepositionSegment, Point3 } from './deposition-reader';
import { intersectNominalBead, reconstructNominalBead } from './nominal-bead';

const segment: DepositionSegment = {
  start: [0, 0, 0.2],
  end: [10, 0, 0.2],
  widthMm: 0.4,
  heightMm: 0.2,
  volumeMm3: 0.8,
  feedMmS: 10,
  line: 1,
  layer: 0,
  sequence: 0,
  objectId: 'test',
  kind: 'model',
  role: 'outer wall',
};

describe('nominal full-3D bead geometry', () => {
  it('has analytically known roof, underside, side and end-cap intersections', () => {
    const bead = reconstructNominalBead(segment);
    expect(bead.bounds).toEqual({ min: [-0.2, -0.2, 0], max: [10.2, 0.2, 0.2] });
    const roof = intersectNominalBead(bead, [5, 0, 0.2], [0, 0, 1])!;
    expect(roof[0]).toBeCloseTo(-0.2, 10);
    expect(roof[1]).toBeCloseTo(0, 10);
    const bottom = intersectNominalBead(bead, [5, 0, 0], [0, 0, -1])!;
    expect(bottom[0]).toBeCloseTo(-0.2, 10);
    expect(bottom[1]).toBeCloseTo(0, 10);
    const side = intersectNominalBead(bead, [5, 0, 0.1], [0, 1, 0])!;
    expect(side[0]).toBeCloseTo(-0.2, 10);
    expect(side[1]).toBeCloseTo(0.2, 10);
    const along = intersectNominalBead(bead, [0, 0, 0.1], [1, 0, 0])!;
    expect(along[0]).toBeCloseTo(-0.2, 10);
    expect(along[1]).toBeCloseTo(10.2, 10);
    expect(intersectNominalBead(bead, [5, 1, 0.1], [0, 0, 1])).toBeNull();
    expect(bead.commandedVolumeMm3).toBe(0.8);
    expect(bead.isolatedApproximationVolumeMm3).toBeCloseTo(
      Math.PI * 0.2 * 0.1 * 10 + (4 / 3) * Math.PI * 0.2 ** 2 * 0.1,
      10,
    );
  });
  it.each(
    (
      [
        [10, 0, 2],
        [0, 0, 3],
        [0, 0, -2],
      ] as Point3[]
    ).map((end) => ({ end })),
  )('handles non-planar path endpoint $end without collapsing Z', ({ end }) => {
    const bead = reconstructNominalBead({ ...segment, end });
    const center = bead.start.map((v, i) => (v + bead.end[i]) / 2) as Point3;
    const hit = intersectNominalBead(bead, center, [0, 1, 0])!;
    expect(hit[0]).toBeCloseTo(-0.2, 10);
    expect(hit[1]).toBeCloseTo(0.2, 10);
  });
  it('rejects malformed geometry and rays', () => {
    expect(() => reconstructNominalBead({ ...segment, heightMm: 0 })).toThrow('VPQE_INVALID_BEAD');
    expect(() => intersectNominalBead(reconstructNominalBead(segment), [0, 0, 0], [0, 0, 0])).toThrow(
      'VPQE_INVALID_RAY',
    );
  });
});
