import type { DepositionSegment, Point3 } from './deposition-reader';

export const NOMINAL_BEAD_VERSION = 'ellipsoid_sweep_0.1.0';
export const STADIUM_BEAD_VERSION = 'stadium_sweep_0.2.0';

export type NominalBeadModel = 'ellipsoid' | 'stadium';

/**
 * Analytical nominal bead geometry swept along the nozzle path, centered half a bead height
 * below nozzle Z. Supports two explicit geometric cross-section models:
 *  - `ellipsoid` (0.1.0): elliptical cross-section (`(u/rx)^2 + (v/rz)^2 <= 1`).
 *  - `stadium` (0.2.0): OrcaSlicer/Slic3r rounded-rectangle cross-section (`w_flat = max(0, w_eff - h)`
 *    flat top/bottom core flanked by semicircular edges of radius `h/2`), optionally constrained by
 *    commanded extrusion volume `V / (L * h)` within safe geometric bounds.
 *
 * Neither model is a physically validated polymer melt-flow simulation.
 */
export interface NominalBead {
  model: NominalBeadModel;
  start: Point3;
  end: Point3;
  radiiMm: Point3;
  flatHalfWidthMm: number;
  effectiveWidthMm: number;
  bounds: { min: Point3; max: Point3 };
  commandedVolumeMm3: number;
  isolatedApproximationVolumeMm3: number;
  stadiumApproximationVolumeMm3: number;
}

export function reconstructNominalBead(
  segment: DepositionSegment,
  options?: { model?: NominalBeadModel; volumeConstrained?: boolean },
): NominalBead {
  if (
    [...segment.start, ...segment.end, segment.widthMm, segment.heightMm, segment.volumeMm3].some(
      (v) => !Number.isFinite(v),
    ) ||
    segment.widthMm <= 0 ||
    segment.heightMm <= 0 ||
    segment.volumeMm3 < 0
  )
    throw new Error('VPQE_INVALID_BEAD');

  const model: NominalBeadModel = options?.model ?? 'ellipsoid';
  const segLenMm = Math.hypot(
    segment.end[0] - segment.start[0],
    segment.end[1] - segment.start[1],
    segment.end[2] - segment.start[2],
  );

  let effectiveWidthMm = segment.widthMm;
  if (
    model === 'stadium' &&
    options?.volumeConstrained !== false &&
    segLenMm > 1e-4 &&
    segment.volumeMm3 > 0
  ) {
    // OrcaSlicer/Slic3r stadium cross-section area: A = (w - h)*h + pi*(h/2)^2 => w = A/h + h*(1 - pi/4)
    const areaFromVolume = segment.volumeMm3 / segLenMm;
    const wFromVolume = areaFromVolume / segment.heightMm + segment.heightMm * (1 - Math.PI / 4);
    if (Number.isFinite(wFromVolume) && wFromVolume > 0) {
      // Clamp within [0.65x, 1.25x] of nominal metadata width so short-segment rounding cannot explode
      effectiveWidthMm = Math.max(segment.widthMm * 0.65, Math.min(segment.widthMm * 1.25, wFromVolume));
    }
  }

  const rx = effectiveWidthMm / 2;
  const rz = segment.heightMm / 2;
  const flatHalfWidthMm = Math.max(0, rx - rz);
  const radiiMm: Point3 = [rx, rx, rz];
  const start: Point3 = [segment.start[0], segment.start[1], segment.start[2] - rz];
  const end: Point3 = [segment.end[0], segment.end[1], segment.end[2] - rz];
  const scaledLength = Math.hypot(...end.map((v, i) => (v - start[i]) / radiiMm[i]));
  const determinant = radiiMm[0] * radiiMm[1] * radiiMm[2];
  const ellipsoidVol = Math.PI * determinant * (scaledLength + 4 / 3);
  const stadiumCrossArea =
    Math.max(0, effectiveWidthMm - segment.heightMm) * segment.heightMm + Math.PI * rz * rz;
  const stadiumCapVol =
    Math.PI * flatHalfWidthMm * flatHalfWidthMm * segment.heightMm + (4 / 3) * Math.PI * rz * rz * rz;
  const stadiumVol = stadiumCrossArea * segLenMm + stadiumCapVol;

  return {
    model,
    start,
    end,
    radiiMm,
    flatHalfWidthMm,
    effectiveWidthMm,
    bounds: {
      min: start.map((v, i) => Math.min(v, end[i]) - radiiMm[i]) as Point3,
      max: start.map((v, i) => Math.max(v, end[i]) + radiiMm[i]) as Point3,
    },
    commandedVolumeMm3: segment.volumeMm3,
    isolatedApproximationVolumeMm3: model === 'stadium' ? stadiumVol : ellipsoidVol,
    stadiumApproximationVolumeMm3: stadiumVol,
  };
}

function solveQuadraticInterval(a: number, b: number, c: number): [number, number] | null {
  if (Math.abs(a) <= 1e-20) return c <= 0 ? [-Infinity, Infinity] : null;
  const discriminant = b * b - a * c;
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  const t0 = (-b - root) / a;
  const t1 = (-b + root) / a;
  return t0 <= t1 ? [t0, t1] : [t1, t0];
}

function solveLinearBand(
  val0: number,
  dVal: number,
  loBound: number,
  hiBound: number,
): [number, number] | null {
  if (Math.abs(dVal) <= 1e-15) {
    return val0 >= loBound && val0 <= hiBound ? [-Infinity, Infinity] : null;
  }
  const t0 = (loBound - val0) / dVal;
  const t1 = (hiBound - val0) / dVal;
  return t0 <= t1 ? [t0, t1] : [t1, t0];
}

function intersectIntervals(a: [number, number] | null, b: [number, number] | null): [number, number] | null {
  if (!a || !b) return null;
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo <= hi ? [lo, hi] : null;
}

/** Exact analytical line / swept-ellipsoid intersection (v0.1.0). */
export function intersectEllipsoidBead(
  bead: NominalBead,
  origin: Point3,
  direction: Point3,
): [number, number] | null {
  const o = origin.map((v, i) => (v - bead.start[i]) / bead.radiiMm[i]);
  const d = direction.map((v, i) => v / bead.radiiMm[i]);
  const axis = bead.end.map((v, i) => (v - bead.start[i]) / bead.radiiMm[i]);
  const length = Math.hypot(...axis);
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const dd = dot(d, d);
  const hits: Array<[number, number]> = [];
  for (const center of [[0, 0, 0], axis]) {
    const q = o.map((v, i) => v - center[i]);
    const hit = solveQuadraticInterval(dd, dot(q, d), dot(q, q) - 1);
    if (hit) hits.push(hit);
  }
  if (length > 1e-12) {
    const u = axis.map((v) => v / length);
    const alongO = dot(o, u);
    const alongD = dot(d, u);
    const perpO = o.map((v, i) => v - alongO * u[i]);
    const perpD = d.map((v, i) => v - alongD * u[i]);
    const radial = solveQuadraticInterval(dot(perpD, perpD), dot(perpO, perpD), dot(perpO, perpO) - 1);
    const axial = solveLinearBand(alongO, alongD, 0, length);
    const body = intersectIntervals(radial, axial);
    if (body) hits.push(body);
  }
  if (!hits.length) return null;
  return [Math.min(...hits.map((h) => h[0])), Math.max(...hits.map((h) => h[1]))];
}

/**
 * Exact analytical line / swept-stadium (rounded-rectangle) intersection (v0.2.0).
 *
 * Cross-section in local frame `(s along XY path, u lateral in XY, v = z - z_center(s))`:
 *  1. Flat rectangular core: `|u| <= flatHalfW` and `|v| <= halfH` (true flat top & flat bottom!).
 *  2. Left/right semicircular flanks: `(u +- flatHalfW)^2 + v^2 <= halfH^2` along `s in [0, L]`.
 *  3. Endpoint rounded flat-top cylinders (`r_xy <= flatHalfW, |v| <= halfH`) unioned with
 *     endpoint ellipsoid caps (`(dx/rx)^2 + (dy/rx)^2 + (dz/rz)^2 <= 1`).
 */
export function intersectStadiumBead(
  bead: NominalBead,
  origin: Point3,
  direction: Point3,
): [number, number] | null {
  const halfW = bead.radiiMm[0];
  const halfH = bead.radiiMm[2];
  // When width <= height, the stadium degenerates to an ellipse (no flat core, lateral radius = halfW < halfH).
  if (halfW <= halfH + 1e-9) {
    return intersectEllipsoidBead(bead, origin, direction);
  }
  const flatW = bead.flatHalfWidthMm;
  const hits: Array<[number, number]> = [];

  const dxSeg = bead.end[0] - bead.start[0];
  const dySeg = bead.end[1] - bead.start[1];
  const dzSeg = bead.end[2] - bead.start[2];
  const lenXY = Math.hypot(dxSeg, dySeg);

  // 1. Endpoint flat-top/bottom cylindrical cores + ellipsoid end-caps
  for (const ep of [bead.start, bead.end]) {
    const ox = origin[0] - ep[0];
    const oy = origin[1] - ep[1];
    const oz = origin[2] - ep[2];
    if (flatW > 1e-9) {
      const zBand = solveLinearBand(oz, direction[2], -halfH, halfH);
      const xyCyl = solveQuadraticInterval(
        direction[0] * direction[0] + direction[1] * direction[1],
        ox * direction[0] + oy * direction[1],
        ox * ox + oy * oy - flatW * flatW,
      );
      const flatCap = intersectIntervals(zBand, xyCyl);
      if (flatCap) hits.push(flatCap);
    }
    const qx = ox / halfW;
    const qy = oy / halfW;
    const qz = oz / halfH;
    const rxD = direction[0] / halfW;
    const ryD = direction[1] / halfW;
    const rzD = direction[2] / halfH;
    const capHit = solveQuadraticInterval(
      rxD * rxD + ryD * ryD + rzD * rzD,
      qx * rxD + qy * ryD + qz * rzD,
      qx * qx + qy * qy + qz * qz - 1,
    );
    if (capHit) hits.push(capHit);
  }

  // 2. Swept stadium body along XY axis (supports non-planar dzSeg via linear slope z_c(s)!)
  if (lenXY > 1e-9) {
    const ux = dxSeg / lenXY;
    const uy = dySeg / lenXY;
    const nx = -uy;
    const ny = ux;
    const slopeZ = dzSeg / lenXY;

    const ox = origin[0] - bead.start[0];
    const oy = origin[1] - bead.start[1];
    const oz = origin[2] - bead.start[2];

    // Local coordinates along ray: s(t) = s0 + t*ds, u(t) = u0 + t*du, v(t) = v0 + t*dv
    const s0 = ox * ux + oy * uy;
    const ds = direction[0] * ux + direction[1] * uy;
    const u0 = ox * nx + oy * ny;
    const du = direction[0] * nx + direction[1] * ny;
    const v0 = oz - slopeZ * s0;
    const dv = direction[2] - slopeZ * ds;

    const sBand = solveLinearBand(s0, ds, 0, lenXY);
    if (sBand) {
      // 2a. Flat core: |u| <= flatW and |v| <= halfH
      if (flatW > 1e-9) {
        const uBand = solveLinearBand(u0, du, -flatW, flatW);
        const vBand = solveLinearBand(v0, dv, -halfH, halfH);
        const coreHit = intersectIntervals(intersectIntervals(sBand, uBand), vBand);
        if (coreHit) hits.push(coreHit);
      }
      // 2b. Left & right semicircular flanks: (u +- flatW)^2 + v^2 <= halfH^2
      const halfHSq = halfH * halfH;
      for (const sign of [-1, 1]) {
        const cu0 = u0 - sign * flatW;
        const flank = solveQuadraticInterval(
          du * du + dv * dv,
          cu0 * du + v0 * dv,
          cu0 * cu0 + v0 * v0 - halfHSq,
        );
        const flankHit = intersectIntervals(sBand, flank);
        if (flankHit) hits.push(flankHit);
      }
    }
  } else if (Math.abs(dzSeg) > 1e-9) {
    // Pure vertical segment: fallback to ellipsoid sweep along Z
    const vertHit = intersectEllipsoidBead(bead, origin, direction);
    if (vertHit) hits.push(vertHit);
  }

  if (!hits.length) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < hits.length; i++) {
    if (hits[i][0] < lo) lo = hits[i][0];
    if (hits[i][1] > hi) hi = hits[i][1];
  }
  return lo <= hi ? [lo, hi] : null;
}

/** Exact line/bead intersection in mm for a unit direction; dispatches to `bead.model` (`stadium` or `ellipsoid`). */
export function intersectNominalBead(
  bead: NominalBead,
  origin: Point3,
  direction: Point3,
): [number, number] | null {
  if ([...origin, ...direction].some((v) => !Number.isFinite(v)) || Math.hypot(...direction) < 1e-12)
    throw new Error('VPQE_INVALID_RAY');
  return bead.model === 'stadium'
    ? intersectStadiumBead(bead, origin, direction)
    : intersectEllipsoidBead(bead, origin, direction);
}
