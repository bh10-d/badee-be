import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { parseStlBuffer } from '../../orders/stl-analyzer.service';

/**
 * Shared Pre-Slicing Computational Geometry Analyzer (Master Plan V2 — Phase 3.1 & 3.2).
 *
 * Operates purely on STL geometry AFTER applying exact scene transforms (rotation/scale/grounding),
 * completely independent of Studio UI and uncontaminated by support, brim, skirt, or purge lines.
 * Explicitly distinguishes directly measured mesh properties from estimated geometric heuristics.
 */

export type GeometryMetricOrigin =
  | 'directly_measured_stl'
  | 'estimated_geometry'
  | 'heuristic_proxy'
  | 'unknown';

export interface GeometryTransformInput {
  rotationDeg?: { x?: number; y?: number; z?: number };
  scalePct?: { x?: number; y?: number; z?: number };
}

export interface CrossSectionZBin {
  zMinMm: number;
  zMaxMm: number;
  spanXMm: number;
  spanYMm: number;
  estimatedAreaMm2: number;
  overhangAreaMm2: number;
  triangleCount: number;
}

export interface OrientationCandidateMetrics {
  axis: '+Z' | '-Z' | '+X' | '-X' | '+Y' | '-Y';
  label: string;
  transformedBuildVolumeMm: { x: number; y: number; z: number };
  bedContactAreaMm2: number;
  overhangAreaMm2: number;
  severeOverhangAreaMm2: number;
  overhangDeltaVsCurrentPct: number;
  centerOfMassZMm: number;
  stabilityRatio: number;
  fitsBuildVolume: boolean;
  aestheticZonesProtected: null;
}

export interface GeometryFeatureVector {
  schemaVersion: string;
  filename: string;
  geometryHash: string;
  appliedTransform: {
    rotationDeg: { x: number; y: number; z: number };
    scalePct: { x: number; y: number; z: number };
  };
  fundamentals: {
    boundingBoxMm: { x: number; y: number; z: number };
    volumeCm3: number;
    surfaceAreaCm2: number;
    triangleCount: number;
    connectedComponents: number;
    watertight: boolean | null;
    manifoldStatus: 'manifold_watertight' | 'non_manifold_or_open' | 'unknown';
    /** Non-null when exact edge-manifold/watertight analysis was intentionally skipped (e.g. mesh > 150k tris). */
    topologySkippedReason?: string | null;
    meshValid: boolean;
    modelScaleMmMax: number;
    modelScaleClass: 'miniature_under_60mm' | 'medium_60_150mm' | 'large_over_150mm';
  };
  shape: {
    aspectRatioXY: number;
    slendernessRatio: number;
    centerOfMassMm: { x: number; y: number; z: number };
    bedContactAreaMm2: number;
    baseFootprintMm2: number;
    baseFootprintRatio: number;
    crossSectionProfileByZ: CrossSectionZBin[];
    surfaceNormalDistribution: {
      upRatio: number;
      downRatio: number;
      horizontalWallRatio: number;
      shallowUpSlopeRatio: number;
      overhangDownSlopeRatio: number;
    };
    curvatureDistribution: {
      flatRatio: number;
      moderateCurvatureRatio: number;
      highCurvatureRatio: number;
    };
    estimatedLocalThicknessMm: {
      min: number | null;
      p10: number | null;
      median: number | null;
    };
    /**
     * Phase 11.2 Priority 2 #3: Explicit surface-to-volume proxy (`2V/A`), NEVER presented as
     * exact local wall thickness — especially unreliable on non-watertight / open meshes.
     */
    equivalentThicknessProxyMm?: {
      valueMm: number | null;
      formula: '2V/A';
      watertight: boolean | null;
      reliability: 'proxy_watertight' | 'low_non_watertight' | 'unavailable';
      disclaimer: string;
    };
    smallFeatureScaleMm: number | null;
  };
  printability: {
    overhangAngleHistogramPct: {
      deg0_30: number;
      deg30_45: number;
      deg45_60: number;
      deg60_75: number;
      deg75_90: number;
    };
    overhangAreaTotalMm2: number;
    severeOverhangAreaMm2: number;
    overhangAreaByZ: Array<{ zMinMm: number; zMaxMm: number; areaMm2: number }>;
    unsupportedRegionsCount: number;
    bridgeCandidates: {
      count: number;
      maxEstimatedSpanMm: number;
      meanEstimatedSpanMm: number;
    };
    shallowSlopeAreaRatio: number;
    stairSteppingSensitivity: 'low' | 'medium' | 'high';
    thinWallRegionsCount: number;
    floatingIslandsCount: number;
    stabilityIndicators: {
      heightToBaseRatio: number;
      comHeightRatio: number;
      comOffsetFromBaseCenterMm: number;
      tippingRisk: 'low' | 'medium' | 'high';
    };
  };
  orientation: {
    currentAxis: '+Z';
    candidates: OrientationCandidateMetrics[];
  };
  provenance: Record<string, GeometryMetricOrigin>;
  analysisDurationMs: number;
}

const DEG_TO_RAD = Math.PI / 180;
const COS_45 = Math.SQRT1_2;
const COS_60 = 0.8660254;
const TOPOLOGY_MAX_TRIS = 150_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function applyEulerAndScale(
  rawVerts: Float32Array,
  rotDeg: { x: number; y: number; z: number },
  scalePct: { x: number; y: number; z: number },
): Float32Array {
  const sx = Math.max(0.01, scalePct.x / 100);
  const sy = Math.max(0.01, scalePct.y / 100);
  const sz = Math.max(0.01, scalePct.z / 100);
  const rx = rotDeg.x * DEG_TO_RAD;
  const ry = rotDeg.y * DEG_TO_RAD;
  const rz = rotDeg.z * DEG_TO_RAD;

  const hasRot = Math.abs(rx) > 1e-6 || Math.abs(ry) > 1e-6 || Math.abs(rz) > 1e-6;
  const hasScale = Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6 || Math.abs(sz - 1) > 1e-6;

  const out = new Float32Array(rawVerts.length);
  const cx = Math.cos(rx);
  const sinX = Math.sin(rx);
  const cy = Math.cos(ry);
  const sinY = Math.sin(ry);
  const cz = Math.cos(rz);
  const sinZ = Math.sin(rz);

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;

  for (let i = 0; i < rawVerts.length; i += 3) {
    let x = rawVerts[i] * sx;
    let y = rawVerts[i + 1] * sy;
    let z = rawVerts[i + 2] * sz;

    if (hasRot) {
      // XYZ Euler rotation
      const y1 = y * cx - z * sinX;
      const z1 = y * sinX + z * cx;
      y = y1;
      z = z1;

      const x2 = x * cy + z * sinY;
      const z2 = -x * sinY + z * cy;
      x = x2;
      z = z2;

      const x3 = x * cz - y * sinZ;
      const y3 = x * sinZ + y * cz;
      x = x3;
      y = y3;
    } else if (!hasScale) {
      x = rawVerts[i];
      y = rawVerts[i + 1];
      z = rawVerts[i + 2];
    }

    out[i] = x;
    out[i + 1] = y;
    out[i + 2] = z;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
  }

  // Ground to canonical local origin (minX=0, minY=0, minZ=0) so metrics are translation-invariant
  if (Number.isFinite(minX)) {
    for (let i = 0; i < out.length; i += 3) {
      out[i] -= minX;
      out[i + 1] -= minY;
      out[i + 2] -= minZ;
    }
  }
  return out;
}

class UnionFind {
  private readonly parent: Int32Array;
  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  find(x: number): number {
    let cur = x;
    while (this.parent[cur] !== cur) {
      this.parent[cur] = this.parent[this.parent[cur]];
      cur = this.parent[cur];
    }
    return cur;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[ra] = rb;
  }
}

@Injectable()
export class GeometryAnalysisService {
  analyzeStl(
    filename: string,
    stlBuffer: Buffer,
    opts?: {
      transform?: GeometryTransformInput;
      buildVolumeMm?: { x: number; y: number; z: number };
      zBins?: number;
    },
  ): GeometryFeatureVector {
    const t0 = Date.now();
    const { triangleCount, verts: rawVerts } = parseStlBuffer(stlBuffer);
    const rotDeg = {
      x: opts?.transform?.rotationDeg?.x ?? 0,
      y: opts?.transform?.rotationDeg?.y ?? 0,
      z: opts?.transform?.rotationDeg?.z ?? 0,
    };
    const scalePct = {
      x: opts?.transform?.scalePct?.x ?? 100,
      y: opts?.transform?.scalePct?.y ?? 100,
      z: opts?.transform?.scalePct?.z ?? 100,
    };
    const buildVol = opts?.buildVolumeMm ?? { x: 256, y: 256, z: 256 };

    const verts = applyEulerAndScale(rawVerts, rotDeg, scalePct);

    const geometryHash = createHash('sha256')
      .update(stlBuffer)
      .update(JSON.stringify({ rotDeg, scalePct }))
      .digest('hex');

    let maxX = 0;
    let maxY = 0;
    let maxZ = 0;
    let validCoords = true;

    for (let i = 0; i < verts.length; i += 3) {
      const vx = verts[i];
      const vy = verts[i + 1];
      const vz = verts[i + 2];
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
        validCoords = false;
        continue;
      }
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
    }

    const sizeX = Math.max(0.01, maxX);
    const sizeY = Math.max(0.01, maxY);
    const sizeZ = Math.max(0.01, maxZ);

    const numBins = Math.max(
      4,
      Math.min(40, opts?.zBins ?? Math.min(20, Math.max(8, Math.ceil(sizeZ / 10)))),
    );
    const binHeight = sizeZ / numBins;
    const zBins = Array.from({ length: numBins }, (_, b) => ({
      zMinMm: round2(b * binHeight),
      zMaxMm: round2((b + 1) * binHeight),
      minX: Infinity,
      maxX: -Infinity,
      minY: Infinity,
      maxY: -Infinity,
      overhangAreaMm2: 0,
      triangleCount: 0,
    }));

    // Cardinal orientation evaluators
    const orientations: Array<{
      axis: '+Z' | '-Z' | '+X' | '-X' | '+Y' | '-Y';
      label: string;
      upDir: [number, number, number];
      minCoord: number;
      buildVol: { x: number; y: number; z: number };
      overhangArea: number;
      severeOverhangArea: number;
      contactArea: number;
    }> = [
      {
        axis: '+Z',
        label: 'Current (+Z up)',
        upDir: [0, 0, 1],
        minCoord: 0,
        buildVol: { x: sizeX, y: sizeY, z: sizeZ },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-Z',
        label: 'Flipped 180° (-Z up)',
        upDir: [0, 0, -1],
        minCoord: -sizeZ,
        buildVol: { x: sizeX, y: sizeY, z: sizeZ },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '+X',
        label: 'Rotate Y +90° (+X up)',
        upDir: [1, 0, 0],
        minCoord: 0,
        buildVol: { x: sizeZ, y: sizeY, z: sizeX },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-X',
        label: 'Rotate Y -90° (-X up)',
        upDir: [-1, 0, 0],
        minCoord: -sizeX,
        buildVol: { x: sizeZ, y: sizeY, z: sizeX },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '+Y',
        label: 'Rotate X -90° (+Y up)',
        upDir: [0, 1, 0],
        minCoord: 0,
        buildVol: { x: sizeX, y: sizeZ, z: sizeY },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-Y',
        label: 'Rotate X +90° (-Y up)',
        upDir: [0, -1, 0],
        minCoord: -sizeY,
        buildVol: { x: sizeX, y: sizeZ, z: sizeY },
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
    ];

    let signedVolMm3 = 0;
    let comNumX = 0;
    let comNumY = 0;
    let comNumZ = 0;
    let totalAreaMm2 = 0;

    let upArea = 0;
    let downArea = 0;
    let horizWallArea = 0;
    let shallowUpSlopeArea = 0;
    let overhangDownSlopeArea = 0;

    // Overhang angle histogram (angle measured from vertical: 0° = vertical wall, 90° = horizontal roof facing down)
    let ohDeg0_30 = 0;
    let ohDeg30_45 = 0;
    let ohDeg45_60 = 0;
    let ohDeg60_75 = 0;
    let ohDeg75_90 = 0;
    let totalDownwardNonBedArea = 0;

    // Base footprint bounds (triangles near Z <= 0.45mm)
    let baseMinX = Infinity;
    let baseMaxX = -Infinity;
    let baseMinY = Infinity;
    let baseMaxY = -Infinity;

    // Spatial cells for unsupported regions, bridges, and floating island local minima
    const unsupportedCells = new Set<string>();
    const bridgeCells = new Map<
      string,
      { minX: number; maxX: number; minY: number; maxY: number; area: number }
    >();
    const localMinZByGrid = new Map<string, { z: number; count: number }>();

    // Optional exact topology & dihedral curvature pass (capped for huge meshes to keep <300ms latency)
    const doExactTopology = triangleCount <= TOPOLOGY_MAX_TRIS;
    const vertIndexMap = doExactTopology ? new Map<string, number>() : null;
    const edgeToTriCount = doExactTopology ? new Map<string, number>() : null;
    const edgeToNormal = doExactTopology ? new Map<string, [number, number, number]>() : null;
    const uf = doExactTopology ? new UnionFind(triangleCount) : null;
    const edgeToFirstTri = doExactTopology ? new Map<string, number>() : null;
    let flatEdges = 0;
    let moderateCurvEdges = 0;
    let highCurvEdges = 0;
    const sampleEdgeLengths: number[] = [];

    const internVertex = (x: number, y: number, z: number): number => {
      const k = `${Math.round(x * 100)},${Math.round(y * 100)},${Math.round(z * 100)}`;
      let idx = vertIndexMap!.get(k);
      if (idx === undefined) {
        idx = vertIndexMap!.size;
        vertIndexMap!.set(k, idx);
      }
      return idx;
    };

    for (let t = 0; t < triangleCount; t++) {
      const i = t * 9;
      const x1 = verts[i];
      const y1 = verts[i + 1];
      const z1 = verts[i + 2];
      const x2 = verts[i + 3];
      const y2 = verts[i + 4];
      const z2 = verts[i + 5];
      const x3 = verts[i + 6];
      const y3 = verts[i + 7];
      const z3 = verts[i + 8];

      // Tetrahedron signed volume & center of mass contribution
      const tetVol = (x1 * (y2 * z3 - y3 * z2) - y1 * (x2 * z3 - x3 * z2) + z1 * (x2 * y3 - x3 * y2)) / 6;
      signedVolMm3 += tetVol;
      comNumX += tetVol * (x1 + x2 + x3) * 0.25;
      comNumY += tetVol * (y1 + y2 + y3) * 0.25;
      comNumZ += tetVol * (z1 + z2 + z3) * 0.25;

      const ux = x2 - x1;
      const uy = y2 - y1;
      const uz = z2 - z1;
      const wx = x3 - x1;
      const wy = y3 - y1;
      const wz = z3 - z1;
      const cx = uy * wz - uz * wy;
      const cy = uz * wx - ux * wz;
      const cz = ux * wy - uy * wx;
      const crossLen = Math.hypot(cx, cy, cz);
      if (crossLen < 1e-8) continue;

      const area = 0.5 * crossLen;
      totalAreaMm2 += area;
      const nx = cx / crossLen;
      const ny = cy / crossLen;
      const nz = cz / crossLen;

      if (t % Math.max(1, Math.floor(triangleCount / 4000)) === 0) {
        sampleEdgeLengths.push(Math.hypot(ux, uy, uz));
      }

      const triMinZ = Math.min(z1, z2, z3);
      const triMaxZ = Math.max(z1, z2, z3);
      const triMidX = (x1 + x2 + x3) / 3;
      const triMidY = (y1 + y2 + y3) / 3;
      const triMidZ = (z1 + z2 + z3) / 3;

      const binIdx = Math.min(numBins - 1, Math.max(0, Math.floor(triMidZ / binHeight)));
      const zb = zBins[binIdx];
      zb.triangleCount++;
      const tMinX = Math.min(x1, x2, x3);
      const tMaxX = Math.max(x1, x2, x3);
      const tMinY = Math.min(y1, y2, y3);
      const tMaxY = Math.max(y1, y2, y3);
      if (tMinX < zb.minX) zb.minX = tMinX;
      if (tMaxX > zb.maxX) zb.maxX = tMaxX;
      if (tMinY < zb.minY) zb.minY = tMinY;
      if (tMaxY > zb.maxY) zb.maxY = tMaxY;

      if (triMaxZ <= 0.45) {
        if (tMinX < baseMinX) baseMinX = tMinX;
        if (tMaxX > baseMaxX) baseMaxX = tMaxX;
        if (tMinY < baseMinY) baseMinY = tMinY;
        if (tMaxY > baseMaxY) baseMaxY = tMaxY;
      }

      // Surface normal distribution & stair-stepping shallow upward slope detection
      if (nz > 0.96) {
        upArea += area;
      } else if (nz < -0.96) {
        downArea += area;
      } else if (Math.abs(nz) <= 0.25) {
        horizWallArea += area;
      } else if (nz > 0.55 && nz <= 0.96) {
        // Upward faces sloped 16°..56° from horizontal => primary stair-stepping sensitivity
        shallowUpSlopeArea += area;
      }

      // Downward-facing overhang analysis above bed (Z > 0.6mm)
      if (triMinZ > 0.6 && nz < -0.05) {
        const overhangAngleDeg = Math.asin(Math.min(1, Math.abs(nz))) / DEG_TO_RAD;
        totalDownwardNonBedArea += area;
        if (overhangAngleDeg < 30) ohDeg0_30 += area;
        else if (overhangAngleDeg < 45) ohDeg30_45 += area;
        else if (overhangAngleDeg < 60) ohDeg45_60 += area;
        else if (overhangAngleDeg < 75) ohDeg60_75 += area;
        else ohDeg75_90 += area;

        if (nz < -COS_45) {
          overhangDownSlopeArea += area;
          zb.overhangAreaMm2 += area;
          const cellKey = `${Math.floor(triMidX / 8)},${Math.floor(triMidY / 8)},${Math.floor(triMidZ / 8)}`;
          unsupportedCells.add(cellKey);
        }

        // Near-horizontal roof faces above bed -> bridge or floating island candidate
        if (nz < -0.92 && triMinZ > 0.8) {
          const bKey = `${Math.floor(triMidZ / 1.5)}:${Math.floor(triMidX / 15)}:${Math.floor(triMidY / 15)}`;
          const prev = bridgeCells.get(bKey);
          if (!prev) {
            bridgeCells.set(bKey, { minX: tMinX, maxX: tMaxX, minY: tMinY, maxY: tMaxY, area });
          } else {
            if (tMinX < prev.minX) prev.minX = tMinX;
            if (tMaxX > prev.maxX) prev.maxX = tMaxX;
            if (tMinY < prev.minY) prev.minY = tMinY;
            if (tMaxY > prev.maxY) prev.maxY = tMaxY;
            prev.area += area;
          }

          // Track local downward-facing tips above Z=2mm as floating island candidates (e.g., hanging sleeves/arms)
          if (triMinZ > 2.0) {
            const gKey = `${Math.floor(triMidX / 6)},${Math.floor(triMidY / 6)}`;
            const prevMin = localMinZByGrid.get(gKey);
            if (!prevMin || triMinZ < prevMin.z - 2.0) {
              localMinZByGrid.set(gKey, { z: triMinZ, count: 1 });
            } else if (Math.abs(triMinZ - prevMin.z) <= 2.0) {
              prevMin.count++;
            }
          }
        }
      }

      // Orientation candidates pass
      for (let o = 0; o < orientations.length; o++) {
        const ori = orientations[o];
        const [dx, dy, dz] = ori.upDir;
        const dotUp = nx * dx + ny * dy + nz * dz;
        const h1 = x1 * dx + y1 * dy + z1 * dz - ori.minCoord;
        const h2 = x2 * dx + y2 * dy + z2 * dz - ori.minCoord;
        const h3 = x3 * dx + y3 * dy + z3 * dz - ori.minCoord;
        const tMinH = Math.min(h1, h2, h3);
        const tMaxH = Math.max(h1, h2, h3);

        if (tMaxH <= 0.45 && dotUp < -0.85) {
          ori.contactArea += area;
        } else if (tMinH > 0.6 && dotUp < -COS_45) {
          ori.overhangArea += area;
          if (dotUp < -COS_60) ori.severeOverhangArea += area;
        }
      }

      // Exact topology & dihedral curvature pass (when mesh <= TOPOLOGY_MAX_TRIS)
      if (doExactTopology && vertIndexMap && edgeToTriCount && edgeToNormal && uf && edgeToFirstTri) {
        const v1 = internVertex(x1, y1, z1);
        const v2 = internVertex(x2, y2, z2);
        const v3 = internVertex(x3, y3, z3);
        const pairs: Array<[number, number]> = [
          [v1, v2],
          [v2, v3],
          [v3, v1],
        ];
        for (const [a, b] of pairs) {
          const eKey = a < b ? `${a}_${b}` : `${b}_${a}`;
          edgeToTriCount.set(eKey, (edgeToTriCount.get(eKey) ?? 0) + 1);
          const firstTri = edgeToFirstTri.get(eKey);
          if (firstTri === undefined) {
            edgeToFirstTri.set(eKey, t);
            edgeToNormal.set(eKey, [nx, ny, nz]);
          } else {
            uf.union(firstTri, t);
            const prevN = edgeToNormal.get(eKey);
            if (prevN) {
              const dot = Math.max(-1, Math.min(1, prevN[0] * nx + prevN[1] * ny + prevN[2] * nz));
              const dihedralDeg = Math.acos(dot) / DEG_TO_RAD;
              if (dihedralDeg < 5) flatEdges++;
              else if (dihedralDeg < 25) moderateCurvEdges++;
              else highCurvEdges++;
            }
          }
        }
      }
    }

    const safeArea = Math.max(1e-4, totalAreaMm2);
    const absVolMm3 = Math.abs(signedVolMm3);
    const comX = absVolMm3 > 1e-4 ? comNumX / signedVolMm3 : sizeX / 2;
    const comY = absVolMm3 > 1e-4 ? comNumY / signedVolMm3 : sizeY / 2;
    const comZ = absVolMm3 > 1e-4 ? comNumZ / signedVolMm3 : sizeZ / 2;

    // Topology results
    let connectedComponents = 1;
    let watertight: boolean | null = null;
    let manifoldStatus: GeometryFeatureVector['fundamentals']['manifoldStatus'] = 'unknown';
    if (doExactTopology && uf && edgeToTriCount) {
      const roots = new Set<number>();
      for (let t = 0; t < triangleCount; t++) roots.add(uf.find(t));
      connectedComponents = roots.size;
      let isManifold = edgeToTriCount.size > 0;
      for (const cnt of edgeToTriCount.values()) {
        if (cnt !== 2) {
          isManifold = false;
          break;
        }
      }
      watertight = isManifold;
      manifoldStatus = isManifold ? 'manifold_watertight' : 'non_manifold_or_open';
    }

    // Curvature distribution (exact dihedral when <= TOPOLOGY_MAX_TRIS; normal-variation proxy otherwise)
    const totalDihedral = flatEdges + moderateCurvEdges + highCurvEdges;
    let flatRatio: number;
    let moderateCurvatureRatio: number;
    let highCurvatureRatio: number;
    if (totalDihedral > 0) {
      flatRatio = round3(flatEdges / totalDihedral);
      moderateCurvatureRatio = round3(moderateCurvEdges / totalDihedral);
      highCurvatureRatio = round3(highCurvEdges / totalDihedral);
    } else {
      flatRatio = round3((upArea + downArea) / safeArea);
      moderateCurvatureRatio = round3(horizWallArea / safeArea);
      highCurvatureRatio = round3(Math.max(0, 1 - flatRatio - moderateCurvatureRatio));
    }

    // Cross-section profile & thin-wall / local thickness estimation
    const binThicknessEstimates: number[] = [];
    let thinWallRegionsCount = 0;
    const crossSectionProfileByZ: CrossSectionZBin[] = zBins.map((zb) => {
      const spanX = Number.isFinite(zb.minX) ? Math.max(0, zb.maxX - zb.minX) : 0;
      const spanY = Number.isFinite(zb.minY) ? Math.max(0, zb.maxY - zb.minY) : 0;
      const minSpan = Math.min(spanX, spanY);
      if (minSpan > 0) {
        binThicknessEstimates.push(minSpan);
        if (minSpan < 2.0) thinWallRegionsCount++;
      }
      return {
        zMinMm: zb.zMinMm,
        zMaxMm: zb.zMaxMm,
        spanXMm: round2(spanX),
        spanYMm: round2(spanY),
        estimatedAreaMm2: round2(spanX * spanY * 0.65),
        overhangAreaMm2: round2(zb.overhangAreaMm2),
        triangleCount: zb.triangleCount,
      };
    });

    binThicknessEstimates.sort((a, b) => a - b);
    // Phase 11.2 Priority 2 #3: Keep estimatedLocalThicknessMm strictly from Z-bin spans!
    // Expose `2V/A` ONLY as an explicitly labeled `equivalentThicknessProxyMm` heuristic proxy
    // (NOT an accurate local wall thickness measurement, with explicit caveat on non-watertight meshes).
    const estLocalThickness =
      binThicknessEstimates.length > 0
        ? {
            min: round2(binThicknessEstimates[0]),
            p10: round2(binThicknessEstimates[Math.floor(binThicknessEstimates.length * 0.1)]),
            median: round2(binThicknessEstimates[Math.floor(binThicknessEstimates.length * 0.5)]),
          }
        : { min: null, p10: null, median: null };

    const bbVolMm3 = Math.max(1e-4, sizeX * sizeY * sizeZ);
    const proxyVal =
      absVolMm3 >= bbVolMm3 * 0.01 && absVolMm3 > 1e-3 && safeArea > 1e-4
        ? round2((2 * absVolMm3) / safeArea)
        : null;
    const equivalentThicknessProxyMm: GeometryFeatureVector['shape']['equivalentThicknessProxyMm'] = {
      valueMm: proxyVal,
      formula: '2V/A',
      watertight,
      reliability:
        proxyVal === null ? 'unavailable' : watertight === true ? 'proxy_watertight' : 'low_non_watertight',
      disclaimer:
        watertight === true
          ? 'Global 2V/A surface-to-volume proxy only; NOT a direct local wall thickness measurement.'
          : 'Mesh is non-watertight or topology-unverified; 2V/A is a low-reliability heuristic proxy only and MUST NOT be treated as measured local wall thickness.',
    };

    sampleEdgeLengths.sort((a, b) => a - b);
    const smallFeatureScaleMm =
      sampleEdgeLengths.length > 0
        ? round3(sampleEdgeLengths[Math.floor(sampleEdgeLengths.length * 0.1)])
        : null;

    // Bridge candidate spans
    const bridgeSpans: number[] = [];
    for (const bc of bridgeCells.values()) {
      if (bc.area < 4.0) continue;
      const span = Math.max(bc.maxX - bc.minX, bc.maxY - bc.minY);
      if (span >= 3.0) bridgeSpans.push(span);
    }

    // Stability & base footprint
    const curOri = orientations[0];
    const baseFootprintMm2 =
      Number.isFinite(baseMinX) && Number.isFinite(baseMinY)
        ? Math.max(0, (baseMaxX - baseMinX) * (baseMaxY - baseMinY))
        : 0;
    const baseCenterX = Number.isFinite(baseMinX) ? (baseMinX + baseMaxX) / 2 : sizeX / 2;
    const baseCenterY = Number.isFinite(baseMinY) ? (baseMinY + baseMaxY) / 2 : sizeY / 2;
    const comOffsetFromBaseCenterMm = round2(Math.hypot(comX - baseCenterX, comY - baseCenterY));
    const minBaseSpan = Math.max(0.5, Math.min(sizeX, sizeY));
    const heightToBaseRatio = round2(sizeZ / minBaseSpan);
    const comHeightRatio = round3(comZ / sizeZ);
    const baseFootprintRatio = round3(curOri.contactArea / Math.max(1, sizeX * sizeY));
    const tippingRisk: 'low' | 'medium' | 'high' =
      heightToBaseRatio >= 3.0 || (heightToBaseRatio >= 2.0 && baseFootprintRatio < 0.25)
        ? 'high'
        : heightToBaseRatio >= 1.8 || baseFootprintRatio < 0.35
          ? 'medium'
          : 'low';

    const shallowSlopeAreaRatio = round3(shallowUpSlopeArea / safeArea);
    const stairSteppingSensitivity: 'low' | 'medium' | 'high' =
      shallowSlopeAreaRatio >= 0.22 ? 'high' : shallowSlopeAreaRatio >= 0.08 ? 'medium' : 'low';

    const modelScaleMmMax = round2(Math.max(sizeX, sizeY, sizeZ));
    const modelScaleClass: GeometryFeatureVector['fundamentals']['modelScaleClass'] =
      modelScaleMmMax < 60
        ? 'miniature_under_60mm'
        : modelScaleMmMax <= 150
          ? 'medium_60_150mm'
          : 'large_over_150mm';

    const ohDenom = Math.max(1e-4, totalDownwardNonBedArea);
    const curOhArea = Math.max(0.01, curOri.overhangArea);

    const orientationCandidates: OrientationCandidateMetrics[] = orientations.map((ori) => {
      const bv = ori.buildVol;
      const fits = bv.x <= buildVol.x && bv.y <= buildVol.y && bv.z <= buildVol.z;
      const deltaPct =
        ori.axis === '+Z' ? 0 : round2(((ori.overhangArea - curOri.overhangArea) / curOhArea) * 100);
      const comAlongUp = ori.upDir[0] * comX + ori.upDir[1] * comY + ori.upDir[2] * comZ - ori.minCoord;
      const stab = round2(bv.z / Math.max(0.5, Math.min(bv.x, bv.y)));
      return {
        axis: ori.axis,
        label: ori.label,
        transformedBuildVolumeMm: { x: round2(bv.x), y: round2(bv.y), z: round2(bv.z) },
        bedContactAreaMm2: round2(ori.contactArea),
        overhangAreaMm2: round2(ori.overhangArea),
        severeOverhangAreaMm2: round2(ori.severeOverhangArea),
        overhangDeltaVsCurrentPct: deltaPct,
        centerOfMassZMm: round2(Math.max(0, comAlongUp)),
        stabilityRatio: stab,
        fitsBuildVolume: fits,
        aestheticZonesProtected: null,
      };
    });

    return {
      schemaVersion: '2.0.0',
      filename,
      geometryHash,
      appliedTransform: { rotationDeg: rotDeg, scalePct },
      fundamentals: {
        boundingBoxMm: { x: round2(sizeX), y: round2(sizeY), z: round2(sizeZ) },
        volumeCm3: round2(absVolMm3 / 1000),
        surfaceAreaCm2: round2(totalAreaMm2 / 100),
        triangleCount,
        connectedComponents,
        watertight,
        manifoldStatus,
        topologySkippedReason: doExactTopology
          ? null
          : `triangle_count_${triangleCount}_exceeds_exact_topology_cap_${TOPOLOGY_MAX_TRIS}`,
        meshValid: validCoords && triangleCount >= 4 && totalAreaMm2 > 0,
        modelScaleMmMax,
        modelScaleClass,
      },
      shape: {
        aspectRatioXY: round2(Math.max(sizeX, sizeY) / Math.max(0.1, Math.min(sizeX, sizeY))),
        slendernessRatio: heightToBaseRatio,
        centerOfMassMm: { x: round2(comX), y: round2(comY), z: round2(comZ) },
        bedContactAreaMm2: round2(curOri.contactArea),
        baseFootprintMm2: round2(baseFootprintMm2),
        baseFootprintRatio,
        crossSectionProfileByZ,
        surfaceNormalDistribution: {
          upRatio: round3(upArea / safeArea),
          downRatio: round3(downArea / safeArea),
          horizontalWallRatio: round3(horizWallArea / safeArea),
          shallowUpSlopeRatio: shallowSlopeAreaRatio,
          overhangDownSlopeRatio: round3(overhangDownSlopeArea / safeArea),
        },
        curvatureDistribution: {
          flatRatio,
          moderateCurvatureRatio,
          highCurvatureRatio,
        },
        estimatedLocalThicknessMm: estLocalThickness,
        equivalentThicknessProxyMm,
        smallFeatureScaleMm,
      },
      printability: {
        overhangAngleHistogramPct:
          totalDownwardNonBedArea > 0
            ? {
                deg0_30: round2((ohDeg0_30 / ohDenom) * 100),
                deg30_45: round2((ohDeg30_45 / ohDenom) * 100),
                deg45_60: round2((ohDeg45_60 / ohDenom) * 100),
                deg60_75: round2((ohDeg60_75 / ohDenom) * 100),
                deg75_90: round2((ohDeg75_90 / ohDenom) * 100),
              }
            : { deg0_30: 0, deg30_45: 0, deg45_60: 0, deg60_75: 0, deg75_90: 0 },
        overhangAreaTotalMm2: round2(curOri.overhangArea),
        severeOverhangAreaMm2: round2(curOri.severeOverhangArea),
        overhangAreaByZ: crossSectionProfileByZ.map((b) => ({
          zMinMm: b.zMinMm,
          zMaxMm: b.zMaxMm,
          areaMm2: b.overhangAreaMm2,
        })),
        unsupportedRegionsCount: unsupportedCells.size,
        bridgeCandidates: {
          count: bridgeSpans.length,
          maxEstimatedSpanMm: bridgeSpans.length > 0 ? round2(Math.max(...bridgeSpans)) : 0,
          meanEstimatedSpanMm:
            bridgeSpans.length > 0 ? round2(bridgeSpans.reduce((a, b) => a + b, 0) / bridgeSpans.length) : 0,
        },
        shallowSlopeAreaRatio,
        stairSteppingSensitivity,
        thinWallRegionsCount,
        floatingIslandsCount: localMinZByGrid.size,
        stabilityIndicators: {
          heightToBaseRatio,
          comHeightRatio,
          comOffsetFromBaseCenterMm,
          tippingRisk,
        },
      },
      orientation: {
        currentAxis: '+Z',
        candidates: orientationCandidates,
      },
      provenance: {
        'fundamentals.boundingBoxMm': 'directly_measured_stl',
        'fundamentals.volumeCm3': 'directly_measured_stl',
        'fundamentals.surfaceAreaCm2': 'directly_measured_stl',
        'fundamentals.triangleCount': 'directly_measured_stl',
        'fundamentals.watertight': doExactTopology ? 'directly_measured_stl' : 'unknown',
        'fundamentals.manifoldStatus': doExactTopology ? 'directly_measured_stl' : 'unknown',
        'fundamentals.connectedComponents': doExactTopology ? 'directly_measured_stl' : 'unknown',
        'shape.centerOfMassMm': 'directly_measured_stl',
        'shape.bedContactAreaMm2': 'directly_measured_stl',
        'shape.surfaceNormalDistribution': 'directly_measured_stl',
        'shape.curvatureDistribution': doExactTopology ? 'directly_measured_stl' : 'estimated_geometry',
        'shape.estimatedLocalThicknessMm': 'estimated_geometry',
        'shape.equivalentThicknessProxyMm': 'heuristic_proxy',
        'shape.smallFeatureScaleMm': 'estimated_geometry',
        'printability.overhangAngleHistogramPct': 'directly_measured_stl',
        'printability.overhangAreaTotalMm2': 'directly_measured_stl',
        'printability.shallowSlopeAreaRatio': 'directly_measured_stl',
        'printability.stairSteppingSensitivity': 'estimated_geometry',
        'printability.thinWallRegionsCount': 'estimated_geometry',
        'printability.unsupportedRegionsCount': 'estimated_geometry',
        'printability.bridgeCandidates': 'estimated_geometry',
        'printability.floatingIslandsCount': 'estimated_geometry',
        'orientation.aestheticZonesProtected': 'unknown',
      },
      analysisDurationMs: Date.now() - t0,
    };
  }
}
