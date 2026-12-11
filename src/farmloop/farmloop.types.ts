export type FirmwareDialect = 'elegoo_klipper' | 'bambu' | 'anycubic' | 'flashforge' | 'generic';

export type EjectionStage = 'push_only' | 'stage_1' | 'stage_2';
export type DetachmentMode = 'push' | 'lift';
export type CooldownType = 'temperature' | 'time';
export type SweepSpeedPreset = 'slow' | 'medium' | 'fast';
export type BedClearPolicy = 'manual' | 'camera_review' | 'auto_after_eject';
export type PrintLoopMode = 'single_file' | 'queue_cycle';

export interface KeepOutZoneMm {
  id: string;
  label: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface PrinterEjectionKinematics {
  brand: string;
  model: string;
  arch: 'i3' | 'core_xy';
  enclosed: boolean;
  firmwareDialect: FirmwareDialect;
  buildVolumeMm: { x: number; y: number; z: number };
  travelLimitsMm: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  };
  /** Safe usable bed window for XY push sweeps (excludes cutter/chute/front lip). */
  safeSweepBoxMm: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  };
  keepOutZonesMm: KeepOutZoneMm[];
  toolheadPusherWidthMm: number;
  toolheadBackClearanceMm: number;
  approachClearanceZMm: number;
  cameraParkPosMm: { x: number; y: number; zOffsetMm: number };
  supportsLiftMode: boolean;
  supportsAuxFan: boolean;
  supportsCaseFan: boolean;
  stage1MaxPartHeightMm: number | null;
  thermalLimits: {
    maxNozzleTemp: number;
    maxBedTemp: number;
  };
}

export interface SweepPass {
  xPositions: number[];
  heightMm: number;
  speed: SweepSpeedPreset;
  startY?: number;
  endY?: number;
}

export interface SweepConfig {
  pushes: SweepPass[];
  clearings: number;
  pushAccelMmS2: number;
  approachClearanceZMm: number;
}

export interface FarmLoopSettings {
  stage: EjectionStage;
  detachmentMode: DetachmentMode;
  materialCode: string;
  cooldownType: CooldownType;
  cooldownTargetTempC: number;
  cooldownDurationSec: number;
  naturalCooldownMin: number;
  cooldownFansOff: boolean;
  cooldownPlateLift: boolean;
  pushHeightMm: number;
  sweepConfig: SweepConfig;
  bedTempOverrideC: number | null;
  zOffsetMm: number;
  bottomSurfaceFlow: number;
  triggerCalibrationMm: number;
  rehomeXYAfterEject: boolean;
}

export interface ZProfileSlice {
  zMin: number;
  zMax: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface ModelGeometryStats {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  footprintAreaMm2: number;
  firstLayerZ: number;
  layerCount: number;
  maxNozzleTemp: number;
  maxBedTemp: number;
  estimatedSec: number | null;
  filamentGrams: number;
  filamentMeters: number;
  hasBrimOrRaft: boolean;
  hasSupport: boolean;
  /** Sampled 2D extrusion segments [x1, y1, x2, y2] in plate mm for preview rendering. */
  previewSegments: Array<[number, number, number, number]>;
  /** Multi-layer contiguous Z silhouette slabs for realistic 3D & side-profile ejection simulation. */
  zProfileSlices?: ZProfileSlice[];
}

export type RiskSeverity = 'info' | 'warn' | 'critical';

export interface DetachmentRiskWarning {
  code:
    | 'flat_part_too_thin'
    | 'rear_clearance_tight'
    | 'brim_or_raft_detected'
    | 'large_footprint_adhesion'
    | 'exceeds_stage1_height'
    | 'high_cooldown_temp'
    | 'keep_out_overlap'
    | 'push_height_clamped'
    | 'bambu_early_m190_exit';
  severity: RiskSeverity;
  messageVi: string;
  messageEn: string;
}

export interface SimulatedSweepSegment {
  laneIndex: number;
  passType: 'approach' | 'descend' | 'push' | 'retract_lift' | 'clearing';
  x1: number;
  y1: number;
  z1: number;
  x2: number;
  y2: number;
  z2: number;
  feedrateMmMin: number;
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface BedVisionCalibration {
  /** 4 corners on normalized image [0..1] in clockwise order: back-left, back-right, front-right, front-left. */
  bedQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint];
  minDebrisAreaMm2: number;
  sensitivity: number;
  baselineCapturedAt?: string | null;
}

export interface DirtyCluster {
  id: number;
  minXMm: number;
  maxXMm: number;
  minYMm: number;
  maxYMm: number;
  centerXMm: number;
  centerYMm: number;
  widthMm: number;
  depthMm: number;
  areaMm2: number;
  maxScore: number;
  confidence: number;
  imageQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint];
}

export interface BedVisionScanResult {
  printerId: string;
  status: 'clean' | 'dirty' | 'uncertain';
  needsBaselineCalibration: boolean;
  dirtyAreaPct: number;
  exposureGain: number;
  gridSize: number;
  gridScores: number[];
  clusters: DirtyCluster[];
  recommendedSweepPasses: SweepPass[];
  scannedAt: string;
  notes: string[];
}

export interface FarmLoopInspectResult {
  filename: string;
  fileFormat: 'gcode' | 'threemf';
  geometry: ModelGeometryStats;
  kinematics: PrinterEjectionKinematics;
  recommendedSettings: FarmLoopSettings;
  warnings: DetachmentRiskWarning[];
  hasThumbnail: boolean;
}
