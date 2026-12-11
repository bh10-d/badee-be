import type { AnalyzableGcodeResult as GcodeParseResult } from './gcode-analyzer.util';
import type { RefinementStrategyProposal } from './refinement-strategy-advisor';

export interface PrinterTunedProfileRecord {
  optimalNozzleTemp?: number | null;
  optimalBedTemp?: number | null;
  optimalFlowRatio?: number | null;
  optimalTopFlowRatio?: number | null;
  optimalPaK?: number | null;
  optimalRetractLen?: number | null;
  optimalRetractSpeed?: number | null;
  optimalOuterSpeed?: number | null;
  optimalOuterAccel?: number | null;
  optimalJerk?: number | null;
}

type ParamMap = Record<string, string | number | boolean | undefined>;

export type QualitySeverity = 'high' | 'medium' | 'low';

export interface QualityParamPatch {
  scope: 'process' | 'filament' | 'machine';
  key: string;
  label: string;
  from: string | number | boolean;
  to: string | number | boolean;
  unit?: string;
  /** Structured explanation for UI tooltips & future AI Agent audit logs */
  reason?: string;
  /** Provenance tagging for Tier 2 factory_verified knowledge patches & UI citation badges */
  source?: 'solver' | 'calibrated' | 'knowledge_verified';
  sourceKnowledgeId?: string | null;
  sourceTitle?: string;
  sourceTrustLevel?: 'factory_verified';
}

export interface HardwareSafetyAlert {
  id: string;
  severity: 'critical' | 'warning';
  code:
    | 'open_frame_high_temp_material'
    | 'abrasive_on_soft_nozzle'
    | 'tpu_volumetric_exceeded'
    | 'tpu_ams_incompatible'
    | 'knowledge_hardware_warning';
  title: string;
  detail: string;
  citation: {
    entryId: string | null;
    title: string;
    trustLevel: 'factory_verified';
  };
  suggestedPatches: QualityParamPatch[];
}

export interface RelatedKnowledgeReference {
  id: string;
  title: string;
  summary: string;
  entryType: string;
  trustLevel: 'community' | 'factory_verified';
  authorCredit: string;
  sourceUrl: string | null;
  matchedTags: string[];
  matchReason: string;
}

export interface ReferencePrintComparison {
  sampleId: string;
  title: string;
  outcome: 'pass';
  printerBrand: string;
  printerModel: string;
  materialCode: string;
  filamentBrand: string;
  layerHeightMm: number | null;
  nozzleTempC: number | null;
  bedTempC: number | null;
  outerWallSpeedMmS: number | null;
  analyzerScore: number | null;
  reviewedAt: string | null;
  similarityScore: number;
  matchReasons: string[];
  deltas: {
    nozzleTempDeltaC: number | null;
    bedTempDeltaC: number | null;
    outerWallSpeedDeltaMmS: number | null;
    layerHeightDeltaMm: number | null;
  };
  keyNote: string | null;
}

export interface KnowledgeDiagnosisContext {
  brand: string;
  model: string;
  materialCode: string;
  nozzleType: string;
  activeDefectTags: string[];
  factoryVerifiedMatched: number;
  communityMatched: number;
}

export interface ExposedTopSlopeZone {
  startLayer: number;
  endLayer: number;
  zStartMm: number;
  zEndMm: number;
  layerCount: number;
  topSegments: number;
  shortStrokeRatio: number;
  avgStrokeMm: number;
}

export interface RecommendedHeightRange {
  minZMm: number;
  maxZMm: number;
  startLayer: number;
  endLayer: number;
  reason: string;
  overrides: Record<string, string | number | boolean>;
}

export interface SlopeOverlapAnalysis {
  layerHeightMm: number;
  outerWallLineWidthMm: number;
  wallLoops: number;
  onlyOneWallTop: boolean;
  topSurfacePattern: string;
  infillWallOverlapPct: number;
  /** Minimum slope angle (from horizontal) that 1 outer wall width fully covers without exposing inner/top */
  singleWallCoveredAngleDeg: number;
  /** Horizontal step-over ΔXY (mm) per layer at a typical 12° shallow curved shoulder/sleeve */
  stepOverAt12DegMm: number;
  geometryClass: 'organic_curved' | 'mechanical_flat' | 'mixed';
  hasTreeSupport: boolean;
}

export interface QualityIssue {
  id: string;
  category:
    | 'stair_stepping'
    | 'shallow_slope_top_exposure'
    | 'speed_banding'
    | 'overhang_sag'
    | 'seam_pitting'
    | 'bed_adhesion'
    | 'pinhole_flow'
    | 'heat_soak'
    | 'stringing_crossing';
  severity: QualitySeverity;
  title: string;
  detail: string;
  /** 1-based layer number to jump to in 3D Preview */
  jumpLayer: number;
  layerSpanLabel: string;
  scorePenalty: number;
  patches: QualityParamPatch[];
}

/**
 * LAYER 1: Normalized geometric, kinematic, and thermal feature vector extracted directly from G-code + active config.
 * Designed as a stable, machine-readable contract for both deterministic solvers and future AI Agents.
 */
export interface PrintFeatureVector {
  totalLayers: number;
  sizeMm: { x: number; y: number; z: number };
  slendernessRatio: number;
  layerHeightMm: number;
  wallLoops: number;
  wallGenerator: string;
  wallSequence: string;
  materialType: string;
  nozzleTempC: number;
  flowRatio: number;
  seamPosition: string;
  seamGapPct: number;
  outerWallSpeedMin: number;
  outerWallSpeedMax: number;
  outerWallSpeedSwingRatio: number;
  outerWallAccel: number;
  outerWallJerk: number;
  innerWallSpeed: number;
  sparseInfillSpeed: number;
  infillDensityPct: number;
  infillPattern: string;
  infillCombination: boolean;
  preciseOuterWall: boolean;
  adaptiveLayerHeight: boolean;
  reduceCrossingWall: boolean;
  retractLenMm: number;
  retractSpeedMmS: number;
  retractMinTravelMm: number;
  zHopMm: number;
  zHopType: string;
  wipeEnabled: boolean;
  slowDownLayerTimeSec: number;
  slowDownMinSpeedMmS: number;
  supportTopZDistanceMm: number;
  supportStyle: string;
  supportOnBuildPlateOnly: boolean;
  brimType: string;
  brimWidthMm: number;
  // Toolpath telemetry signals
  exposedSlopeLayers: number;
  exposedSlopeRatio: number;
  worstSlopeLayer: number;
  firstSlopeLayer: number;
  lastSlopeLayer: number;
  gapInfillRatio: number;
  overhangSegCount: number;
  overhangRatio: number;
  worstOverhangLayer: number;
  supportRatio: number;
  travelPercent: number;
  shortLayerStreak: number;
  shortLayerStart: number;
  shortLayerEnd: number;
  speedJumpLayer: number;
  /** Ratio of fine/short outer-wall segments (< 1.2mm) indicating intricate sculpture/face details */
  fineDetailRatio: number;
  // Shallow-slope & top-surface geometry signals
  onlyOneWallTop: boolean;
  topSurfacePattern: string;
  outerWallLineWidthMm: number;
  topSurfaceLineWidthMm: number;
  infillWallOverlapPct: number;
  topSurfaceFlowRatio: number;
  hasTreeSupport: boolean;
  exposedMidTopSurfaceLayers: number;
  midTopSurfaceSegCount: number;
  midTopShortStrokeRatio: number;
  midTopAvgStrokeMm: number;
  exposedTopZones: ExposedTopSlopeZone[];
  geometryClass: 'organic_curved' | 'mechanical_flat' | 'mixed';
}

/** Multi-axis diagnostic sub-scores (0–100) used by UI bars & AI Agent objective evaluation */
export interface QualitySubScores {
  glossAndSheen: number;
  detailSharpness: number;
  antiPitting: number;
  antiStringing: number;
  supportAndOverhang: number;
  speedEfficiency: number;
}

/** Hardware safety envelope enforced on ALL synthesized or AI-proposed parameter patches */
export interface MachineEnvelope {
  machineLabel: string;
  nozzleMm: number;
  zStepMm: number;
  standardLayerHeights: number[];
  minLayerH: number;
  maxLayerH: number;
  isDirectDrive: boolean;
  maxRetractMm: number;
  maxRetractSpeedMmS: number;
  maxOuterSpeedMmS: number;
  maxInnerSpeedMmS: number;
  maxOuterAccelMmS2: number;
  maxDefaultAccelMmS2: number;
  maxJerkMmS: number;
  minNozzleTempC: number;
  maxNozzleTempC: number;
  maxBedTempC: number;
  maxVolumetricMm3S: number;
}

/** Weighted goal vector driving continuous parameter synthesis (callable by UI presets OR an AI Agent) */
export interface OptimizationGoal {
  id: 'balanced' | 'ultra_fine' | 'glossy' | 'custom';
  /** 0..1 priority weights */
  speedWeight: number;
  glossWeight: number;
  detailWeight: number;
  antiStringingWeight: number;
  strengthWeight: number;
}

export interface AgentDiagnosticSnapshot {
  schemaVersion: '1.0';
  envelope: MachineEnvelope;
  features: PrintFeatureVector;
  subScores: QualitySubScores;
  overallScore: number;
  geometryClass: 'organic_curved' | 'mechanical_flat' | 'mixed';
  slopeOverlapAnalysis: SlopeOverlapAnalysis;
  exposedTopZones: ExposedTopSlopeZone[];
  recommendedHeightRanges: RecommendedHeightRange[];
  refinementStrategies?: RefinementStrategyProposal[];
  issues: Array<
    Pick<QualityIssue, 'id' | 'category' | 'severity' | 'jumpLayer' | 'layerSpanLabel' | 'scorePenalty'>
  >;
}

export interface PrintQualityReport {
  score: number;
  grade: 'excellent' | 'good' | 'fair' | 'risk';
  gradeLabel: string;
  machineLimitSummary: string;
  subScores: QualitySubScores;
  features: PrintFeatureVector;
  envelope: MachineEnvelope;
  issues: QualityIssue[];
  /** Goal-synthesized machine-safe patch plans */
  balancedPatches: QualityParamPatch[];
  ultraFinePatches: QualityParamPatch[];
  glossyPatches: QualityParamPatch[];
  /** Backward-compatible alias for balancedPatches */
  allPatches: QualityParamPatch[];
  /** Surgical Z-band height-range modifiers recommended for localized shallow curved top slopes */
  recommendedHeightRanges: RecommendedHeightRange[];
  /** Independent, safety-gated refinement strategy proposals (localized fine Z-bands / statue reorient) */
  refinementStrategies?: RefinementStrategyProposal[];
  /** Physics-based slope step-over & wall coverage summary */
  slopeOverlapAnalysis: SlopeOverlapAnalysis;
  /** Tier 1: Hardware safety alerts from factory_verified knowledge (always enabled) */
  safetyAlerts: HardwareSafetyAlert[];
  /** Tier 2: Actionable patches from factory_verified knowledge (Hardware Safety Gate clamped) */
  knowledgePatches: QualityParamPatch[];
  /** Tier 2 (read-only): Community knowledge references matching machine/material/defects */
  relatedReferences: RelatedKnowledgeReference[];
  /** Tier 3: Top 1-2 latest QC-PASS reference prints for the exact machine + material */
  referencePrints: ReferencePrintComparison[];
  /** Metadata summarizing knowledge & dataset context */
  knowledgeContext?: KnowledgeDiagnosisContext;
  /** Ready-to-serialize JSON snapshot for future AI Agent tool calls */
  agentSnapshot: AgentDiagnosticSnapshot;
  metrics: {
    layerHeightMm: number;
    wallLoops: number;
    outerWallSpeedMin: number;
    outerWallSpeedMax: number;
    overhangSegCount: number;
    exposedSlopeLayers: number;
    travelPercent: number;
  };
}

export const PRESET_GOALS: Record<'balanced' | 'ultra_fine' | 'glossy', OptimizationGoal> = {
  balanced: {
    id: 'balanced',
    speedWeight: 0.85,
    glossWeight: 0.55,
    detailWeight: 0.6,
    antiStringingWeight: 0.85,
    strengthWeight: 0.7,
  },
  ultra_fine: {
    id: 'ultra_fine',
    speedWeight: 0.4,
    glossWeight: 0.7,
    detailWeight: 0.9,
    antiStringingWeight: 0.9,
    strengthWeight: 0.7,
  },
  glossy: {
    id: 'glossy',
    speedWeight: 0.15,
    glossWeight: 1.0,
    detailWeight: 0.95,
    antiStringingWeight: 0.95,
    strengthWeight: 0.65,
  },
};

function numParam(map: ParamMap, key: string, fallback: number): number {
  const v = map[key];
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(String(v).replace(/%$/, ''));
  return Number.isFinite(n) ? n : fallback;
}

function strParam(map: ParamMap, key: string, fallback: string): string {
  const v = map[key];
  if (v === undefined || v === null || v === '') return fallback;
  return String(v);
}

function boolParam(map: ParamMap, key: string, fallback: boolean): boolean {
  const v = map[key];
  if (v === undefined || v === null) return fallback;
  return v === true || v === 'true' || v === '1' || v === 1;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function snapToLadder(desired: number, ladder: number[]): number {
  return ladder.reduce((best, cand) => (Math.abs(cand - desired) < Math.abs(best - desired) ? cand : best));
}

/** Resolves strict hardware safety bounds for the target printer */
export function resolveMachineEnvelope(brand: string, model: string, machine: ParamMap): MachineEnvelope {
  const b = brand.toLowerCase();
  const m = model.toLowerCase();
  const nozzleMm = clamp(numParam(machine, 'nozzle_diameter', 0.4), 0.2, 1.0);
  const zStepMm = 0.04;
  const standardLayerHeights =
    Math.abs(nozzleMm - 0.4) < 0.05
      ? [0.08, 0.12, 0.16, 0.2, 0.24, 0.28]
      : [0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((f) => Math.round((nozzleMm * f) / zStepMm) * zStepMm);

  if (b === 'anycubic' || m.includes('kobra')) {
    return {
      machineLabel: 'Anycubic Kobra X',
      nozzleMm,
      zStepMm,
      standardLayerHeights,
      minLayerH: standardLayerHeights[0],
      maxLayerH: standardLayerHeights[standardLayerHeights.length - 1],
      isDirectDrive: true,
      maxRetractMm: 1.0,
      maxRetractSpeedMmS: 50,
      maxOuterSpeedMmS: 200,
      maxInnerSpeedMmS: 300,
      maxOuterAccelMmS2: 3500,
      maxDefaultAccelMmS2: 6500,
      maxJerkMmS: 20,
      minNozzleTempC: 185,
      maxNozzleTempC: 300,
      maxBedTempC: 100,
      maxVolumetricMm3S: 13,
    };
  }
  if (b === 'bambu' || m === 'a1' || m === 'a1-mini') {
    const isASeries = m === 'a1' || m === 'a1-mini' || m === 'a2l';
    const isHSeries = m.startsWith('h2') || m.startsWith('h3');
    return {
      machineLabel: `Bambu Lab ${(m || 'A1').toUpperCase()}`,
      nozzleMm,
      zStepMm,
      standardLayerHeights,
      minLayerH: standardLayerHeights[0],
      maxLayerH: standardLayerHeights[standardLayerHeights.length - 1],
      isDirectDrive: true,
      maxRetractMm: 0.8,
      maxRetractSpeedMmS: 45,
      maxOuterSpeedMmS: isASeries ? 200 : 250,
      maxInnerSpeedMmS: isASeries ? 300 : 350,
      maxOuterAccelMmS2: isASeries ? 5000 : 6000,
      maxDefaultAccelMmS2: isASeries ? 10000 : 12000,
      maxJerkMmS: 15,
      minNozzleTempC: 185,
      maxNozzleTempC: isHSeries ? 350 : m === 'x1e' ? 320 : 300,
      maxBedTempC: m === 'a1-mini' ? 80 : isASeries ? 100 : isHSeries || m === 'x1e' ? 120 : 110,
      maxVolumetricMm3S: isHSeries ? 32 : 22,
    };
  }
  if (b === 'elegoo' || m.includes('cc')) {
    return {
      machineLabel: m.includes('cc1') ? 'Elegoo Centauri Carbon 1' : 'Elegoo Centauri Carbon 2',
      nozzleMm,
      zStepMm,
      standardLayerHeights,
      minLayerH: standardLayerHeights[0],
      maxLayerH: standardLayerHeights[standardLayerHeights.length - 1],
      isDirectDrive: true,
      maxRetractMm: 1.0,
      maxRetractSpeedMmS: 60,
      maxOuterSpeedMmS: 250,
      maxInnerSpeedMmS: 320,
      maxOuterAccelMmS2: 5000,
      maxDefaultAccelMmS2: 10000,
      maxJerkMmS: 20,
      minNozzleTempC: 185,
      maxNozzleTempC: 320,
      maxBedTempC: 110,
      maxVolumetricMm3S: 28,
    };
  }
  if (b === 'flashforge' || m.includes('creator-5') || m.includes('ad5m')) {
    const isPro = m.includes('pro');
    return {
      machineLabel: isPro ? 'FlashForge Creator 5 Pro' : 'FlashForge Creator 5',
      nozzleMm,
      zStepMm,
      standardLayerHeights,
      minLayerH: standardLayerHeights[0],
      maxLayerH: standardLayerHeights[standardLayerHeights.length - 1],
      isDirectDrive: true,
      maxRetractMm: 1.0,
      maxRetractSpeedMmS: 60,
      maxOuterSpeedMmS: 250,
      maxInnerSpeedMmS: 320,
      maxOuterAccelMmS2: 6000,
      maxDefaultAccelMmS2: 15000,
      maxJerkMmS: 20,
      minNozzleTempC: 185,
      maxNozzleTempC: 300,
      maxBedTempC: 110,
      maxVolumetricMm3S: 32,
    };
  }
  return {
    machineLabel: `${brand} ${model}`.trim() || 'Generic Printer',
    nozzleMm,
    zStepMm,
    standardLayerHeights,
    minLayerH: standardLayerHeights[0],
    maxLayerH: standardLayerHeights[standardLayerHeights.length - 1],
    isDirectDrive: true,
    maxRetractMm: 1.2,
    maxRetractSpeedMmS: 45,
    maxOuterSpeedMmS: 150,
    maxInnerSpeedMmS: 220,
    maxOuterAccelMmS2: 3000,
    maxDefaultAccelMmS2: 5000,
    maxJerkMmS: 15,
    minNozzleTempC: 185,
    maxNozzleTempC: 260,
    maxBedTempC: 100,
    maxVolumetricMm3S: 18,
  };
}

/**
 * LAYER 1: Extracts full normalized PrintFeatureVector from parsed G-code and active profile maps.
 */
export function extractPrintFeatures(
  gcode: GcodeParseResult,
  process: ParamMap,
  filament: ParamMap,
  machine: ParamMap,
  envelope: MachineEnvelope,
): PrintFeatureVector {
  const totalLayers = gcode.layers.length;
  const curOuterSpeed = Math.round(numParam(process, 'outer_wall_speed', envelope.maxOuterSpeedMmS));

  let exposedSlopeLayers = 0;
  let worstSlopeLayer = Math.max(1, Math.min(totalLayers, 4));
  let worstSlopeRatio = 0;
  let firstSlopeLayer = 0;
  let lastSlopeLayer = 0;

  let outerWallSpeedMin = Infinity;
  let outerWallSpeedMax = 0;
  let prevLayerOuterAvg = 0;
  let biggestSpeedJump = 0;
  let speedJumpLayer = Math.max(1, Math.floor(totalLayers / 2));

  let overhangSegCount = 0;
  let worstOverhangLayer = Math.max(1, Math.floor(totalLayers / 2));
  let worstOverhangCount = 0;
  let totalWallSegs = 0;
  let totalOuterSegs = 0;
  let fineOuterSegs = 0;
  let gapInfillSegs = 0;
  let supportSegs = 0;
  let totalExtrudeSegs = 0;

  let shortLayerStreak = 0;
  let maxShortLayerStreak = 0;
  let shortLayerStart = 0;
  let bestShortStart = 0;
  let bestShortEnd = 0;

  let midTopSurfaceSegCount = 0;
  let midTopShortSegCount = 0;
  let midTopStrokeLenSum = 0;
  const midTopLayerRecs: Array<{
    layer: number;
    z: number;
    segs: number;
    shortSegs: number;
    lenSum: number;
  }> = [];

  for (let i = 0; i < totalLayers; i++) {
    const layerArr = gcode.layers[i];
    const roles = gcode.layerRoleIds[i];
    const speeds = gcode.layerSpeeds[i];
    if (!roles || roles.length === 0) continue;

    let outerSegs = 0;
    let outerSpeedSum = 0;
    let slopeFillSegs = 0;
    let layerTopSegs = 0;
    let layerTopShortSegs = 0;
    let layerTopLenSum = 0;
    let layerOverhangs = 0;
    let layerEstSec = 0;

    for (let s = 0; s < roles.length; s++) {
      const r = roles[s];
      totalExtrudeSegs++;
      let dist = 0;
      if (layerArr && s * 6 + 4 < layerArr.length) {
        const b = s * 6;
        dist = Math.hypot(layerArr[b + 3] - layerArr[b], layerArr[b + 4] - layerArr[b + 1]);
        layerEstSec += dist / Math.max(8, speeds ? speeds[s] : 60);
      }
      if (r === 0) {
        outerSegs++;
        totalWallSegs++;
        totalOuterSegs++;
        if (dist > 0.02 && dist < 1.2) fineOuterSegs++;
        outerSpeedSum += speeds ? speeds[s] : curOuterSpeed;
      } else if (r === 1) {
        totalWallSegs++;
      } else if (r === 2 || r === 7 || r === 8) {
        layerOverhangs++;
        overhangSegCount++;
      } else if (r === 4) {
        slopeFillSegs++;
      } else if (r === 5) {
        slopeFillSegs++;
        layerTopSegs++;
        layerTopLenSum += dist;
        if (dist > 0.01 && dist < 2.5) layerTopShortSegs++;
      } else if (r === 9) {
        gapInfillSegs++;
      } else if (r === 10 || r === 11) {
        supportSegs++;
      }
    }

    const fullTop = gcode.layerTopSurfaceFull?.[i];
    const effTopSegs = fullTop ? fullTop.segs : layerTopSegs;
    const effTopShortSegs = fullTop ? fullTop.shortSegs : layerTopShortSegs;
    const effTopLenSum = fullTop ? fullTop.lenSum : layerTopLenSum;
    const effOuterSegs = fullTop?.outerSegs !== undefined ? fullTop.outerSegs : outerSegs;
    const effSlopeFillSegs = fullTop?.slopeFillSegs !== undefined ? fullTop.slopeFillSegs : slopeFillSegs;
    const effLayerSec =
      gcode.layerTimesSec && gcode.layerTimesSec[i] !== undefined ? gcode.layerTimesSec[i] : layerEstSec;
    const isObjectLayer = gcode.layerHasObject ? gcode.layerHasObject[i] !== false : true;

    if (i >= 3 && i < totalLayers - 5 && effTopSegs >= 3) {
      midTopSurfaceSegCount += effTopSegs;
      midTopShortSegCount += effTopShortSegs;
      midTopStrokeLenSum += effTopLenSum;
      const zVal =
        gcode.layerZ?.[i] ?? Math.round((i + 1) * numParam(process, 'layer_height', 0.2) * 100) / 100;
      midTopLayerRecs.push({
        layer: i + 1,
        z: zVal,
        segs: effTopSegs,
        shortSegs: effTopShortSegs,
        lenSum: effTopLenSum,
      });
    }

    if (isObjectLayer && i >= 5 && effLayerSec > 0.1 && effLayerSec < 6.0) {
      if (shortLayerStreak === 0) shortLayerStart = i + 1;
      shortLayerStreak++;
      if (shortLayerStreak > maxShortLayerStreak) {
        maxShortLayerStreak = shortLayerStreak;
        bestShortStart = shortLayerStart;
        bestShortEnd = i + 1;
      }
    } else if (isObjectLayer) {
      shortLayerStreak = 0;
    }

    if (i >= 3 && i < totalLayers - 3 && effOuterSegs >= 6) {
      const ratio = effSlopeFillSegs / effOuterSegs;
      if (ratio >= 0.35) {
        exposedSlopeLayers++;
        if (firstSlopeLayer === 0) firstSlopeLayer = i + 1;
        lastSlopeLayer = i + 1;
        if (ratio > worstSlopeRatio) {
          worstSlopeRatio = ratio;
          worstSlopeLayer = i + 1;
        }
      }
    }

    if (outerSegs >= 6) {
      const avgSpd = outerSpeedSum / outerSegs;
      if (avgSpd < outerWallSpeedMin) outerWallSpeedMin = avgSpd;
      if (avgSpd > outerWallSpeedMax) outerWallSpeedMax = avgSpd;
      if (prevLayerOuterAvg > 0) {
        const jump = Math.abs(avgSpd - prevLayerOuterAvg);
        if (jump > biggestSpeedJump) {
          biggestSpeedJump = jump;
          speedJumpLayer = i + 1;
        }
      }
      prevLayerOuterAvg = avgSpd;
    }

    if (layerOverhangs > worstOverhangCount) {
      worstOverhangCount = layerOverhangs;
      worstOverhangLayer = i + 1;
    }
  }

  if (!Number.isFinite(outerWallSpeedMin)) outerWallSpeedMin = curOuterSpeed;
  if (outerWallSpeedMax === 0) outerWallSpeedMax = curOuterSpeed;
  const minFootprint = Math.min(gcode.sizeMm.x || 999, gcode.sizeMm.y || 999);

  // Cluster mid-body exposed Top Surface layers within 2.4mm of Z (or <= 4 layers) into contiguous Z-bands
  // so multi-part curved ridges on the same anatomical feature (e.g. center wrist + sleeves) unify cleanly.
  const exposedTopZones: ExposedTopSlopeZone[] = [];
  for (const rec of midTopLayerRecs) {
    const prev = exposedTopZones[exposedTopZones.length - 1];
    if (prev && (rec.layer - prev.endLayer <= 4 || Math.abs(rec.z - prev.zEndMm) <= 2.4)) {
      const prevShort = prev.shortStrokeRatio * prev.topSegments;
      const prevLen = prev.avgStrokeMm * prev.topSegments;
      const nextSegs = prev.topSegments + rec.segs;
      prev.endLayer = rec.layer;
      prev.zEndMm = Math.round(rec.z * 100) / 100;
      prev.layerCount += 1;
      prev.topSegments = nextSegs;
      prev.shortStrokeRatio = Math.round(((prevShort + rec.shortSegs) / Math.max(1, nextSegs)) * 1000) / 1000;
      prev.avgStrokeMm = Math.round(((prevLen + rec.lenSum) / Math.max(1, nextSegs)) * 100) / 100;
    } else {
      exposedTopZones.push({
        startLayer: rec.layer,
        endLayer: rec.layer,
        zStartMm: Math.round(rec.z * 100) / 100,
        zEndMm: Math.round(rec.z * 100) / 100,
        layerCount: 1,
        topSegments: rec.segs,
        shortStrokeRatio: Math.round((rec.shortSegs / Math.max(1, rec.segs)) * 1000) / 1000,
        avgStrokeMm: Math.round((rec.lenSum / Math.max(1, rec.segs)) * 100) / 100,
      });
    }
  }
  exposedTopZones.sort((a, b) => {
    // Prioritize sustained multi-layer curved slope zones (e.g. folded sleeves/shoulders)
    // ahead of thin 1–2 layer bevel rings
    const scoreA =
      a.topSegments * Math.min(4, Math.sqrt(Math.max(1, a.layerCount))) * (0.5 + a.shortStrokeRatio);
    const scoreB =
      b.topSegments * Math.min(4, Math.sqrt(Math.max(1, b.layerCount))) * (0.5 + b.shortStrokeRatio);
    return scoreB - scoreA;
  });
  const topZones = exposedTopZones.slice(0, 3);

  const fineDetailRatio = fineOuterSegs / Math.max(1, totalOuterSegs);
  const exposedSlopeRatio = totalLayers > 6 ? exposedSlopeLayers / (totalLayers - 6) : 0;
  const midTopShortStrokeRatio =
    midTopSurfaceSegCount > 0 ? Math.round((midTopShortSegCount / midTopSurfaceSegCount) * 1000) / 1000 : 0;
  const midTopAvgStrokeMm =
    midTopSurfaceSegCount > 0 ? Math.round((midTopStrokeLenSum / midTopSurfaceSegCount) * 100) / 100 : 0;
  const exposedMidTopSurfaceLayers = midTopLayerRecs.length;

  // Phase 5.2: Compute supportRatio by MATERIAL MASS (not segment count, which over-inflates tree supports by ~2x!)
  const supportMassGrams = (gcode.featureStats ?? [])
    .filter((s) => s.roleId === 10 || s.roleId === 11)
    .reduce((sum, s) => sum + s.filamentGrams, 0);
  const totalMassGrams = (gcode.featureStats ?? []).reduce((sum, s) => sum + s.filamentGrams, 0);
  const supportRatio =
    totalMassGrams > 0
      ? Math.round((supportMassGrams / totalMassGrams) * 10000) / 10000
      : supportSegs / Math.max(1, totalExtrudeSegs);
  const supportOn = boolParam(process, 'enable_support', false) || supportRatio > 0.005;
  const supportTypeStr = strParam(process, 'support_type', 'normal(auto)').toLowerCase();
  const hasTreeSupport = supportOn && (supportTypeStr.includes('tree') || supportTypeStr.includes('organic'));

  const geometryClass: PrintFeatureVector['geometryClass'] =
    (midTopSurfaceSegCount >= 25 && midTopShortStrokeRatio >= 0.45) ||
    (fineDetailRatio >= 0.3 && exposedMidTopSurfaceLayers >= 4) ||
    (exposedSlopeRatio >= 0.08 && midTopAvgStrokeMm > 0 && midTopAvgStrokeMm < 3.2)
      ? 'organic_curved'
      : midTopSurfaceSegCount >= 20 && midTopShortStrokeRatio < 0.25 && fineDetailRatio < 0.2
        ? 'mechanical_flat'
        : 'mixed';

  return {
    totalLayers,
    sizeMm: gcode.sizeMm,
    slendernessRatio: minFootprint > 0 ? Math.round((gcode.sizeMm.z / minFootprint) * 100) / 100 : 0,
    layerHeightMm: numParam(process, 'layer_height', 0.2),
    wallLoops: Math.round(numParam(process, 'wall_loops', 2)),
    wallGenerator: strParam(process, 'wall_generator', 'classic').toLowerCase(),
    wallSequence: strParam(process, 'wall_sequence', 'inner wall/outer wall').toLowerCase(),
    materialType: strParam(filament, 'filament_type', 'PLA').toUpperCase(),
    nozzleTempC: Math.round(numParam(filament, 'nozzle_temperature', 210)),
    flowRatio: numParam(filament, 'filament_flow_ratio', 0.98),
    seamPosition: strParam(process, 'seam_position', 'aligned').toLowerCase(),
    seamGapPct: numParam(process, 'seam_gap', 10),
    outerWallSpeedMin: Math.round(outerWallSpeedMin),
    outerWallSpeedMax: Math.round(outerWallSpeedMax),
    outerWallSpeedSwingRatio: Math.round((outerWallSpeedMax / Math.max(10, outerWallSpeedMin)) * 100) / 100,
    outerWallAccel: Math.round(numParam(process, 'outer_wall_acceleration', envelope.maxOuterAccelMmS2)),
    outerWallJerk: Math.round(numParam(process, 'outer_wall_jerk', envelope.maxJerkMmS)),
    innerWallSpeed: Math.round(numParam(process, 'inner_wall_speed', 200)),
    sparseInfillSpeed: Math.round(numParam(process, 'sparse_infill_speed', 250)),
    infillDensityPct: numParam(process, 'sparse_infill_density', 15),
    infillPattern: strParam(process, 'sparse_infill_pattern', 'grid').toLowerCase(),
    infillCombination: boolParam(process, 'infill_combination', false),
    preciseOuterWall: boolParam(process, 'precise_outer_wall', false),
    adaptiveLayerHeight: boolParam(process, 'adaptive_layer_height', false),
    reduceCrossingWall: boolParam(process, 'reduce_crossing_wall', false),
    retractLenMm: numParam(machine, 'retraction_length', 0.8),
    retractSpeedMmS: Math.round(numParam(machine, 'retraction_speed', 30)),
    retractMinTravelMm: numParam(machine, 'retraction_minimum_travel', 1.0),
    zHopMm: numParam(filament, 'filament_z_hop', numParam(machine, 'z_hop', 0.4)),
    zHopType: strParam(filament, 'filament_z_hop_types', strParam(machine, 'z_hop_types', 'Normal Lift')),
    wipeEnabled: boolParam(machine, 'wipe', true),
    slowDownLayerTimeSec: Math.round(numParam(filament, 'slow_down_layer_time', 6)),
    slowDownMinSpeedMmS: Math.round(numParam(filament, 'slow_down_min_speed', 20)),
    supportTopZDistanceMm: numParam(process, 'support_top_z_distance', 0.2),
    supportStyle: strParam(process, 'support_style', 'default').toLowerCase(),
    supportOnBuildPlateOnly: boolParam(process, 'support_on_build_plate_only', true),
    brimType: strParam(process, 'brim_type', 'no_brim').toLowerCase(),
    brimWidthMm: numParam(process, 'brim_width', 0),
    exposedSlopeLayers,
    exposedSlopeRatio,
    worstSlopeLayer,
    firstSlopeLayer,
    lastSlopeLayer,
    gapInfillRatio: gapInfillSegs / Math.max(1, totalWallSegs),
    overhangSegCount,
    overhangRatio: overhangSegCount / Math.max(1, totalWallSegs),
    worstOverhangLayer,
    supportRatio,
    travelPercent: gcode.travelStat?.percent ?? 0,
    shortLayerStreak: maxShortLayerStreak,
    shortLayerStart: bestShortStart,
    shortLayerEnd: bestShortEnd,
    speedJumpLayer,
    fineDetailRatio,
    onlyOneWallTop: boolParam(process, 'only_one_wall_top', false),
    topSurfacePattern: strParam(process, 'top_surface_pattern', 'monotonicline').toLowerCase(),
    outerWallLineWidthMm: numParam(process, 'outer_wall_line_width', envelope.nozzleMm * 1.05),
    topSurfaceLineWidthMm: numParam(process, 'top_surface_line_width', envelope.nozzleMm * 1.05),
    infillWallOverlapPct: numParam(process, 'infill_wall_overlap', 15),
    topSurfaceFlowRatio: numParam(process, 'top_surface_flow_ratio', 1.0),
    hasTreeSupport,
    exposedMidTopSurfaceLayers,
    midTopSurfaceSegCount,
    midTopShortStrokeRatio,
    midTopAvgStrokeMm,
    exposedTopZones: topZones,
    geometryClass,
  };
}

/** Evaluates 6 normalized quality sub-scores (0–100) directly from extracted features */
export function evaluateQualitySubScores(f: PrintFeatureVector): QualitySubScores {
  // 1. Gloss & Sheen (uniform outer wall speed, low jerk/VFA, Inner/Outer/Inner, precise wall)
  let gloss = 98;
  if (f.outerWallSpeedSwingRatio > 2.2) gloss -= 18;
  else if (f.outerWallSpeedSwingRatio > 1.6) gloss -= 9;
  if (f.outerWallSpeedMax > 140) gloss -= 12;
  else if (f.outerWallSpeedMax > 95) gloss -= 5;
  if (f.outerWallJerk > 12) gloss -= 10;
  if (f.outerWallAccel > 3500) gloss -= 7;
  if (!f.wallSequence.includes('inner-outer-inner')) gloss -= 6;
  if (!f.preciseOuterWall && f.geometryClass !== 'organic_curved') gloss -= 5;

  // 2. Detail Sharpness (layer height vs fine detail/slopes, heat soak on small layers)
  let detail = 98;
  if (f.layerHeightMm >= 0.2 && (f.fineDetailRatio > 0.35 || f.exposedSlopeRatio > 0.1)) {
    detail -= f.adaptiveLayerHeight ? 8 : 18;
  } else if (f.layerHeightMm >= 0.16 && f.fineDetailRatio > 0.5) {
    detail -= 6;
  }
  if (f.shortLayerStreak >= 8 && f.slowDownLayerTimeSec < 10) detail -= 14;

  // 3. Anti-Pitting (Gap infill, thin walls on slopes, exposed shallow top slopes, seam gap, flow ratio)
  let antiPit = 98;
  if (f.gapInfillRatio > 0.03) antiPit -= 18;
  else if (f.gapInfillRatio > 0.01) antiPit -= 8;
  if (f.wallLoops <= 2 && f.exposedSlopeRatio > 0.06) antiPit -= 14;
  // Penalize broken narrow diagonal Top Surface exposure on curved organic slopes (e.g. sleeves/shoulders)
  if (f.midTopSurfaceSegCount >= 30 && f.midTopShortStrokeRatio >= 0.4) {
    if (f.onlyOneWallTop) antiPit -= 12;
    if (f.topSurfacePattern !== 'concentric') antiPit -= 8;
    if (f.wallLoops < 4 && f.layerHeightMm >= 0.16) antiPit -= 8;
    if (f.infillWallOverlapPct < 22) antiPit -= 5;
    if (f.layerHeightMm >= 0.18) detail -= 8;
  }
  if (f.seamGapPct > 6) antiPit -= 7;
  // Phase 5.2: Do NOT penalize calibrated flowRatio in [0.92..1.04]; only penalize extreme under-extrusion (< 0.90)
  if (f.flowRatio < 0.9) antiPit -= 10;
  if (f.seamPosition === 'random') antiPit -= 12;

  // 4. Anti-Stringing (support/travel density vs retraction speed, active Spiral Lift only when z_hop > 0!)
  let antiStr = 98;
  if (f.supportRatio >= 0.02 || f.travelPercent >= 8) {
    if (f.retractSpeedMmS < 40) antiStr -= 12;
    if (f.zHopMm > 0.01 && !f.zHopType.toLowerCase().includes('spiral')) antiStr -= 10;
    if (!f.reduceCrossingWall) antiStr -= 8;
    if (f.materialType.includes('PLA') && f.nozzleTempC >= 215 && f.outerWallSpeedMax < 160) {
      antiStr -= 10;
    }
  }
  if (f.retractLenMm > 0.9) antiStr -= 8;

  // 5. Support & Overhang quality
  let supOv = 98;
  if (f.overhangRatio > 0.025) supOv -= 14;
  else if (f.overhangRatio > 0.01) supOv -= 6;
  if (f.supportRatio >= 0.02 && f.supportTopZDistanceMm < 0.24) supOv -= 10;

  // 6. Speed Efficiency (Phase 5.2: no unconditional infill_combination penalty!)
  let speedEff = 94;
  if (f.infillDensityPct > 20 && f.wallLoops >= 4) speedEff -= 6;
  if (f.layerHeightMm <= 0.12) speedEff -= 18;
  else if (f.layerHeightMm <= 0.16) speedEff -= 8;
  if (f.outerWallSpeedMax <= 70) speedEff -= 12;

  return {
    glossAndSheen: Math.round(clamp(gloss, 30, 99)),
    detailSharpness: Math.round(clamp(detail, 30, 99)),
    antiPitting: Math.round(clamp(antiPit, 30, 99)),
    antiStringing: Math.round(clamp(antiStr, 30, 99)),
    supportAndOverhang: Math.round(clamp(supOv, 30, 99)),
    speedEfficiency: Math.round(clamp(speedEff, 30, 99)),
  };
}

/**
 * Hardware Safety Gate: clamps EVERY proposed patch (from deterministic solver OR future AI Agent)
 * strictly inside the target printer's mechanical & thermal envelope.
 */
export function clampPatchToMachineEnvelope(
  patch: QualityParamPatch,
  envelope: MachineEnvelope,
): QualityParamPatch {
  const k = patch.key;
  let to = patch.to;
  if (typeof to === 'number') {
    if (k === 'layer_height')
      to = snapToLadder(clamp(to, envelope.minLayerH, envelope.maxLayerH), envelope.standardLayerHeights);
    else if (k === 'outer_wall_speed') to = Math.round(clamp(to, 30, envelope.maxOuterSpeedMmS));
    else if (k === 'inner_wall_speed' || k === 'sparse_infill_speed')
      to = Math.round(clamp(to, 40, envelope.maxInnerSpeedMmS));
    else if (k === 'outer_wall_acceleration' || k === 'top_surface_acceleration')
      to = Math.round(clamp(to, 500, envelope.maxOuterAccelMmS2));
    else if (k === 'default_acceleration') to = Math.round(clamp(to, 500, envelope.maxDefaultAccelMmS2));
    else if (k.endsWith('_jerk')) to = Math.round(clamp(to, 5, envelope.maxJerkMmS));
    else if (k === 'retraction_length' || k === 'filament_retraction_length')
      to = Math.round(clamp(to, 0.2, envelope.maxRetractMm) * 100) / 100;
    else if (k === 'retraction_speed') to = Math.round(clamp(to, 15, envelope.maxRetractSpeedMmS));
    else if (k === 'nozzle_temperature' || k === 'nozzle_temperature_initial_layer')
      to = Math.round(clamp(to, envelope.minNozzleTempC, envelope.maxNozzleTempC));
    else if (
      k === 'hot_plate_temp' ||
      k === 'hot_plate_temp_initial_layer' ||
      k === 'textured_plate_temp' ||
      k === 'textured_plate_temp_initial_layer'
    )
      to = Math.round(clamp(to, 0, envelope.maxBedTempC));
    else if (k === 'filament_max_volumetric_speed')
      to = Math.round(clamp(to, 1.0, envelope.maxVolumetricMm3S) * 10) / 10;
    else if (
      k === 'fan_min_speed' ||
      k === 'fan_max_speed' ||
      k === 'overhang_fan_speed' ||
      k === 'additional_cooling_fan_speed'
    )
      to = Math.round(clamp(to, 0, 100));
    else if (k === 'close_fan_the_first_x_layers') to = Math.round(clamp(to, 0, 5));
    else if (k === 'slow_down_layer_time') to = Math.round(clamp(to, 2, 60));
    else if (k === 'slow_down_min_speed') to = Math.round(clamp(to, 5, 60));
    else if (k === 'filament_flow_ratio' || k === 'top_surface_flow_ratio')
      to = Math.round(clamp(to, 0.85, 1.15) * 1000) / 1000;
    else if (k === 'support_top_z_distance' || k === 'support_bottom_z_distance')
      to = Math.round(clamp(to, 0.1, 0.35) * 100) / 100;
    else if (k === 'support_object_xy_distance') to = Math.round(clamp(to, 0.15, 0.8) * 100) / 100;
    else if (k === 'support_interface_top_layers' || k === 'support_interface_bottom_layers')
      to = Math.round(clamp(to, 0, 4));
    else if (k === 'support_interface_spacing') to = Math.round(clamp(to, 0, 0.6) * 100) / 100;
    else if (k === 'elefant_foot_compensation') to = Math.round(clamp(to, 0, 0.5) * 100) / 100;
    else if (k === 'brim_width') to = Math.round(clamp(to, 0, 15) * 10) / 10;
    else if (k === 'support_threshold_angle') to = Math.round(clamp(to, 10, 70));
    else if (k === 'wall_loops') to = Math.round(clamp(to, 1, 8));
    else if (k === 'z_hop') to = Math.round(clamp(to, 0, 1.2) * 100) / 100;
    else if (k === 'overhang_1_4_speed' || k === 'overhang_2_4_speed' || k === 'overhang_3_4_speed')
      to = Math.round(clamp(to, 10, 100));
    else if (k === 'top_surface_speed') to = Math.round(clamp(to, 20, envelope.maxOuterSpeedMmS));
    else if (
      k === 'outer_wall_line_width' ||
      k === 'top_surface_line_width' ||
      k === 'inner_wall_line_width' ||
      k === 'line_width'
    ) {
      to = Math.round(clamp(to, envelope.nozzleMm * 0.75, envelope.nozzleMm * 1.5) * 100) / 100;
    }
  }
  return { ...patch, to };
}

/**
 * LAYER 2: Goal-Driven Continuous Parameter Synthesizer.
 * Derives an optimal, machine-safe patch set from (PrintFeatureVector + MachineEnvelope + OptimizationGoal)
 * rather than stamping static hardcoded presets.
 */
export function synthesizeOptimizationPatches(
  f: PrintFeatureVector,
  envelope: MachineEnvelope,
  goal: OptimizationGoal,
  process: ParamMap,
  filament: ParamMap,
  machine: ParamMap,
  lang: 'vi' | 'en' = 'vi',
): QualityParamPatch[] {
  const isVi = lang === 'vi';
  const out = new Map<string, QualityParamPatch>();
  const propose = (
    scope: QualityParamPatch['scope'],
    key: string,
    label: string,
    to: QualityParamPatch['to'],
    unit?: string,
    reason?: string,
  ) => {
    const src = scope === 'process' ? process : scope === 'filament' ? filament : machine;
    const from = src[key] ?? '';
    const clamped = clampPatchToMachineEnvelope({ scope, key, label, from, to, unit, reason }, envelope);
    if (String(from) === String(clamped.to)) return;
    if (
      typeof clamped.to === 'boolean' &&
      ((clamped.to && (from === 1 || from === '1')) || (!clamped.to && (from === 0 || from === '0')))
    ) {
      return;
    }
    out.set(`${scope}:${key}`, clamped);
  };

  // 1. Layer height synthesis: continuous interpolation based on detailWeight, glossWeight, speedWeight & model height
  // Guard: OrcaSlicer / ElegooSlicer forbids adaptive_layer_height together with Organic/Tree Support!
  const supportOn = boolParam(process, 'enable_support', false) || f.supportRatio > 0.005;
  const supportTypeStr = strParam(process, 'support_type', 'normal(auto)').toLowerCase();
  const hasTreeSupport = supportOn && (supportTypeStr.includes('tree') || supportTypeStr.includes('organic'));

  if (hasTreeSupport && f.adaptiveLayerHeight) {
    propose(
      'process',
      'adaptive_layer_height',
      isVi
        ? 'Tắt lớp thích ứng (xung đột Tree Support)'
        : 'Disable adaptive layer height (Tree Support conflict)',
      false,
      undefined,
      'Organic Tree Support is incompatible with Adaptive Layer Height',
    );
  }

  const hasCurvedTopExposure =
    f.midTopSurfaceSegCount >= 25 &&
    (f.midTopShortStrokeRatio >= 0.4 || f.geometryClass === 'organic_curved');

  if (goal.speedWeight >= 0.75) {
    // Speed-prioritized ("Nhanh & Mịn"): keep fast 0.20mm globally (never bloat print time by dropping
    // all 99mm to 0.16mm!). Enable adaptive layer height when Tree Support is NOT active; when Tree Support
    // locks out adaptive layer height, rely on the surgical Z-slab modifier (7 walls ONLY on the ~4mm curved band)
    // plus 3 global walls + Infill Combination so total print time stays equal to or FASTER than baseline!
    if (
      !hasTreeSupport &&
      !f.adaptiveLayerHeight &&
      (f.exposedSlopeLayers >= 8 || f.fineDetailRatio > 0.35 || hasCurvedTopExposure)
    ) {
      propose(
        'process',
        'adaptive_layer_height',
        isVi ? 'Lớp thích ứng' : 'Adaptive layer height',
        true,
        undefined,
        'Smooths slopes without slowing straight walls',
      );
    } else if (f.layerHeightMm < 0.195 && hasCurvedTopExposure) {
      const snappedFast = snapToLadder(0.2, envelope.standardLayerHeights);
      propose(
        'process',
        'layer_height',
        isVi
          ? 'Giữ lớp 0.20mm toàn thân (gia cố riêng vùng Z dốc)'
          : 'Keep fast 0.20mm body (use targeted Z-band for slopes)',
        snappedFast,
        'mm',
        'Saves ~25% print time across straight vertical walls while Z-band modifier seals shallow curved ridges',
      );
    }
  } else {
    const rawTargetH =
      goal.glossWeight >= 0.9 ? (f.sizeMm.z <= 65 ? 0.08 : 0.12) : f.sizeMm.z > 70 ? 0.16 : 0.12;
    const snappedH = snapToLadder(rawTargetH, envelope.standardLayerHeights);
    if (f.layerHeightMm > snappedH + 0.005) {
      propose(
        'process',
        'layer_height',
        isVi ? 'Chiều cao lớp' : 'Layer height',
        snappedH,
        'mm',
        'Snapped to printer 0.04mm Z-step ladder',
      );
    }
  }

  // 2. Outer wall speed, acceleration & jerk synthesis (interpolated continuously by glossWeight vs speedWeight)
  const targetOuterSpeed = Math.round(
    clamp(
      60 + (1 - goal.glossWeight) * 100 + goal.speedWeight * 35,
      60,
      Math.min(envelope.maxOuterSpeedMmS, 140),
    ),
  );
  const curConfiguredOuterSpeed = numParam(process, 'outer_wall_speed', f.outerWallSpeedMax);
  if (
    curConfiguredOuterSpeed > targetOuterSpeed + 8 &&
    (f.outerWallSpeedMax > targetOuterSpeed + 8 || f.outerWallSpeedSwingRatio > 2.0)
  ) {
    propose(
      'process',
      'outer_wall_speed',
      isVi ? 'Tốc độ vỏ ngoài' : 'Outer wall speed',
      targetOuterSpeed,
      'mm/s',
      'Eliminates gloss banding across layers',
    );
  } else if (goal.speedWeight >= 0.75 && curConfiguredOuterSpeed < 95) {
    // Reclaim speed when user switches from slow Glossy mode (60mm/s) back to "Nhanh & Mịn"
    const restoredFastOuter = Math.min(envelope.maxOuterSpeedMmS, 120);
    propose(
      'process',
      'outer_wall_speed',
      isVi ? 'Khôi phục tốc vỏ ngoài (Nhanh & Mịn)' : 'Restore fast outer wall speed',
      restoredFastOuter,
      'mm/s',
      'Reclaims print time in Balanced speed mode',
    );
  }

  const targetOuterAccel = goal.glossWeight >= 0.85 ? 2000 : goal.detailWeight >= 0.8 ? 2500 : 2500;
  if (f.outerWallAccel > targetOuterAccel) {
    propose(
      'process',
      'outer_wall_acceleration',
      isVi ? 'Gia tốc vỏ ngoài' : 'Outer wall accel',
      targetOuterAccel,
      'mm/s²',
    );
  }
  if (goal.glossWeight >= 0.85) {
    propose('process', 'default_acceleration', isVi ? 'Gia tốc mặc định' : 'Normal accel', 3000, 'mm/s²');
    propose(
      'process',
      'top_surface_acceleration',
      isVi ? 'Gia tốc mặt đỉnh' : 'Top surface accel',
      2000,
      'mm/s²',
    );
    propose(
      'process',
      'initial_layer_acceleration',
      isVi ? 'Gia tốc lớp đầu' : 'First layer accel',
      500,
      'mm/s²',
    );
  }

  // Jerk synthesis (low jerk = 9 mm/s removes VFA waves on glossy walls)
  const targetJerk = goal.glossWeight >= 0.5 ? 9 : 12;
  if (f.outerWallJerk > targetJerk) {
    propose(
      'process',
      'outer_wall_jerk',
      isVi ? 'Jerk vỏ ngoài (chống sóng VFA)' : 'Outer wall Jerk',
      targetJerk,
      'mm/s',
    );
    if (goal.glossWeight >= 0.85) {
      for (const jk of [
        'default_jerk',
        'inner_wall_jerk',
        'infill_jerk',
        'top_surface_jerk',
        'initial_layer_jerk',
        'travel_jerk',
      ]) {
        propose('process', jk, jk, targetJerk, 'mm/s');
      }
    }
  }

  // 3. Wall architecture synthesis (Inner/Outer/Inner + Precise wall + Wall generator + Wall loops)
  // Guard: `precise_outer_wall = true` drops outer↔inner wall overlap from 25% to 0% (great for flat mechanical holes,
  // but opens inter-wall slits on organic curved slopes). Disable it on curved organic slopes!
  if (hasCurvedTopExposure) {
    if (f.preciseOuterWall) {
      propose(
        'process',
        'precise_outer_wall',
        isVi
          ? 'Tắt vỏ ngoài chính xác (khôi phục 25% chồng mép vỏ)'
          : 'Disable Precise wall (restore 25% wall overlap)',
        false,
        undefined,
        'Restores outer-to-inner wall squish overlap so curved organic slopes fuse solidly without micro-slits',
      );
    }
  } else if (!f.preciseOuterWall) {
    propose('process', 'precise_outer_wall', isVi ? 'Vỏ ngoài chính xác' : 'Precise wall', true);
  }
  if (!f.wallSequence.includes('inner-outer-inner')) {
    propose(
      'process',
      'wall_sequence',
      isVi ? 'Thứ tự vỏ Inner/Outer/Inner' : 'Inner/Outer/Inner wall order',
      'inner-outer-inner wall',
    );
  }
  // On organic curved slopes with low gap-infill, prefer Classic wall generator + detect_thin_wall so wall spacing
  // stays uniform (~0.44mm) instead of Arachne stretching single beads to 0.65mm with wide gaps between inner walls.
  if (hasCurvedTopExposure && f.gapInfillRatio <= 0.03) {
    if (f.wallGenerator !== 'classic') {
      propose(
        'process',
        'wall_generator',
        isVi
          ? 'Bộ sinh thành Classic (đều nét, kín vỏ cong)'
          : 'Classic wall generator (uniform dense walls)',
        'classic',
        undefined,
        'Avoids over-stretched 0.65mm variable beads on curved organic slopes',
      );
    }
    propose('process', 'detect_thin_wall', isVi ? 'Nhận diện vách mỏng' : 'Detect thin wall', true);
    propose(
      'process',
      'extra_perimeters_on_overhangs',
      isVi ? 'Thêm vòng vỏ trên vách nghiêng' : 'Extra perimeters on overhangs',
      true,
    );
  } else if (f.gapInfillRatio > 0.015 || (f.wallGenerator !== 'arachne' && goal.glossWeight < 0.95)) {
    propose(
      'process',
      'wall_generator',
      isVi ? 'Bộ sinh thành (Arachne)' : 'Wall generator',
      'arachne',
      undefined,
      'Eliminates Gap infill micro-voids',
    );
  }
  if (
    (f.exposedSlopeRatio > 0.06 || goal.strengthWeight >= 0.7) &&
    f.wallLoops < 3 &&
    goal.glossWeight < 0.95
  ) {
    propose(
      'process',
      'wall_loops',
      isVi ? 'Số lớp vỏ' : 'Wall loops',
      3,
      undefined,
      'Prevents infill telegraphing on curved slopes',
    );
  }
  if (goal.glossWeight >= 0.85) {
    if (!hasCurvedTopExposure) {
      propose('process', 'only_one_wall_top', isVi ? '1 vỏ ở mặt đỉnh' : 'Only one wall on top', true);
    }
    propose(
      'process',
      'ensure_vertical_shell_thickness',
      isVi ? 'Đảm bảo độ dày thành đứng' : 'Ensure vertical shell thickness',
      'ensure_all',
    );
  }
  if (f.fineDetailRatio > 0.25 || f.shortLayerStreak >= 6 || goal.glossWeight >= 0.5) {
    propose(
      'process',
      'small_perimeter_speed',
      isVi ? 'Giảm tốc chu vi nhỏ' : 'Small perimeters speed',
      '50%',
    );
  }
  propose(
    'process',
    'detect_narrow_internal_solid_infill',
    isVi ? 'Nhận diện lõi đặc hẹp' : 'Detect narrow solid infill',
    true,
  );

  // 3B. Physics-Aware Top-Surface & Shallow-Slope Synthesis:
  // - Curved organic slopes (statues, folded sleeves, domes with tiny <2.5mm fragmented Top surface strokes):
  //   NEVER strip Inner Walls with `only_one_wall_top=true` or remove outer-inner overlap with `precise_outer_wall=true`!
  //   Instead: disable `only_one_wall_top` & `precise_outer_wall`, raise `wall_loops` to 5 (bridging ridges up to ~4.4mm),
  //   widen `outer_wall_line_width` (0.42–0.44mm), align both `top_surface_pattern` and `internal_solid_infill_pattern`
  //   to `concentric`, and seal junctions (`infill_wall_overlap: 30%`, `top_surface_flow_ratio: 1.02`).
  // - Flat mechanical surfaces (boxes, housings, signs with long straight monotonic strokes):
  //   Keep crisp `only_one_wall_top=true` + `monotonicline` + 0.36mm fine top surface width.
  const effLayerHForSlope = Number(out.get('process:layer_height')?.to ?? f.layerHeightMm);
  if (hasCurvedTopExposure) {
    const safeWideOuterW =
      Math.round(clamp(envelope.nozzleMm * (effLayerHForSlope >= 0.16 ? 1.1 : 1.05), 0.24, 0.46) * 100) / 100; // 0.44mm @0.16-0.20mm or 0.42mm @0.12mm on 0.4mm nozzle
    const safeTopW = Math.round(clamp(envelope.nozzleMm * 1.0, 0.24, 0.42) * 100) / 100;
    propose(
      'process',
      'only_one_wall_top',
      isVi
        ? 'Tắt 1-vỏ-đỉnh (giữ Inner wall phủ kín dốc cong)'
        : 'Disable 1-wall-top (keep inner walls on curved slopes)',
      false,
      undefined,
      'Prevents stripping inner walls on narrow curved sleeves/shoulders',
    );
    // Time-disciplined wall count: keep 3 walls globally in Balanced ("Nhanh & Mịn") and 4 walls in Ultra Fine / Glossy,
    // delegating heavy 7-wall sealing STRICTLY to the ~4mm surgical Z-slab modifier so total print time stays fast!
    const targetGlobalWalls = goal.speedWeight >= 0.75 ? 3 : 4;
    if (f.wallLoops < targetGlobalWalls) {
      propose(
        'process',
        'wall_loops',
        isVi
          ? `Tăng ${targetGlobalWalls} vòng vỏ toàn thân (vùng dốc Z dùng 7 vỏ cục bộ)`
          : `${targetGlobalWalls} global walls (7-wall Z-band handles curved crests)`,
        targetGlobalWalls,
        undefined,
        'Keeps straight vertical sections fast while targeted Z-slab modifier seals shallow curved ridges',
      );
    } else if (goal.speedWeight >= 0.75 && f.wallLoops > 3) {
      propose(
        'process',
        'wall_loops',
        isVi
          ? 'Giảm về 3 vỏ toàn thân cho nhanh (giữ 7 vỏ cục bộ đúng vùng dốc Z)'
          : 'Trim global walls to 3 for speed (Z-band handles slopes)',
        3,
        undefined,
        'Avoids wasting ~25–35 min printing 5+ walls on vertical sections that do not need extra shells',
      );
    }
    propose(
      'process',
      'top_surface_pattern',
      isVi ? 'Đan mặt đỉnh đồng tâm (Concentric ôm dáng cong)' : 'Concentric top surface pattern',
      'concentric',
      undefined,
      'Eliminates jagged 45° diagonal micro-strokes and corner pinholes on organic slopes',
    );
    propose(
      'process',
      'internal_solid_infill_pattern',
      isVi ? 'Lõi đặc dưới dốc đồng tâm (Concentric)' : 'Concentric internal solid infill',
      'concentric',
      undefined,
      'Aligns sub-surface solid backing smoothly with curved walls instead of jagged zig-zags',
    );
    propose(
      'process',
      'outer_wall_line_width',
      isVi ? 'Tăng bề rộng vỏ ngoài (tăng gối ngang ΔXY)' : 'Wider outer wall for slope overlap',
      safeWideOuterW,
      'mm',
      'Increases horizontal layer-to-layer overlap on shallow slopes',
    );
    propose(
      'process',
      'top_surface_line_width',
      isVi ? 'Độ rộng nét mặt đỉnh kín khít' : 'Solid top surface line width',
      safeTopW,
      'mm',
    );
    if (f.infillWallOverlapPct < 30) {
      propose(
        'process',
        'infill_wall_overlap',
        isVi ? 'Chồng mép vỏ–đỉnh 30% (bịt lỗ kim mép)' : 'Infill/wall overlap 30%',
        '30%',
        undefined,
        'Seals micro-gaps where top surface meets curved perimeter walls',
      );
    }
    const targetTopFlow = 1.02;
    if (f.topSurfaceFlowRatio < targetTopFlow - 0.005) {
      propose(
        'process',
        'top_surface_flow_ratio',
        isVi ? 'Lưu lượng mặt đỉnh (bịt rỗ mặt dốc)' : 'Top surface flow ratio',
        targetTopFlow,
        undefined,
        'Eliminates pinholes on exposed shallow curved terraces',
      );
    }
    propose(
      'process',
      'top_surface_speed',
      isVi ? 'Giảm tốc riêng mặt đỉnh/tay áo (mịn khít)' : 'Smooth top surface speed',
      goal.glossWeight >= 0.85 ? 40 : 50,
      'mm/s',
      'Slows only exposed top terraces without noticeably extending total print time',
    );
    propose(
      'process',
      'top_surface_acceleration',
      isVi ? 'Gia tốc mặt đỉnh' : 'Top surface acceleration',
      1500,
      'mm/s²',
    );
  } else if (f.exposedSlopeRatio >= 0.06 || f.fineDetailRatio >= 0.25) {
    const safeTopLineW = Math.round(clamp(envelope.nozzleMm * 0.9, 0.22, 0.4) * 100) / 100;
    const safeOuterLineW = Math.round(clamp(envelope.nozzleMm * 1.0, 0.24, 0.42) * 100) / 100;
    propose(
      'process',
      'only_one_wall_top',
      isVi ? '1 vòng vỏ trên mặt phẳng đỉnh' : 'Only one wall on flat top surfaces',
      true,
      undefined,
      'Clean finish on broad flat mechanical top planes',
    );
    propose(
      'process',
      'top_surface_line_width',
      isVi ? 'Độ rộng nét mặt đỉnh mảnh (tăng độ nét rãnh)' : 'Fine top surface line width',
      safeTopLineW,
      'mm',
      '90% nozzle width resolves fine horizontal details cleanly',
    );
    if (goal.detailWeight >= 0.6 || goal.glossWeight >= 0.6) {
      propose(
        'process',
        'outer_wall_line_width',
        isVi ? 'Độ rộng nét vỏ ngoài chuẩn' : 'Outer wall line width',
        safeOuterLineW,
        'mm',
      );
    }
    propose(
      'process',
      'top_surface_pattern',
      isVi ? 'Kiểu đan mặt đỉnh mượt (Monotonic Line)' : 'Top surface pattern',
      'monotonicline',
    );
    const targetTopSpeed = goal.glossWeight >= 0.85 ? 50 : 65;
    propose(
      'process',
      'top_surface_speed',
      isVi ? 'Giảm tốc riêng mặt đỉnh/vai (mịn không tăng tổng thời gian)' : 'Smooth top surface speed',
      targetTopSpeed,
      'mm/s',
      'Only slows sloped top surfaces (tiny impact on total print time)',
    );
    propose(
      'process',
      'top_surface_acceleration',
      isVi ? 'Gia tốc mặt đỉnh' : 'Top surface acceleration',
      2000,
      'mm/s²',
    );
  }

  // 4. Time-reclamation synthesis (Infill Combination + Inner/Infill Speed + Density balance)
  if (!f.infillCombination) {
    propose('process', 'infill_combination', isVi ? 'Gộp lớp Infill' : 'Infill combination', true);
    propose(
      'process',
      'infill_combination_max_layer_height',
      isVi ? 'Chiều cao tối đa gộp Infill' : 'Infill combo max H',
      '100%',
    );
  }
  if (goal.speedWeight >= 0.7) {
    if (f.infillDensityPct > 10) {
      propose('process', 'sparse_infill_density', isVi ? 'Mật độ lõi' : 'Infill density', '10%');
    }
    if (f.infillPattern === 'grid' || f.infillPattern === 'gyroid') {
      propose(
        'process',
        'sparse_infill_pattern',
        isVi ? 'Kiểu Infill nhanh không cạ' : 'Infill pattern',
        'cubic',
      );
    }
    propose(
      'process',
      'inner_wall_speed',
      isVi ? 'Tốc độ vỏ trong' : 'Inner wall speed',
      envelope.maxInnerSpeedMmS,
      'mm/s',
    );
    propose(
      'process',
      'sparse_infill_speed',
      isVi ? 'Tốc độ Infill' : 'Sparse infill speed',
      envelope.maxInnerSpeedMmS,
      'mm/s',
    );
  } else if (goal.glossWeight >= 0.85) {
    propose('process', 'inner_wall_speed', isVi ? 'Tốc độ vỏ trong' : 'Inner wall speed', 120, 'mm/s');
    propose('process', 'sparse_infill_speed', isVi ? 'Tốc độ Infill' : 'Sparse infill speed', 150, 'mm/s');
    propose(
      'process',
      'internal_solid_infill_speed',
      isVi ? 'Tốc độ lõi đặc' : 'Solid infill speed',
      150,
      'mm/s',
    );
  }

  // 5. Thermal, Flow & Heat-Soak synthesis (Volumetric-Flow dynamic PLA temp prevents watery ooze at slow 0.08/0.12mm!)
  if (f.materialType.includes('PLA')) {
    const effLayerH = Number(out.get('process:layer_height')?.to ?? f.layerHeightMm);
    const estVolFlow = effLayerH * (envelope.nozzleMm * 0.95) * targetOuterSpeed; // mm³/s
    const targetTemp = estVolFlow < 3.5 ? 198 : estVolFlow < 9.0 ? 203 : estVolFlow < 14.0 ? 208 : 215;
    if (Math.abs(f.nozzleTempC - targetTemp) >= 3) {
      propose(
        'filament',
        'nozzle_temperature',
        isVi ? 'Nhiệt vòi PLA theo lưu lượng (chống tơ)' : 'Flow-matched PLA nozzle temp',
        targetTemp,
        '°C',
        `Matched to ${estVolFlow.toFixed(1)} mm³/s volumetric flow`,
      );
    }
  }
  const targetFlow = goal.glossWeight >= 0.85 ? 1.0 : 0.98;
  if (f.flowRatio < targetFlow) {
    propose('filament', 'filament_flow_ratio', isVi ? 'Lưu lượng nhựa (Flow)' : 'Flow ratio', targetFlow);
  }
  if (f.seamGapPct > 5) {
    propose('process', 'seam_gap', isVi ? 'Khe hở Seam' : 'Seam gap', '5%');
  }
  if (f.seamPosition === 'random') {
    propose('process', 'seam_position', isVi ? 'Vị trí Seam' : 'Seam position', 'aligned');
  }
  if (f.shortLayerStreak >= 8 || goal.detailWeight >= 0.8) {
    if (f.slowDownLayerTimeSec < 10) {
      propose(
        'filament',
        'slow_down_layer_time',
        isVi ? 'Thời gian làm mát lớp nhỏ' : 'Min layer cool time',
        10,
        's',
      );
    }
    if (f.slowDownMinSpeedMmS > 15) {
      propose(
        'filament',
        'slow_down_min_speed',
        isVi ? 'Tốc độ tối thiểu lớp nhỏ' : 'Min cooling speed',
        15,
        'mm/s',
      );
    }
  }

  // 6. Anti-Stringing & Support Release synthesis (inward wipe pressure relief + Z-hop=0 + dynamic Top Z)
  if (goal.antiStringingWeight >= 0.7 && (f.supportRatio >= 0.015 || f.travelPercent >= 8)) {
    const targetRetract = f.supportRatio >= 0.05 ? 1.0 : 0.8;
    if (Math.abs(f.retractLenMm - targetRetract) >= 0.15) {
      propose(
        'machine',
        'retraction_length',
        isVi ? 'Độ rút nhựa Direct Drive' : 'Retraction length',
        targetRetract,
        'mm',
      );
    }
    if (f.retractSpeedMmS < 45) {
      propose('machine', 'retraction_speed', isVi ? 'Tốc độ rút nhựa' : 'Retraction speed', 45, 'mm/s');
    }
    propose(
      'process',
      'travel_speed',
      isVi ? 'Tốc độ di chuyển cắt tơ' : 'Fast anti-stringing travel',
      Math.min(350, envelope.maxInnerSpeedMmS + 50),
      'mm/s',
    );
    // Wipe residual nozzle pressure inward into the hollow/infill before crossing open gaps (windows/supports)
    propose('machine', 'wipe', isVi ? 'Quẹt xả áp vào ruột (Wipe)' : 'Wipe while retracting', true);
    propose('machine', 'wipe_distance', isVi ? 'Độ dài quẹt xả áp vào trong' : 'Wipe distance', 2, 'mm');
    propose(
      'machine',
      'retract_before_wipe',
      isVi ? 'Rút nhựa trước khi quẹt' : 'Retract before wipe',
      '70%',
    );
    propose(
      'process',
      'reduce_infill_retraction',
      isVi ? 'Vẫn rút nhựa khi đi trong ruột (chống dôi lớp)' : 'Retract during infill travel',
      false,
    );
    // Disable Z-hop on stringing-prone multi-island/support models so the nozzle wipes cleanly off walls instead of pulling vertical hairs
    propose(
      'machine',
      'z_hop',
      isVi ? 'Tắt Z-hop chống kéo tơ qua khe trống' : 'Zero Z-hop anti-stringing',
      0,
      'mm',
    );
    if (!f.reduceCrossingWall) {
      propose(
        'process',
        'reduce_crossing_wall',
        isVi ? 'Tránh bay ngang vách' : 'Avoid crossing walls',
        true,
      );
    }
    if (f.retractMinTravelMm < 1.5) {
      propose(
        'machine',
        'retraction_minimum_travel',
        isVi ? 'Ngưỡng di chuyển rút nhựa' : 'Min retract travel',
        1.5,
        'mm',
      );
    }
  }
  if (f.supportRatio >= 0.01) {
    const effectiveLayerH = Number(out.get('process:layer_height')?.to ?? f.layerHeightMm);
    const dynamicTopZ = Math.round(clamp(Math.max(0.24, effectiveLayerH * 1.4), 0.2, 0.28) * 100) / 100;
    if (f.supportTopZDistanceMm < dynamicTopZ - 0.01) {
      propose(
        'process',
        'support_top_z_distance',
        isVi ? 'Khoảng Z đỉnh Support' : 'Support Top Z',
        dynamicTopZ,
        'mm',
      );
    }
    if (goal.glossWeight >= 0.85) {
      propose(
        'process',
        'support_interface_top_layers',
        isVi ? 'Lớp tiếp xúc Support' : 'Support interface layers',
        1,
      );
      propose(
        'process',
        'support_object_xy_distance',
        isVi ? 'Khoảng cách XY Support' : 'Support XY distance',
        0.35,
        'mm',
      );
    }
  }
  if (f.overhangSegCount >= 40) {
    propose('process', 'overhang_1_4_speed', isVi ? 'Overhang 10–25%' : 'Overhang 10–25%', 35, 'mm/s');
    propose('process', 'overhang_2_4_speed', isVi ? 'Overhang 25–50%' : 'Overhang 25–50%', 25, 'mm/s');
    propose('process', 'overhang_3_4_speed', isVi ? 'Overhang 50–75%' : 'Overhang 50–75%', 18, 'mm/s');
  }
  if (f.sizeMm.z >= 85 && f.slendernessRatio >= 2.0 && f.brimWidthMm < 4) {
    propose('process', 'brim_width', isVi ? 'Vành bám bàn (Brim)' : 'Brim width', 5, 'mm');
  }

  return [...out.values()];
}

/**
 * Overlays verified per-printer Calibration values (`PrinterTunedProfile`) onto synthesized patches,
 * clamped strictly through `clampPatchToMachineEnvelope`.
 */
function applyTunedProfileToPatches(
  basePatches: QualityParamPatch[],
  tunedProfile: PrinterTunedProfileRecord | null | undefined,
  process: ParamMap,
  filament: ParamMap,
  machine: ParamMap,
  envelope: MachineEnvelope,
  isVi: boolean,
): QualityParamPatch[] {
  if (!tunedProfile) return basePatches;
  const map = new Map<string, QualityParamPatch>();
  for (const p of basePatches) {
    map.set(`${p.scope}:${p.key}`, p);
  }
  const setTuned = (
    scope: 'process' | 'filament' | 'machine',
    key: string,
    label: string,
    val: number | null | undefined,
    unit?: string,
  ) => {
    if (val === null || val === undefined || !Number.isFinite(val)) return;
    const src = scope === 'process' ? process : scope === 'filament' ? filament : machine;
    const fromVal = src[key] ?? '';
    const clamped = clampPatchToMachineEnvelope(
      { scope, key, label, from: fromVal, to: val, unit, source: 'calibrated' },
      envelope,
    );
    if (String(clamped.from) === String(clamped.to)) {
      map.delete(`${scope}:${key}`);
      return;
    }
    map.set(`${scope}:${key}`, clamped);
  };

  setTuned(
    'filament',
    'nozzle_temperature',
    isVi ? 'Nhiệt vòi (Đã hiệu chuẩn)' : 'Tuned nozzle temp',
    tunedProfile.optimalNozzleTemp,
    '°C',
  );
  setTuned(
    'filament',
    'hot_plate_temp',
    isVi ? 'Nhiệt bàn (Đã hiệu chuẩn)' : 'Tuned bed temp',
    tunedProfile.optimalBedTemp,
    '°C',
  );
  setTuned(
    'filament',
    'filament_flow_ratio',
    isVi ? 'Lưu lượng (Đã hiệu chuẩn)' : 'Tuned flow ratio',
    tunedProfile.optimalFlowRatio,
  );
  setTuned(
    'process',
    'top_surface_flow_ratio',
    isVi ? 'Flow mặt trên (Đã hiệu chuẩn)' : 'Tuned top flow',
    tunedProfile.optimalTopFlowRatio,
  );
  setTuned(
    'filament',
    'pressure_advance',
    isVi ? 'Pressure Advance (Đã hiệu chuẩn)' : 'Tuned Pressure Advance',
    tunedProfile.optimalPaK,
  );
  if (tunedProfile.optimalPaK != null && Number.isFinite(tunedProfile.optimalPaK)) {
    map.set('filament:enable_pressure_advance', {
      scope: 'filament',
      key: 'enable_pressure_advance',
      label: isVi ? 'Bật Pressure Advance' : 'Enable Pressure Advance',
      from: filament.enable_pressure_advance ?? false,
      to: true,
      source: 'calibrated',
    });
  }
  setTuned(
    'machine',
    'retraction_length',
    isVi ? 'Rút nhựa (Đã hiệu chuẩn)' : 'Tuned retract len',
    tunedProfile.optimalRetractLen,
    'mm',
  );
  setTuned(
    'filament',
    'filament_retraction_length',
    isVi ? 'Rút nhựa filament (Đã hiệu chuẩn)' : 'Tuned filament retract',
    tunedProfile.optimalRetractLen,
    'mm',
  );
  setTuned(
    'machine',
    'retraction_speed',
    isVi ? 'Tốc rút nhựa (Đã hiệu chuẩn)' : 'Tuned retract speed',
    tunedProfile.optimalRetractSpeed,
    'mm/s',
  );
  setTuned(
    'process',
    'outer_wall_speed',
    isVi ? 'Tốc vỏ ngoài (Đã hiệu chuẩn)' : 'Tuned outer speed',
    tunedProfile.optimalOuterSpeed,
    'mm/s',
  );
  setTuned(
    'process',
    'outer_wall_acceleration',
    isVi ? 'Gia tốc vỏ (Đã hiệu chuẩn)' : 'Tuned outer accel',
    tunedProfile.optimalOuterAccel,
    'mm/s²',
  );
  setTuned(
    'process',
    'outer_wall_jerk',
    isVi ? 'Jerk vỏ (Đã hiệu chuẩn)' : 'Tuned outer jerk',
    tunedProfile.optimalJerk,
  );

  return [...map.values()];
}

/**
 * Main Entry Point: Runs Layer 1 (Feature Extraction + Sub-Scores), Diagnostics, Layer 2 (Goal-Driven Synthesis),
 * and Layer 3 (AI-Agent-ready Diagnostic Snapshot).
 */
export function analyzePrintQuality(
  gcode: GcodeParseResult,
  process: ParamMap,
  filament: ParamMap,
  machine: ParamMap,
  printerBrand: string,
  printerModel: string,
  lang: 'vi' | 'en' = 'vi',
  tunedProfile?: PrinterTunedProfileRecord | null,
): PrintQualityReport {
  const isVi = lang === 'vi';
  const envelope = resolveMachineEnvelope(printerBrand, printerModel, machine);
  const f = extractPrintFeatures(gcode, process, filament, machine, envelope);
  const subScores = evaluateQualitySubScores(f);

  const issues: QualityIssue[] = [];

  // Diagnostic 1: Curved-surface pitting & stair-stepping
  if (
    f.exposedSlopeRatio >= 0.06 ||
    (f.layerHeightMm >= 0.18 && f.wallLoops <= 2) ||
    f.gapInfillRatio > 0.03
  ) {
    const desiredLayerH = f.sizeMm.z > 70 ? 0.16 : 0.12;
    const targetH = snapToLadder(desiredLayerH, envelope.standardLayerHeights);
    const patches: QualityParamPatch[] = [];
    if (f.layerHeightMm > targetH + 0.005) {
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'process',
            key: 'layer_height',
            label: 'Layer height',
            from: f.layerHeightMm,
            to: targetH,
            unit: 'mm',
          },
          envelope,
        ),
      );
    }
    if (f.wallLoops < 3) {
      patches.push({ scope: 'process', key: 'wall_loops', label: 'Wall loops', from: f.wallLoops, to: 3 });
    }
    if (f.wallGenerator !== 'arachne' && (f.geometryClass !== 'organic_curved' || f.gapInfillRatio > 0.03)) {
      patches.push({
        scope: 'process',
        key: 'wall_generator',
        label: 'Wall generator',
        from: f.wallGenerator,
        to: 'arachne',
      });
    }
    if (patches.length > 0) {
      const severity: QualitySeverity = f.wallLoops <= 2 && f.layerHeightMm >= 0.2 ? 'high' : 'medium';
      issues.push({
        id: 'stair_stepping',
        category: 'stair_stepping',
        severity,
        title: isVi
          ? 'Nguy cơ rỗ mặt cong & bậc thang (Lộ Infill)'
          : 'Curved-surface pitting & stair-stepping',
        detail: isVi
          ? `${f.exposedSlopeLayers} lớp mặt nghiêng lộ Solid Infill sát vỏ (${f.wallLoops} vỏ, ${f.layerHeightMm}mm). Tăng 3 vỏ + Arachne + lớp thích ứng sẽ lấp kín vết rỗ.`
          : `${f.exposedSlopeLayers} sloped layers expose solid infill near outer wall (${f.wallLoops} walls, ${f.layerHeightMm}mm).`,
        jumpLayer: f.worstSlopeLayer,
        layerSpanLabel:
          f.firstSlopeLayer > 0 ? `L${f.firstSlopeLayer}–L${f.lastSlopeLayer}` : `L${f.worstSlopeLayer}`,
        scorePenalty: severity === 'high' ? 16 : 9,
        patches,
      });
    }
  }

  // Diagnostic 2: Gloss banding & VFA jerk
  if (f.outerWallSpeedSwingRatio >= 2.0 || f.outerWallSpeedMax > 140 || f.outerWallJerk > 12) {
    const patches: QualityParamPatch[] = [];
    if (f.outerWallSpeedMax > 130) {
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'process',
            key: 'outer_wall_speed',
            label: 'Outer wall speed',
            from: f.outerWallSpeedMax,
            to: 130,
            unit: 'mm/s',
          },
          envelope,
        ),
      );
    }
    if (f.outerWallJerk > 9) {
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'process',
            key: 'outer_wall_jerk',
            label: 'Outer wall Jerk',
            from: f.outerWallJerk,
            to: 9,
            unit: 'mm/s',
          },
          envelope,
        ),
      );
    }
    if (!f.wallSequence.includes('inner-outer-inner')) {
      patches.push({
        scope: 'process',
        key: 'wall_sequence',
        label: 'Wall order',
        from: f.wallSequence,
        to: 'inner-outer-inner wall',
      });
    }
    if (patches.length > 0) {
      issues.push({
        id: 'speed_banding',
        category: 'speed_banding',
        severity: 'medium',
        title: isVi ? 'Sọc ngang đổi độ bóng & rung VFA' : 'Gloss banding & VFA ringing risk',
        detail: isVi
          ? `Vỏ ngoài nhảy tốc ${f.outerWallSpeedMin}→${f.outerWallSpeedMax} mm/s (Jerk ${f.outerWallJerk}). Ghìm tốc vỏ, Jerk 9 & Inner/Outer/Inner giúp bề mặt sáng đều.`
          : `Outer wall swings ${f.outerWallSpeedMin}→${f.outerWallSpeedMax} mm/s (Jerk ${f.outerWallJerk}).`,
        jumpLayer: f.speedJumpLayer,
        layerSpanLabel: `L${f.speedJumpLayer}`,
        scorePenalty: 10,
        patches,
      });
    }
  }

  // Diagnostic 3: Small-layer heat soak
  if (f.shortLayerStreak >= 8 && (f.slowDownLayerTimeSec < 10 || f.slowDownMinSpeedMmS > 15)) {
    const patches: QualityParamPatch[] = [];
    if (f.slowDownLayerTimeSec < 10) {
      patches.push({
        scope: 'filament',
        key: 'slow_down_layer_time',
        label: 'Min cool time',
        from: f.slowDownLayerTimeSec,
        to: 10,
        unit: 's',
      });
    }
    if (f.slowDownMinSpeedMmS > 15) {
      patches.push({
        scope: 'filament',
        key: 'slow_down_min_speed',
        label: 'Min cool speed',
        from: f.slowDownMinSpeedMmS,
        to: 15,
        unit: 'mm/s',
      });
    }
    if (patches.length > 0) {
      issues.push({
        id: 'heat_soak',
        category: 'heat_soak',
        severity: 'medium',
        title: isVi ? 'Tích nhiệt chóp nhỏ (dễ nhám / rỗ ở đầu & đỉnh)' : 'Small-layer heat soak (rough tip)',
        detail: isVi
          ? `${f.shortLayerStreak} lớp liên tiếp (L${f.shortLayerStart}–L${f.shortLayerEnd}) in < 6s/lớp khiến nhựa chưa kịp nguội. Tăng làm mát lên 10s.`
          : `${f.shortLayerStreak} layers (L${f.shortLayerStart}–L${f.shortLayerEnd}) print < 6s each.`,
        jumpLayer: f.shortLayerStart,
        layerSpanLabel: `L${f.shortLayerStart}–L${f.shortLayerEnd}`,
        scorePenalty: 9,
        patches,
      });
    }
  }

  // Diagnostic 4: Stringing between supports / islands (emit ONLY parameters that actually need changing)
  if (
    (f.supportRatio >= 0.02 || f.travelPercent >= 8) &&
    (f.retractSpeedMmS < 45 || !f.zHopType.toLowerCase().includes('spiral') || !f.reduceCrossingWall)
  ) {
    const patches: QualityParamPatch[] = [];
    if (f.retractSpeedMmS < 45) {
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'machine',
            key: 'retraction_speed',
            label: 'Retract speed',
            from: f.retractSpeedMmS,
            to: 45,
            unit: 'mm/s',
          },
          envelope,
        ),
      );
    }
    if (!f.zHopType.toLowerCase().includes('spiral')) {
      patches.push({
        scope: 'machine',
        key: 'z_hop_types',
        label: 'Z-hop',
        from: f.zHopType,
        to: 'Spiral Lift',
      });
    }
    if (!f.reduceCrossingWall) {
      patches.push({
        scope: 'process',
        key: 'reduce_crossing_wall',
        label: 'Avoid crossing',
        from: f.reduceCrossingWall,
        to: true,
      });
    }
    if (patches.length > 0) {
      issues.push({
        id: 'stringing_crossing',
        category: 'stringing_crossing',
        severity: f.supportRatio >= 0.05 ? 'high' : 'medium',
        title: isVi ? 'Nguy cơ tơ nhện giữa nhánh Support & khe hẹp' : 'Stringing risk between supports',
        detail: isVi
          ? `Support ${(f.supportRatio * 100).toFixed(1)}% / Travel ${f.travelPercent.toFixed(1)}%. Bật Spiral Lift + rút 45mm/s + tránh bay ngang vách.`
          : `Support ${(f.supportRatio * 100).toFixed(1)}% / Travel ${f.travelPercent.toFixed(1)}%.`,
        jumpLayer: Math.max(1, Math.floor(f.totalLayers * 0.55)),
        layerSpanLabel: `L1–L${f.totalLayers}`,
        scorePenalty: 9,
        patches,
      });
    }
  }

  // Diagnostic 5: Overhang roughness
  if (f.overhangSegCount >= 40 && f.overhangRatio >= 0.01) {
    const curOv1 = numParam(process, 'overhang_1_4_speed', 0);
    const curOv2 = numParam(process, 'overhang_2_4_speed', 50);
    const patches: QualityParamPatch[] = [];
    if (curOv1 === 0 || curOv1 > 35) {
      patches.push({
        scope: 'process',
        key: 'overhang_1_4_speed',
        label: 'Overhang 10-25%',
        from: curOv1,
        to: 35,
        unit: 'mm/s',
      });
    }
    if (curOv2 === 0 || curOv2 > 25) {
      patches.push({
        scope: 'process',
        key: 'overhang_2_4_speed',
        label: 'Overhang 25-50%',
        from: curOv2,
        to: 25,
        unit: 'mm/s',
      });
    }
    if (patches.length > 0) {
      issues.push({
        id: 'overhang_sag',
        category: 'overhang_sag',
        severity: f.overhangRatio >= 0.03 ? 'high' : 'low',
        title: isVi ? 'Mặt gầm Overhang dễ sần / xệ sợi' : 'Overhang underside roughness',
        detail: isVi
          ? `${f.overhangSegCount.toLocaleString()} đoạn Overhang/Bridge (tập trung L${f.worstOverhangLayer}). Giảm tốc 35/25/18 mm/s & Top Z Support 0.28mm.`
          : `${f.overhangSegCount.toLocaleString()} overhang/bridge segments peaking at L${f.worstOverhangLayer}.`,
        jumpLayer: f.worstOverhangLayer,
        layerSpanLabel: `L${f.worstOverhangLayer}`,
        scorePenalty: f.overhangRatio >= 0.03 ? 10 : 5,
        patches,
      });
    }
  }

  // Diagnostic 6: Extreme flow / seam balance (Phase 5.2: never flag calibrated PLA flow 0.92..1.04!)
  const isPla = f.materialType.includes('PLA');
  const idealPlaTemp = f.supportRatio >= 0.03 ? 203 : 208;
  if (
    (isPla && Math.abs(f.nozzleTempC - idealPlaTemp) >= 5 && f.outerWallSpeedMax < 170) ||
    f.flowRatio < 0.9 ||
    f.seamGapPct > 5
  ) {
    const patches: QualityParamPatch[] = [];
    if (isPla && Math.abs(f.nozzleTempC - idealPlaTemp) >= 5 && f.outerWallSpeedMax < 170) {
      patches.push({
        scope: 'filament',
        key: 'nozzle_temperature',
        label: 'PLA temp',
        from: f.nozzleTempC,
        to: idealPlaTemp,
        unit: '°C',
      });
    }
    if (f.flowRatio < 0.9) {
      patches.push({
        scope: 'filament',
        key: 'filament_flow_ratio',
        label: 'Flow ratio',
        from: f.flowRatio,
        to: 0.96,
      });
    }
    if (f.seamGapPct > 5) {
      patches.push({
        scope: 'process',
        key: 'seam_gap',
        label: 'Seam gap',
        from: `${f.seamGapPct}%`,
        to: '5%',
      });
    }
    if (patches.length > 0) {
      issues.push({
        id: 'pinhole_flow',
        category: 'pinhole_flow',
        severity: f.flowRatio < 0.97 ? 'high' : 'low',
        title: isVi ? 'Cân bằng nhiệt / Flow & khe Seam' : 'Temp / Flow & Seam balance',
        detail: isVi
          ? `Tối ưu PLA ${idealPlaTemp}°C, Flow ≥ 0.98 và Seam gap 5% để vừa đủ nhựa mặt phẳng vừa tránh loãng kéo tơ.`
          : `Balances PLA at ${idealPlaTemp}°C, flow ≥ 0.98, and 5% seam gap.`,
        jumpLayer: Math.max(1, Math.floor(f.totalLayers * 0.35)),
        layerSpanLabel: `L1–L${f.totalLayers}`,
        scorePenalty: 7,
        patches,
      });
    }
  }

  // Diagnostic 1B: Shallow curved slope exposing fragmented Top Surface (e.g. folded sleeves/shoulders)
  const stepOverAt12DegMm = Math.round((f.layerHeightMm / Math.tan((12 * Math.PI) / 180)) * 100) / 100;
  const singleWallCoveredAngleDeg = Math.round(
    (Math.atan(f.layerHeightMm / Math.max(0.15, f.outerWallLineWidthMm)) * 180) / Math.PI,
  );
  const slopeOverlapAnalysis: SlopeOverlapAnalysis = {
    layerHeightMm: f.layerHeightMm,
    outerWallLineWidthMm: f.outerWallLineWidthMm,
    wallLoops: f.wallLoops,
    onlyOneWallTop: f.onlyOneWallTop,
    topSurfacePattern: f.topSurfacePattern,
    infillWallOverlapPct: f.infillWallOverlapPct,
    singleWallCoveredAngleDeg,
    stepOverAt12DegMm,
    geometryClass: f.geometryClass,
    hasTreeSupport: f.hasTreeSupport,
  };

  const primaryTopZone = f.exposedTopZones[0] ?? null;
  if (f.exposedMidTopSurfaceLayers >= 3 && f.midTopSurfaceSegCount >= 30 && f.midTopShortStrokeRatio >= 0.4) {
    const patches: QualityParamPatch[] = [];
    if (f.onlyOneWallTop) {
      patches.push({
        scope: 'process',
        key: 'only_one_wall_top',
        label: isVi ? 'Tắt 1 vỏ mặt đỉnh' : 'Disable 1-wall-top',
        from: true,
        to: false,
        reason: 'Keep inner walls to close narrow curved ridges instead of exposing zig-zag top infill',
      });
    }
    if (f.preciseOuterWall) {
      patches.push({
        scope: 'process',
        key: 'precise_outer_wall',
        label: isVi ? 'Tắt vỏ ngoài chính xác (khít vỏ)' : 'Disable Precise wall',
        from: true,
        to: false,
        reason: 'Restores 25% outer-to-inner wall squish overlap on curved slopes',
      });
    }
    if (f.wallLoops < 3) {
      patches.push({
        scope: 'process',
        key: 'wall_loops',
        label: isVi ? 'Số lớp vỏ toàn thân' : 'Global wall loops',
        from: f.wallLoops,
        to: 3,
      });
    }
    if (f.topSurfacePattern !== 'concentric') {
      patches.push({
        scope: 'process',
        key: 'top_surface_pattern',
        label: isVi ? 'Đan đỉnh đồng tâm' : 'Top pattern',
        from: f.topSurfacePattern,
        to: 'concentric',
      });
    }
    const curInternalSolidPat = strParam(process, 'internal_solid_infill_pattern', 'monotonic').toLowerCase();
    if (curInternalSolidPat !== 'concentric') {
      patches.push({
        scope: 'process',
        key: 'internal_solid_infill_pattern',
        label: isVi ? 'Lõi đặc đồng tâm' : 'Solid infill pattern',
        from: curInternalSolidPat,
        to: 'concentric',
      });
    }
    const desiredOuterW = Math.round(clamp(envelope.nozzleMm * 1.1, 0.24, 0.45) * 100) / 100;
    if (f.outerWallLineWidthMm < desiredOuterW - 0.01 && f.layerHeightMm >= 0.16) {
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'process',
            key: 'outer_wall_line_width',
            label: isVi ? 'Bề rộng vỏ ngoài' : 'Outer wall width',
            from: f.outerWallLineWidthMm,
            to: desiredOuterW,
            unit: 'mm',
          },
          envelope,
        ),
      );
    }
    if (f.infillWallOverlapPct < 30) {
      patches.push({
        scope: 'process',
        key: 'infill_wall_overlap',
        label: isVi ? 'Chồng mép vỏ–đỉnh' : 'Infill/wall overlap',
        from: `${f.infillWallOverlapPct}%`,
        to: '30%',
      });
    }
    if (f.layerHeightMm >= 0.18) {
      const targetSlopeH = snapToLadder(0.12, envelope.standardLayerHeights);
      patches.push(
        clampPatchToMachineEnvelope(
          {
            scope: 'process',
            key: 'layer_height',
            label: isVi ? 'Chiều cao lớp mịn' : 'Fine layer height',
            from: f.layerHeightMm,
            to: targetSlopeH,
            unit: 'mm',
          },
          envelope,
        ),
      );
    }

    if (patches.length > 0 && primaryTopZone) {
      const severity: QualitySeverity =
        f.onlyOneWallTop ||
        f.preciseOuterWall ||
        (f.layerHeightMm >= 0.18 && f.midTopShortStrokeRatio >= 0.55)
          ? 'high'
          : 'medium';
      const shortPct = Math.round(f.midTopShortStrokeRatio * 100);
      const zoneSpan =
        primaryTopZone.startLayer === primaryTopZone.endLayer
          ? `L${primaryTopZone.startLayer} (${primaryTopZone.zStartMm}mm)`
          : `L${primaryTopZone.startLayer}–L${primaryTopZone.endLayer} (Z ${primaryTopZone.zStartMm}–${primaryTopZone.zEndMm}mm)`;
      issues.push({
        id: 'shallow_slope_top_exposure',
        category: 'shallow_slope_top_exposure',
        severity,
        title: isVi
          ? 'Mặt dốc thoải lộ Top Surface / khe vỏ (thiếu phủ kín)'
          : 'Shallow curved slope exposing Top Surface / inter-wall gaps',
        detail: isVi
          ? `Vùng ${zoneSpan} có ${primaryTopZone.topSegments} nét Top surface ngắn (TB ${primaryTopZone.avgStrokeMm}mm · ${shortPct}% <2.5mm). Ở lớp ${f.layerHeightMm}mm, bước lùi ngang ΔXY ≈ ${stepOverAt12DegMm}mm vượt vỏ ngoài ${f.outerWallLineWidthMm}mm${f.onlyOneWallTop ? ' và "1 vỏ mặt đỉnh" đang cắt mất Inner wall' : ''}${f.preciseOuterWall ? '; "Precise wall" đang giảm độ chồng giữa vỏ ngoài–vỏ trong về 0%' : ''}. Giữ 3 vỏ toàn thân cho nhanh + gia cố cục bộ 7 vỏ đúng dải Z này sẽ kín mượt mà không đội thời gian.`
          : `Zone ${zoneSpan} exposes ${primaryTopZone.topSegments} fragmented top strokes (avg ${primaryTopZone.avgStrokeMm}mm, ${shortPct}% <2.5mm). At ${f.layerHeightMm}mm layer height, ΔXY ≈ ${stepOverAt12DegMm}mm exceeds ${f.outerWallLineWidthMm}mm outer wall.`,
        jumpLayer: Math.round((primaryTopZone.startLayer + primaryTopZone.endLayer) / 2),
        layerSpanLabel:
          primaryTopZone.startLayer === primaryTopZone.endLayer
            ? `L${primaryTopZone.startLayer}`
            : `L${primaryTopZone.startLayer}–L${primaryTopZone.endLayer}`,
        scorePenalty: severity === 'high' ? 16 : 10,
        patches,
      });
    }
  }

  // Synthesize surgical Z-band Height Range Modifiers for exposed curved top zones
  // (includes unified multi-layer forearm bands AND concentrated single-layer crests >= 45 segments).
  const recommendedHeightRanges: RecommendedHeightRange[] = f.exposedTopZones
    .filter(
      (z) => (z.layerCount >= 2 || z.topSegments >= 45) && z.topSegments >= 25 && z.shortStrokeRatio >= 0.4,
    )
    .slice(0, 2)
    .map((z) => {
      const minZMm = Math.max(0, Math.round((z.zStartMm - 0.8) * 10) / 10);
      const maxZMm = Math.round((z.zEndMm + 0.8) * 10) / 10;
      const overrides: Record<string, string | number | boolean> = {
        wall_loops: 7,
        only_one_wall_top: false,
        precise_outer_wall: false,
        top_surface_pattern: 'concentric',
        internal_solid_infill_pattern: 'concentric',
        infill_wall_overlap: '30%',
        top_surface_flow_ratio: 1.02,
        top_surface_speed: 40,
      };
      if (!f.hasTreeSupport && f.layerHeightMm > 0.13) {
        overrides.layer_height = snapToLadder(0.12, envelope.standardLayerHeights);
      }
      return {
        minZMm,
        maxZMm,
        startLayer: z.startLayer,
        endLayer: z.endLayer,
        reason: isVi
          ? `Gia cố riêng vùng dốc cong Z ${minZMm}–${maxZMm}mm (L${z.startLayer}–L${z.endLayer}): 7 vòng vỏ kín đỉnh + tắt Precise wall & 1-vỏ-đỉnh + đan đồng tâm${!f.hasTreeSupport && overrides.layer_height ? ` + lớp ${overrides.layer_height}mm` : ''}`
          : `Targeted slope reinforcement for Z ${minZMm}–${maxZMm}mm (L${z.startLayer}–L${z.endLayer}): 7 solid concentric walls + disable 1-wall-top & Precise wall`,
        overrides,
      };
    });

  // Synthesize the 3 goal-driven patch plans via Layer 2 solver, then overlay verified Calibration Profile if present
  const balancedPatches = applyTunedProfileToPatches(
    synthesizeOptimizationPatches(f, envelope, PRESET_GOALS.balanced, process, filament, machine, lang),
    tunedProfile,
    process,
    filament,
    machine,
    envelope,
    isVi,
  );
  const ultraFinePatches = applyTunedProfileToPatches(
    synthesizeOptimizationPatches(f, envelope, PRESET_GOALS.ultra_fine, process, filament, machine, lang),
    tunedProfile,
    process,
    filament,
    machine,
    envelope,
    isVi,
  );
  const glossyPatches = applyTunedProfileToPatches(
    synthesizeOptimizationPatches(f, envelope, PRESET_GOALS.glossy, process, filament, machine, lang),
    tunedProfile,
    process,
    filament,
    machine,
    envelope,
    isVi,
  );

  // Weighted composite score from the 6 diagnostic sub-scores
  const score = Math.round(
    clamp(
      subScores.glossAndSheen * 0.2 +
        subScores.detailSharpness * 0.2 +
        subScores.antiPitting * 0.22 +
        subScores.antiStringing * 0.16 +
        subScores.supportAndOverhang * 0.12 +
        subScores.speedEfficiency * 0.1,
      35,
      99,
    ),
  );
  const grade: PrintQualityReport['grade'] =
    score >= 90 ? 'excellent' : score >= 78 ? 'good' : score >= 65 ? 'fair' : 'risk';
  const gradeLabel =
    grade === 'excellent'
      ? isVi
        ? 'Rất mịn'
        : 'Excellent'
      : grade === 'good'
        ? isVi
          ? 'Tốt'
          : 'Good'
        : grade === 'fair'
          ? isVi
            ? 'Nên tối ưu'
            : 'Can improve'
          : isVi
            ? 'Dễ rỗ / lỗi'
            : 'High risk';

  const agentSnapshot: AgentDiagnosticSnapshot = {
    schemaVersion: '1.0',
    envelope,
    features: f,
    subScores,
    overallScore: score,
    geometryClass: f.geometryClass,
    slopeOverlapAnalysis,
    exposedTopZones: f.exposedTopZones,
    recommendedHeightRanges,
    issues: issues.map(({ id, category, severity, jumpLayer, layerSpanLabel, scorePenalty }) => ({
      id,
      category,
      severity,
      jumpLayer,
      layerSpanLabel,
      scorePenalty,
    })),
  };

  return {
    score,
    grade,
    gradeLabel,
    machineLimitSummary: (() => {
      const base = isVi
        ? `Giới hạn ${envelope.machineLabel}: vòi ${envelope.nozzleMm}mm (${envelope.minLayerH}–${envelope.maxLayerH}mm), vỏ ≤ ${envelope.maxOuterSpeedMmS}mm/s, gia tốc ≤ ${envelope.maxOuterAccelMmS2}mm/s²`
        : `${envelope.machineLabel} envelope: ${envelope.nozzleMm}mm nozzle (${envelope.minLayerH}–${envelope.maxLayerH}mm), outer ≤ ${envelope.maxOuterSpeedMmS}mm/s`;
      if (!tunedProfile) return base;
      const bits: string[] = [];
      if (tunedProfile.optimalNozzleTemp) bits.push(`${tunedProfile.optimalNozzleTemp}°C`);
      if (tunedProfile.optimalTopFlowRatio) bits.push(`TopFlow ${tunedProfile.optimalTopFlowRatio}`);
      if (tunedProfile.optimalPaK != null) bits.push(`PA ${tunedProfile.optimalPaK}`);
      if (tunedProfile.optimalRetractLen != null) bits.push(`Ret ${tunedProfile.optimalRetractLen}mm`);
      return bits.length > 0
        ? `${base} · ${isVi ? 'Đã hiệu chuẩn' : 'Calibrated'} (${bits.join(' · ')})`
        : base;
    })(),
    subScores,
    features: f,
    envelope,
    issues,
    balancedPatches,
    ultraFinePatches,
    glossyPatches,
    allPatches: balancedPatches,
    recommendedHeightRanges,
    refinementStrategies: [],
    slopeOverlapAnalysis,
    safetyAlerts: [],
    knowledgePatches: [],
    relatedReferences: [],
    referencePrints: [],
    agentSnapshot,
    metrics: {
      layerHeightMm: f.layerHeightMm,
      wallLoops: f.wallLoops,
      outerWallSpeedMin: f.outerWallSpeedMin,
      outerWallSpeedMax: f.outerWallSpeedMax,
      overhangSegCount: f.overhangSegCount,
      exposedSlopeLayers: f.exposedSlopeLayers,
      travelPercent: f.travelPercent,
    },
  };
}

/**
 * Validates and clamps an array of proposed parameter patches (from UI or AI Agent)
 * against the target printer's Hardware Safety Envelope, returning both safe patches and clamping notes.
 */
export function validateAndClampPatches(opts: {
  brand: string;
  model: string;
  machine?: ParamMap;
  patches: QualityParamPatch[];
}): {
  envelope: MachineEnvelope;
  safePatches: QualityParamPatch[];
  clampedWarnings: string[];
} {
  const envelope = resolveMachineEnvelope(opts.brand, opts.model, opts.machine ?? {});
  const clampedWarnings: string[] = [];
  const safePatches = opts.patches.map((raw) => {
    const safe = clampPatchToMachineEnvelope(raw, envelope);
    if (safe.to !== raw.to) {
      clampedWarnings.push(
        `Clamped ${raw.scope}.${raw.key}: proposed ${String(raw.to)} -> safe ${String(safe.to)} (${envelope.machineLabel})`,
      );
    }
    return safe;
  });
  return { envelope, safePatches, clampedWarnings };
}
