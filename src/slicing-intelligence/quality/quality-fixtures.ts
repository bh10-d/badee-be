import type { Point3 } from './deposition-reader';

/** Closed, oriented height-field fixtures: flat control, ramp, smooth convex/concave roof. */
export function makeQualityFixture(kind: 'flat' | 'ramp' | 'wave'): Buffer {
  const n = kind === 'wave' ? 24 : 1;
  const size = 12;
  const triangles: Point3[][] = [];
  const top = (i: number, j: number): Point3 => {
    const x = (i * size) / n,
      y = (j * size) / n;
    return [
      x,
      y,
      kind === 'flat'
        ? 3
        : kind === 'ramp'
          ? 2 + x * 0.25
          : 4 + 1.5 * Math.sin((x / size) * Math.PI * 2) * Math.sin((y / size) * Math.PI),
    ];
  };
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = top(i, j),
        b = top(i + 1, j),
        c = top(i + 1, j + 1),
        d = top(i, j + 1);
      triangles.push([a, b, c], [a, c, d]);
    }
  const edge: Point3[] = [];
  for (let i = 0; i < n; i++) edge.push(top(i, 0));
  for (let j = 0; j < n; j++) edge.push(top(n, j));
  for (let i = n; i > 0; i--) edge.push(top(i, n));
  for (let j = n; j > 0; j--) edge.push(top(0, j));
  for (let i = 0; i < edge.length; i++) {
    const a = edge[i],
      b = edge[(i + 1) % edge.length];
    const ab: Point3 = [a[0], a[1], 0],
      bb: Point3 = [b[0], b[1], 0];
    triangles.push([a, ab, bb], [a, bb, b], [[size / 2, size / 2, 0], bb, ab]);
  }
  const buf = Buffer.alloc(84 + triangles.length * 50);
  buf.writeUInt32LE(triangles.length, 80);
  triangles.forEach((tri, i) => {
    tri.forEach((v, j) => {
      v.forEach((value, k) => {
        buf.writeFloatLE(value, 84 + i * 50 + 12 + j * 12 + k * 4);
      });
    });
  });
  return buf;
}
