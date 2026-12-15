import { createHash } from 'crypto';
import * as fs from 'fs';
import { setImmediate as yieldToEventLoop } from 'timers/promises';
import {
  DEPOSITION_READER_VERSION,
  DepositionReader,
  type DepositionSegment,
  type Point3,
  readGcodeLines,
} from './deposition-reader';
import {
  type AuthoritativeGeometryTransform,
  applyAuthoritativeTransformToTriangles,
} from './geometry-transform';
import {
  intersectNominalBead,
  NOMINAL_BEAD_VERSION,
  type NominalBeadModel,
  reconstructNominalBead,
  STADIUM_BEAD_VERSION,
} from './nominal-bead';
import { intersectTriangle, SurfaceSampleIndex, sampleMeshSurface } from './surface-sampling';
import { readStlTriangles } from './virtual-print-quality.service';

export const FULL_SURFACE_VERSION = '0.3.3';
export interface FullSurfaceOptions {
  translationMm: Point3;
  /** Optional authoritative transform (scale/rotation/translation). Fails closed if verified=false! */
  authoritativeTransform?: AuthoritativeGeometryTransform;
  /** Geometric cross-section model for swept beads (default: 'stadium' matching OrcaSlicer Flow). */
  beadModel?: NominalBeadModel;
  /** Enable bounded deposition-to-target reverse check for excess model material (default: true). */
  enableBidirectionalCheck?: boolean;
  /** When true, automatically adapts spacingMm upward if total mesh surface area would exceed maxSamples. */
  adaptiveSpacing?: boolean;
  spacingMm?: number;
  searchDistanceMm?: number;
  toleranceMm?: number;
  filamentDiameterMm?: number;
  maxSamples?: number;
  maxOperations?: number;
  signal?: AbortSignal;
}

export interface MeshNormalizationProvenance {
  applied: boolean;
  originalTriangleCount: number;
  retainedTriangleCount: number;
  removedDegenerateCount: number;
  duplicateVertexRemoved: number;
  collinearRemoved: number;
  zeroAreaRemoved: number;
  scaleDiagMm: number;
  vertexEpsMm: number;
  twiceAreaEpsMm2: number;
  validAfterNormalization: boolean;
  invalidationReason: string | null;
}

/**
 * Scale-aware analysis-only mesh normalization (Phase 12.1 P0).
 * Removes genuinely zero-area / duplicate-vertex / collinear degenerate triangles
 * while preserving valid small triangles, thin features, and original STL bytes.
 */
export function normalizeAnalysisMesh(mesh: Float64Array): {
  normalizedMesh: Float64Array;
  normalization: MeshNormalizationProvenance;
} {
  const originalTriangleCount = Math.floor(mesh.length / 9);
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < mesh.length; i += 3) {
    const x = mesh[i],
      y = mesh[i + 1],
      z = mesh[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return {
        normalizedMesh: new Float64Array(0),
        normalization: {
          applied: false,
          originalTriangleCount,
          retainedTriangleCount: 0,
          removedDegenerateCount: originalTriangleCount,
          duplicateVertexRemoved: 0,
          collinearRemoved: 0,
          zeroAreaRemoved: originalTriangleCount,
          scaleDiagMm: 0,
          vertexEpsMm: 1e-9,
          twiceAreaEpsMm2: 1e-12,
          validAfterNormalization: false,
          invalidationReason: 'NON_FINITE_MESH_COORDINATES',
        },
      };
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const scaleDiagMm = originalTriangleCount > 0 ? Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) : 0;
  const vertexEpsMm = Math.max(1e-9, Math.min(1e-6, scaleDiagMm * 1e-9));
  // Keep tolerance conservative so valid micro-triangles (>= 1e-9 mm^2) on thin features are preserved!
  const twiceAreaEpsMm2 = Math.max(1e-12, Math.min(1e-11, (scaleDiagMm * 1e-8) ** 2));

  const kept: number[] = [];
  let duplicateVertexRemoved = 0;
  let collinearRemoved = 0;
  let zeroAreaRemoved = 0;

  for (let t = 0; t < mesh.length; t += 9) {
    const ax = mesh[t],
      ay = mesh[t + 1],
      az = mesh[t + 2];
    const bx = mesh[t + 3],
      by = mesh[t + 4],
      bz = mesh[t + 5];
    const cx = mesh[t + 6],
      cy = mesh[t + 7],
      cz = mesh[t + 8];
    const ab = Math.hypot(bx - ax, by - ay, bz - az);
    const ac = Math.hypot(cx - ax, cy - ay, cz - az);
    const bc = Math.hypot(cx - bx, cy - by, cz - bz);
    const ux = bx - ax,
      uy = by - ay,
      uz = bz - az;
    const vx = cx - ax,
      vy = cy - ay,
      vz = cz - az;
    const twiceArea = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);

    if (ab <= vertexEpsMm || ac <= vertexEpsMm || bc <= vertexEpsMm) {
      duplicateVertexRemoved++;
      continue;
    }
    if (twiceArea < twiceAreaEpsMm2) {
      if (ab > vertexEpsMm && ac > vertexEpsMm && bc > vertexEpsMm) collinearRemoved++;
      else zeroAreaRemoved++;
      continue;
    }
    kept.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  }

  const removedDegenerateCount = duplicateVertexRemoved + collinearRemoved + zeroAreaRemoved;
  const retainedTriangleCount = kept.length / 9;
  const removedRatio = originalTriangleCount > 0 ? removedDegenerateCount / originalTriangleCount : 1;

  let invalidationReason: string | null = null;
  if (retainedTriangleCount === 0) {
    invalidationReason = 'NO_VALID_TRIANGLES_AFTER_NORMALIZATION';
  } else if (removedRatio > 0.25) {
    invalidationReason = `EXCESSIVE_DEGENERATE_TRIANGLES(${removedDegenerateCount}/${originalTriangleCount})`;
  }

  return {
    normalizedMesh: Float64Array.from(kept),
    normalization: {
      applied: removedDegenerateCount > 0 && invalidationReason === null,
      originalTriangleCount,
      retainedTriangleCount,
      removedDegenerateCount,
      duplicateVertexRemoved,
      collinearRemoved,
      zeroAreaRemoved,
      scaleDiagMm: Math.round(scaleDiagMm * 1000) / 1000,
      vertexEpsMm,
      twiceAreaEpsMm2,
      validAfterNormalization: invalidationReason === null,
      invalidationReason,
    },
  };
}

export interface MeshTopologySummary {
  triangleCount: number;
  degenerateTriangleCount: number;
  openEdgeCount: number;
  nonManifoldEdgeCount: number;
  watertight: boolean;
  manifold: boolean;
  signedVolumeMm3: number;
  outwardWindingVerified: boolean;
}

export type SurfaceDefectClass =
  | 'inner_wall_exposure'
  | 'exposed_infill'
  | 'missing_surface_coverage'
  | 'staircase_artifact'
  | 'excess_material'
  | 'surface_deviation';

export interface StaircaseAnalysisSummary {
  inclinedSurfaceAreaMm2: number;
  staircaseAffectedAreaMm2: number;
  staircaseDeviationP95Mm: number | null;
  affectedZRangeMm: [number, number] | null;
  recommendedTechniqueHint:
    | 'z_contouring_candidate'
    | 'adaptive_layer_height_candidate'
    | 'local_fine_z_candidate'
    | 'none';
}

export interface SurfaceConvergenceReport {
  coarseSpacingMm: number;
  fineSpacingMm: number;
  p95DeltaMm: number | null;
  p99DeltaMm: number | null;
  maxDeltaMm: number | null;
  coverageDeltaPct: number;
  converged: boolean;
  cuspOutlierWarning: boolean;
  note: string;
}

export function validateMeshTopology(mesh: Float64Array): MeshTopologySummary {
  const triCount = Math.floor(mesh.length / 9);
  const edgeCounts = new Map<string, number>();
  let degenerate = 0;
  let signedVol6 = 0;

  const q = (v: number) => Math.round(v * 10000);
  const vKey = (x: number, y: number, z: number) => `${q(x)},${q(y)},${q(z)}`;
  const addEdge = (a: string, b: string) => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  };

  for (let t = 0; t < mesh.length; t += 9) {
    const ax = mesh[t],
      ay = mesh[t + 1],
      az = mesh[t + 2];
    const bx = mesh[t + 3],
      by = mesh[t + 4],
      bz = mesh[t + 5];
    const cx = mesh[t + 6],
      cy = mesh[t + 7],
      cz = mesh[t + 8];
    const abx = bx - ax,
      aby = by - ay,
      abz = bz - az;
    const acx = cx - ax,
      acy = cy - ay,
      acz = cz - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    if (Math.hypot(nx, ny, nz) <= 1e-12) {
      degenerate++;
      continue;
    }
    signedVol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    const ka = vKey(ax, ay, az);
    const kb = vKey(bx, by, bz);
    const kc = vKey(cx, cy, cz);
    addEdge(ka, kb);
    addEdge(kb, kc);
    addEdge(kc, ka);
  }

  let openEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const cnt of edgeCounts.values()) {
    if (cnt === 1) openEdgeCount++;
    else if (cnt > 2) nonManifoldEdgeCount++;
  }
  const signedVolumeMm3 = signedVol6 / 6;
  const watertight = triCount > 0 && openEdgeCount === 0 && nonManifoldEdgeCount === 0;
  const manifold = nonManifoldEdgeCount === 0;
  return {
    triangleCount: triCount,
    degenerateTriangleCount: degenerate,
    openEdgeCount,
    nonManifoldEdgeCount,
    watertight,
    manifold,
    signedVolumeMm3,
    outwardWindingVerified: watertight && signedVolumeMm3 > 1e-6,
  };
}

export function evaluateSurfaceConvergence(
  coarse: FullSurfaceReport,
  fine: FullSurfaceReport,
): SurfaceConvergenceReport {
  const p95DeltaMm =
    coarse.metrics.absoluteDeviationP95Mm !== null && fine.metrics.absoluteDeviationP95Mm !== null
      ? Math.abs(fine.metrics.absoluteDeviationP95Mm - coarse.metrics.absoluteDeviationP95Mm)
      : null;
  const p99DeltaMm =
    coarse.metrics.absoluteDeviationP99Mm !== null && fine.metrics.absoluteDeviationP99Mm !== null
      ? Math.abs(fine.metrics.absoluteDeviationP99Mm - coarse.metrics.absoluteDeviationP99Mm)
      : null;
  const maxDeltaMm =
    coarse.metrics.absoluteDeviationMaxMm !== null && fine.metrics.absoluteDeviationMaxMm !== null
      ? Math.abs(fine.metrics.absoluteDeviationMaxMm - coarse.metrics.absoluteDeviationMaxMm)
      : null;
  const coverageDeltaPct = Math.abs(fine.metrics.coveragePercent - coarse.metrics.coveragePercent);

  const p95Converged = p95DeltaMm !== null && p95DeltaMm <= 0.025;
  const covConverged = coverageDeltaPct <= 1.5;
  const cuspOutlierWarning = Boolean(p95Converged && maxDeltaMm !== null && maxDeltaMm > 0.05);
  const converged = p95Converged && covConverged;

  return {
    coarseSpacingMm: coarse.settings.spacingMm,
    fineSpacingMm: fine.settings.spacingMm,
    p95DeltaMm,
    p99DeltaMm,
    maxDeltaMm,
    coverageDeltaPct,
    converged,
    cuspOutlierWarning,
    note: cuspOutlierWarning
      ? `P95 converged (delta=${p95DeltaMm?.toFixed(4)}mm) while single-point max diverged (delta=${maxDeltaMm?.toFixed(4)}mm), characteristic of localized inter-bead ellipsoid cusp sensitivity.`
      : converged
        ? `Multi-resolution convergence satisfied (P95 delta=${p95DeltaMm?.toFixed(4)}mm, coverage delta=${coverageDeltaPct.toFixed(2)}%).`
        : `Sampling has not yet converged (P95 delta=${p95DeltaMm?.toFixed(4) ?? 'n/a'}mm, coverage delta=${coverageDeltaPct.toFixed(2)}%).`,
  };
}
interface Interval {
  lo: number;
  hi: number;
  owner: DepositionSegment;
}
export interface SurfaceFinding {
  id: string;
  kind: 'unmatched_surface' | 'ambiguous_surface' | 'surface_deviation';
  defectClass: SurfaceDefectClass;
  xyzMm: Point3;
  normal: Point3;
  triangle: number;
  sample: number;
  affectedAreaMm2: number;
  normalOffsetMm: number | null;
  objectId: string | null;
  segment: { line: number; sequence: number; layer: number; role: string } | null;
  evidence: 'nominal_geometry';
  physicalValidation: 'UNKNOWN';
}
export interface ExcessDepositionFinding {
  id: string;
  xyzMm: Point3;
  outwardDistanceMm: number;
  segmentLengthMm: number;
  role: string;
  layer: number;
  line: number;
  sequence: number;
  objectId: string | null;
  evidence: 'bidirectional_reverse_geometry';
  physicalValidation: 'UNKNOWN';
}

export interface BidirectionalExcessSummary {
  status: 'complete_for_scope' | 'unverified_non_watertight' | 'disabled';
  checkedExteriorModelSegments: number;
  excessSegmentCount: number;
  excessModelLengthMm: number;
  excessModelAreaMm2: number;
  excessMaxOutwardMm: number;
  findings: ExcessDepositionFinding[];
  findingsTruncated: boolean;
}

export interface FullSurfaceReport {
  schemaVersion: '1.0.0';
  analyzerVersion: string;
  scope: 'sampled_full_surface_normal_rays';
  status: 'complete_for_scope' | 'incomplete';
  productionEligible: false;
  physicalQc: 'UNKNOWN';
  topology: MeshTopologySummary;
  meshNormalization: MeshNormalizationProvenance;
  uncertainty: {
    samplingSpacingMm: number;
    arcChordToleranceMm: number;
    beadShapeErrorMm: null;
    normalOrientation: 'verified_outward' | 'inverted_winding_detected' | 'open_or_non_manifold_unverified';
  };
  identity: {
    stlSha256: string;
    gcodeSha256: string;
    sampleDomainSha256: string;
    translationMm: Point3;
    decoderVersion: string;
    beadVersion: string;
    engineVersion: string | null;
  };
  settings: { spacingMm: number; searchDistanceMm: number; toleranceMm: number; filamentDiameterMm: number };
  issues: string[];
  limitations: string[];
  metrics: {
    targetSamples: number;
    matchedSamples: number;
    ambiguousSamples: number;
    targetAreaMm2: number;
    matchedAreaMm2: number;
    withinToleranceAreaMm2: number;
    coveragePercent: number;
    withinTolerancePercent: number;
    absoluteDeviationP50Mm: number | null;
    absoluteDeviationP95Mm: number | null;
    absoluteDeviationP99Mm: number | null;
    absoluteDeviationMaxMm: number | null;
    boundaryRoleAreaMm2: Record<string, number>;
    orientations: Record<'up' | 'down' | 'side', { targetAreaMm2: number; matchedAreaMm2: number }>;
    commandedModelVolumeMm3: number;
    isolatedBeadVolumeSumMm3: number;
  };
  defectSummary: Record<SurfaceDefectClass, { count: number; areaMm2: number }>;
  staircaseAnalysis: StaircaseAnalysisSummary;
  bidirectionalAnalysis: BidirectionalExcessSummary;
  findings: SurfaceFinding[];
  findingsTruncated: boolean;
  resources: { operations: number; elapsedMs: number; retainedIntervals: number; maxSamples: number };
}

function pointToTriangleDistSq3D(px: number, py: number, pz: number, mesh: Float64Array, t: number): number {
  const ax = mesh[t],
    ay = mesh[t + 1],
    az = mesh[t + 2];
  const bx = mesh[t + 3],
    by = mesh[t + 4],
    bz = mesh[t + 5];
  const cx = mesh[t + 6],
    cy = mesh[t + 7],
    cz = mesh[t + 8];
  const abx = bx - ax,
    aby = by - ay,
    abz = bz - az;
  const acx = cx - ax,
    acy = cy - ay,
    acz = cz - az;
  const apx = px - ax,
    apy = py - ay,
    apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;
  const bpx = px - bx,
    bpy = py - by,
    bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = ax + v * abx - px,
      dy = ay + v * aby - py,
      dz = az + v * abz - pz;
    return dx * dx + dy * dy + dz * dz;
  }
  const cpx = px - cx,
    cpy = py - cy,
    cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = ax + w * acx - px,
      dy = ay + w * acy - py,
      dz = az + w * acz - pz;
    return dx * dx + dy * dy + dz * dz;
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = bx + w * (cx - bx) - px,
      dy = by + w * (cy - by) - py,
      dz = bz + w * (cz - bz) - pz;
    return dx * dx + dy * dy + dz * dz;
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = ax + abx * v + acx * w - px,
    dy = ay + aby * v + acy * w - py,
    dz = az + abz * v + acz * w - pz;
  return dx * dx + dy * dy + dz * dz;
}

class WatertightMeshEnvelopeIndex {
  private readonly cellSize: number;
  private readonly xyGrid = new Map<number, number[]>();
  private readonly minX: number;
  private readonly maxX: number;
  private readonly minY: number;
  private readonly maxY: number;
  private readonly minZ: number;
  private readonly maxZ: number;

  constructor(
    private readonly mesh: Float64Array,
    cellSize = 2.0,
  ) {
    this.cellSize = cellSize;
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    for (let t = 0; t < mesh.length; t += 9) {
      const tMinX = Math.min(mesh[t], mesh[t + 3], mesh[t + 6]);
      const tMaxX = Math.max(mesh[t], mesh[t + 3], mesh[t + 6]);
      const tMinY = Math.min(mesh[t + 1], mesh[t + 4], mesh[t + 7]);
      const tMaxY = Math.max(mesh[t + 1], mesh[t + 4], mesh[t + 7]);
      const tMinZ = Math.min(mesh[t + 2], mesh[t + 5], mesh[t + 8]);
      const tMaxZ = Math.max(mesh[t + 2], mesh[t + 5], mesh[t + 8]);
      if (tMinX < minX) minX = tMinX;
      if (tMaxX > maxX) maxX = tMaxX;
      if (tMinY < minY) minY = tMinY;
      if (tMaxY > maxY) maxY = tMaxY;
      if (tMinZ < minZ) minZ = tMinZ;
      if (tMaxZ > maxZ) maxZ = tMaxZ;
      const cMinX = Math.floor(tMinX / cellSize);
      const cMaxX = Math.floor(tMaxX / cellSize);
      const cMinY = Math.floor(tMinY / cellSize);
      const cMaxY = Math.floor(tMaxY / cellSize);
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        for (let cy = cMinY; cy <= cMaxY; cy++) {
          const k = ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
          let list = this.xyGrid.get(k);
          if (!list) {
            list = [];
            this.xyGrid.set(k, list);
          }
          list.push(t);
        }
      }
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minY = minY;
    this.maxY = maxY;
    this.minZ = minZ;
    this.maxZ = maxZ;
  }

  /** Returns outward distance in mm (>0 if strictly outside watertight mesh), or 0 if inside/on boundary. */
  outwardDistanceMm(p: Point3): number {
    // Fast outside-AABB check + exact distance if inside/near AABB
    const insideAabb =
      p[0] >= this.minX &&
      p[0] <= this.maxX &&
      p[1] >= this.minY &&
      p[1] <= this.maxY &&
      p[2] >= this.minZ &&
      p[2] <= this.maxZ;
    const cx = Math.floor(p[0] / this.cellSize);
    const cy = Math.floor(p[1] / this.cellSize);
    if (insideAabb) {
      // Odd-even +Z ray parity using jittered direction to avoid edge/vertex grazing degeneracy
      const list = this.xyGrid.get(((cx + 32768) << 16) | ((cy + 32768) & 0xffff));
      if (list) {
        let crossings = 0;
        const dir: Point3 = [1e-7, 1.3e-7, 1];
        for (let i = 0; i < list.length; i++) {
          const hit = intersectTriangle(this.mesh, list[i], p, dir);
          if (hit !== null && hit > 0) crossings++;
        }
        if ((crossings & 1) === 1) return 0; // Strictly inside solid mesh
      }
    }
    // Outside mesh: compute exact minimum distance to nearby triangles (3x3 XY neighborhood, fallback AABB)
    let bestSq = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = this.xyGrid.get(((cx + dx + 32768) << 16) | ((cy + dy + 32768) & 0xffff));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const dSq = pointToTriangleDistSq3D(p[0], p[1], p[2], this.mesh, list[i]);
          if (dSq < bestSq) bestSq = dSq;
        }
      }
    }
    if (Number.isFinite(bestSq)) return Math.sqrt(bestSq);
    const ox = Math.max(this.minX - p[0], 0, p[0] - this.maxX);
    const oy = Math.max(this.minY - p[1], 0, p[1] - this.maxY);
    const oz = Math.max(this.minZ - p[2], 0, p[2] - this.maxZ);
    return Math.hypot(ox, oy, oz);
  }
}

/**
 * Compact Iterative Median-Split Triangle BVH (Phase 12.1 — Full-Size STL Robustness).
 *
 * Uses flat typed arrays (`Float32Array` node AABBs + `Int32Array` node links & triangle indices)
 * so a 240k-triangle bust STL (`batman-model.stl`) builds in ~120ms and evaluates 20,000 normal-ray
 * opposite-surface guards in ~300k ops instead of >50M ops — ZERO mesh decimation required!
 */
class MeshTriangleBvh {
  private readonly triIndices: Int32Array;
  private readonly triBounds: Float32Array; // 6 floats per tri: minX,minY,minZ,maxX,maxY,maxZ
  private readonly nodeBounds: Float32Array; // 6 floats per node
  private readonly nodeLeftOrStart: Int32Array; // >= 0: left child node; < 0: -(start + 1)
  private readonly nodeRightOrCount: Int32Array; // right child node if internal; tri count if leaf
  private nodeCount = 0;

  constructor(private readonly mesh: Float64Array) {
    const triCount = Math.floor(mesh.length / 9);
    this.triIndices = new Int32Array(triCount);
    this.triBounds = new Float32Array(triCount * 6);
    const centroids = new Float32Array(triCount * 3);
    for (let i = 0; i < triCount; i++) {
      this.triIndices[i] = i;
      const t = i * 9;
      const x0 = mesh[t],
        y0 = mesh[t + 1],
        z0 = mesh[t + 2];
      const x1 = mesh[t + 3],
        y1 = mesh[t + 4],
        z1 = mesh[t + 5];
      const x2 = mesh[t + 6],
        y2 = mesh[t + 7],
        z2 = mesh[t + 8];
      const b = i * 6;
      this.triBounds[b] = Math.min(x0, x1, x2);
      this.triBounds[b + 1] = Math.min(y0, y1, y2);
      this.triBounds[b + 2] = Math.min(z0, z1, z2);
      this.triBounds[b + 3] = Math.max(x0, x1, x2);
      this.triBounds[b + 4] = Math.max(y0, y1, y2);
      this.triBounds[b + 5] = Math.max(z0, z1, z2);
      centroids[i * 3] = (x0 + x1 + x2) / 3;
      centroids[i * 3 + 1] = (y0 + y1 + y2) / 3;
      centroids[i * 3 + 2] = (z0 + z1 + z2) / 3;
    }
    const maxNodes = Math.max(1, triCount * 2);
    this.nodeBounds = new Float32Array(maxNodes * 6);
    this.nodeLeftOrStart = new Int32Array(maxNodes);
    this.nodeRightOrCount = new Int32Array(maxNodes);
    if (triCount > 0) {
      this.buildNode(0, triCount, centroids);
    }
  }

  private buildNode(start: number, end: number, centroids: Float32Array): number {
    const nodeIdx = this.nodeCount++;
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (let i = start; i < end; i++) {
      const b = this.triIndices[i] * 6;
      if (this.triBounds[b] < minX) minX = this.triBounds[b];
      if (this.triBounds[b + 1] < minY) minY = this.triBounds[b + 1];
      if (this.triBounds[b + 2] < minZ) minZ = this.triBounds[b + 2];
      if (this.triBounds[b + 3] > maxX) maxX = this.triBounds[b + 3];
      if (this.triBounds[b + 4] > maxY) maxY = this.triBounds[b + 4];
      if (this.triBounds[b + 5] > maxZ) maxZ = this.triBounds[b + 5];
    }
    const nb = nodeIdx * 6;
    this.nodeBounds[nb] = minX;
    this.nodeBounds[nb + 1] = minY;
    this.nodeBounds[nb + 2] = minZ;
    this.nodeBounds[nb + 3] = maxX;
    this.nodeBounds[nb + 4] = maxY;
    this.nodeBounds[nb + 5] = maxZ;

    const count = end - start;
    if (count <= 8) {
      this.nodeLeftOrStart[nodeIdx] = -(start + 1);
      this.nodeRightOrCount[nodeIdx] = count;
      return nodeIdx;
    }

    const extX = maxX - minX;
    const extY = maxY - minY;
    const extZ = maxZ - minZ;
    const axis = extX >= extY && extX >= extZ ? 0 : extY >= extZ ? 1 : 2;
    const splitVal =
      axis === 0 ? (minX + maxX) * 0.5 : axis === 1 ? (minY + maxY) * 0.5 : (minZ + maxZ) * 0.5;

    let mid = start;
    for (let i = start; i < end; i++) {
      if (centroids[this.triIndices[i] * 3 + axis] < splitVal) {
        const tmp = this.triIndices[i];
        this.triIndices[i] = this.triIndices[mid];
        this.triIndices[mid] = tmp;
        mid++;
      }
    }
    if (mid === start || mid === end) {
      mid = (start + end) >> 1;
    }

    const left = this.buildNode(start, mid, centroids);
    const right = this.buildNode(mid, end, centroids);
    this.nodeLeftOrStart[nodeIdx] = left;
    this.nodeRightOrCount[nodeIdx] = right;
    return nodeIdx;
  }

  /** Intersects a bidirectional ray segment `[tMin, tMax]` along `origin + t * dir` against all triangles. */
  queryRaySegment(
    origin: Point3,
    dir: Point3,
    tMin: number,
    tMax: number,
    skipTriangle: number,
    reserve: () => void,
    onHit: (tHit: number) => void,
  ): void {
    if (this.nodeCount === 0) return;
    const invX = Math.abs(dir[0]) > 1e-12 ? 1 / dir[0] : Infinity;
    const invY = Math.abs(dir[1]) > 1e-12 ? 1 / dir[1] : Infinity;
    const invZ = Math.abs(dir[2]) > 1e-12 ? 1 / dir[2] : Infinity;

    const stack = new Int32Array(64);
    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const nb = nodeIdx * 6;

      // Slab ray-AABB test over [tMin, tMax]
      let lo = tMin;
      let hi = tMax;
      if (Number.isFinite(invX)) {
        const a = (this.nodeBounds[nb] - origin[0]) * invX;
        const b = (this.nodeBounds[nb + 3] - origin[0]) * invX;
        lo = Math.max(lo, Math.min(a, b));
        hi = Math.min(hi, Math.max(a, b));
        if (lo > hi) continue;
      } else if (origin[0] < this.nodeBounds[nb] || origin[0] > this.nodeBounds[nb + 3]) {
        continue;
      }
      if (Number.isFinite(invY)) {
        const a = (this.nodeBounds[nb + 1] - origin[1]) * invY;
        const b = (this.nodeBounds[nb + 4] - origin[1]) * invY;
        lo = Math.max(lo, Math.min(a, b));
        hi = Math.min(hi, Math.max(a, b));
        if (lo > hi) continue;
      } else if (origin[1] < this.nodeBounds[nb + 1] || origin[1] > this.nodeBounds[nb + 4]) {
        continue;
      }
      if (Number.isFinite(invZ)) {
        const a = (this.nodeBounds[nb + 2] - origin[2]) * invZ;
        const b = (this.nodeBounds[nb + 5] - origin[2]) * invZ;
        lo = Math.max(lo, Math.min(a, b));
        hi = Math.min(hi, Math.max(a, b));
        if (lo > hi) continue;
      } else if (origin[2] < this.nodeBounds[nb + 2] || origin[2] > this.nodeBounds[nb + 5]) {
        continue;
      }

      const leftOrStart = this.nodeLeftOrStart[nodeIdx];
      if (leftOrStart < 0) {
        const start = -(leftOrStart + 1);
        const end = start + this.nodeRightOrCount[nodeIdx];
        for (let i = start; i < end; i++) {
          const triIdx = this.triIndices[i];
          if (triIdx === skipTriangle) continue;
          reserve();
          const hit = intersectTriangle(this.mesh, triIdx * 9, origin, dir);
          if (hit !== null && hit >= tMin && hit <= tMax && Math.abs(hit) > 1e-7) {
            onHit(hit);
          }
        }
      } else {
        if (sp + 2 < stack.length) {
          stack[sp++] = leftOrStart;
          stack[sp++] = this.nodeRightOrCount[nodeIdx];
        }
      }
    }
  }
}

interface CachedGeometrySurfaceDomain {
  topology: MeshTopologySummary;
  meshNormalization: MeshNormalizationProvenance;
  effectiveSpacing: number;
  samples: ReturnType<typeof sampleMeshSurface>;
  index: SurfaceSampleIndex;
  domainHash: string;
  lower: Float64Array;
  upper: Float64Array;
  meshEnvelope: WatertightMeshEnvelopeIndex | null;
  bvhBuildOps: number;
}

/** Bounded LRU cache of immutable STL surface domains (keyed by stlHash + transform + spacing + search + maxSamples). */
const IMMUTABLE_SURFACE_DOMAIN_CACHE = new Map<string, CachedGeometrySurfaceDomain>();
const MAX_IMMUTABLE_DOMAIN_CACHE_ENTRIES = 6;

/** Streaming sample index: retains bounded boundary intervals, never the full extrusion list. */
export class FullSurfaceQualityService {
  async analyzeFiles(
    stlPath: string,
    gcodePath: string,
    options: FullSurfaceOptions,
  ): Promise<FullSurfaceReport> {
    if (fs.statSync(stlPath).size > 32 * 1024 * 1024) throw new Error('VPQE_STL_BYTE_LIMIT');
    return this.analyze(fs.readFileSync(stlPath), readGcodeLines(gcodePath), options);
  }

  async analyze(
    stl: Buffer,
    lines: Iterable<string> | AsyncIterable<string>,
    options: FullSurfaceOptions,
  ): Promise<FullSurfaceReport> {
    options.signal?.throwIfAborted();
    const started = performance.now();
    const spacing = options.spacingMm ?? 0.5,
      search = options.searchDistanceMm ?? 0.5,
      tolerance = options.toleranceMm ?? 0.1;
    const beadModel: NominalBeadModel = options.beadModel ?? 'stadium';
    const enableBidirectional = options.enableBidirectionalCheck !== false;
    const maxSamples = options.maxSamples ?? 20000,
      maxOperations = options.maxOperations ?? 50000000;
    if (
      ![spacing, search, tolerance].every((v) => Number.isFinite(v) && v >= 0.01 && v <= 5) ||
      !Number.isInteger(maxSamples) ||
      maxSamples < 1 ||
      maxSamples > 50000 ||
      !Number.isInteger(maxOperations) ||
      maxOperations < 1 ||
      maxOperations > 100000000 ||
      options.translationMm.length !== 3 ||
      options.translationMm.some((v) => !Number.isFinite(v))
    )
      throw new Error('VPQE_INVALID_SURFACE_OPTIONS');
    const stlHash = createHash('sha256').update(stl).digest('hex');
    const transformCacheKey = options.authoritativeTransform
      ? options.authoritativeTransform.sceneIdentityHash
      : options.translationMm.join(',');
    const domainCacheKey = `${stlHash}:${transformCacheKey}:${spacing}:${options.adaptiveSpacing ? 1 : 0}:${search}:${maxSamples}:${enableBidirectional ? 1 : 0}`;

    let cachedDomain = IMMUTABLE_SURFACE_DOMAIN_CACHE.get(domainCacheKey);
    const issues = new Set<string>();
    let operations = 0,
      retained = 0,
      exhausted = false,
      volumeSum = 0;
    const reserve = () => {
      if (++operations > maxOperations) throw new Error('VPQE_OPERATION_LIMIT');
    };
    const boundedFailure = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!['VPQE_OPERATION_LIMIT', 'VPQE_INTERVAL_LIMIT'].includes(message)) throw error;
      issues.add(message);
      exhausted = true;
    };

    if (!cachedDomain) {
      const rawMesh = readStlTriangles(stl, 500000);
      const transformedMesh = options.authoritativeTransform
        ? applyAuthoritativeTransformToTriangles(rawMesh, options.authoritativeTransform)
        : (() => {
            const out = new Float64Array(rawMesh);
            for (let i = 0; i < out.length; i++) out[i] += options.translationMm[i % 3];
            return out;
          })();
      const { normalizedMesh: mesh, normalization: meshNormalization } =
        normalizeAnalysisMesh(transformedMesh);
      const topology = validateMeshTopology(mesh);

      if (!meshNormalization.validAfterNormalization) {
        const invalidHash = createHash('sha256')
          .update(meshNormalization.invalidationReason ?? 'invalid')
          .digest('hex');
        const gcodeHasher = createHash('sha256');
        for await (const line of lines) {
          options.signal?.throwIfAborted();
          gcodeHasher.update(line).update('\n');
        }
        return {
          schemaVersion: '1.0.0',
          analyzerVersion: FULL_SURFACE_VERSION,
          scope: 'sampled_full_surface_normal_rays',
          status: 'incomplete',
          productionEligible: false,
          physicalQc: 'UNKNOWN',
          topology,
          meshNormalization,
          uncertainty: {
            samplingSpacingMm: spacing,
            arcChordToleranceMm: 0.01,
            beadShapeErrorMm: null,
            normalOrientation: 'open_or_non_manifold_unverified',
          },
          identity: {
            stlSha256: stlHash,
            gcodeSha256: gcodeHasher.digest('hex'),
            sampleDomainSha256: invalidHash,
            translationMm: options.translationMm,
            decoderVersion: DEPOSITION_READER_VERSION,
            beadVersion: beadModel === 'stadium' ? STADIUM_BEAD_VERSION : NOMINAL_BEAD_VERSION,
            engineVersion: null,
          },
          settings: {
            spacingMm: spacing,
            searchDistanceMm: search,
            toleranceMm: tolerance,
            filamentDiameterMm: options.filamentDiameterMm ?? 1.75,
          },
          issues: ['VPQE_INVALID_OR_EXCESSIVELY_DEGENERATE_MESH'],
          limitations: [
            `Mesh failed analysis-only normalization: ${meshNormalization.invalidationReason ?? 'unknown'}.`,
          ],
          metrics: {
            targetSamples: 0,
            matchedSamples: 0,
            ambiguousSamples: 0,
            targetAreaMm2: 0,
            matchedAreaMm2: 0,
            withinToleranceAreaMm2: 0,
            coveragePercent: 0,
            withinTolerancePercent: 0,
            absoluteDeviationP50Mm: null,
            absoluteDeviationP95Mm: null,
            absoluteDeviationP99Mm: null,
            absoluteDeviationMaxMm: null,
            boundaryRoleAreaMm2: {},
            orientations: {
              up: { targetAreaMm2: 0, matchedAreaMm2: 0 },
              down: { targetAreaMm2: 0, matchedAreaMm2: 0 },
              side: { targetAreaMm2: 0, matchedAreaMm2: 0 },
            },
            commandedModelVolumeMm3: 0,
            isolatedBeadVolumeSumMm3: 0,
          },
          defectSummary: {
            inner_wall_exposure: { count: 0, areaMm2: 0 },
            exposed_infill: { count: 0, areaMm2: 0 },
            missing_surface_coverage: { count: 0, areaMm2: 0 },
            staircase_artifact: { count: 0, areaMm2: 0 },
            excess_material: { count: 0, areaMm2: 0 },
            surface_deviation: { count: 0, areaMm2: 0 },
          },
          staircaseAnalysis: {
            inclinedSurfaceAreaMm2: 0,
            staircaseAffectedAreaMm2: 0,
            staircaseDeviationP95Mm: null,
            affectedZRangeMm: null,
            recommendedTechniqueHint: 'none',
          },
          bidirectionalAnalysis: {
            status: 'unverified_non_watertight',
            checkedExteriorModelSegments: 0,
            excessSegmentCount: 0,
            excessModelLengthMm: 0,
            excessModelAreaMm2: 0,
            excessMaxOutwardMm: 0,
            findings: [],
            findingsTruncated: false,
          },
          findings: [],
          findingsTruncated: false,
          resources: {
            operations: 0,
            elapsedMs: performance.now() - started,
            retainedIntervals: 0,
            maxSamples,
          },
        };
      }

      let effectiveSpacing = spacing;
      if (options.adaptiveSpacing && mesh.length >= 9) {
        let totalMeshArea = 0;
        for (let t = 0; t < mesh.length; t += 9) {
          const abx = mesh[t + 3] - mesh[t],
            aby = mesh[t + 4] - mesh[t + 1],
            abz = mesh[t + 5] - mesh[t + 2];
          const acx = mesh[t + 6] - mesh[t],
            acy = mesh[t + 7] - mesh[t + 1],
            acz = mesh[t + 8] - mesh[t + 2];
          const cx = aby * acz - abz * acy,
            cy = abz * acx - abx * acz,
            cz = abx * acy - aby * acx;
          totalMeshArea += 0.5 * Math.hypot(cx, cy, cz);
        }
        const estSamples = totalMeshArea / (effectiveSpacing * effectiveSpacing);
        if (estSamples > maxSamples * 0.75) {
          effectiveSpacing = Math.min(
            5.0,
            Math.max(effectiveSpacing, Math.ceil(Math.sqrt(totalMeshArea / (maxSamples * 0.65)) * 100) / 100),
          );
        }
      }
      const samples = sampleMeshSurface(mesh, effectiveSpacing, maxSamples, Boolean(options.adaptiveSpacing));
      const index = new SurfaceSampleIndex(samples, search * 2);
      const domainHash = createHash('sha256').update(JSON.stringify(samples)).digest('hex');
      const lower = new Float64Array(samples.length).fill(-search);
      const upper = new Float64Array(samples.length).fill(search);

      // Phase 12.1: BVH-accelerated opposite-surface guard (~150-300x faster on 240k+ triangle STLs, zero decimation!)
      const bvh = new MeshTriangleBvh(mesh);
      try {
        for (let s = 0; s < samples.length; s++) {
          if (s % 1024 === 0) {
            await yieldToEventLoop();
            options.signal?.throwIfAborted();
          }
          const sample = samples[s];
          bvh.queryRaySegment(
            sample.position,
            sample.normal,
            -search,
            search,
            sample.triangle,
            reserve,
            (hit) => {
              if (hit < 0) lower[sample.id] = Math.max(lower[sample.id], hit * 0.45);
              else upper[sample.id] = Math.min(upper[sample.id], hit * 0.45);
            },
          );
        }
      } catch (error) {
        boundedFailure(error);
      }

      const meshEnvelope =
        enableBidirectional && topology.watertight && mesh.length > 0
          ? new WatertightMeshEnvelopeIndex(mesh, Math.max(1.5, search * 3))
          : null;

      if (!exhausted) {
        cachedDomain = {
          topology,
          meshNormalization,
          effectiveSpacing,
          samples,
          index,
          domainHash,
          lower,
          upper,
          meshEnvelope,
          bvhBuildOps: operations,
        };
        if (IMMUTABLE_SURFACE_DOMAIN_CACHE.size >= MAX_IMMUTABLE_DOMAIN_CACHE_ENTRIES) {
          const oldest = IMMUTABLE_SURFACE_DOMAIN_CACHE.keys().next().value;
          if (oldest !== undefined) IMMUTABLE_SURFACE_DOMAIN_CACHE.delete(oldest);
        }
        IMMUTABLE_SURFACE_DOMAIN_CACHE.set(domainCacheKey, cachedDomain);
      } else {
        cachedDomain = {
          topology,
          meshNormalization,
          effectiveSpacing,
          samples,
          index,
          domainHash,
          lower,
          upper,
          meshEnvelope,
          bvhBuildOps: operations,
        };
      }
    } else {
      // Refresh LRU position
      IMMUTABLE_SURFACE_DOMAIN_CACHE.delete(domainCacheKey);
      IMMUTABLE_SURFACE_DOMAIN_CACHE.set(domainCacheKey, cachedDomain);
    }

    const {
      topology,
      meshNormalization,
      effectiveSpacing,
      samples,
      index,
      domainHash,
      lower,
      upper,
      meshEnvelope,
    } = cachedDomain;
    const intervals: Interval[][] = Array.from({ length: samples.length }, () => []);
    let checkedExteriorModelSegments = 0;
    let excessSegmentCount = 0;
    let excessModelLengthMm = 0;
    let excessModelAreaMm2 = 0;
    let excessMaxOutwardMm = 0;
    const excessFindings: ExcessDepositionFinding[] = [];
    let excessFindingTotal = 0;
    const isReverseCheckRole = (role: string) =>
      role === 'outer wall' ||
      role === 'overhang wall' ||
      role === 'top surface' ||
      role === 'bottom surface';

    const reader = new DepositionReader(options.filamentDiameterMm);
    const consume = (segment: DepositionSegment) => {
      const bead = reconstructNominalBead(segment, { model: beadModel });
      volumeSum += bead.isolatedApproximationVolumeMm3;

      // Bounded bidirectional deposition-to-target check (model exterior roles only; never flags support/brim/sparse infill!)
      if (meshEnvelope && segment.kind === 'model' && isReverseCheckRole(segment.role)) {
        checkedExteriorModelSegments++;
        const mid: Point3 = [
          (bead.start[0] + bead.end[0]) / 2,
          (bead.start[1] + bead.end[1]) / 2,
          (bead.start[2] + bead.end[2]) / 2,
        ];
        const outward = meshEnvelope.outwardDistanceMm(mid);
        const excessThreshold = tolerance + bead.radiiMm[0] * 0.25;
        if (outward > excessThreshold) {
          const segLen = Math.hypot(
            segment.end[0] - segment.start[0],
            segment.end[1] - segment.start[1],
            segment.end[2] - segment.start[2],
          );
          excessSegmentCount++;
          excessModelLengthMm += segLen;
          excessModelAreaMm2 += segLen * segment.widthMm;
          if (outward > excessMaxOutwardMm) excessMaxOutwardMm = outward;
          excessFindingTotal++;
          if (excessFindings.length < 64) {
            excessFindings.push({
              id: `excess:${segment.layer}:${segment.sequence}`,
              xyzMm: mid,
              outwardDistanceMm: Math.round(outward * 1000) / 1000,
              segmentLengthMm: Math.round(segLen * 1000) / 1000,
              role: segment.role,
              layer: segment.layer,
              line: segment.line,
              sequence: segment.sequence,
              objectId: segment.objectId,
              evidence: 'bidirectional_reverse_geometry',
              physicalValidation: 'UNKNOWN',
            });
          }
        }
      }

      index.query(
        bead.bounds.min.map((v) => v - search) as Point3,
        bead.bounds.max.map((v) => v + search) as Point3,
        reserve,
        (sample) => {
          const ray = intersectNominalBead(bead, sample.position, sample.normal);
          if (!ray || ray[1] < lower[sample.id] || ray[0] > upper[sample.id]) return;
          const incoming: Interval = {
            lo: Math.max(ray[0], lower[sample.id]),
            hi: Math.min(ray[1], upper[sample.id]),
            owner: segment,
          };
          const list = intervals[sample.id];
          for (let i = 0; i < list.length; ) {
            const previous = list[i];
            if (incoming.lo <= previous.hi + 1e-9 && previous.lo <= incoming.hi + 1e-9) {
              if (previous.hi > incoming.hi) incoming.owner = previous.owner;
              incoming.lo = Math.min(incoming.lo, previous.lo);
              incoming.hi = Math.max(incoming.hi, previous.hi);
              list.splice(i, 1);
              retained--;
              i = 0;
            } else i++;
          }
          if (list.length >= 8 || retained >= 100000) throw new Error('VPQE_INTERVAL_LIMIT');
          list.push(incoming);
          retained++;
        },
      );
    };
    const hash = createHash('sha256');
    let lineCount = 0;
    for await (const line of lines) {
      if (++lineCount % 2048 === 0) await yieldToEventLoop();
      options.signal?.throwIfAborted();
      hash.update(line).update('\n');
      if (!exhausted)
        try {
          reader.feedLine(line, consume);
        } catch (error) {
          boundedFailure(error);
        }
    }
    for (const issue of reader.issues) issues.add(issue);
    if (!reader.segmentCount) issues.add('NO_MODEL_DEPOSITION');
    const errors: Array<{ deviation: number; area: number }> = [];
    const findings: SurfaceFinding[] = [];
    const roles: Record<string, number> = {};
    const orientations = {
      up: { targetAreaMm2: 0, matchedAreaMm2: 0 },
      down: { targetAreaMm2: 0, matchedAreaMm2: 0 },
      side: { targetAreaMm2: 0, matchedAreaMm2: 0 },
    };
    const defectSummary: Record<SurfaceDefectClass, { count: number; areaMm2: number }> = {
      inner_wall_exposure: { count: 0, areaMm2: 0 },
      exposed_infill: { count: 0, areaMm2: 0 },
      missing_surface_coverage: { count: 0, areaMm2: 0 },
      staircase_artifact: { count: 0, areaMm2: 0 },
      excess_material: { count: 0, areaMm2: 0 },
      surface_deviation: { count: 0, areaMm2: 0 },
    };
    const staircaseErrors: Array<{ deviation: number; area: number }> = [];
    let inclinedSurfaceAreaMm2 = 0;
    let staircaseMinZ = Infinity;
    let staircaseMaxZ = -Infinity;
    let area = 0,
      matchedArea = 0,
      withinArea = 0,
      matchedSamples = 0,
      ambiguous = 0,
      findingCount = 0;
    for (const sample of samples) {
      area += sample.areaMm2;
      const nz = sample.normal[2];
      const orientation = nz > 0.5 ? 'up' : nz < -0.5 ? 'down' : 'side';
      const isInclinedUpward = nz > 0.15 && nz < 0.95;
      if (isInclinedUpward) inclinedSurfaceAreaMm2 += sample.areaMm2;
      orientations[orientation].targetAreaMm2 += sample.areaMm2;
      const list = intervals[sample.id];
      // Buried bead gaps are not external boundaries; select the outward-most exit inside the surface guard.
      const boundary = list.reduce<Interval | null>(
        (best, value) => (!best || value.hi > best.hi ? value : best),
        null,
      );
      const valid = boundary !== null && boundary.hi < upper[sample.id] - 1e-8;
      if (!valid && list.length > 1) ambiguous++;
      const offset = valid ? boundary.hi : null;
      const owner = valid ? boundary.owner : null;
      if (offset !== null && owner) {
        matchedSamples++;
        matchedArea += sample.areaMm2;
        orientations[orientation].matchedAreaMm2 += sample.areaMm2;
        errors.push({ deviation: Math.abs(offset), area: sample.areaMm2 });
        if (Math.abs(offset) <= tolerance) withinArea += sample.areaMm2;
        roles[owner.role] = (roles[owner.role] ?? 0) + sample.areaMm2;
        if (isInclinedUpward) staircaseErrors.push({ deviation: Math.abs(offset), area: sample.areaMm2 });
      }

      // User-priority defect classification (Phase 12 Gate 2 — Sections 6.1, 6.2, 6.3)
      let defectClass: SurfaceDefectClass | null = null;
      if (offset === null) {
        defectClass = 'missing_surface_coverage';
      } else if (owner) {
        const isSparseInfill = owner.role === 'sparse infill';
        const isInternalSolid = owner.role === 'internal solid infill';
        const isInnerWall = owner.role === 'inner wall';
        const isPlanarBead = Math.abs(owner.end[2] - owner.start[2]) <= 1e-5;

        if (isSparseInfill || (isInternalSolid && Math.abs(offset) > tolerance)) {
          defectClass = 'exposed_infill';
        } else if (isInnerWall && Math.abs(nz) < 0.85 && offset < -tolerance) {
          // Unexpected inner-wall exposure on exterior curved/side surface with measurable recession!
          defectClass = 'inner_wall_exposure';
        } else if (isInclinedUpward && isPlanarBead && Math.abs(offset) > tolerance) {
          defectClass = 'staircase_artifact';
          if (sample.position[2] < staircaseMinZ) staircaseMinZ = sample.position[2];
          if (sample.position[2] > staircaseMaxZ) staircaseMaxZ = sample.position[2];
        } else if (offset > tolerance) {
          defectClass = 'excess_material';
        } else if (Math.abs(offset) > tolerance) {
          defectClass = 'surface_deviation';
        }
      }

      if (defectClass !== null) {
        defectSummary[defectClass].count++;
        defectSummary[defectClass].areaMm2 += sample.areaMm2;
        findingCount++;
        if (findings.length < 256)
          findings.push({
            id: `${domainHash}:${sample.id}`,
            kind:
              offset === null && list.length > 1
                ? 'ambiguous_surface'
                : offset === null
                  ? 'unmatched_surface'
                  : 'surface_deviation',
            defectClass,
            xyzMm: sample.position,
            normal: sample.normal,
            triangle: sample.triangle,
            sample: sample.id,
            affectedAreaMm2: sample.areaMm2,
            normalOffsetMm: offset,
            objectId: owner?.objectId ?? null,
            segment: owner
              ? { line: owner.line, sequence: owner.sequence, layer: owner.layer, role: owner.role }
              : null,
            evidence: 'nominal_geometry',
            physicalValidation: 'UNKNOWN',
          });
      }
    }
    errors.sort((a, b) => a.deviation - b.deviation);
    staircaseErrors.sort((a, b) => a.deviation - b.deviation);
    const percentileFrom = (arr: Array<{ deviation: number; area: number }>, totalA: number, p: number) => {
      if (totalA <= 0) return null;
      let cumulative = 0;
      for (const error of arr) {
        cumulative += error.area;
        if (cumulative >= p * totalA) return error.deviation;
      }
      return null;
    };
    const percentile = (p: number) => percentileFrom(errors, matchedArea, p);
    const staircaseMatchedArea = staircaseErrors.reduce((acc, e) => acc + e.area, 0);
    const staircaseP95 = percentileFrom(staircaseErrors, staircaseMatchedArea, 0.95);
    const affectedZRangeMm: [number, number] | null =
      Number.isFinite(staircaseMinZ) && Number.isFinite(staircaseMaxZ)
        ? [Math.round(staircaseMinZ * 100) / 100, Math.round(staircaseMaxZ * 100) / 100]
        : null;
    const zSpan = affectedZRangeMm ? affectedZRangeMm[1] - affectedZRangeMm[0] : 0;
    const recommendedTechniqueHint: StaircaseAnalysisSummary['recommendedTechniqueHint'] =
      defectSummary.staircase_artifact.areaMm2 <= 0
        ? 'none'
        : staircaseP95 !== null && staircaseP95 > tolerance * 1.2 && inclinedSurfaceAreaMm2 >= 10
          ? zSpan > 0 && zSpan <= 15
            ? 'local_fine_z_candidate'
            : 'z_contouring_candidate'
          : 'adaptive_layer_height_candidate';

    const normalOrientation: FullSurfaceReport['uncertainty']['normalOrientation'] =
      topology.outwardWindingVerified
        ? 'verified_outward'
        : topology.watertight && topology.signedVolumeMm3 < -1e-6
          ? 'inverted_winding_detected'
          : 'open_or_non_manifold_unverified';
    if (normalOrientation === 'inverted_winding_detected') {
      issues.add('INVERTED_MESH_WINDING');
    }

    return {
      schemaVersion: '1.0.0',
      analyzerVersion: FULL_SURFACE_VERSION,
      scope: 'sampled_full_surface_normal_rays',
      status: issues.size ? 'incomplete' : 'complete_for_scope',
      productionEligible: false,
      physicalQc: 'UNKNOWN',
      topology,
      meshNormalization,
      uncertainty: {
        samplingSpacingMm: effectiveSpacing,
        arcChordToleranceMm: 0.01,
        beadShapeErrorMm: null,
        normalOrientation,
      },
      identity: {
        stlSha256: stlHash,
        gcodeSha256: hash.digest('hex'),
        sampleDomainSha256: domainHash,
        translationMm: options.translationMm,
        decoderVersion: DEPOSITION_READER_VERSION,
        beadVersion: beadModel === 'stadium' ? STADIUM_BEAD_VERSION : NOMINAL_BEAD_VERSION,
        engineVersion: reader.engineVersion,
      },
      settings: {
        spacingMm: effectiveSpacing,
        searchDistanceMm: search,
        toleranceMm: tolerance,
        filamentDiameterMm: options.filamentDiameterMm ?? 1.75,
      },
      issues: [...issues].sort(),
      limitations: [
        'One-way area-weighted normal-ray sampling of all STL triangles; not a bidirectional solid-volume reconstruction.',
        'Normal orientation follows STL winding; non-manifold, self-intersecting or inverted meshes require separate topology validation.',
        'Anisotropic ellipsoid sweep with end caps is an approximation; isolated bead volumes overlap and must not be interpreted as union material volume.',
        'Unmatched means no resolved outward boundary inside the local search interval; it does not prove missing material.',
        'Outward-most interval exit is selected inside a guard at 45% of the distance to another nominal surface. affectedAreaMm2 is a sample weight, not an exact defect polygon area.',
        'Deviation quantiles cover matched area only. Coverage and within-tolerance denominators include every target sample.',
        'Internal boundary roles are observations, not automatic exposure defects. Thin features below sample spacing can be missed.',
        'No support sufficiency, thermal deformation, head collision, physical QC or production approval.',
      ],
      metrics: {
        targetSamples: samples.length,
        matchedSamples,
        ambiguousSamples: ambiguous,
        targetAreaMm2: area,
        matchedAreaMm2: matchedArea,
        withinToleranceAreaMm2: withinArea,
        coveragePercent: area ? (100 * matchedArea) / area : 0,
        withinTolerancePercent: area ? (100 * withinArea) / area : 0,
        absoluteDeviationP50Mm: percentile(0.5),
        absoluteDeviationP95Mm: percentile(0.95),
        absoluteDeviationP99Mm: percentile(0.99),
        absoluteDeviationMaxMm: errors.at(-1)?.deviation ?? null,
        boundaryRoleAreaMm2: roles,
        orientations,
        commandedModelVolumeMm3: reader.depositedVolumeMm3,
        isolatedBeadVolumeSumMm3: volumeSum,
      },
      defectSummary: {
        ...defectSummary,
        excess_material: {
          count: defectSummary.excess_material.count + excessSegmentCount,
          areaMm2: Math.round((defectSummary.excess_material.areaMm2 + excessModelAreaMm2) * 1000) / 1000,
        },
      },
      staircaseAnalysis: {
        inclinedSurfaceAreaMm2,
        staircaseAffectedAreaMm2: defectSummary.staircase_artifact.areaMm2,
        staircaseDeviationP95Mm: staircaseP95,
        affectedZRangeMm,
        recommendedTechniqueHint,
      },
      bidirectionalAnalysis: {
        status: !enableBidirectional
          ? 'disabled'
          : meshEnvelope
            ? 'complete_for_scope'
            : 'unverified_non_watertight',
        checkedExteriorModelSegments,
        excessSegmentCount,
        excessModelLengthMm: Math.round(excessModelLengthMm * 100) / 100,
        excessModelAreaMm2: Math.round(excessModelAreaMm2 * 100) / 100,
        excessMaxOutwardMm: Math.round(excessMaxOutwardMm * 1000) / 1000,
        findings: excessFindings,
        findingsTruncated: excessFindingTotal > excessFindings.length,
      },
      findings,
      findingsTruncated: findingCount > findings.length,
      resources: {
        operations,
        elapsedMs: performance.now() - started,
        retainedIntervals: retained,
        maxSamples,
      },
    };
  }
}
