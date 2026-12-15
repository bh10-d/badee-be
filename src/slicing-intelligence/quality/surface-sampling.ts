import type { Point3 } from './deposition-reader';

export interface SurfaceSample {
  id: number;
  triangle: number;
  position: Point3;
  normal: Point3;
  areaMm2: number;
}

/** Fixed, deterministic area-weighted domain shared by every candidate for the same mesh/resolution. */
export function sampleMeshSurface(
  mesh: Float64Array,
  spacingMm: number,
  maxSamples: number,
  allowAreaStratifiedFallback = false,
): SurfaceSample[] {
  if (!mesh.length || mesh.length % 9 !== 0 || mesh.some((value) => !Number.isFinite(value)))
    throw new Error('VPQE_INVALID_SURFACE_MESH');
  if (!(spacingMm > 0 && Number.isFinite(spacingMm)) || !Number.isInteger(maxSamples) || maxSamples < 1)
    throw new Error('VPQE_INVALID_SAMPLE_BUDGET');
  const radicalInverse = (index: number) => {
    let value = 0,
      scale = 0.5;
    while (index > 0) {
      value += (index % 2) * scale;
      index = Math.floor(index / 2);
      scale /= 2;
    }
    return value;
  };

  const triCount = mesh.length / 9;
  if (allowAreaStratifiedFallback && triCount > maxSamples * 0.5) {
    // Deterministic area-stratified sampling over original triangles (ZERO mesh decimation!)
    const cumArea = new Float64Array(triCount);
    let totalArea = 0;
    for (let idx = 0; idx < triCount; idx++) {
      const t = idx * 9;
      const ux = mesh[t + 3] - mesh[t],
        uy = mesh[t + 4] - mesh[t + 1],
        uz = mesh[t + 5] - mesh[t + 2];
      const vx = mesh[t + 6] - mesh[t],
        vy = mesh[t + 7] - mesh[t + 1],
        vz = mesh[t + 8] - mesh[t + 2];
      const cx = uy * vz - uz * vy,
        cy = uz * vx - ux * vz,
        cz = ux * vy - uy * vx;
      const twiceArea = Math.hypot(cx, cy, cz);
      if (twiceArea >= 1e-12) totalArea += twiceArea * 0.5;
      cumArea[idx] = totalArea;
    }
    if (totalArea <= 0) throw new Error('VPQE_INVALID_SURFACE_MESH');
    const targetCount = Math.min(maxSamples, Math.max(1000, Math.ceil(totalArea / (spacingMm * spacingMm))));
    const weight = totalArea / targetCount;
    const stratified: SurfaceSample[] = [];
    for (let k = 0; k < targetCount; k++) {
      const targetA = (k + 0.5) * weight;
      let lo = 0,
        hi = triCount - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cumArea[mid] < targetA) lo = mid + 1;
        else hi = mid;
      }
      const t = lo * 9;
      const ax = mesh[t],
        ay = mesh[t + 1],
        az = mesh[t + 2];
      const ux = mesh[t + 3] - ax,
        uy = mesh[t + 4] - ay,
        uz = mesh[t + 5] - az;
      const vx = mesh[t + 6] - ax,
        vy = mesh[t + 7] - ay,
        vz = mesh[t + 8] - az;
      const cx = uy * vz - uz * vy,
        cy = uz * vx - ux * vz,
        cz = ux * vy - uy * vx;
      const twiceArea = Math.hypot(cx, cy, cz);
      if (twiceArea < 1e-12) continue;
      const root = Math.sqrt(((k % 97) + 0.5) / 97);
      const beta = root * radicalInverse(k + 1);
      const gamma = root - beta;
      stratified.push({
        id: stratified.length,
        triangle: lo,
        position: [ax + beta * ux + gamma * vx, ay + beta * uy + gamma * vy, az + beta * uz + gamma * vz],
        normal: [cx / twiceArea, cy / twiceArea, cz / twiceArea],
        areaMm2: weight,
      });
    }
    return stratified;
  }

  const result: SurfaceSample[] = [];
  for (let t = 0; t < mesh.length; t += 9) {
    const a = Array.from(mesh.subarray(t, t + 3));
    const b = Array.from(mesh.subarray(t + 3, t + 6));
    const c = Array.from(mesh.subarray(t + 6, t + 9));
    const u = b.map((v, i) => v - a[i]),
      v = c.map((n, i) => n - a[i]);
    const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const twiceArea = Math.hypot(...cross);
    if (twiceArea < 1e-12) throw new Error('VPQE_DEGENERATE_TRIANGLE');
    const area = twiceArea / 2;
    const count = Math.max(1, Math.ceil(area / (spacingMm * spacingMm)));
    if (result.length + count > maxSamples) throw new Error('VPQE_SURFACE_SAMPLE_LIMIT');
    const normal = cross.map((n) => n / twiceArea) as Point3;
    for (let i = 0; i < count; i++) {
      const root = Math.sqrt((i + 0.5) / count);
      const beta = root * radicalInverse(i + 1),
        gamma = root - beta;
      result.push({
        id: result.length,
        triangle: t / 9,
        normal,
        areaMm2: area / count,
        position: a.map((n, axis) => n + beta * u[axis] + gamma * v[axis]) as Point3,
      });
    }
  }
  return result;
}

/** Signed distance along a unit ray to a triangle; excludes coplanar intersections. */
export function intersectTriangle(
  mesh: Float64Array,
  offset: number,
  origin: Point3,
  direction: Point3,
): number | null {
  const a = mesh.subarray(offset, offset + 3);
  const e1 = [mesh[offset + 3] - a[0], mesh[offset + 4] - a[1], mesh[offset + 5] - a[2]];
  const e2 = [mesh[offset + 6] - a[0], mesh[offset + 7] - a[1], mesh[offset + 8] - a[2]];
  const cross = (u: ArrayLike<number>, v: ArrayLike<number>) => [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
  const dot = (u: ArrayLike<number>, v: ArrayLike<number>) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const p = cross(direction, e2),
    determinant = dot(e1, p);
  if (Math.abs(determinant) < 1e-12) return null;
  const rel = origin.map((v, i) => v - a[i]);
  const u = dot(rel, p) / determinant;
  if (u < -1e-8 || u > 1 + 1e-8) return null;
  const q = cross(rel, e1),
    v = dot(direction, q) / determinant;
  if (v < -1e-8 || u + v > 1 + 1e-8) return null;
  return dot(e2, q) / determinant;
}

/** Index samples, not all deposited segments: memory stays bounded as G-code grows. */
export class SurfaceSampleIndex {
  private readonly buckets = new Map<string, number[]>();
  private readonly min = [Infinity, Infinity, Infinity];
  private readonly max = [-Infinity, -Infinity, -Infinity];
  constructor(
    private readonly samples: SurfaceSample[],
    private readonly cellMm: number,
  ) {
    for (const sample of samples) {
      const cell = sample.position.map((v) => Math.floor(v / cellMm));
      const key = cell.join(',');
      const bucket = this.buckets.get(key);
      if (bucket) bucket.push(sample.id);
      else this.buckets.set(key, [sample.id]);
      for (let i = 0; i < 3; i++) {
        this.min[i] = Math.min(this.min[i], cell[i]);
        this.max[i] = Math.max(this.max[i], cell[i]);
      }
    }
  }
  query(min: Point3, max: Point3, reserve: () => void, consume: (sample: SurfaceSample) => void): void {
    const lo = min.map((v, i) => Math.max(this.min[i], Math.floor(v / this.cellMm)));
    const hi = max.map((v, i) => Math.min(this.max[i], Math.floor(v / this.cellMm)));
    for (let z = lo[2]; z <= hi[2]; z++)
      for (let y = lo[1]; y <= hi[1]; y++)
        for (let x = lo[0]; x <= hi[0]; x++) {
          reserve();
          const bucket = this.buckets.get(`${x},${y},${z}`);
          if (!bucket) continue;
          for (const id of bucket) {
            reserve();
            const sample = this.samples[id];
            if (sample.position.every((v, axis) => v >= min[axis] && v <= max[axis])) consume(sample);
          }
        }
  }
}
