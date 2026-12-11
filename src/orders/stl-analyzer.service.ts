import { BadRequestException, Injectable } from '@nestjs/common';
import { getPrintPreset, type PrintPresetCode } from './print-presets';

export type PrintRiskLevel = 'auto_ready' | 'auto_support' | 'needs_review';

export interface StlDfmAnalysisResult {
  filename: string;
  triangleCount: number;
  sizeMm: { x: number; y: number; z: number };
  volumeCm3: number;
  surfaceAreaCm2: number;
  overhangPercent: number;
  severeOverhangPercent: number;
  bedContactAreaMm2: number;
  bedContactRatio: number;
  stabilityRatio: number;
  riskLevel: PrintRiskLevel;
  needsSupport: boolean;
  supportType: 'none' | 'tree';
  supportExtraGrams: number;
  needsBrim: boolean;
  brimWidthMm: number;
  recommendedOrientation: {
    axis: '+Z' | '-Z' | '+X' | '-X' | '+Y' | '-Y';
    label: string;
    shouldRotate: boolean;
    estimatedOverhangPercent: number;
  };
  presetCode: PrintPresetCode;
  estimatedPartGrams: number;
  estimatedTotalGrams: number;
  estimatedSec: number;
  warnings: string[];
  autoActions: string[];
}

const MAX_TRIANGLES = 500_000;
const COS_45 = Math.SQRT1_2; // 0.7071
const COS_60 = 0.866;

export interface ParsedTriangles {
  triangleCount: number;
  /** Flat array [x1,y1,z1, x2,y2,z2, x3,y3,z3, ...] */
  verts: Float32Array;
}

function isBinaryStl(buf: Buffer): boolean {
  if (buf.byteLength < 84) return false;
  const triCount = buf.readUInt32LE(80);
  return 84 + triCount * 50 === buf.byteLength;
}

export function parseStlBuffer(buf: Buffer): ParsedTriangles {
  if (isBinaryStl(buf)) {
    const triCount = buf.readUInt32LE(80);
    if (triCount === 0) throw new BadRequestException('STL file contains 0 triangles');
    if (triCount > MAX_TRIANGLES) {
      throw new BadRequestException(
        `STL has ${triCount.toLocaleString()} triangles (max ${MAX_TRIANGLES.toLocaleString()})`,
      );
    }
    const verts = new Float32Array(triCount * 9);
    let offset = 84;
    let out = 0;
    for (let i = 0; i < triCount; i++) {
      offset += 12; // skip stored normal (we recompute exact geometric normal)
      for (let v = 0; v < 9; v++) {
        verts[out++] = buf.readFloatLE(offset);
        offset += 4;
      }
      offset += 2;
    }
    return { triangleCount: triCount, verts };
  }

  const text = buf.toString('utf8');
  const matches = text.matchAll(
    /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/gi,
  );
  const coords: number[] = [];
  for (const m of matches) {
    coords.push(Number(m[1]), Number(m[2]), Number(m[3]));
    if (coords.length / 9 > MAX_TRIANGLES) {
      throw new BadRequestException(`ASCII STL exceeds ${MAX_TRIANGLES.toLocaleString()} triangles`);
    }
  }
  const triCount = Math.floor(coords.length / 9);
  if (triCount === 0) {
    throw new BadRequestException('Invalid STL file: no mesh vertices found');
  }
  return { triangleCount: triCount, verts: new Float32Array(coords.slice(0, triCount * 9)) };
}

/**
 * Automated Design-for-Manufacturing (DFM) STL Geometry Analyzer (< 100ms, zero external binaries).
 * Detects unsupported >45° overhangs, narrow/unstable footprints, optimal cardinal bed orientation,
 * and classifies every customer STL into `auto_ready`, `auto_support`, or `needs_review`.
 */
@Injectable()
export class StlAnalyzerService {
  analyze(
    filename: string,
    stlBuffer: Buffer,
    opts?: {
      densityGcm3?: number;
      presetCode?: string;
      maxBuildVolumeMm?: { x: number; y: number; z: number };
    },
  ): StlDfmAnalysisResult {
    const { triangleCount, verts } = parseStlBuffer(stlBuffer);
    const preset = getPrintPreset(opts?.presetCode);
    const density = opts?.densityGcm3 ?? 1.24;
    const maxVol = opts?.maxBuildVolumeMm ?? { x: 250, y: 250, z: 250 };

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < verts.length; i += 3) {
      const vx = verts[i];
      const vy = verts[i + 1];
      const vz = verts[i + 2];
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
      if (vz < minZ) minZ = vz;
      if (vz > maxZ) maxZ = vz;
    }

    const sizeX = Math.max(0.1, maxX - minX);
    const sizeY = Math.max(0.1, maxY - minY);
    const sizeZ = Math.max(0.1, maxZ - minZ);

    // Evaluate all 6 cardinal bed orientations in 1 single pass over triangles
    const orientations: Array<{
      axis: '+Z' | '-Z' | '+X' | '-X' | '+Y' | '-Y';
      label: string;
      upDir: [number, number, number];
      minCoord: number;
      overhangArea: number;
      severeOverhangArea: number;
      contactArea: number;
    }> = [
      {
        axis: '+Z',
        label: 'Current orientation (as uploaded)',
        upDir: [0, 0, 1],
        minCoord: minZ,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-Z',
        label: 'Flip upside-down (180°)',
        upDir: [0, 0, -1],
        minCoord: -maxZ,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '+X',
        label: 'Lay on -X face (rotate Y +90°)',
        upDir: [1, 0, 0],
        minCoord: minX,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-X',
        label: 'Lay on +X face (rotate Y -90°)',
        upDir: [-1, 0, 0],
        minCoord: -maxX,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '+Y',
        label: 'Lay on -Y face (rotate X -90°)',
        upDir: [0, 1, 0],
        minCoord: minY,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
      {
        axis: '-Y',
        label: 'Lay on +Y face (rotate X +90°)',
        upDir: [0, -1, 0],
        minCoord: -maxY,
        overhangArea: 0,
        severeOverhangArea: 0,
        contactArea: 0,
      },
    ];

    let signedVolMm3 = 0;
    let totalAreaMm2 = 0;

    for (let i = 0; i < verts.length; i += 9) {
      const x1 = verts[i];
      const y1 = verts[i + 1];
      const z1 = verts[i + 2];
      const x2 = verts[i + 3];
      const y2 = verts[i + 4];
      const z2 = verts[i + 5];
      const x3 = verts[i + 6];
      const y3 = verts[i + 7];
      const z3 = verts[i + 8];

      signedVolMm3 += (x1 * (y2 * z3 - y3 * z2) - y1 * (x2 * z3 - x3 * z2) + z1 * (x2 * y3 - x3 * y2)) / 6;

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

      for (let o = 0; o < orientations.length; o++) {
        const ori = orientations[o];
        const [dx, dy, dz] = ori.upDir;
        const dotUp = nx * dx + ny * dy + nz * dz;
        const h1 = x1 * dx + y1 * dy + z1 * dz - ori.minCoord;
        const h2 = x2 * dx + y2 * dy + z2 * dz - ori.minCoord;
        const h3 = x3 * dx + y3 * dy + z3 * dz - ori.minCoord;
        const triMinH = Math.min(h1, h2, h3);
        const triMaxH = Math.max(h1, h2, h3);

        if (triMaxH <= 0.45 && dotUp < -0.85) {
          ori.contactArea += area;
        } else if (triMinH > 0.6 && dotUp < -COS_45) {
          ori.overhangArea += area;
          if (dotUp < -COS_60) {
            ori.severeOverhangArea += area;
          }
        }
      }
    }

    const cur = orientations[0];
    const safeArea = Math.max(1, totalAreaMm2);
    const overhangPercent = Math.round((cur.overhangArea / safeArea) * 1000) / 10;
    const severeOverhangPercent = Math.round((cur.severeOverhangArea / safeArea) * 1000) / 10;
    const bedContactAreaMm2 = Math.round(cur.contactArea * 10) / 10;
    const bedContactRatio = Math.round((cur.contactArea / Math.max(1, sizeX * sizeY)) * 1000) / 1000;
    const stabilityRatio = Math.round((sizeZ / Math.max(1, Math.min(sizeX, sizeY))) * 100) / 100;

    // Pick best cardinal orientation (minimizes overhang, rewards flat bed contact)
    let bestOri = cur;
    let bestScore = cur.overhangArea * 2.5 - cur.contactArea;
    for (let o = 1; o < orientations.length; o++) {
      const cand = orientations[o];
      const score = cand.overhangArea * 2.5 - cand.contactArea;
      if (score < bestScore) {
        bestScore = score;
        bestOri = cand;
      }
    }
    const bestOverhangPct = Math.round((bestOri.overhangArea / safeArea) * 1000) / 10;
    const shouldRotate =
      bestOri.axis !== '+Z' &&
      (bestOverhangPct + 4 < overhangPercent ||
        (cur.contactArea < 50 && bestOri.contactArea > cur.contactArea * 2));

    const volumeCm3 = Math.round((Math.abs(signedVolMm3) / 1000) * 100) / 100;
    const surfaceAreaCm2 = Math.round((totalAreaMm2 / 100) * 100) / 100;

    // Risk Gate classification + automatic support / brim decisions
    const warnings: string[] = [];
    const autoActions: string[] = [];
    let needsSupport = false;
    let supportType: 'none' | 'tree' = 'none';
    let needsBrim = false;
    let brimWidthMm = 0;
    let riskLevel: PrintRiskLevel = 'auto_ready';

    if (sizeX > maxVol.x || sizeY > maxVol.y || sizeZ > maxVol.z) {
      riskLevel = 'needs_review';
      warnings.push(
        `Model (${sizeX.toFixed(1)}×${sizeY.toFixed(1)}×${sizeZ.toFixed(1)}mm) exceeds build volume (${maxVol.x}×${maxVol.y}×${maxVol.z}mm).`,
      );
    }

    if (volumeCm3 < 0.05) {
      riskLevel = 'needs_review';
      warnings.push('Mesh volume is near zero or non-manifold — check STL before slicing.');
    }

    if (overhangPercent >= 3) {
      needsSupport = true;
      supportType = 'tree';
      autoActions.push(`Enable Auto Tree Support (${overhangPercent}% surface overhangs > 45°)`);
      if (overhangPercent > 30 || severeOverhangPercent > 20) {
        riskLevel = 'needs_review';
        warnings.push(
          `Heavy overhangs (${overhangPercent}% total, ${severeOverhangPercent}% > 60°) — operator review recommended before auto-printing.`,
        );
      } else if (riskLevel === 'auto_ready') {
        riskLevel = 'auto_support';
      }
    }

    if (stabilityRatio > 2.2 || (bedContactRatio < 0.1 && sizeZ > 25)) {
      needsBrim = true;
      brimWidthMm = stabilityRatio > 3.5 ? 8 : 6;
      autoActions.push(
        `Enable ${brimWidthMm}mm Outer Brim (height/base ratio ${stabilityRatio}×, bed contact ${Math.round(bedContactRatio * 100)}%)`,
      );
      if (sizeZ > 100 && stabilityRatio > 5.0 && (bedContactAreaMm2 < 400 || bedContactRatio < 0.12)) {
        riskLevel = 'needs_review';
        warnings.push(
          `Tall & narrow model (H=${sizeZ.toFixed(0)}mm, ratio ${stabilityRatio}×, base ${bedContactAreaMm2}mm²) has high tip-over risk — lay flat or review manually.`,
        );
      } else if (riskLevel === 'auto_ready') {
        riskLevel = 'auto_support';
      }
    }

    if (shouldRotate) {
      autoActions.push(
        `Recommended Auto-Orient: ${bestOri.label} (reduces overhang ${overhangPercent}% → ${bestOverhangPct}%)`,
      );
    }

    // Weight & print time estimation scaled by Print Preset + Support overhead
    const basePartGrams = Math.max(
      1,
      Math.round(volumeCm3 * 0.36 * density * preset.weightMultiplier * 10) / 10,
    );
    const supportRatio = needsSupport ? Math.min(0.35, 0.08 + (overhangPercent / 100) * 0.65) : 0;
    const supportExtraGrams = needsSupport
      ? Math.max(0.5, Math.round(basePartGrams * supportRatio * 10) / 10)
      : 0;
    const brimGrams = needsBrim ? 0.6 : 0;
    const estimatedTotalGrams = Math.round((basePartGrams + supportExtraGrams + brimGrams) * 10) / 10;
    const estimatedSec = Math.round(estimatedTotalGrams * 300 * preset.timeMultiplier);

    return {
      filename,
      triangleCount,
      sizeMm: {
        x: Math.round(sizeX * 10) / 10,
        y: Math.round(sizeY * 10) / 10,
        z: Math.round(sizeZ * 10) / 10,
      },
      volumeCm3,
      surfaceAreaCm2,
      overhangPercent,
      severeOverhangPercent,
      bedContactAreaMm2,
      bedContactRatio,
      stabilityRatio,
      riskLevel,
      needsSupport,
      supportType,
      supportExtraGrams,
      needsBrim,
      brimWidthMm,
      recommendedOrientation: {
        axis: bestOri.axis,
        label: bestOri.label,
        shouldRotate,
        estimatedOverhangPercent: bestOverhangPct,
      },
      presetCode: preset.code,
      estimatedPartGrams: basePartGrams,
      estimatedTotalGrams,
      estimatedSec,
      warnings,
      autoActions,
    };
  }
}
