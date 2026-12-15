import { createHash } from 'crypto';
import type { Point3 } from './deposition-reader';
import { readStlTriangles } from './virtual-print-quality.service';

/**
 * Authoritative Geometry Transform Contract (Phase 12 — Gate 0).
 *
 * Records exact final placement (scale -> XYZ rotation -> translation) applied before
 * OrcaSlicer generates toolpaths. Unknown or solver-chosen transforms (`autoOrient=true`,
 * multi-object `autoArrange=true`, or unspecified placement) MUST fail closed (`verified: false`)
 * so geometry comparisons NEVER rely on bounding-box guesses.
 */

export const GEOMETRY_TRANSFORM_VERSION = '1.0.0';

export type GeometryPlacementMode =
  | 'explicit_bed_center'
  | 'explicit_translation'
  | 'explicit_3mf_placement'
  | 'identity'
  | 'unknown';

export interface AuthoritativeGeometryTransform {
  version: typeof GEOMETRY_TRANSFORM_VERSION;
  placementMode: GeometryPlacementMode;
  translationMm: Point3;
  rotationDeg: Point3;
  scale: Point3;
  sceneIdentityHash: string;
  autoOrientEnabled: boolean;
  autoArrangeEnabled: boolean;
  /** Strictly true ONLY when final placement is fully deterministic and explicitly known. */
  verified: boolean;
  unverifiedReason: string | null;
}

export function computeTransformIdentityHash(t: {
  placementMode: GeometryPlacementMode;
  translationMm: Point3;
  rotationDeg: Point3;
  scale: Point3;
  autoOrientEnabled: boolean;
  autoArrangeEnabled: boolean;
}): string {
  return createHash('sha256').update(JSON.stringify(t)).digest('hex');
}

export function createExplicitTranslationTransform(
  translationMm: Point3,
  opts?: {
    rotationDeg?: Point3;
    scale?: Point3;
    placementMode?: GeometryPlacementMode;
    autoOrientEnabled?: boolean;
    autoArrangeEnabled?: boolean;
  },
): AuthoritativeGeometryTransform {
  const rotationDeg: Point3 = opts?.rotationDeg ?? [0, 0, 0];
  const scale: Point3 = opts?.scale ?? [1, 1, 1];
  const placementMode: GeometryPlacementMode = opts?.placementMode ?? 'explicit_translation';
  const autoOrientEnabled = Boolean(opts?.autoOrientEnabled);
  const autoArrangeEnabled = Boolean(opts?.autoArrangeEnabled);

  const allFinite =
    translationMm.length === 3 &&
    rotationDeg.length === 3 &&
    scale.length === 3 &&
    [...translationMm, ...rotationDeg, ...scale].every((v) => Number.isFinite(v)) &&
    scale.every((v) => v > 0);

  let unverifiedReason: string | null = null;
  if (!allFinite) unverifiedReason = 'NON_FINITE_OR_INVALID_TRANSFORM';
  else if (placementMode === 'unknown') unverifiedReason = 'UNKNOWN_PLACEMENT_MODE';
  else if (autoOrientEnabled) unverifiedReason = 'AUTO_ORIENT_SOLVER_TRANSFORM_UNKNOWN';
  else if (autoArrangeEnabled) unverifiedReason = 'AUTO_ARRANGE_SOLVER_TRANSFORM_UNKNOWN';

  const base = {
    placementMode,
    translationMm: [...translationMm] as Point3,
    rotationDeg: [...rotationDeg] as Point3,
    scale: [...scale] as Point3,
    autoOrientEnabled,
    autoArrangeEnabled,
  };
  return {
    version: GEOMETRY_TRANSFORM_VERSION,
    ...base,
    sceneIdentityHash: computeTransformIdentityHash(base),
    verified: unverifiedReason === null,
    unverifiedReason,
  };
}

/**
 * Computes the exact deterministic bed-centering transform matching `profile-builders.mjs::translateStlToBedCenter`.
 * Fails closed (`verified: false`) if `autoOrientEnabled` or `autoArrangeEnabled` is true!
 */
export function computeAuthoritativeBedCenterTransform(
  stl: Buffer,
  buildVolumeMm: { x: number; y: number },
  opts?: {
    rotationDeg?: Point3;
    scale?: Point3;
    autoOrientEnabled?: boolean;
    autoArrangeEnabled?: boolean;
  },
): AuthoritativeGeometryTransform {
  const tris = readStlTriangles(stl, 500000);
  const scale: Point3 = opts?.scale ?? [1, 1, 1];
  const rotationDeg: Point3 = opts?.rotationDeg ?? [0, 0, 0];

  const rotated = applyScaleAndRotation(tris, scale, rotationDeg);
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity;
  for (let i = 0; i < rotated.length; i += 3) {
    const x = rotated[i];
    const y = rotated[i + 1];
    const z = rotated[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
  }

  if (!Number.isFinite(minX)) {
    return createExplicitTranslationTransform([0, 0, 0], {
      placementMode: 'unknown',
      rotationDeg,
      scale,
      autoOrientEnabled: opts?.autoOrientEnabled,
      autoArrangeEnabled: opts?.autoArrangeEnabled,
    });
  }

  const cleanZero = (v: number) => (Math.abs(v) < 1e-12 ? 0 : v);
  const dx = cleanZero(buildVolumeMm.x / 2 - (minX + maxX) / 2);
  const dy = cleanZero(buildVolumeMm.y / 2 - (minY + maxY) / 2);
  const dz = cleanZero(-minZ);
  return createExplicitTranslationTransform([dx, dy, dz], {
    placementMode: 'explicit_bed_center',
    rotationDeg,
    scale,
    autoOrientEnabled: opts?.autoOrientEnabled,
    autoArrangeEnabled: opts?.autoArrangeEnabled,
  });
}

function applyScaleAndRotation(triangles: Float64Array, scale: Point3, rotationDeg: Point3): Float64Array {
  const out = new Float64Array(triangles.length);
  const rx = (rotationDeg[0] * Math.PI) / 180;
  const ry = (rotationDeg[1] * Math.PI) / 180;
  const rz = (rotationDeg[2] * Math.PI) / 180;
  const cx = Math.cos(rx),
    sx = Math.sin(rx);
  const cy = Math.cos(ry),
    sy = Math.sin(ry);
  const cz = Math.cos(rz),
    sz = Math.sin(rz);
  const isIdentityRot = rotationDeg[0] === 0 && rotationDeg[1] === 0 && rotationDeg[2] === 0;

  for (let i = 0; i < triangles.length; i += 3) {
    let x = triangles[i] * scale[0];
    let y = triangles[i + 1] * scale[1];
    let z = triangles[i + 2] * scale[2];
    if (!isIdentityRot) {
      // Intrinsic X -> Y -> Z rotation
      const y1 = y * cx - z * sx;
      const z1 = y * sx + z * cx;
      y = y1;
      z = z1;

      const x2 = x * cy + z * sy;
      const z2 = -x * sy + z * cy;
      x = x2;
      z = z2;

      const x3 = x * cz - y * sz;
      const y3 = x * sz + y * cz;
      x = x3;
      y = y3;
    }
    out[i] = x;
    out[i + 1] = y;
    out[i + 2] = z;
  }
  return out;
}

/**
 * Applies an authoritative verified transform (scale -> rotation -> translation) to STL triangles.
 * Refuses to proceed if `transform.verified !== true` (fail-closed!).
 */
export function applyAuthoritativeTransformToTriangles(
  triangles: Float64Array,
  transform: AuthoritativeGeometryTransform,
): Float64Array {
  if (!transform.verified) {
    throw new Error(`VPQE_UNVERIFIED_TRANSFORM:${transform.unverifiedReason ?? 'UNKNOWN'}`);
  }
  const out = applyScaleAndRotation(triangles, transform.scale, transform.rotationDeg);
  const [tx, ty, tz] = transform.translationMm;
  for (let i = 0; i < out.length; i += 3) {
    out[i] += tx;
    out[i + 1] += ty;
    out[i + 2] += tz;
  }
  return out;
}
