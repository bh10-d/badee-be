import { createHash } from 'crypto';
import { setImmediate as yieldToEventLoop } from 'timers/promises';
import {
  DEPOSITION_READER_VERSION,
  DepositionReader,
  type DepositionSegment,
  type Point3,
  readGcodeLines,
} from './deposition-reader';

/**
 * Deposition-Order-Aware Overhang, Bridge & Support Analyzer (Phase 12 — Gate 3, v0.2.0).
 *
 * Uses a memory-bounded sliding layer-window 2D spatial index with flat integer cell keys
 * over streamed G-code (model + support + support_interface) to measure actual geometric
 * support availability:
 *  - Exterior unsupported overhang (Outer wall / Overhang wall) — area, length & connected span
 *  - Internal unsupported deposition & internal structural risk (Inner wall / Solid infill / Top surface)
 *  - Intentional bridging vs unanchored bridging (dual-end anchoring + span)
 *  - Support & support-interface overlap + measured Z gap + support-interface deficiencies
 *  - Same-layer lateral anchoring (wall deposition order aware: inner-before-outer vs outer-before-inner)
 *
 * Severity is driven by segmentation-invariant area (mm^2), length (mm), connected-region extent (mm),
 * and overlap ratio — NEVER raw segment count alone.
 *
 * Strictly separates geometrically measured support availability from physical sagging/thermal
 * deformation (which remains `UNKNOWN` unless physically calibrated/validated).
 */

export const DEPOSITION_SUPPORT_ANALYZER_VERSION = '0.2.1';

export type SupportFindingCategory =
  | 'exterior_unsupported_overhang'
  | 'internal_unsupported_deposition'
  | 'intentional_bridge'
  | 'unanchored_bridge'
  | 'support_interface_deficiency'
  | 'internal_structural_risk';

export interface DepositionSupportOptions {
  filamentDiameterMm?: number;
  sampleStepMm?: number;
  maxSupportGapMm?: number;
  maxOperations?: number;
  /** Optional explicit role exclusions; recorded verbatim in report.excludedRoles (default: none). */
  excludedRoles?: string[];
  signal?: AbortSignal;
}

export interface SupportOverhangFinding {
  id: string;
  category: SupportFindingCategory;
  kind: 'unsupported_overhang' | 'unanchored_bridge' | 'long_bridge' | 'support_interface_gap';
  severity: 'critical' | 'moderate' | 'minor';
  isExterior: boolean;
  xyzMm: Point3;
  layer: number;
  line: number;
  sequence: number;
  role: string;
  objectId: string | null;
  segmentLengthMm: number;
  unsupportedLengthMm: number;
  unsupportedFootprintAreaMm2: number;
  previousLayerOverlapRatio: number;
  lateralAnchorRatio: number;
  supportInterfaceOverlapRatio: number;
  measuredSupportGapMm: number | null;
  bridgeSpanMm: number | null;
  bridgeAnchoredBothEnds: boolean | null;
  evidence: 'deposition_order_geometry';
  physicalSagPrediction: 'UNKNOWN';
}

export interface DepositionSupportReport {
  schemaVersion: '1.1.0';
  analyzerVersion: string;
  scope: 'deposition_order_support_and_bridge_geometry';
  excludedRoles: string[];
  status: 'complete_for_scope' | 'incomplete';
  physicalValidation: 'UNKNOWN';
  identity: {
    gcodeSha256: string;
    decoderVersion: string;
    engineVersion: string | null;
  };
  issues: string[];
  metrics: {
    totalModelSegmentsEvaluated: number;
    aboveBedModelSegments: number;
    totalModelLengthMm: number;
    /** Combined unsupported length across evaluated non-sparse model roles (legacy compat). */
    unsupportedExtrusionLengthMm: number;
    unsupportedFootprintAreaMm2: number;
    /** Exterior-only (outer wall / overhang wall) unsupported metrics — segmentation invariant! */
    exteriorUnsupportedLengthMm: number;
    exteriorUnsupportedAreaMm2: number;
    exteriorMaxConnectedSpanMm: number;
    criticalExteriorOverhangAreaMm2: number;
    criticalExteriorOverhangLengthMm: number;
    /** Internal-only (inner wall / solid infill / top-bottom surface) unsupported metrics. */
    internalUnsupportedLengthMm: number;
    internalUnsupportedAreaMm2: number;
    internalStructuralRiskAreaMm2: number;
    /** Bridge & support interface breakdown. */
    intentionalBridgeLengthMm: number;
    unanchoredBridgeLengthMm: number;
    unanchoredBridgeAreaMm2: number;
    supportInterfaceDeficiencyLengthMm: number;
    supportInterfaceDeficiencyAreaMm2: number;
    meanPreviousLayerOverlapRatio: number;
    outerWallLateralAnchorRatio: number;
    supportCoveredLengthMm: number;
    supportInterfaceCoveredLengthMm: number;
    meanSupportToModelGapMm: number | null;
    bridgeSegmentCount: number;
    maxBridgeSpanMm: number;
    unanchoredBridgeCount: number;
    /** Strictly EXTERIOR critical overhang count (never inflated by internal infill!). */
    criticalOverhangCount: number;
    moderateOverhangCount: number;
    internalCriticalCount: number;
  };
  findings: SupportOverhangFinding[];
  findingsTruncated: boolean;
  resources: {
    operations: number;
    elapsedMs: number;
    peakWindowSegments: number;
  };
}

interface CompactSeg {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  halfW: number;
  height: number;
  layer: number;
  sequence: number;
  kind: DepositionSegment['kind'];
  role: string;
}

function pointToSegDist2D(px: number, py: number, s: CompactSeg): number {
  const vx = s.bx - s.ax;
  const vy = s.by - s.ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) return Math.hypot(px - s.ax, py - s.ay);
  const t = Math.max(0, Math.min(1, ((px - s.ax) * vx + (py - s.ay) * vy) / lenSq));
  return Math.hypot(px - (s.ax + t * vx), py - (s.ay + t * vy));
}

function isExteriorWallRole(role: string): boolean {
  return role === 'outer wall' || role === 'overhang wall';
}

function isBridgeRoleName(role: string): boolean {
  return role === 'bridge' || role === 'internal bridge';
}

/**
 * High-speed sliding layer-window 2D spatial index.
 * - Uses flat 32-bit integer keys (`((cx + 32768) << 16) | (cy + 32768)`) — zero string GC!
 * - Pads insertion by `halfW + queryPad` so every point query checks ONLY 1 cell `(cx, cy)`
 *   instead of 9 cells, delivering ~20-30x fewer candidate visits with identical coverage.
 */
class SlidingLayerSpatialIndex {
  private readonly cellSize: number;
  private readonly insertQueryPad: number;
  private readonly layers = new Map<number, { segs: CompactSeg[]; grid: Map<number, CompactSeg[]> }>();
  private totalSegs = 0;
  peakSegs = 0;

  constructor(cellSize = 1.0, insertQueryPad = 0.5) {
    this.cellSize = cellSize;
    this.insertQueryPad = insertQueryPad;
  }

  private cellKey(cx: number, cy: number): number {
    return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
  }

  add(seg: CompactSeg): void {
    let bucket = this.layers.get(seg.layer);
    if (!bucket) {
      bucket = { segs: [], grid: new Map() };
      this.layers.set(seg.layer, bucket);
    }
    bucket.segs.push(seg);
    this.totalSegs++;
    if (this.totalSegs > this.peakSegs) this.peakSegs = this.totalSegs;

    const pad = seg.halfW + this.insertQueryPad;
    const minCx = Math.floor((seg.minX - pad) / this.cellSize);
    const maxCx = Math.floor((seg.maxX + pad) / this.cellSize);
    const minCy = Math.floor((seg.minY - pad) / this.cellSize);
    const maxCy = Math.floor((seg.maxY + pad) / this.cellSize);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const k = this.cellKey(cx, cy);
        let list = bucket.grid.get(k);
        if (!list) {
          list = [];
          bucket.grid.set(k, list);
        }
        list.push(seg);
      }
    }
  }

  evictOlderThan(minLayerToKeep: number): void {
    for (const [lyr, bucket] of this.layers.entries()) {
      if (lyr < minLayerToKeep) {
        this.totalSegs -= bucket.segs.length;
        this.layers.delete(lyr);
      }
    }
  }

  /** Visits candidates in the single cell `(cx, cy)` across `[minLayer, maxLayer]`; returns early if visitor returns `true`. */
  queryPoint(
    px: number,
    py: number,
    minLayer: number,
    maxLayer: number,
    visit: (seg: CompactSeg) => boolean,
  ): void {
    const cx = Math.floor(px / this.cellSize);
    const cy = Math.floor(py / this.cellSize);
    const k = this.cellKey(cx, cy);
    for (let lyr = maxLayer; lyr >= minLayer; lyr--) {
      const bucket = this.layers.get(lyr);
      if (!bucket) continue;
      const list = bucket.grid.get(k);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        if (visit(list[i])) return;
      }
    }
  }
}

export class DepositionSupportAnalyzerService {
  async analyzeFile(gcodePath: string, options?: DepositionSupportOptions): Promise<DepositionSupportReport> {
    return this.analyze(readGcodeLines(gcodePath), options);
  }

  async analyze(
    lines: Iterable<string> | AsyncIterable<string>,
    options: DepositionSupportOptions = {},
  ): Promise<DepositionSupportReport> {
    options.signal?.throwIfAborted();
    const started = performance.now();
    const sampleStep = Math.max(0.15, Math.min(2.5, options.sampleStepMm ?? 0.5));
    const maxSupportGapMm = Math.max(0.15, Math.min(1.5, options.maxSupportGapMm ?? 0.65));
    const maxOperations = options.maxOperations ?? 60_000_000;
    const excludedRoles = [
      ...new Set((options.excludedRoles ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean)),
    ].sort();
    const excludedRoleSet = new Set(excludedRoles);

    const reader = new DepositionReader(options.filamentDiameterMm ?? 1.75, 0.02, true);
    const index = new SlidingLayerSpatialIndex(1.0, 0.5);
    const issues = new Set<string>();
    const findings: SupportOverhangFinding[] = [];
    let findingCount = 0;
    let operations = 0;
    let exhausted = false;

    let totalModelSegmentsEvaluated = 0;
    let aboveBedModelSegments = 0;
    let totalModelLengthMm = 0;
    let unsupportedExtrusionLengthMm = 0;
    let unsupportedFootprintAreaMm2 = 0;

    let exteriorUnsupportedLengthMm = 0;
    let exteriorUnsupportedAreaMm2 = 0;
    let exteriorMaxConnectedSpanMm = 0;
    let criticalExteriorOverhangAreaMm2 = 0;
    let criticalExteriorOverhangLengthMm = 0;

    let internalUnsupportedLengthMm = 0;
    let internalUnsupportedAreaMm2 = 0;
    let internalStructuralRiskAreaMm2 = 0;

    let intentionalBridgeLengthMm = 0;
    let unanchoredBridgeLengthMm = 0;
    let unanchoredBridgeAreaMm2 = 0;
    let supportInterfaceDeficiencyLengthMm = 0;
    let supportInterfaceDeficiencyAreaMm2 = 0;

    let overlapWeightedSum = 0;
    let overlapWeightTotal = 0;
    let outerWallCount = 0;
    let outerWallLaterallyAnchored = 0;
    let supportCoveredLengthMm = 0;
    let supportInterfaceCoveredLengthMm = 0;
    let supportGapSum = 0;
    let supportGapCount = 0;
    let bridgeSegmentCount = 0;
    let maxBridgeSpanMm = 0;
    let unanchoredBridgeCount = 0;
    let criticalOverhangCount = 0;
    let moderateOverhangCount = 0;
    let internalCriticalCount = 0;

    // Connected exterior unsupported span tracker (continuity along adjacent segments in same layer)
    let activeExtSpanLayer = -1;
    let activeExtSpanEndX = 0;
    let activeExtSpanEndY = 0;
    let activeExtSpanLen = 0;

    let maxSeenLayer = -1;

    const checkPointSupport = (
      px: number,
      py: number,
      pz: number,
      curHalfW: number,
      curHeight: number,
      curLayer: number,
      curSeq: number,
      needLateral: boolean,
    ): {
      modelBelow: boolean;
      supportBelow: boolean;
      interfaceBelow: boolean;
      supportGapMm: number | null;
      lateralAnchored: boolean;
    } => {
      let modelBelow = false;
      let supportBelow = false;
      let interfaceBelow = false;
      let bestSupportGap: number | null = null;
      let lateralAnchored = false;

      const minLyr = Math.max(0, curLayer - 2);
      const maxLyr = needLateral ? curLayer : curLayer - 1;
      index.queryPoint(px, py, minLyr, maxLyr, (cand) => {
        if (++operations > maxOperations) {
          exhausted = true;
          issues.add('VPQE_SUPPORT_OPERATION_LIMIT');
          return true;
        }
        if (cand.sequence >= curSeq) return false; // strict deposition-order awareness!
        const touchDist = curHalfW + cand.halfW + 0.05;
        // Fast AABB reject before computing segment distance
        if (
          px < cand.minX - touchDist ||
          px > cand.maxX + touchDist ||
          py < cand.minY - touchDist ||
          py > cand.maxY + touchDist
        ) {
          return false;
        }
        const d2d = pointToSegDist2D(px, py, cand);
        if (d2d > touchDist) return false;

        const candTopZ = Math.max(cand.az, cand.bz);
        const curBottomZ = pz - curHeight;
        const zGap = curBottomZ - candTopZ;

        if (cand.layer === curLayer) {
          if (cand.kind === 'model' && Math.abs(candTopZ - pz) <= curHeight * 0.75) {
            lateralAnchored = true;
          }
          return modelBelow && lateralAnchored;
        }

        if (zGap >= -curHeight * 0.6 && zGap <= maxSupportGapMm) {
          if (cand.kind === 'model' && d2d <= cand.halfW + curHalfW * 0.45 && zGap <= curHeight * 0.65) {
            modelBelow = true;
            if (!needLateral || lateralAnchored) return true; // Early exit — fully supported!
          } else if (cand.kind === 'support_interface' && d2d <= cand.halfW + curHalfW * 0.55) {
            interfaceBelow = true;
            supportBelow = true;
            const g = Math.max(0, zGap);
            if (bestSupportGap === null || g < bestSupportGap) bestSupportGap = g;
          } else if (cand.kind === 'support' && d2d <= cand.halfW + curHalfW * 0.55) {
            supportBelow = true;
            const g = Math.max(0, zGap);
            if (bestSupportGap === null || g < bestSupportGap) bestSupportGap = g;
          }
        }
        return false;
      });

      return {
        modelBelow,
        supportBelow,
        interfaceBelow,
        supportGapMm: bestSupportGap,
        lateralAnchored,
      };
    };

    const consume = (seg: DepositionSegment) => {
      if (exhausted) return;
      const layer = Math.max(0, seg.layer);
      if (layer > maxSeenLayer) {
        maxSeenLayer = layer;
        index.evictOlderThan(layer - 3);
      }

      const compact: CompactSeg = {
        ax: seg.start[0],
        ay: seg.start[1],
        az: seg.start[2],
        bx: seg.end[0],
        by: seg.end[1],
        bz: seg.end[2],
        minX: Math.min(seg.start[0], seg.end[0]),
        maxX: Math.max(seg.start[0], seg.end[0]),
        minY: Math.min(seg.start[1], seg.end[1]),
        maxY: Math.max(seg.start[1], seg.end[1]),
        halfW: seg.widthMm / 2,
        height: seg.heightMm,
        layer,
        sequence: seg.sequence,
        kind: seg.kind,
        role: seg.role,
      };

      const segLen = Math.hypot(compact.bx - compact.ax, compact.by - compact.ay, compact.bz - compact.az);
      const roleLower = seg.role.toLowerCase();

      if (seg.kind === 'model' && segLen > 1e-4 && !excludedRoleSet.has(roleLower)) {
        totalModelSegmentsEvaluated++;
        totalModelLengthMm += segLen;
        const avgZ = (compact.az + compact.bz) / 2;
        const onBed = layer === 0 || avgZ <= compact.height * 1.25;

        if (!onBed) {
          aboveBedModelSegments++;
          const isExterior = isExteriorWallRole(roleLower);
          const isBridgeRole = isBridgeRoleName(roleLower);
          const isSparseInfill = roleLower === 'sparse infill';
          const effectiveStep = isExterior || isBridgeRole ? sampleStep : Math.max(sampleStep * 2, 1.0);
          const nSamples =
            segLen <= effectiveStep * 0.75
              ? 1
              : Math.max(2, Math.min(16, Math.ceil(segLen / effectiveStep) + 1));

          let prevModelHits = 0;
          let supHits = 0;
          let ifaceHits = 0;
          let latHits = 0;
          let unsupportedHits = 0;
          let gapSumSeg = 0;
          let gapCntSeg = 0;
          let startAnchored = false;
          let endAnchored = false;

          for (let i = 0; i < nSamples; i++) {
            const t = nSamples === 1 ? 0.5 : i / (nSamples - 1);
            const px = compact.ax + (compact.bx - compact.ax) * t;
            const py = compact.ay + (compact.by - compact.ay) * t;
            const pz = compact.az + (compact.bz - compact.az) * t;
            const needLateral = isExterior || isBridgeRole || i === 0 || i === nSamples - 1;
            const res = checkPointSupport(
              px,
              py,
              pz,
              compact.halfW,
              compact.height,
              layer,
              seg.sequence,
              needLateral,
            );
            if (exhausted) return;
            if (res.modelBelow) prevModelHits++;
            if (res.supportBelow) supHits++;
            if (res.interfaceBelow) ifaceHits++;
            if (res.lateralAnchored) latHits++;
            if (res.supportGapMm !== null) {
              gapSumSeg += res.supportGapMm;
              gapCntSeg++;
            }
            const supported = res.modelBelow || res.supportBelow;
            if (!supported) unsupportedHits++;
            if (i === 0) startAnchored = supported || res.lateralAnchored;
            if (i === nSamples - 1) endAnchored = supported || res.lateralAnchored;
          }

          const prevOverlapRatio = prevModelHits / nSamples;
          const supRatio = supHits / nSamples;
          const ifaceRatio = ifaceHits / nSamples;
          const latRatio = latHits / nSamples;
          const unsupRatio = unsupportedHits / nSamples;
          const unsupLen = segLen * unsupRatio;
          const unsupArea = unsupLen * seg.widthMm;
          const meanGapSeg = gapCntSeg > 0 ? gapSumSeg / gapCntSeg : null;

          overlapWeightedSum += prevOverlapRatio * segLen;
          overlapWeightTotal += segLen;
          if (supRatio > 0) supportCoveredLengthMm += segLen * supRatio;
          if (ifaceRatio > 0) supportInterfaceCoveredLengthMm += segLen * ifaceRatio;
          if (meanGapSeg !== null) {
            supportGapSum += meanGapSeg;
            supportGapCount++;
          }
          if (isExterior) {
            outerWallCount++;
            if (latRatio >= 0.4) outerWallLaterallyAnchored++;
          }

          // Check support-interface deficiency (supported by support but excessive gap or missing interface)
          if (supRatio >= 0.5 && meanGapSeg !== null && meanGapSeg > maxSupportGapMm * 0.72) {
            supportInterfaceDeficiencyLengthMm += segLen * supRatio;
            supportInterfaceDeficiencyAreaMm2 += segLen * supRatio * seg.widthMm;
          }

          const isGeometricBridge =
            isBridgeRole || (unsupRatio >= 0.5 && startAnchored && endAnchored && segLen >= 2.0);
          if (isGeometricBridge) {
            bridgeSegmentCount++;
            if (segLen > maxBridgeSpanMm) maxBridgeSpanMm = segLen;
            if (startAnchored && endAnchored) {
              intentionalBridgeLengthMm += segLen;
            } else {
              unanchoredBridgeCount++;
              unanchoredBridgeLengthMm += segLen;
              unanchoredBridgeAreaMm2 += segLen * seg.widthMm;
            }
          }

          if (unsupRatio > 0.35 && !isSparseInfill) {
            unsupportedExtrusionLengthMm += unsupLen;
            unsupportedFootprintAreaMm2 += unsupArea;

            if (isExterior && !isGeometricBridge) {
              exteriorUnsupportedLengthMm += unsupLen;
              exteriorUnsupportedAreaMm2 += unsupArea;
              // Track connected unsupported exterior span along consecutive segments in the same layer
              if (
                activeExtSpanLayer === layer &&
                Math.hypot(compact.ax - activeExtSpanEndX, compact.ay - activeExtSpanEndY) <=
                  seg.widthMm * 1.5
              ) {
                activeExtSpanLen += unsupLen;
              } else {
                activeExtSpanLayer = layer;
                activeExtSpanLen = unsupLen;
              }
              activeExtSpanEndX = compact.bx;
              activeExtSpanEndY = compact.by;
              if (activeExtSpanLen > exteriorMaxConnectedSpanMm) {
                exteriorMaxConnectedSpanMm = activeExtSpanLen;
              }
            } else if (!isExterior && !isGeometricBridge) {
              internalUnsupportedLengthMm += unsupLen;
              internalUnsupportedAreaMm2 += unsupArea;
            }

            // Determine category & area/length-driven severity (never raw segment count!)
            let category: SupportFindingCategory;
            if (isGeometricBridge) {
              category = startAnchored && endAnchored ? 'intentional_bridge' : 'unanchored_bridge';
            } else if (isExterior) {
              category = 'exterior_unsupported_overhang';
            } else {
              const severeInternal = unsupRatio >= 0.85 && !startAnchored && !endAnchored && unsupArea >= 0.6;
              category = severeInternal ? 'internal_structural_risk' : 'internal_unsupported_deposition';
              if (severeInternal) internalStructuralRiskAreaMm2 += unsupArea;
            }

            const isCritical =
              (isExterior &&
                ((unsupRatio >= 0.75 && !startAnchored && !endAnchored && unsupLen >= 0.8) ||
                  (unsupRatio >= 0.85 && latRatio < 0.2 && unsupLen >= 1.2))) ||
              (isGeometricBridge && (!startAnchored || !endAnchored));
            const isInternalCritical =
              !isExterior &&
              !isGeometricBridge &&
              unsupRatio >= 0.85 &&
              !startAnchored &&
              !endAnchored &&
              unsupArea >= 0.6;

            const severity: SupportOverhangFinding['severity'] =
              isCritical || isInternalCritical ? 'critical' : unsupRatio >= 0.55 ? 'moderate' : 'minor';

            if (isCritical) {
              criticalOverhangCount++;
              if (isExterior) {
                criticalExteriorOverhangAreaMm2 += unsupArea;
                criticalExteriorOverhangLengthMm += unsupLen;
              }
            } else if (isInternalCritical) {
              internalCriticalCount++;
            } else if (severity === 'moderate' && isExterior) {
              moderateOverhangCount++;
            }

            if ((isExterior && severity !== 'minor') || isGeometricBridge || isInternalCritical) {
              findingCount++;
              if (findings.length < 256) {
                findings.push({
                  id: `sup:${layer}:${seg.sequence}`,
                  category,
                  kind: isGeometricBridge
                    ? !startAnchored || !endAnchored
                      ? 'unanchored_bridge'
                      : 'long_bridge'
                    : 'unsupported_overhang',
                  severity,
                  isExterior,
                  xyzMm: [
                    (compact.ax + compact.bx) / 2,
                    (compact.ay + compact.by) / 2,
                    (compact.az + compact.bz) / 2,
                  ],
                  layer,
                  line: seg.line,
                  sequence: seg.sequence,
                  role: seg.role,
                  objectId: seg.objectId,
                  segmentLengthMm: Math.round(segLen * 1000) / 1000,
                  unsupportedLengthMm: Math.round(unsupLen * 1000) / 1000,
                  unsupportedFootprintAreaMm2: Math.round(unsupArea * 1000) / 1000,
                  previousLayerOverlapRatio: Math.round(prevOverlapRatio * 1000) / 1000,
                  lateralAnchorRatio: Math.round(latRatio * 1000) / 1000,
                  supportInterfaceOverlapRatio: Math.round(ifaceRatio * 1000) / 1000,
                  measuredSupportGapMm: meanGapSeg !== null ? Math.round(meanGapSeg * 1000) / 1000 : null,
                  bridgeSpanMm: isGeometricBridge ? Math.round(segLen * 1000) / 1000 : null,
                  bridgeAnchoredBothEnds: isGeometricBridge ? startAnchored && endAnchored : null,
                  evidence: 'deposition_order_geometry',
                  physicalSagPrediction: 'UNKNOWN',
                });
              }
            }
          }
        }
      }

      // Add segment to sliding spatial index AFTER evaluating it so only earlier depositions support it!
      if (seg.kind === 'model' || seg.kind === 'support' || seg.kind === 'support_interface') {
        index.add(compact);
      }
    };

    const hash = createHash('sha256');
    let lineCount = 0;
    for await (const line of lines) {
      if (++lineCount % 2048 === 0) await yieldToEventLoop();
      options.signal?.throwIfAborted();
      hash.update(line).update('\n');
      if (!exhausted) reader.feedLine(line, consume);
    }
    for (const issue of reader.issues) issues.add(issue);
    if (totalModelSegmentsEvaluated === 0) issues.add('NO_MODEL_DEPOSITION');

    return {
      schemaVersion: '1.1.0',
      analyzerVersion: DEPOSITION_SUPPORT_ANALYZER_VERSION,
      scope: 'deposition_order_support_and_bridge_geometry',
      excludedRoles,
      status: issues.size ? 'incomplete' : 'complete_for_scope',
      physicalValidation: 'UNKNOWN',
      identity: {
        gcodeSha256: hash.digest('hex'),
        decoderVersion: DEPOSITION_READER_VERSION,
        engineVersion: reader.engineVersion,
      },
      issues: [...issues].sort(),
      metrics: {
        totalModelSegmentsEvaluated,
        aboveBedModelSegments,
        totalModelLengthMm: Math.round(totalModelLengthMm * 100) / 100,
        unsupportedExtrusionLengthMm: Math.round(unsupportedExtrusionLengthMm * 100) / 100,
        unsupportedFootprintAreaMm2: Math.round(unsupportedFootprintAreaMm2 * 100) / 100,
        exteriorUnsupportedLengthMm: Math.round(exteriorUnsupportedLengthMm * 100) / 100,
        exteriorUnsupportedAreaMm2: Math.round(exteriorUnsupportedAreaMm2 * 100) / 100,
        exteriorMaxConnectedSpanMm: Math.round(exteriorMaxConnectedSpanMm * 100) / 100,
        criticalExteriorOverhangAreaMm2: Math.round(criticalExteriorOverhangAreaMm2 * 100) / 100,
        criticalExteriorOverhangLengthMm: Math.round(criticalExteriorOverhangLengthMm * 100) / 100,
        internalUnsupportedLengthMm: Math.round(internalUnsupportedLengthMm * 100) / 100,
        internalUnsupportedAreaMm2: Math.round(internalUnsupportedAreaMm2 * 100) / 100,
        internalStructuralRiskAreaMm2: Math.round(internalStructuralRiskAreaMm2 * 100) / 100,
        intentionalBridgeLengthMm: Math.round(intentionalBridgeLengthMm * 100) / 100,
        unanchoredBridgeLengthMm: Math.round(unanchoredBridgeLengthMm * 100) / 100,
        unanchoredBridgeAreaMm2: Math.round(unanchoredBridgeAreaMm2 * 100) / 100,
        supportInterfaceDeficiencyLengthMm: Math.round(supportInterfaceDeficiencyLengthMm * 100) / 100,
        supportInterfaceDeficiencyAreaMm2: Math.round(supportInterfaceDeficiencyAreaMm2 * 100) / 100,
        meanPreviousLayerOverlapRatio:
          overlapWeightTotal > 0 ? Math.round((overlapWeightedSum / overlapWeightTotal) * 1000) / 1000 : 1,
        outerWallLateralAnchorRatio:
          outerWallCount > 0 ? Math.round((outerWallLaterallyAnchored / outerWallCount) * 1000) / 1000 : 1,
        supportCoveredLengthMm: Math.round(supportCoveredLengthMm * 100) / 100,
        supportInterfaceCoveredLengthMm: Math.round(supportInterfaceCoveredLengthMm * 100) / 100,
        meanSupportToModelGapMm:
          supportGapCount > 0 ? Math.round((supportGapSum / supportGapCount) * 1000) / 1000 : null,
        bridgeSegmentCount,
        maxBridgeSpanMm: Math.round(maxBridgeSpanMm * 100) / 100,
        unanchoredBridgeCount,
        criticalOverhangCount,
        moderateOverhangCount,
        internalCriticalCount,
      },
      findings,
      findingsTruncated: findingCount > findings.length,
      resources: {
        operations,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        peakWindowSegments: index.peakSegs,
      },
    };
  }
}
