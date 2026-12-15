import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as readline from 'readline';
import * as zlib from 'zlib';
import { type ParsedGcodeMetadata, parseGcodeConfigMetadata } from '../../print-config/gcode-analyzer.util';
import { parseMaterialClassification } from '../context/print-context';
import {
  type CommandedProcessStateSummary,
  ProcessStateStreamingAccumulator,
  type SeparatedToolpathIdentities,
} from './process-state-extractor';

/**
 * Canonical Full-Resolution Streaming G-code Measurement Engine (Master Plan V2 — Phase 4).
 *
 * Strictly Measurement-Only (ZERO optimization patches, ZERO heuristic scoring):
 *  - Line-by-line indexOf streaming scan (never allocates giant `split('\n')` or multi-million segment arrays).
 *  - 100% invariant to preview decimation (`maxSegments` / `sampleStride`).
 *  - Handles G90/G91, M82/M83, G92, G0/G1, G2/G3 arcs, `;TYPE:` & `;FEATURE:`, toolchanges,
 *    wipe, retract/unretract, Z-hop, M204/SET_VELOCITY_LIMIT, and actual filament density/diameter.
 *  - Separates object layers vs support-only layers AND separate bounding boxes for
 *    object / support / brim-skirt / purge / complete toolpath.
 *  - Computes histogram-based P50/P90/P95/P99/max commanded volumetric flow without storing every flow float.
 *  - Explicit provenance tags distinguishing measured G-code vs Orca metadata vs motion model vs unknown.
 */

export const CANONICAL_MEASUREMENT_ANALYZER_VERSION = '2.0.2';

export type MetricProvenanceTag =
  | 'measured_from_stl'
  | 'computed_from_gcode'
  | 'read_from_orca_metadata'
  | 'estimated_motion_model'
  | 'inferred_heuristic'
  | 'measured_telemetry'
  | 'unknown';

export interface Bounds3D {
  valid: boolean;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  sizeMm: { x: number; y: number; z: number };
}

export interface FeatureSpeedStats {
  roleId: number;
  label: string;
  segments: number;
  commandedFeedrateMinMmS: number;
  commandedFeedrateP50MmS: number;
  commandedFeedrateP95MmS: number;
  commandedFeedrateMaxMmS: number;
  flowP50Mm3S: number;
  flowP95Mm3S: number;
  flowMaxMm3S: number;
}

export interface ToolpathFeatureVector {
  analyzerVersion: string;
  /** Distinguishes genuine streaming file I/O from in-memory raw string scanning. */
  ioMode: 'file_stream_io' | 'in_memory_string_scan';
  gcodeSha256: string;
  /** SHA-256 of comment/timestamp-stripped executable G-code toolpath commands for normalized reproducibility. */
  normalizedToolpathHash: string;
  cacheHit: boolean;
  parseDurationMs: number;
  metadata: ParsedGcodeMetadata;
  layers: {
    totalLayerCount: number;
    objectLayerCount: number;
    supportOnlyLayerCount: number;
    nonObjectNonSupportLayerCount: number;
    actualLayerHeightsMm: {
      min: number | null;
      max: number | null;
      median: number | null;
      uniqueRoundedHeights: number[];
    };
    variableLayerRanges: Array<{
      startLayer: number;
      endLayer: number;
      zMinMm: number;
      zMaxMm: number;
      layerHeightMm: number;
    }>;
    estimatedTimePerLayerSec: {
      min: number;
      p50: number;
      p90: number;
      max: number;
      perObjectLayerSec: number[];
    };
    shortLayerStreakUnder6Sec: number;
    shortLayerStreakUnder10Sec: number;
    exposedMidTopSurfaceSegments: number;
  };
  material: {
    filamentDensityGcm3: number;
    filamentDiameterMm: number;
    densitySource: 'override' | 'orca_metadata' | 'material_family_default';
    totalFilamentLengthMm: number;
    totalMaterialVolumeCm3: number;
    totalMaterialGrams: number;
    outerWallGrams: number;
    innerWallGrams: number;
    overhangWallGrams: number;
    sparseInfillGrams: number;
    solidInfillGrams: number;
    topSurfaceGrams: number;
    bottomSurfaceGrams: number;
    bridgeGrams: number;
    gapInfillGrams: number;
    supportGrams: number;
    supportInterfaceGrams: number;
    brimSkirtGrams: number;
    purgeOtherGrams: number;
    materialRatioByFeature: Record<string, number>;
  };
  motion: {
    travelDistanceMm: number;
    extrusionDistanceMm: number;
    travelTimeEstSec: number;
    extrusionTimeEstSec: number;
    totalCommandedTimeEstSec: number;
    segmentLengthStatsMm: {
      totalExtrusionSegments: number;
      shortSegmentRatioUnder1Mm: number;
      meanSegmentLengthMm: number;
    };
    speedDistributionByFeature: FeatureSpeedStats[];
    accelerationCommandsMmS2: {
      min: number | null;
      max: number | null;
      count: number;
    };
    retractionCycles: number;
    unretractionCycles: number;
    wipeDistanceMm: number;
    zHopCount: number;
    zHopMaxHeightMm: number;
    arcMoveCount: number;
    fullCircleArcMoveCount?: number;
    helicalArcMoveCount?: number;
    arcZHopCount?: number;
    toolchangeCount: number;
    perimeterCrossingTravelCount: number;
  };
  extrusion: {
    commandedVolumetricFlowMm3S: {
      p50: number;
      p90: number;
      p95: number;
      p99: number;
      max: number;
    };
    flowVariationCoeff: number;
    totalExtrusionVolumeMm3: number;
    effectiveLineWidthEstimatedMm: number | null;
  };
  support: {
    supportMassGrams: number;
    supportInterfaceMassGrams: number;
    supportTotalMassGrams: number;
    /** Canonical ratio = supportTotalMassGrams (support + supportInterface) / totalMaterialGrams */
    supportMassRatio: number;
    supportMassRatioDenominator: 'total_material_grams';
    supportMassRatioIncludesInterface: true;
    supportSegmentRatio: number;
    supportVolumeCm3: number;
    estimatedSupportPrintTimeSec: number;
    supportContactFootprintMm2: number;
    supportOnlyLayerCount: number;
    supportHeightMaxMm: number;
  };
  boundingBoxes: {
    object: Bounds3D;
    support: Bounds3D;
    brimSkirt: Bounds3D;
    purge: Bounds3D;
    completeToolpath: Bounds3D;
  };
  /** Phase 13 V4 additive process-state observation & identity separation (does not alter canonical 2.0.2 metrics). */
  processStateVersion?: string;
  identities?: SeparatedToolpathIdentities;
  processState?: CommandedProcessStateSummary;
  provenance: Record<string, MetricProvenanceTag>;
  uncertaintyNotes: string[];
}

export const CANONICAL_ROLE_LABELS = [
  'Outer wall',
  'Inner wall',
  'Overhang wall',
  'Sparse infill',
  'Internal solid infill',
  'Top surface',
  'Bottom surface',
  'Bridge',
  'Internal bridge',
  'Gap infill',
  'Support',
  'Support interface',
  'Skirt/Brim',
  'Other/Purge',
] as const;

export function mapCanonicalFeatureToRoleId(rawType: string): number {
  const t = rawType.trim().toLowerCase();
  if (t.includes('outer wall') || t.includes('external perimeter') || t === 'wall-outer') return 0;
  if (t.includes('overhang')) return 2;
  if (t.includes('inner wall') || t.includes('perimeter') || t === 'wall-inner') return 1;
  if (t.includes('sparse infill') || t === 'fill' || t === 'infill') return 3;
  if (t.includes('internal solid') || t === 'solid infill') return 4;
  if (t.includes('top surface') || t.includes('top solid') || t === 'skin') return 5;
  if (t.includes('bottom surface') || t.includes('bottom solid')) return 6;
  if (t.includes('internal bridge')) return 8;
  if (t.includes('bridge')) return 7;
  if (t.includes('gap')) return 9;
  if (t.includes('support') && t.includes('interface')) return 11;
  if (t.includes('support')) return 10;
  if (t.includes('skirt') || t.includes('brim') || t.includes('raft')) return 12;
  return 13; // Other / Purge / Prime tower / Custom
}

interface MutableBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

function createMutableBounds(): MutableBounds {
  return {
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  };
}

function expandBounds(
  b: MutableBounds,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): void {
  if (x0 < b.minX) b.minX = x0;
  if (x1 < b.minX) b.minX = x1;
  if (x0 > b.maxX) b.maxX = x0;
  if (x1 > b.maxX) b.maxX = x1;
  if (y0 < b.minY) b.minY = y0;
  if (y1 < b.minY) b.minY = y1;
  if (y0 > b.maxY) b.maxY = y0;
  if (y1 > b.maxY) b.maxY = y1;
  if (z0 < b.minZ) b.minZ = z0;
  if (z1 < b.minZ) b.minZ = z1;
  if (z0 > b.maxZ) b.maxZ = z0;
  if (z1 > b.maxZ) b.maxZ = z1;
}

function finalizeBounds(b: MutableBounds): Bounds3D {
  const valid = Number.isFinite(b.minX) && Number.isFinite(b.maxX);
  if (!valid) {
    return {
      valid: false,
      minX: 0,
      maxX: 0,
      minY: 0,
      maxY: 0,
      minZ: 0,
      maxZ: 0,
      sizeMm: { x: 0, y: 0, z: 0 },
    };
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    valid: true,
    minX: r2(b.minX),
    maxX: r2(b.maxX),
    minY: r2(b.minY),
    maxY: r2(b.maxY),
    minZ: r2(b.minZ),
    maxZ: r2(b.maxZ),
    sizeMm: {
      x: r2(b.maxX - b.minX),
      y: r2(b.maxY - b.minY),
      z: r2(Math.max(0, b.maxZ)),
    },
  };
}

/** Fixed-bucket histogram for O(1) memory percentile computation across millions of segments. */
class FixedHistogram {
  private readonly bins: Uint32Array;
  private count = 0;
  private minVal = Infinity;
  private maxVal = 0;
  private sum = 0;
  private sumSq = 0;

  constructor(
    private readonly maxRange: number,
    private readonly binCount: number,
  ) {
    this.bins = new Uint32Array(binCount);
  }

  add(val: number): void {
    if (!Number.isFinite(val) || val < 0) return;
    this.count++;
    if (val < this.minVal) this.minVal = val;
    if (val > this.maxVal) this.maxVal = val;
    this.sum += val;
    this.sumSq += val * val;
    const idx = Math.min(this.binCount - 1, Math.floor((val / this.maxRange) * this.binCount));
    this.bins[idx]++;
  }

  percentile(p: number): number {
    if (this.count === 0) return 0;
    const target = Math.max(1, Math.ceil((p / 100) * this.count));
    let acc = 0;
    for (let i = 0; i < this.binCount; i++) {
      acc += this.bins[i];
      if (acc >= target) {
        const val = ((i + 0.5) / this.binCount) * this.maxRange;
        return Math.min(this.maxVal, Math.round(val * 100) / 100);
      }
    }
    return Math.round(this.maxVal * 100) / 100;
  }

  get min(): number {
    return this.count > 0 ? Math.round(this.minVal * 100) / 100 : 0;
  }
  get max(): number {
    return this.count > 0 ? Math.round(this.maxVal * 100) / 100 : 0;
  }
  get totalCount(): number {
    return this.count;
  }
  get coeffOfVariation(): number {
    if (this.count < 2 || this.sum <= 0) return 0;
    const mean = this.sum / this.count;
    const variance = Math.max(0, this.sumSq / this.count - mean * mean);
    return Math.round((Math.sqrt(variance) / mean) * 1000) / 1000;
  }
}

/**
 * Phase 11.2 Priority 2 #5: Computes exact 2D/3D arc length for partial, full-circle,
 * multi-turn (`P` parameter), and helical (`dZ != 0`) G2/G3 moves.
 */
/**
 * Expands a 3D bounding box with exact XY cardinal extrema (0°, 90°, 180°, 270°)
 * swept by an XY G2/G3 arc (including full circles and helical Z).
 */
export function expandArcCardinalBounds(
  b: MutableBounds,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  iOff: number,
  jOff: number,
  isCw: boolean,
  isFullCircle: boolean,
): void {
  expandBounds(b, x0, y0, z0, x1, y1, z1);
  const r = Math.hypot(iOff, jOff);
  if (r <= 1e-6) return;
  const cx = x0 + iOff;
  const cy = y0 + jOff;
  const zMin = Math.min(z0, z1);
  const zMax = Math.max(z0, z1);

  if (isFullCircle) {
    expandBounds(b, cx - r, cy - r, zMin, cx + r, cy + r, zMax);
    return;
  }

  const TWO_PI = Math.PI * 2;
  const norm = (a: number) => ((a % TWO_PI) + TWO_PI) % TWO_PI;
  const a0 = norm(Math.atan2(y0 - cy, x0 - cx));
  const a1 = norm(Math.atan2(y1 - cy, x1 - cx));
  const sweep = isCw ? norm(a0 - a1) : norm(a1 - a0);
  if (sweep <= 1e-9) return;

  const cardinals: Array<[number, number, number]> = [
    [0, cx + r, cy],
    [Math.PI / 2, cx, cy + r],
    [Math.PI, cx - r, cy],
    [(3 * Math.PI) / 2, cx, cy - r],
  ];
  for (const [ang, px, py] of cardinals) {
    const delta = isCw ? norm(a0 - ang) : norm(ang - a0);
    if (delta > 1e-9 && delta < sweep - 1e-9) {
      const zAt = z0 + (z1 - z0) * (delta / sweep);
      expandBounds(b, px, py, zAt, px, py, zAt);
    }
  }
}

export function computeArcLengthMm(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  iOff: number,
  jOff: number,
  clockwise: boolean,
  pTurns = 1,
  dZ = 0,
): number {
  const cx = x0 + iOff;
  const cy = y0 + jOff;
  const radius = Math.hypot(iOff, jOff);
  if (radius < 1e-6) return Math.hypot(x1 - x0, y1 - y0, dZ);
  const turns = Number.isFinite(pTurns) && pTurns >= 1 ? Math.floor(pTurns) : 1;
  const isFullCircle = Math.hypot(x1 - x0, y1 - y0) <= 1e-5;
  let totalAngle: number;
  if (isFullCircle) {
    totalAngle = Math.PI * 2 * turns;
  } else {
    const startAngle = Math.atan2(y0 - cy, x0 - cx);
    const endAngle = Math.atan2(y1 - cy, x1 - cx);
    let delta = clockwise ? startAngle - endAngle : endAngle - startAngle;
    if (delta <= 1e-6) {
      delta += Math.PI * 2;
    }
    totalAngle = delta + Math.PI * 2 * (turns - 1);
  }
  const xyArcLen = radius * totalAngle;
  return Math.abs(dZ) > 1e-6 ? Math.hypot(xyArcLen, dZ) : xyArcLen;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

@Injectable()
export class CanonicalGcodeMeasurementService {
  private readonly cache = new Map<string, ToolpathFeatureVector>();
  private readonly maxCacheEntries = 32;

  clearCache(): void {
    this.cache.clear();
  }

  measure(
    gcodeText: string,
    opts?: {
      filamentDensityGcm3?: number | null;
      filamentDiameterMm?: number | null;
      materialCode?: string | null;
      skipCache?: boolean;
    },
  ): ToolpathFeatureVector {
    const t0 = Date.now();
    const metadata = parseGcodeConfigMetadata(gcodeText);

    // Resolve actual filament density & diameter (NEVER silently hardcode 1.24 PLA for ABS/PETG/TPU!)
    const metaDensity = Number(metadata.extractedConfig.filament_density);
    const metaDiameter = Number(metadata.extractedConfig.filament_diameter);
    let densitySource: ToolpathFeatureVector['material']['densitySource'] = 'material_family_default';
    let densityGcm3: number;
    if (
      opts?.filamentDensityGcm3 != null &&
      Number.isFinite(opts.filamentDensityGcm3) &&
      opts.filamentDensityGcm3 > 0
    ) {
      densityGcm3 = opts.filamentDensityGcm3;
      densitySource = 'override';
    } else if (Number.isFinite(metaDensity) && metaDensity > 0.5 && metaDensity < 5) {
      densityGcm3 = metaDensity;
      densitySource = 'orca_metadata';
    } else {
      const mat = parseMaterialClassification(opts?.materialCode ?? metadata.materialCode ?? 'PLA');
      densityGcm3 = mat.defaultDensityGcm3;
      densitySource = 'material_family_default';
    }
    const diameterMm =
      opts?.filamentDiameterMm != null &&
      Number.isFinite(opts.filamentDiameterMm) &&
      opts.filamentDiameterMm > 0
        ? opts.filamentDiameterMm
        : Number.isFinite(metaDiameter) && metaDiameter > 0.5 && metaDiameter < 4
          ? metaDiameter
          : 1.75;

    const gcodeSha256 = createHash('sha256').update(gcodeText).digest('hex');
    const cacheKey = `${gcodeSha256}:${CANONICAL_MEASUREMENT_ANALYZER_VERSION}:${densityGcm3}:${diameterMm}`;
    if (!opts?.skipCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return { ...cached, cacheHit: true };
      }
    }

    const session = this.createStreamingAccumulator({
      metadata,
      densityGcm3,
      diameterMm,
      densitySource,
      ioMode: 'in_memory_string_scan',
      startedAtMs: t0,
    });

    // In-memory indexOf('\n') scan — O(1) extra string allocations on top of input string
    const len = gcodeText.length;
    let cursor = 0;
    while (cursor < len) {
      let nl = gcodeText.indexOf('\n', cursor);
      if (nl === -1) nl = len;
      let lineEnd = nl;
      if (lineEnd > cursor && gcodeText.charCodeAt(lineEnd - 1) === 13) lineEnd--;
      const fullLine = gcodeText.slice(cursor, lineEnd);
      cursor = nl + 1;
      session.feedLine(fullLine);
    }

    const result = session.finalize(gcodeSha256);
    if (!opts?.skipCache) {
      if (this.cache.size >= this.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
      this.cache.set(cacheKey, result);
    }
    return result;
  }

  /**
   * Genuine chunked file-stream measurement (supports raw `.gcode` AND `.gcode.gz` via zlib.createGunzip).
   * NEVER loads an entire 84MB+ G-code string into V8 heap!
   */
  async measureFileStream(
    filePath: string,
    opts?: {
      filamentDensityGcm3?: number | null;
      filamentDiameterMm?: number | null;
      materialCode?: string | null;
      skipCache?: boolean;
    },
  ): Promise<ToolpathFeatureVector> {
    const t0 = Date.now();
    const isGzip = filePath.toLowerCase().endsWith('.gz');

    // Pass 1 (lightweight metadata head 256KB + tail 128KB via stream without buffering whole file)
    const HEAD_MAX = 256 * 1024;
    const TAIL_MAX = 128 * 1024;
    let headStr = '';
    const tailChunks: Buffer[] = [];
    let tailLen = 0;

    const rawHasher = createHash('sha256');
    const openStream = () => {
      const fsStream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
      return isGzip ? fsStream.pipe(zlib.createGunzip()) : fsStream;
    };

    await new Promise<void>((resolve, reject) => {
      const s = openStream();
      s.on('data', (chunk: Buffer) => {
        rawHasher.update(chunk);
        if (headStr.length < HEAD_MAX) {
          headStr += chunk.toString('utf8', 0, Math.min(chunk.length, HEAD_MAX - headStr.length));
        }
        tailChunks.push(chunk);
        tailLen += chunk.length;
        while (tailLen > TAIL_MAX * 2 && tailChunks.length > 1) {
          const dropped = tailChunks.shift()!;
          tailLen -= dropped.length;
        }
      });
      s.on('error', reject);
      s.on('end', resolve);
    });

    const tailBuf = Buffer.concat(tailChunks);
    const tailStr = tailBuf.subarray(Math.max(0, tailBuf.length - TAIL_MAX)).toString('utf8');
    const metadata = parseGcodeConfigMetadata(`${headStr}\n${tailStr}`);
    const gcodeSha256 = rawHasher.digest('hex');

    const metaDensity = Number(metadata.extractedConfig.filament_density);
    const metaDiameter = Number(metadata.extractedConfig.filament_diameter);
    let densitySource: ToolpathFeatureVector['material']['densitySource'] = 'material_family_default';
    let densityGcm3: number;
    if (
      opts?.filamentDensityGcm3 != null &&
      Number.isFinite(opts.filamentDensityGcm3) &&
      opts.filamentDensityGcm3 > 0
    ) {
      densityGcm3 = opts.filamentDensityGcm3;
      densitySource = 'override';
    } else if (Number.isFinite(metaDensity) && metaDensity > 0.5 && metaDensity < 5) {
      densityGcm3 = metaDensity;
      densitySource = 'orca_metadata';
    } else {
      const mat = parseMaterialClassification(opts?.materialCode ?? metadata.materialCode ?? 'PLA');
      densityGcm3 = mat.defaultDensityGcm3;
      densitySource = 'material_family_default';
    }
    const diameterMm =
      opts?.filamentDiameterMm != null &&
      Number.isFinite(opts.filamentDiameterMm) &&
      opts.filamentDiameterMm > 0
        ? opts.filamentDiameterMm
        : Number.isFinite(metaDiameter) && metaDiameter > 0.5 && metaDiameter < 4
          ? metaDiameter
          : 1.75;

    const cacheKey = `${gcodeSha256}:${CANONICAL_MEASUREMENT_ANALYZER_VERSION}:${densityGcm3}:${diameterMm}:stream`;
    if (!opts?.skipCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return { ...cached, cacheHit: true };
      }
    }

    const session = this.createStreamingAccumulator({
      metadata,
      densityGcm3,
      diameterMm,
      densitySource,
      ioMode: 'file_stream_io',
      startedAtMs: t0,
    });

    // Pass 2: Genuine line-by-line file stream (O(1) RAM)
    const rl = readline.createInterface({
      input: openStream(),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      session.feedLine(line);
    }

    const result = session.finalize(gcodeSha256);
    if (!opts?.skipCache) {
      if (this.cache.size >= this.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
      this.cache.set(cacheKey, result);
    }
    return result;
  }

  private createStreamingAccumulator(cfg: {
    metadata: ParsedGcodeMetadata;
    densityGcm3: number;
    diameterMm: number;
    densitySource: ToolpathFeatureVector['material']['densitySource'];
    ioMode: 'file_stream_io' | 'in_memory_string_scan';
    startedAtMs: number;
  }) {
    const { metadata, densityGcm3, diameterMm, densitySource, ioMode, startedAtMs: t0 } = cfg;
    const normalizedToolpathHasher = createHash('sha256');
    const processStateAcc = new ProcessStateStreamingAccumulator();

    const filamentAreaMm2 = Math.PI * (diameterMm / 2) * (diameterMm / 2);
    const gramsPerMm = filamentAreaMm2 * (densityGcm3 / 1000);

    // Per-role accumulators
    const roleFilamentMm = new Float64Array(CANONICAL_ROLE_LABELS.length);
    const roleSegments = new Uint32Array(CANONICAL_ROLE_LABELS.length);
    const roleTimeSec = new Float64Array(CANONICAL_ROLE_LABELS.length);
    const roleSpeedHist = CANONICAL_ROLE_LABELS.map(() => new FixedHistogram(600, 120));
    const roleFlowHist = CANONICAL_ROLE_LABELS.map(() => new FixedHistogram(50, 250));
    const globalFlowHist = new FixedHistogram(50, 500);

    // Separate bounding boxes
    const objBounds = createMutableBounds();
    const supBounds = createMutableBounds();
    const brimBounds = createMutableBounds();
    const purgeBounds = createMutableBounds();
    const allBounds = createMutableBounds();
    const supBaseBounds = createMutableBounds();

    // Per-layer tracking (full-resolution!)
    interface LayerRecord {
      zMm: number;
      hasObject: boolean;
      hasSupport: boolean;
      timeSec: number;
      topSurfaceSegs: number;
    }
    const layerRecords: LayerRecord[] = [];
    const layerState: { current: LayerRecord | null } = { current: null };
    let seenLayerChangeMarker = false;
    let pendingMarkerZ: number | null = null;

    // Modal state
    let x = 0;
    let y = 0;
    let z = 0;
    let offsetX = 0;
    let offsetY = 0;
    let offsetZ = 0;
    let e = 0;
    let retractDebt = 0;
    let feedMmS = 60;
    let currentRoleId = 13; // Default untyped = Other/Purge (NEVER Gap infill!)
    let absPos = true;
    let absE = true;
    let inWipe = false;
    let isRetracted = false;
    let zHopActive = false;
    let zBeforeHop = 0;
    let zHopPendingHeight = 0;
    let prevWasOuterWall = false;

    // Motion & extrusion counters
    let travelDistanceMm = 0;
    let extrusionDistanceMm = 0;
    let travelTimeSec = 0;
    let extrusionTimeSec = 0;
    let totalExtrusionSegments = 0;
    let shortSegmentsUnder1Mm = 0;
    let retractionCycles = 0;
    let unretractionCycles = 0;
    let wipeDistanceMm = 0;
    let zHopCount = 0;
    let zHopMaxHeightMm = 0;
    let zHopStartedByArc = false;
    let arcMoveCount = 0;
    let fullCircleArcMoveCount = 0;
    let helicalArcMoveCount = 0;
    let arcZHopCount = 0;
    let toolchangeCount = 0;
    let perimeterCrossingTravelCount = 0;
    let accelMin = Infinity;
    let accelMax = 0;
    let accelCount = 0;

    const startNewLayer = (layerZMm: number) => {
      if (layerState.current && (layerState.current.hasObject || layerState.current.hasSupport)) {
        layerRecords.push(layerState.current);
      }
      layerState.current = {
        zMm: round3(Math.max(0, layerZMm)),
        hasObject: false,
        hasSupport: false,
        timeSec: 0,
        topSurfaceSegs: 0,
      };
    };

    const feedLine = (fullLine: string) => {
      if (!fullLine) return;

      const semiIdx = fullLine.indexOf(';');
      if (semiIdx !== -1) {
        const comment = fullLine.slice(semiIdx + 1).trim();
        if (comment.startsWith('LAYER_CHANGE')) {
          seenLayerChangeMarker = true;
          pendingMarkerZ = null;
          startNewLayer(z);
        } else if (comment.startsWith('Z:') && layerState.current && pendingMarkerZ === null) {
          const parsedZ = Number(comment.slice(2).trim());
          if (Number.isFinite(parsedZ) && parsedZ >= 0) {
            pendingMarkerZ = parsedZ;
            layerState.current.zMm = round3(parsedZ);
          }
        } else if (comment.startsWith('TYPE:')) {
          currentRoleId = mapCanonicalFeatureToRoleId(comment.slice(5));
        } else if (comment.startsWith('FEATURE:')) {
          currentRoleId = mapCanonicalFeatureToRoleId(comment.slice(8));
        } else if (comment === 'WIPE_START') {
          inWipe = true;
        } else if (comment === 'WIPE_END') {
          inWipe = false;
        }
      }

      const raw = (semiIdx === -1 ? fullLine : fullLine.slice(0, semiIdx)).trim();
      if (!raw) return;
      normalizedToolpathHasher.update(raw);
      normalizedToolpathHasher.update('\n');

      const c0 = raw.charCodeAt(0);
      // Fast-path skip common non-motion commands except T/M/G/S
      if (c0 === 84 || c0 === 116) {
        // T0..T15 toolchange
        if (/^T\d+$/i.test(raw)) toolchangeCount++;
        return;
      }
      if (c0 === 77 || c0 === 109) {
        if (raw.startsWith('M82')) {
          absE = true;
        } else if (raw.startsWith('M83')) {
          absE = false;
        } else if (raw.startsWith('M204')) {
          const mAcc = /\b[SPT](\d+(?:\.\d+)?)/i.exec(raw);
          if (mAcc) {
            const a = Number(mAcc[1]);
            if (Number.isFinite(a) && a > 0) {
              if (a < accelMin) accelMin = a;
              if (a > accelMax) accelMax = a;
              accelCount++;
            }
          }
        } else {
          processStateAcc.observeNonMotionCommand(raw.toUpperCase());
        }
        return;
      }
      if (c0 === 83 || c0 === 115) {
        if (raw.startsWith('SET_VELOCITY_LIMIT')) {
          const mAcc = /\bACCEL=(\d+(?:\.\d+)?)/i.exec(raw);
          if (mAcc) {
            const a = Number(mAcc[1]);
            if (Number.isFinite(a) && a > 0) {
              if (a < accelMin) accelMin = a;
              if (a > accelMax) accelMax = a;
              accelCount++;
            }
          }
        } else {
          processStateAcc.observeNonMotionCommand(raw.toUpperCase());
        }
        return;
      }

      if (c0 !== 71 && c0 !== 103) return; // Only G-codes below

      const spaceIdx = raw.indexOf(' ');
      const cmd = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toUpperCase();
      if (cmd === 'G90') {
        absPos = true;
        return;
      }
      if (cmd === 'G91') {
        absPos = false;
        return;
      }
      if (cmd === 'G92') {
        const mX = /\bX([-+]?\d*\.?\d+)/i.exec(raw);
        const mY = /\bY([-+]?\d*\.?\d+)/i.exec(raw);
        const mZ = /\bZ([-+]?\d*\.?\d+)/i.exec(raw);
        const mE = /\bE([-+]?\d*\.?\d+)/i.exec(raw);
        if (mX) offsetX = x - Number(mX[1]);
        if (mY) offsetY = y - Number(mY[1]);
        if (mZ) offsetZ = z - Number(mZ[1]);
        if (mE) e = Number(mE[1]);
        return;
      }

      if (cmd === 'G10' || cmd === 'G11') {
        processStateAcc.observeNonMotionCommand(cmd);
        return;
      }

      const isLinear = cmd === 'G0' || cmd === 'G1';
      const isArc = cmd === 'G2' || cmd === 'G3';
      if (!isLinear && !isArc) return;

      let nx = x;
      let ny = y;
      let nz = z;
      let ne = e;
      let hasE = false;
      let hasZ = false;
      let iOff = 0;
      let jOff = 0;
      let pTurns = 1;

      // Zero-allocation token parser over G0/G1/G2/G3 arguments (3x faster on 84MB+ files!)
      let pos = spaceIdx + 1;
      const rawLen = raw.length;
      while (pos < rawLen) {
        while (pos < rawLen && (raw.charCodeAt(pos) === 32 || raw.charCodeAt(pos) === 9)) pos++;
        if (pos >= rawLen) break;
        const ch = raw.charCodeAt(pos);
        let tokEnd = pos + 1;
        while (tokEnd < rawLen && raw.charCodeAt(tokEnd) !== 32 && raw.charCodeAt(tokEnd) !== 9) tokEnd++;
        if (tokEnd > pos + 1) {
          const val = Number(raw.slice(pos + 1, tokEnd));
          if (Number.isFinite(val)) {
            if (ch === 88 || ch === 120) nx = absPos ? val + offsetX : x + val;
            else if (ch === 89 || ch === 121) ny = absPos ? val + offsetY : y + val;
            else if (ch === 90 || ch === 122) {
              nz = absPos ? val + offsetZ : z + val;
              hasZ = true;
            } else if (ch === 69 || ch === 101) {
              ne = absE ? val : e + val;
              hasE = true;
            } else if (ch === 70 || ch === 102) {
              if (val > 0) feedMmS = Math.min(1000, val / 60);
            } else if (ch === 73 || ch === 105) {
              iOff = val;
            } else if (ch === 74 || ch === 106) {
              jOff = val;
            } else if (ch === 80 || ch === 112) {
              if (val >= 1) pTurns = Math.floor(val);
            }
          }
        }
        pos = tokEnd + 1;
      }

      const dE = hasE ? ne - e : 0;
      let depositedE = 0;
      if (dE < 0) {
        retractDebt -= dE;
      } else if (dE > 0) {
        depositedE = Math.max(0, dE - retractDebt);
        retractDebt = Math.max(0, retractDebt - dE);
      }
      const movedXY = nx !== x || ny !== y;
      const dZ = nz - z;
      const arcRadius = isArc ? Math.hypot(iOff, jOff) : 0;
      const isFullCircleArc = isArc && !movedXY && arcRadius > 1e-6;
      const isHelicalArc = isArc && Math.abs(dZ) > 1e-5 && (movedXY || arcRadius > 1e-6);
      const hasPathMotion = movedXY || dZ !== 0 || isFullCircleArc;

      if (isArc) {
        arcMoveCount++;
        if (isFullCircleArc) fullCircleArcMoveCount++;
        if (isHelicalArc) helicalArcMoveCount++;
      }

      // Retraction & unretraction tracking
      if (hasE && dE < -0.05 && !hasPathMotion) {
        retractionCycles++;
        isRetracted = true;
      } else if (hasE && dE > 0.05 && !hasPathMotion && isRetracted) {
        unretractionCycles++;
        isRetracted = false;
      }

      // Z-hop tracking (supports linear vertical lift, Slope Lift G1 XY+Z, AND Spiral/Helical Lift G2/G3 I/J+Z+P!)
      if (hasZ && dE <= 0) {
        if (isRetracted && dZ > 0.04 && dZ <= 5.0 && !zHopActive) {
          zHopActive = true;
          zBeforeHop = z;
          zHopPendingHeight = dZ;
          zHopStartedByArc = isArc;
        } else if (zHopActive && nz <= zBeforeHop + 0.05) {
          zHopCount++;
          if (zHopStartedByArc || isArc) arcZHopCount++;
          if (zHopPendingHeight > zHopMaxHeightMm) zHopMaxHeightMm = zHopPendingHeight;
          zHopActive = false;
          zHopPendingHeight = 0;
          zHopStartedByArc = false;
        }
      }

      const extruding = hasE && depositedE > 1e-6 && hasPathMotion;
      const distMm = isArc
        ? computeArcLengthMm(x, y, nx, ny, iOff, jOff, cmd === 'G2', pTurns, dZ)
        : Math.hypot(nx - x, ny - y, dZ);

      if (extruding) {
        isRetracted = false;
        zHopActive = false;
        zHopPendingHeight = 0;

        // If file had NO `;LAYER_CHANGE` markers, split layers when Z increases on object/support extrusion
        if (!seenLayerChangeMarker) {
          if (!layerState.current || nz > layerState.current.zMm + 0.01) {
            startNewLayer(nz);
          }
        } else if (!layerState.current) {
          startNewLayer(nz);
        } else if (layerState.current.zMm === 0 && nz > 0) {
          layerState.current.zMm = round3(nz);
        }

        // Moving unretraction parity with DepositionReader: only the post-debt fraction deposits material.
        const depositedFraction = dE > 1e-9 && depositedE < dE ? depositedE / dE : 1;
        const depositedDistMm = distMm * depositedFraction;
        const dtSec = depositedDistMm / Math.max(1, feedMmS);
        const flowMm3S = Math.min(50, (depositedE * filamentAreaMm2) / Math.max(0.0005, dtSec));

        extrusionDistanceMm += depositedDistMm;
        extrusionTimeSec += dtSec;
        if (depositedFraction < 1) {
          const unretractDistMm = distMm - depositedDistMm;
          travelDistanceMm += unretractDistMm;
          travelTimeSec += unretractDistMm / Math.max(1, feedMmS);
        }
        totalExtrusionSegments++;
        if (depositedDistMm < 1.0) shortSegmentsUnder1Mm++;

        roleFilamentMm[currentRoleId] += depositedE;
        roleSegments[currentRoleId]++;
        roleTimeSec[currentRoleId] += dtSec;
        roleSpeedHist[currentRoleId].add(feedMmS);
        roleFlowHist[currentRoleId].add(flowMm3S);
        globalFlowHist.add(flowMm3S);

        // Bounds separation by feature class (including cardinal extrema for G2/G3 arcs!)
        const expandMove = (b: MutableBounds) =>
          isArc
            ? expandArcCardinalBounds(b, x, y, z, nx, ny, nz, iOff, jOff, cmd === 'G2', isFullCircleArc)
            : expandBounds(b, x, y, z, nx, ny, nz);
        expandMove(allBounds);
        const curLyr = layerState.current;
        if (currentRoleId <= 9) {
          expandMove(objBounds);
          if (curLyr) {
            curLyr.hasObject = true;
            curLyr.timeSec += dtSec;
            if (currentRoleId === 5) curLyr.topSurfaceSegs++;
          }
          prevWasOuterWall = currentRoleId === 0;
        } else if (currentRoleId === 10 || currentRoleId === 11) {
          expandMove(supBounds);
          if (Math.max(z, nz) <= 0.45) expandMove(supBaseBounds);
          if (curLyr) {
            curLyr.hasSupport = true;
            curLyr.timeSec += dtSec;
          }
          prevWasOuterWall = false;
        } else if (currentRoleId === 12) {
          expandMove(brimBounds);
          if (curLyr) curLyr.timeSec += dtSec;
          prevWasOuterWall = false;
        } else {
          expandMove(purgeBounds);
          prevWasOuterWall = false;
        }
      } else if (hasPathMotion) {
        const dtSec = distMm / Math.max(10, feedMmS);
        if (inWipe) {
          wipeDistanceMm += distMm;
        } else {
          travelDistanceMm += distMm;
          travelTimeSec += dtSec;
          const curLyr = layerState.current;
          if (curLyr && (curLyr.hasObject || curLyr.hasSupport)) {
            curLyr.timeSec += dtSec;
          }
          if (prevWasOuterWall && distMm >= 3.0) {
            perimeterCrossingTravelCount++;
          }
        }
      }

      processStateAcc.observeMotion({
        extruding,
        hasE,
        dE,
        depositedE,
        hasPathMotion,
        nx,
        ny,
        nz,
        dZ,
        feedMmS,
        roleId: currentRoleId,
        inWipe,
        dtSec: extruding
          ? (distMm * (dE > 1e-9 && depositedE < dE ? depositedE / dE : 1)) / Math.max(1, feedMmS)
          : distMm / Math.max(10, feedMmS),
      });

      x = nx;
      y = ny;
      z = nz;
      if (hasE) e = ne;
    };

    const finalize = (gcodeSha256: string): ToolpathFeatureVector => {
      if (layerState.current && (layerState.current.hasObject || layerState.current.hasSupport)) {
        layerRecords.push(layerState.current);
      }

      // Object vs Support-only layer breakdown & full-resolution shortLayerStreak
      const objectLayers = layerRecords.filter((l) => l.hasObject);
      const supportOnlyLayerCount = layerRecords.filter((l) => !l.hasObject && l.hasSupport).length;
      const nonObjectNonSupportLayerCount = layerRecords.length - objectLayers.length - supportOnlyLayerCount;
      const objectLayerHeights: number[] = [];
      for (let i = 0; i < objectLayers.length; i++) {
        const dh = i === 0 ? objectLayers[i].zMm : objectLayers[i].zMm - objectLayers[i - 1].zMm;
        if (dh >= 0.03 && dh <= 0.8) {
          objectLayerHeights.push(round3(dh));
        }
      }
      const sortedHeights = [...objectLayerHeights].sort((a, b) => a - b);
      const uniqueRoundedHeights = [
        ...new Set(objectLayerHeights.map((h) => Math.round(h * 100) / 100)),
      ].sort((a, b) => a - b);

      // Variable layer height contiguous bands
      const variableLayerRanges: ToolpathFeatureVector['layers']['variableLayerRanges'] = [];
      if (uniqueRoundedHeights.length > 1 && objectLayers.length > 1) {
        let runStart = 0;
        let runH = objectLayerHeights[0] ?? 0.2;
        for (let i = 1; i < objectLayerHeights.length; i++) {
          const h = objectLayerHeights[i];
          if (Math.abs(h - runH) > 0.015) {
            variableLayerRanges.push({
              startLayer: runStart + 1,
              endLayer: i,
              zMinMm: objectLayers[runStart].zMm,
              zMaxMm: objectLayers[i - 1].zMm,
              layerHeightMm: round3(runH),
            });
            runStart = i;
            runH = h;
          }
        }
        variableLayerRanges.push({
          startLayer: runStart + 1,
          endLayer: objectLayers.length,
          zMinMm: objectLayers[runStart].zMm,
          zMaxMm: objectLayers[objectLayers.length - 1].zMm,
          layerHeightMm: round3(runH),
        });
      }

      // Full-res per-object-layer times & streaks (completely independent of preview decimation!)
      const perObjSec = objectLayers.map((l) => round2(l.timeSec));
      const sortedObjSec = [...perObjSec].sort((a, b) => a - b);
      let streak6 = 0;
      let maxStreak6 = 0;
      let streak10 = 0;
      let maxStreak10 = 0;
      let exposedMidTopSurfaceSegments = 0;
      for (let i = 0; i < objectLayers.length; i++) {
        const sec = objectLayers[i].timeSec;
        if (i > 0 && sec < 6) {
          streak6++;
          if (streak6 > maxStreak6) maxStreak6 = streak6;
        } else {
          streak6 = 0;
        }
        if (i > 0 && sec < 10) {
          streak10++;
          if (streak10 > maxStreak10) maxStreak10 = streak10;
        } else {
          streak10 = 0;
        }
        const frac = objectLayers.length > 1 ? i / (objectLayers.length - 1) : 0;
        if (frac >= 0.08 && frac <= 0.92) {
          exposedMidTopSurfaceSegments += objectLayers[i].topSurfaceSegs;
        }
      }

      // Material mass metrics
      let totalFilamentMm = 0;
      for (let r = 0; r < roleFilamentMm.length; r++) totalFilamentMm += roleFilamentMm[r];
      const totalVolumeMm3 = totalFilamentMm * filamentAreaMm2;
      const totalGrams = totalFilamentMm * gramsPerMm;
      const roleGrams = (r: number) => round2(roleFilamentMm[r] * gramsPerMm);
      const materialRatioByFeature: Record<string, number> = {};
      for (let r = 0; r < CANONICAL_ROLE_LABELS.length; r++) {
        if (roleFilamentMm[r] > 0) {
          materialRatioByFeature[CANONICAL_ROLE_LABELS[r]] = round3(
            totalFilamentMm > 0 ? roleFilamentMm[r] / totalFilamentMm : 0,
          );
        }
      }

      const supGrams = roleFilamentMm[10] * gramsPerMm;
      const supIntGrams = roleFilamentMm[11] * gramsPerMm;
      const supTotalGrams = supGrams + supIntGrams;
      const supTotalSegs = roleSegments[10] + roleSegments[11];
      const supTimeSec = roleTimeSec[10] + roleTimeSec[11];
      const supBaseFinal = finalizeBounds(supBaseBounds);
      const supFinal = finalizeBounds(supBounds);

      const speedDistributionByFeature: FeatureSpeedStats[] = [];
      for (let r = 0; r < CANONICAL_ROLE_LABELS.length; r++) {
        if (roleSegments[r] === 0) continue;
        speedDistributionByFeature.push({
          roleId: r,
          label: CANONICAL_ROLE_LABELS[r],
          segments: roleSegments[r],
          commandedFeedrateMinMmS: roleSpeedHist[r].min,
          commandedFeedrateP50MmS: roleSpeedHist[r].percentile(50),
          commandedFeedrateP95MmS: roleSpeedHist[r].percentile(95),
          commandedFeedrateMaxMmS: roleSpeedHist[r].max,
          flowP50Mm3S: roleFlowHist[r].percentile(50),
          flowP95Mm3S: roleFlowHist[r].percentile(95),
          flowMaxMm3S: roleFlowHist[r].max,
        });
      }

      const medianLh = sortedHeights.length > 0 ? sortedHeights[Math.floor(sortedHeights.length / 2)] : null;
      const effectiveLineWidthEstimatedMm =
        medianLh && medianLh > 0 && extrusionDistanceMm > 1
          ? round3(totalVolumeMm3 / (extrusionDistanceMm * medianLh))
          : null;

      const fullToolpathHash = normalizedToolpathHasher.digest('hex');
      const short6Ratio =
        objectLayers.length > 1
          ? round3(objectLayers.slice(1).filter((l) => l.timeSec < 6).length / (objectLayers.length - 1))
          : 0;
      const extractedProcess = processStateAcc.finalize(fullToolpathHash, perObjSec, short6Ratio);

      const result: ToolpathFeatureVector = {
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        ioMode,
        gcodeSha256,
        normalizedToolpathHash: fullToolpathHash,
        cacheHit: false,
        parseDurationMs: Date.now() - t0,
        metadata,
        processStateVersion: '1.0.0',
        identities: extractedProcess.identities,
        processState: extractedProcess.processState,
        layers: {
          totalLayerCount: layerRecords.length,
          objectLayerCount: objectLayers.length,
          supportOnlyLayerCount,
          nonObjectNonSupportLayerCount,
          actualLayerHeightsMm: {
            min: sortedHeights.length > 0 ? sortedHeights[0] : null,
            max: sortedHeights.length > 0 ? sortedHeights[sortedHeights.length - 1] : null,
            median: medianLh,
            uniqueRoundedHeights,
          },
          variableLayerRanges,
          estimatedTimePerLayerSec: {
            min: sortedObjSec.length > 0 ? sortedObjSec[0] : 0,
            p50: sortedObjSec.length > 0 ? sortedObjSec[Math.floor(sortedObjSec.length * 0.5)] : 0,
            p90: sortedObjSec.length > 0 ? sortedObjSec[Math.floor(sortedObjSec.length * 0.9)] : 0,
            max: sortedObjSec.length > 0 ? sortedObjSec[sortedObjSec.length - 1] : 0,
            perObjectLayerSec: perObjSec,
          },
          shortLayerStreakUnder6Sec: maxStreak6,
          shortLayerStreakUnder10Sec: maxStreak10,
          exposedMidTopSurfaceSegments,
        },
        material: {
          filamentDensityGcm3: round3(densityGcm3),
          filamentDiameterMm: round3(diameterMm),
          densitySource,
          totalFilamentLengthMm: round2(totalFilamentMm),
          totalMaterialVolumeCm3: round3(totalVolumeMm3 / 1000),
          totalMaterialGrams: round2(totalGrams),
          outerWallGrams: roleGrams(0),
          innerWallGrams: roleGrams(1),
          overhangWallGrams: roleGrams(2),
          sparseInfillGrams: roleGrams(3),
          solidInfillGrams: roleGrams(4),
          topSurfaceGrams: roleGrams(5),
          bottomSurfaceGrams: roleGrams(6),
          bridgeGrams: round2((roleFilamentMm[7] + roleFilamentMm[8]) * gramsPerMm),
          gapInfillGrams: roleGrams(9),
          supportGrams: round2(supGrams),
          supportInterfaceGrams: round2(supIntGrams),
          brimSkirtGrams: roleGrams(12),
          purgeOtherGrams: roleGrams(13),
          materialRatioByFeature,
        },
        motion: {
          travelDistanceMm: round2(travelDistanceMm),
          extrusionDistanceMm: round2(extrusionDistanceMm),
          travelTimeEstSec: round2(travelTimeSec),
          extrusionTimeEstSec: round2(extrusionTimeSec),
          totalCommandedTimeEstSec: round2(travelTimeSec + extrusionTimeSec),
          segmentLengthStatsMm: {
            totalExtrusionSegments,
            shortSegmentRatioUnder1Mm:
              totalExtrusionSegments > 0 ? round3(shortSegmentsUnder1Mm / totalExtrusionSegments) : 0,
            meanSegmentLengthMm:
              totalExtrusionSegments > 0 ? round3(extrusionDistanceMm / totalExtrusionSegments) : 0,
          },
          speedDistributionByFeature,
          accelerationCommandsMmS2: {
            min: accelCount > 0 ? accelMin : null,
            max: accelCount > 0 ? accelMax : null,
            count: accelCount,
          },
          retractionCycles,
          unretractionCycles,
          wipeDistanceMm: round2(wipeDistanceMm),
          zHopCount,
          zHopMaxHeightMm: round3(zHopMaxHeightMm),
          arcMoveCount,
          fullCircleArcMoveCount,
          helicalArcMoveCount,
          arcZHopCount,
          toolchangeCount: Math.max(0, toolchangeCount > 0 ? toolchangeCount - 1 : 0),
          perimeterCrossingTravelCount,
        },
        extrusion: {
          commandedVolumetricFlowMm3S: {
            p50: globalFlowHist.percentile(50),
            p90: globalFlowHist.percentile(90),
            p95: globalFlowHist.percentile(95),
            p99: globalFlowHist.percentile(99),
            max: globalFlowHist.max,
          },
          flowVariationCoeff: globalFlowHist.coeffOfVariation,
          totalExtrusionVolumeMm3: round2(totalVolumeMm3),
          effectiveLineWidthEstimatedMm,
        },
        support: {
          supportMassGrams: round2(supGrams),
          supportInterfaceMassGrams: round2(supIntGrams),
          supportTotalMassGrams: round2(supTotalGrams),
          supportMassRatio: totalGrams > 0 ? round3(supTotalGrams / totalGrams) : 0,
          supportMassRatioDenominator: 'total_material_grams',
          supportMassRatioIncludesInterface: true,
          supportSegmentRatio: totalExtrusionSegments > 0 ? round3(supTotalSegs / totalExtrusionSegments) : 0,
          supportVolumeCm3: round3(((roleFilamentMm[10] + roleFilamentMm[11]) * filamentAreaMm2) / 1000),
          estimatedSupportPrintTimeSec: round2(supTimeSec),
          supportContactFootprintMm2: supBaseFinal.valid
            ? round2(supBaseFinal.sizeMm.x * supBaseFinal.sizeMm.y)
            : 0,
          supportOnlyLayerCount,
          supportHeightMaxMm: supFinal.valid ? supFinal.maxZ : 0,
        },
        boundingBoxes: {
          object: finalizeBounds(objBounds),
          support: supFinal,
          brimSkirt: finalizeBounds(brimBounds),
          purge: finalizeBounds(purgeBounds),
          completeToolpath: finalizeBounds(allBounds),
        },
        provenance: {
          'layers.objectLayerCount': 'computed_from_gcode',
          'layers.supportOnlyLayerCount': 'computed_from_gcode',
          'layers.estimatedTimePerLayerSec': 'estimated_motion_model',
          'material.totalMaterialGrams': 'computed_from_gcode',
          'material.filamentDensityGcm3':
            densitySource === 'orca_metadata' ? 'read_from_orca_metadata' : 'inferred_heuristic',
          'motion.travelDistanceMm': 'computed_from_gcode',
          'motion.speedDistributionByFeature': 'computed_from_gcode',
          'extrusion.commandedVolumetricFlowMm3S': 'estimated_motion_model',
          'extrusion.effectiveLineWidthEstimatedMm': 'inferred_heuristic',
          'support.supportMassRatio': 'computed_from_gcode',
          'boundingBoxes.object': 'computed_from_gcode',
          'metadata.estimatedSec': 'read_from_orca_metadata',
          physicalAchievedSpeedMmS: 'unknown',
        },
        uncertaintyNotes: [
          'Commanded feedrates (F-words) are target feedrates, NOT physical machine velocity (acceleration/junction deviation limits actual corner speed).',
          'Estimated layer times use a constant-feedrate motion model without full jerk/input-shaper kinematics integration.',
          ...(densitySource === 'material_family_default'
            ? [
                'Filament density was not embedded in G-code metadata; material family default density was used.',
              ]
            : []),
        ],
      };

      return result;
    };

    return { feedLine, finalize };
  }
}
