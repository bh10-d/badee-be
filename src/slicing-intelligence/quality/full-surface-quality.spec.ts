import { describe, expect, it } from 'vitest';
import { FullSurfaceQualityService } from './full-surface-quality.service';
import { makeQualityFixture } from './quality-fixtures';
import { sampleMeshSurface } from './surface-sampling';
import { readStlTriangles } from './virtual-print-quality.service';

const stl = makeQualityFixture('flat');
const options = { translationMm: [0, 0, 0] as [number, number, number], spacingMm: 1 };
function* fillCube(roofOnly = false) {
  yield 'M83';
  yield ';WIDTH:0.4';
  yield ';HEIGHT:0.2';
  yield ';TYPE:Outer wall';
  for (let layer = roofOnly ? 14 : 0; layer < 15; layer++) {
    yield ';LAYER_CHANGE';
    for (let row = 0; row < 30; row++) {
      yield `G0 X0.2 Y${(row * 0.4 + 0.2).toFixed(3)} Z${((layer + 1) * 0.2).toFixed(3)}`;
      yield 'G1 X11.8 E0.4 F600';
    }
  }
}
describe('full-surface normal-ray research analyzer', () => {
  it('does not match a missing thin-wall face to deposition on its opposite face', async () => {
    const thin = Buffer.from(`solid thin
facet normal -1 0 0
outer loop
vertex 0 0 0.9
vertex 0 0 1
vertex 0 1 0.9
endloop
endfacet
facet normal 1 0 0
outer loop
vertex 0.1 0 0.9
vertex 0.1 1 0.9
vertex 0.1 0 1
endloop
endfacet
endsolid thin`);
    const report = await new FullSurfaceQualityService().analyze(
      thin,
      ['M83', ';TYPE:Outer wall', ';WIDTH:0.02', ';HEIGHT:0.2', 'G0 X0.1 Y0 Z1', 'G1 Y1 E0.01 F600'],
      { ...options, spacingMm: 0.1 },
    );
    expect(report.metrics.coveragePercent).toBeCloseTo(50, 6);
    expect(report.findings.filter((f) => f.xyzMm[0] === 0).every((f) => f.kind === 'unmatched_surface')).toBe(
      true,
    );
  });
  it('samples known surface area including sides and underside deterministically', () => {
    const mesh = readStlTriangles(stl);
    const a = sampleMeshSurface(mesh, 1, 1000),
      b = sampleMeshSurface(mesh, 1, 1000);
    expect(a).toEqual(b);
    expect(a.reduce((sum, s) => sum + s.areaMm2, 0)).toBeCloseTo(432, 8);
    expect(a.filter((s) => s.normal[2] < -0.5).reduce((sum, s) => sum + s.areaMm2, 0)).toBeCloseTo(144, 8);
    expect(() => sampleMeshSurface(mesh, 0.01, 1000)).toThrow('VPQE_SURFACE_SAMPLE_LIMIT');
    expect(() => sampleMeshSurface(new Float64Array(), 1, 1000)).toThrow('VPQE_INVALID_SURFACE_MESH');
  });
  it('cannot improve coverage by omitting the underside and side walls', async () => {
    const analyzer = new FullSurfaceQualityService();
    const full = await analyzer.analyze(stl, fillCube(), options);
    const roof = await analyzer.analyze(stl, fillCube(true), options);
    expect(full.status).toBe('complete_for_scope');
    expect(roof.status).toBe('complete_for_scope');
    expect(full.identity.sampleDomainSha256).toBe(roof.identity.sampleDomainSha256);
    expect(full.metrics.coveragePercent).toBeGreaterThan(70);
    expect(roof.metrics.coveragePercent).toBeLessThan(60);
    expect(full.metrics.orientations.down.matchedAreaMm2).toBeGreaterThan(100);
    expect(roof.metrics.orientations.down.matchedAreaMm2).toBe(0);
    expect(roof.metrics.withinTolerancePercent).toBeLessThan(full.metrics.withinTolerancePercent);
    expect(full.productionEligible).toBe(false);
    expect(full.physicalQc).toBe('UNKNOWN');
  });
  it('fails closed on resource exhaustion and honours cancellation', async () => {
    const analyzer = new FullSurfaceQualityService();
    const report = await analyzer.analyze(stl, fillCube(), { ...options, maxOperations: 1 });
    expect(report.status).toBe('incomplete');
    expect(report.issues).toContain('VPQE_OPERATION_LIMIT');
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      analyzer.analyze(stl, fillCube(), { ...options, signal: controller.signal }),
    ).rejects.toThrow('cancelled');
  });
});
