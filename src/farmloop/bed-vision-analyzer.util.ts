import * as jpeg from 'jpeg-js';
import type {
  BedVisionCalibration,
  BedVisionScanResult,
  DirtyCluster,
  NormalizedPoint,
  PrinterEjectionKinematics,
  SweepPass,
} from './farmloop.types';
import { clampXOutOfKeepOut } from './printer-ejection-kinematics';

export interface DecodedRgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const GRID_N = 16;

export function getDefaultBedVisionCalibration(): BedVisionCalibration {
  return {
    // Default mildly trapezoidal camera quad covering standard top-front/corner printer cams
    bedQuad: [
      { x: 0.14, y: 0.14 }, // back-left (0, by)
      { x: 0.86, y: 0.14 }, // back-right (bx, by)
      { x: 0.94, y: 0.88 }, // front-right (bx, 0)
      { x: 0.06, y: 0.88 }, // front-left (0, 0)
    ],
    minDebrisAreaMm2: 80,
    sensitivity: 0.55,
    baselineCapturedAt: null,
  };
}

export function decodeJpegToRgba(jpegBuffer: Buffer): DecodedRgbaImage {
  const decoded = jpeg.decode(jpegBuffer, {
    useTArray: true,
    formatAsRGBA: true,
    tolerantDecoding: true,
    maxResolutionInMP: 16,
    maxMemoryUsageInMB: 128,
  });
  return {
    width: decoded.width,
    height: decoded.height,
    data: decoded.data,
  };
}

/**
 * Solves 3x3 planar homography matrix H mapping 4 source points -> 4 destination points
 * using 8x8 Gaussian elimination with partial pivoting.
 * Matrix stored row-major as length-9 array [h0..h7, 1].
 */
export function solveHomography(
  src: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
  dst: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
): number[] {
  const a: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;

    a.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);

    a.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(a[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(a[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-10) {
      throw new Error('Degenerate bed calibration quad: 4 corners cannot be collinear');
    }
    if (pivotRow !== col) {
      [a[col], a[pivotRow]] = [a[pivotRow], a[col]];
      [b[col], b[pivotRow]] = [b[pivotRow], b[col]];
    }

    const diag = a[col][col];
    for (let j = col; j < n; j++) a[col][j] /= diag;
    b[col] /= diag;

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let j = col; j < n; j++) {
        a[row][j] -= factor * a[col][j];
      }
      b[row] -= factor * b[col];
    }
  }

  return [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1];
}

export function projectPoint(h: readonly number[], x: number, y: number): NormalizedPoint {
  const w = h[6] * x + h[7] * y + h[8];
  const safeW = Math.abs(w) < 1e-9 ? 1e-9 : w;
  return {
    x: (h[0] * x + h[1] * y + h[2]) / safeW,
    y: (h[3] * x + h[4] * y + h[5]) / safeW,
  };
}

function samplePixelRgb(
  img: DecodedRgbaImage,
  uNorm: number,
  vNorm: number,
): { r: number; g: number; b: number; luma: number } {
  const px = Math.max(0, Math.min(img.width - 1, Math.round(uNorm * (img.width - 1))));
  const py = Math.max(0, Math.min(img.height - 1, Math.round(vNorm * (img.height - 1))));
  const idx = (py * img.width + px) * 4;
  const r = img.data[idx];
  const g = img.data[idx + 1];
  const b = img.data[idx + 2];
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return { r, g, b, luma };
}

function sampleLocalGradient(img: DecodedRgbaImage, uNorm: number, vNorm: number): number {
  const du = 2 / Math.max(32, img.width);
  const dv = 2 / Math.max(32, img.height);
  const lx1 = samplePixelRgb(img, uNorm - du, vNorm).luma;
  const lx2 = samplePixelRgb(img, uNorm + du, vNorm).luma;
  const ly1 = samplePixelRgb(img, uNorm, vNorm - dv).luma;
  const ly2 = samplePixelRgb(img, uNorm, vNorm + dv).luma;
  return (Math.abs(lx2 - lx1) + Math.abs(ly2 - ly1)) * 0.5;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) * 0.5 : sorted[mid];
}

/**
 * Analyzes a live camera frame against an optional clean-bed baseline using a calibrated
 * planar homography (camera image <-> physical bed mm).
 *
 * Grid orientation:
 *   row r = 0..GRID_N-1 maps Y from 0 (front) -> buildY (back)
 *   col c = 0..GRID_N-1 maps X from 0 (left)  -> buildX (right)
 */
export function analyzeBedCleanliness(
  printerId: string,
  liveImage: DecodedRgbaImage,
  baselineImage: DecodedRgbaImage | null,
  calibration: BedVisionCalibration,
  kinematics: PrinterEjectionKinematics,
): BedVisionScanResult {
  const bx = kinematics.buildVolumeMm.x;
  const by = kinematics.buildVolumeMm.y;
  const notes: string[] = [];

  // Map bed corners in mm -> normalized image coords:
  // bedQuad order: [back-left(0,by), back-right(bx,by), front-right(bx,0), front-left(0,0)]
  const bedCornersMm: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0, y: by },
    { x: bx, y: by },
    { x: bx, y: 0 },
    { x: 0, y: 0 },
  ];
  const hBedToImg = solveHomography(bedCornersMm, calibration.bedQuad);

  const cellW = bx / GRID_N;
  const cellD = by / GRID_N;
  const cellAreaMm2 = cellW * cellD;

  // Pass 1: gather per-cell RGB/luma/edge samples + compute global exposure gain vs baseline
  interface CellFeature {
    r: number;
    g: number;
    b: number;
    luma: number;
    edge: number;
    baseR: number;
    baseG: number;
    baseB: number;
    baseLuma: number;
    baseEdge: number;
  }

  const cells: CellFeature[] = [];
  const lumaRatios: number[] = [];
  const liveLumas: number[] = [];

  for (let r = 0; r < GRID_N; r++) {
    for (let c = 0; c < GRID_N; c++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumL = 0;
      let sumE = 0;

      let baseR = 0;
      let baseG = 0;
      let baseB = 0;
      let baseL = 0;
      let baseE = 0;

      // 3x3 sub-sampling inside each mm cell
      for (let sy = 0; sy < 3; sy++) {
        for (let sx = 0; sx < 3; sx++) {
          const xMm = (c + (sx + 0.5) / 3) * cellW;
          const yMm = (r + (sy + 0.5) / 3) * cellD;
          const uv = projectPoint(hBedToImg, xMm, yMm);

          const livePx = samplePixelRgb(liveImage, uv.x, uv.y);
          sumR += livePx.r;
          sumG += livePx.g;
          sumB += livePx.b;
          sumL += livePx.luma;
          sumE += sampleLocalGradient(liveImage, uv.x, uv.y);

          if (baselineImage) {
            const basePx = samplePixelRgb(baselineImage, uv.x, uv.y);
            baseR += basePx.r;
            baseG += basePx.g;
            baseB += basePx.b;
            baseL += basePx.luma;
            baseE += sampleLocalGradient(baselineImage, uv.x, uv.y);
          }
        }
      }

      const avgL = sumL / 9;
      const avgBaseL = baseL / 9;
      liveLumas.push(avgL);
      if (baselineImage && avgBaseL > 8) {
        lumaRatios.push(avgL / avgBaseL);
      }

      cells.push({
        r: sumR / 9,
        g: sumG / 9,
        b: sumB / 9,
        luma: avgL,
        edge: sumE / 9,
        baseR: baseR / 9,
        baseG: baseG / 9,
        baseB: baseB / 9,
        baseLuma: avgBaseL,
        baseEdge: baseE / 9,
      });
    }
  }

  let exposureGain = 1.0;
  if (baselineImage && lumaRatios.length > 0) {
    exposureGain = Math.max(0.5, Math.min(2.0, median(lumaRatios)));
  }

  const sensitivity = Math.max(0.1, Math.min(1.0, calibration.sensitivity));
  // Higher sensitivity -> lower threshold
  const scoreThreshold = Math.round(52 - sensitivity * 28); // [24..49]

  const gridScores = new Array<number>(GRID_N * GRID_N).fill(0);

  if (baselineImage) {
    for (let i = 0; i < cells.length; i++) {
      const f = cells[i];
      const normBaseR = f.baseR * exposureGain;
      const normBaseG = f.baseG * exposureGain;
      const normBaseB = f.baseB * exposureGain;
      const rgbDist = (Math.abs(f.r - normBaseR) + Math.abs(f.g - normBaseG) + Math.abs(f.b - normBaseB)) / 3;
      const edgeDelta = Math.max(0, f.edge - f.baseEdge * exposureGain);
      const rawScore = rgbDist * 1.35 + edgeDelta * 0.9;
      gridScores[i] = Math.max(0, Math.min(100, Math.round(rawScore)));
    }
  } else {
    notes.push(
      'Chưa có ảnh nền bàn sạch (Clean Baseline) — đang dùng phân tích độ lệch nội tại của ảnh hiện tại; nên lưu ảnh nền để đạt độ chính xác cao nhất.',
    );
    const medR = median(cells.map((c) => c.r));
    const medG = median(cells.map((c) => c.g));
    const medB = median(cells.map((c) => c.b));
    const medEdge = median(cells.map((c) => c.edge));
    for (let i = 0; i < cells.length; i++) {
      const f = cells[i];
      const rgbDist = (Math.abs(f.r - medR) + Math.abs(f.g - medG) + Math.abs(f.b - medB)) / 3;
      const edgeOutlier = Math.max(0, f.edge - medEdge);
      const rawScore = rgbDist * 1.15 + edgeOutlier * 1.1;
      gridScores[i] = Math.max(0, Math.min(100, Math.round(rawScore)));
    }
  }

  // Pass 2: 8-connected BFS clustering on dirty cells
  const visited = new Uint8Array(GRID_N * GRID_N);
  const clusters: DirtyCluster[] = [];
  const dirs = [
    [-1, -1],
    [-1, 0],
    [-1, 1],
    [0, -1],
    [0, 1],
    [1, -1],
    [1, 0],
    [1, 1],
  ];

  let dirtyCellCount = 0;
  let clusterId = 1;

  for (let r = 0; r < GRID_N; r++) {
    for (let c = 0; c < GRID_N; c++) {
      const idx = r * GRID_N + c;
      if (visited[idx] || gridScores[idx] < scoreThreshold) continue;

      const queue: Array<[number, number]> = [[r, c]];
      visited[idx] = 1;
      let minR = r;
      let maxR = r;
      let minC = c;
      let maxC = c;
      let count = 0;
      let maxScore = 0;
      let sumScore = 0;

      while (queue.length > 0) {
        const [cr, cc] = queue.shift()!;
        const cIdx = cr * GRID_N + cc;
        const sc = gridScores[cIdx];
        count++;
        sumScore += sc;
        if (sc > maxScore) maxScore = sc;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;

        for (const [dr, dc] of dirs) {
          const nr = cr + dr;
          const nc = cc + dc;
          if (nr < 0 || nr >= GRID_N || nc < 0 || nc >= GRID_N) continue;
          const nIdx = nr * GRID_N + nc;
          if (!visited[nIdx] && gridScores[nIdx] >= scoreThreshold) {
            visited[nIdx] = 1;
            queue.push([nr, nc]);
          }
        }
      }

      const areaMm2 = Math.round(count * cellAreaMm2);
      if (areaMm2 < calibration.minDebrisAreaMm2) {
        continue;
      }

      dirtyCellCount += count;
      const minXMm = Math.round(minC * cellW * 10) / 10;
      const maxXMm = Math.round((maxC + 1) * cellW * 10) / 10;
      const minYMm = Math.round(minR * cellD * 10) / 10;
      const maxYMm = Math.round((maxR + 1) * cellD * 10) / 10;
      const widthMm = Math.round((maxXMm - minXMm) * 10) / 10;
      const depthMm = Math.round((maxYMm - minYMm) * 10) / 10;
      const centerXMm = Math.round(((minXMm + maxXMm) / 2) * 10) / 10;
      const centerYMm = Math.round(((minYMm + maxYMm) / 2) * 10) / 10;
      const avgScore = sumScore / count;
      const confidence = Math.min(0.99, Math.round((avgScore / 100) * 100) / 100);

      const imageQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
        projectPoint(hBedToImg, minXMm, maxYMm),
        projectPoint(hBedToImg, maxXMm, maxYMm),
        projectPoint(hBedToImg, maxXMm, minYMm),
        projectPoint(hBedToImg, minXMm, minYMm),
      ];

      clusters.push({
        id: clusterId++,
        minXMm,
        maxXMm,
        minYMm,
        maxYMm,
        centerXMm,
        centerYMm,
        widthMm,
        depthMm,
        areaMm2,
        maxScore,
        confidence,
        imageQuad,
      });
    }
  }

  // Build recommended targeted re-sweep passes for each dirty cluster
  const recommendedSweepPasses: SweepPass[] = clusters.slice(0, 6).map((cl) => {
    const laneStep = Math.max(18, Math.round(kinematics.toolheadPusherWidthMm * 0.75));
    const lanes: number[] = [];
    if (cl.widthMm <= kinematics.toolheadPusherWidthMm * 0.85) {
      lanes.push(clampXOutOfKeepOut(cl.centerXMm, cl.minYMm, kinematics));
    } else {
      const sX = cl.minXMm + 10;
      const eX = cl.maxXMm - 10;
      const count = Math.min(4, Math.max(2, Math.ceil((eX - sX) / laneStep) + 1));
      for (let i = 0; i < count; i++) {
        const t = i / (count - 1);
        const x = clampXOutOfKeepOut(sX + (eX - sX) * t, cl.minYMm, kinematics);
        if (!lanes.some((l) => Math.abs(l - x) < 6)) lanes.push(x);
      }
    }
    return {
      xPositions: lanes,
      heightMm: 4.0,
      speed: 'slow',
      startY: Math.min(
        kinematics.safeSweepBoxMm.maxY,
        Math.round((cl.maxYMm + kinematics.toolheadBackClearanceMm) * 10) / 10,
      ),
      endY: kinematics.safeSweepBoxMm.minY,
    };
  });

  const avgLuma = liveLumas.reduce((a, b) => a + b, 0) / Math.max(1, liveLumas.length);
  const dirtyAreaPct = Math.round((dirtyCellCount / (GRID_N * GRID_N)) * 1000) / 10;
  let status: 'clean' | 'dirty' | 'uncertain' = clusters.length > 0 ? 'dirty' : 'clean';

  if (avgLuma < 14) {
    status = 'uncertain';
    notes.push('Ảnh camera quá tối (avg luma < 14) — hãy bật đèn buồng in trước khi quét.');
  } else if (!baselineImage && clusters.length === 0) {
    status = 'uncertain';
    notes.push('Chưa có ảnh nền bàn sạch nên không thể kết luận chắc chắn 100% bàn đã sạch.');
  }

  return {
    printerId,
    status,
    needsBaselineCalibration: !baselineImage,
    dirtyAreaPct,
    exposureGain: Math.round(exposureGain * 1000) / 1000,
    gridSize: GRID_N,
    gridScores,
    clusters,
    recommendedSweepPasses,
    scannedAt: new Date().toISOString(),
    notes,
  };
}

/**
 * Stuck-part protection: compares dirty clusters before and after a targeted re-sweep.
 * If debris did not clear or shift meaningfully, returns `stuck: true` so the farm
 * immediately aborts instead of repeatedly ramming a stubbornly welded print.
 */
export function evaluateDebrisMotion(
  prevClusters: readonly DirtyCluster[],
  nextClusters: readonly DirtyCluster[],
): { cleared: boolean; stuck: boolean; maxCentroidShiftMm: number; areaDropPct: number } {
  if (nextClusters.length === 0) {
    return { cleared: true, stuck: false, maxCentroidShiftMm: 0, areaDropPct: 100 };
  }
  if (prevClusters.length === 0) {
    return { cleared: false, stuck: false, maxCentroidShiftMm: 0, areaDropPct: 0 };
  }

  const prevArea = prevClusters.reduce((s, c) => s + c.areaMm2, 0);
  const nextArea = nextClusters.reduce((s, c) => s + c.areaMm2, 0);
  const areaDropPct = prevArea > 0 ? Math.round(((prevArea - nextArea) / prevArea) * 1000) / 10 : 0;

  let maxShift = 0;
  for (const nc of nextClusters) {
    let bestDist = Infinity;
    for (const pc of prevClusters) {
      const dist = Math.hypot(nc.centerXMm - pc.centerXMm, nc.centerYMm - pc.centerYMm);
      if (dist < bestDist) bestDist = dist;
    }
    if (Number.isFinite(bestDist) && bestDist > maxShift) {
      maxShift = Math.round(bestDist * 10) / 10;
    }
  }

  const stuck = maxShift < 12 && areaDropPct < 30;
  return {
    cleared: false,
    stuck,
    maxCentroidShiftMm: maxShift,
    areaDropPct,
  };
}
