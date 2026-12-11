import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { PrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import {
  GeometryAnalysisService,
  type GeometryFeatureVector,
  type GeometryMetricOrigin,
} from '../context/geometry-analysis.service';
import type { PrintPurpose } from '../context/print-context';
import {
  type ExperimentDatasetSplit,
  verifyNoDatasetSplitLeakage,
} from '../experiments/experiment-contracts';
import { sha256Buffer } from './portable-zip.util';

/**
 * Automatic STL Discovery, Multi-Label Geometry Profiling, Dataset Coverage Catalog &
 * Grouped Anti-Leakage Dataset Splitter (Phase 11.1 — Sections 2, 3, 4 & 5).
 *
 * Designed for real-world unclassified `models/` folders:
 *  - Recursively scans subdirectories & case-insensitive `.stl` extensions.
 *  - Detects binary vs ASCII STL, SHA-256 exact duplicates, scale variants, and near-duplicates.
 *  - Reuses `GeometryAnalysisService` without mutating, scaling, or rotating STLs.
 *  - Declares STL unitless `mm` assumption and warns on abnormal scales or build-volume overflow.
 *  - Assigns non-exclusive multi-label geometry tags (12 canonical tags) with confidence & provenance.
 *  - NEVER infers print purpose, strength, or dimensional tolerance from filename or geometry
 *    (`purpose = 'unknown'` unless explicitly provided by user).
 *  - Groups duplicates, scale variants & near-duplicates into shared `geometryFamilyId` BEFORE
 *    seeded `70/15/15` split to prevent train/validation/held-out leakage.
 */

export const ALL_GEOMETRY_PROFILE_TAGS = [
  'organic_curved',
  'mechanical_flat',
  'mixed_geometry',
  'tall_slender',
  'low_wide',
  'high_overhang',
  'bridge_sensitive',
  'thin_wall',
  'fine_detail',
  'shallow_slope',
  'low_bed_contact',
  'complex_mesh',
] as const;

export type GeometryProfileTag = (typeof ALL_GEOMETRY_PROFILE_TAGS)[number];

export interface GeometryTagAttribution {
  tag: GeometryProfileTag;
  confidence: number;
  basisMetric: string;
  origin: GeometryMetricOrigin;
}

export interface AutomaticGeometryProfile {
  tags: GeometryProfileTag[];
  tagAttributions: GeometryTagAttribution[];
  continuousFeatures: {
    boundingBoxMm: { x: number; y: number; z: number };
    volumeCm3: number;
    surfaceAreaCm2: number;
    triangleCount: number;
    slendernessRatio: number;
    aspectRatioXY: number;
    baseFootprintRatio: number;
    flatRatio: number;
    highCurvatureRatio: number;
    shallowSlopeAreaRatio: number;
    overhangAreaTotalMm2: number;
    severeOverhangAreaMm2: number;
    floatingIslandsCount: number;
    bridgeMaxSpanMm: number;
    bridgeCount: number;
    thinWallRegionsCount: number;
    estimatedMinThicknessMm: number | null;
    smallFeatureScaleMm: number | null;
    tippingRisk: 'low' | 'medium' | 'high';
  };
  provenance: Record<string, GeometryMetricOrigin>;
  unknownFields: {
    printPurpose: 'unknown' | 'user_provided';
    minimumStrength: 'unknown';
    dimensionalToleranceMm: 'unknown';
    stlUnitMetadata: 'unknown_assumed_mm';
    aestheticPriorityZones: 'unknown';
  };
}

export interface StlFormatInspection {
  format: 'binary' | 'ascii' | 'invalid';
  declaredTriangles: number | null;
  reason: string | null;
}

export interface DiscoveredModelRecord {
  modelId: string;
  absolutePath: string;
  relativePath: string;
  filename: string;
  stlSha256: string;
  stlBytes: number;
  stlFormat: 'binary' | 'ascii';
  unitAssumption: 'mm_assumed_stl_unitless';
  /** No automatic repair, scaling, or rotation is applied */
  appliedTransform: {
    rotationDeg: { x: 0; y: 0; z: 0 };
    scalePct: { x: 100; y: 100; z: 100 };
  };
  fitsBuildVolume: boolean;
  buildVolumeWarnings: string[];
  dimensionAnomalyWarnings: string[];
  meshWarnings: string[];
  needsReview: boolean;
  reviewReasons: string[];
  duplicateKind: 'unique' | 'scale_variant' | 'near_duplicate';
  relatedToModelId: string | null;
  estimatedScaleFactorVsReference: number | null;
  geometryFamilyId: string;
  datasetSplit: ExperimentDatasetSplit;
  purpose: PrintPurpose;
  geometry: GeometryFeatureVector;
  profile: AutomaticGeometryProfile;
  shapeSignature: number[];
}

export interface DuplicateFileEntry {
  relativePath: string;
  filename: string;
  stlSha256: string;
  stlBytes: number;
  canonicalModelId: string;
  canonicalRelativePath: string;
}

export interface ModelImportError {
  relativePath: string;
  filename: string;
  stlBytes: number;
  stage: 'format_check' | 'geometry_parse' | 'io_read';
  error: string;
}

export interface DatasetSplitPolicy {
  developmentRatio: number;
  validationRatio: number;
  heldOutRatio: number;
  seed: number;
}

export const DEFAULT_DATASET_SPLIT_POLICY: DatasetSplitPolicy = {
  developmentRatio: 0.7,
  validationRatio: 0.15,
  heldOutRatio: 0.15,
  seed: 20261211,
};

export interface DatasetSplitManifest {
  policy: DatasetSplitPolicy;
  totalValidModels: number;
  totalFamilies: number;
  countsBySplit: Record<ExperimentDatasetSplit, number>;
  familyAssignments: Record<string, ExperimentDatasetSplit>;
  leakageCheckPassed: boolean;
  leakageViolations: string[];
  retrievalEligibilityNote: string;
}

export interface ModelCatalogSummary {
  schemaVersion: '1.0.0';
  scannedAt: string;
  modelsDirectory: string;
  unitAssumption: 'mm_assumed_stl_unitless';
  printerBuildVolumeMm: { x: number; y: number; z: number };
  totals: {
    totalStlFilesFound: number;
    validUniqueModels: number;
    exactDuplicatesSkipped: number;
    invalidModelsFailed: number;
    scaleVariantsDetected: number;
    nearDuplicatesDetected: number;
    printerCompatibleModels: number;
    printerIncompatibleModels: number;
    modelsNeedingReview: number;
  };
  geometryTagDistribution: Record<GeometryProfileTag, { count: number; pctOfValid: number }>;
  dimensionSummaryMm: {
    x: { min: number; median: number; max: number } | null;
    y: { min: number; median: number; max: number } | null;
    z: { min: number; median: number; max: number } | null;
    byScaleClass: Record<'miniature_under_60mm' | 'medium_60_150mm' | 'large_over_150mm', number>;
  };
  complexityDistribution: {
    low_under_5k: number;
    medium_5k_50k: number;
    high_50k_200k: number;
    ultra_over_200k: number;
  };
  modelFamilies: Array<{
    geometryFamilyId: string;
    datasetSplit: ExperimentDatasetSplit;
    memberCount: number;
    memberFiles: string[];
    hasScaleVariants: boolean;
    hasNearDuplicates: boolean;
    dominantTags: GeometryProfileTag[];
  }>;
  missingGeometryCoverage: Array<{
    tag: GeometryProfileTag;
    suggestion: string;
  }>;
  incompatibleWithPrinterModels: Array<{
    modelId: string;
    relativePath: string;
    boundingBoxMm: { x: number; y: number; z: number };
    reasons: string[];
  }>;
  modelsNeedingReview: Array<{
    modelId: string;
    relativePath: string;
    reasons: string[];
  }>;
  exactDuplicates: DuplicateFileEntry[];
  importErrors: ModelImportError[];
  splitManifest: DatasetSplitManifest;
}

export interface ModelDiscoveryResult {
  models: DiscoveredModelRecord[];
  exactDuplicates: DuplicateFileEntry[];
  importErrors: ModelImportError[];
  catalogSummary: ModelCatalogSummary;
}

// ---------------------------------------------------------------------------
// Helpers: STL Format Inspection, Shape Fingerprint, Multi-Label Tagging
// ---------------------------------------------------------------------------

export function inspectStlFormat(buf: Buffer): StlFormatInspection {
  if (!buf || buf.byteLength < 15) {
    return { format: 'invalid', declaredTriangles: null, reason: 'File too small (< 15 bytes)' };
  }
  if (buf.byteLength >= 84) {
    const triCount = buf.readUInt32LE(80);
    if (triCount > 0 && 84 + triCount * 50 === buf.byteLength) {
      return { format: 'binary', declaredTriangles: triCount, reason: null };
    }
  }
  const head = buf.subarray(0, Math.min(buf.byteLength, 2048)).toString('utf8');
  if (/^\s*solid\b/i.test(head) && /facet\s+normal|vertex\s+/i.test(head)) {
    return { format: 'ascii', declaredTriangles: null, reason: null };
  }
  // Fallback scan for ASCII files whose header comment exceeds 2KB or lacks leading solid
  const sample = buf.subarray(0, Math.min(buf.byteLength, 16384)).toString('utf8');
  if (/vertex\s+[-+]?\d/i.test(sample)) {
    return { format: 'ascii', declaredTriangles: null, reason: null };
  }
  return {
    format: 'invalid',
    declaredTriangles: null,
    reason: 'Buffer matches neither binary STL (84 + 50*N bytes) nor ASCII STL vertex syntax',
  };
}

/**
 * Computes a scale-invariant 11-dimensional shape fingerprint from `GeometryFeatureVector`
 * so uniform scale variants (e.g. 50% vs 100% vs 200%) & near-duplicates cluster into
 * the same `geometryFamilyId` automatically!
 */
export function computeScaleInvariantShapeSignature(geom: GeometryFeatureVector): number[] {
  const dims = [
    geom.fundamentals.boundingBoxMm.x,
    geom.fundamentals.boundingBoxMm.y,
    geom.fundamentals.boundingBoxMm.z,
  ].sort((a, b) => a - b);
  const maxD = Math.max(dims[2], 1e-6);
  const r0 = dims[0] / maxD;
  const r1 = dims[1] / maxD;
  const volMm3 = Math.max(0, geom.fundamentals.volumeCm3 * 1000);
  const areaMm2 = Math.max(1e-6, geom.fundamentals.surfaceAreaCm2 * 100);
  // Dimensionless isoperimetric sphericity proxy in [0, 1]
  const sphericity = Math.min(1, (36 * Math.PI * volMm3 * volMm3) ** (1 / 3) / areaMm2);
  const norm = geom.shape.surfaceNormalDistribution;
  const curv = geom.shape.curvatureDistribution;

  return [
    r0,
    r1,
    sphericity,
    norm.upRatio,
    norm.downRatio,
    norm.horizontalWallRatio,
    norm.shallowUpSlopeRatio,
    norm.overhangDownSlopeRatio,
    curv.flatRatio,
    curv.moderateCurvatureRatio,
    curv.highCurvatureRatio,
  ];
}

function signatureSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sumSq += d * d;
  }
  const rmse = Math.sqrt(sumSq / a.length);
  return Math.max(0, Math.min(1, 1 - rmse * 3));
}

/**
 * Assigns non-exclusive multi-label geometry tags (12 canonical tags) strictly from
 * `GeometryFeatureVector` metrics — NEVER guesses purpose/strength/tolerance!
 */
export function profileGeometryTags(
  geom: GeometryFeatureVector,
  opts?: { userProvidedPurpose?: PrintPurpose | null; nozzleDiameterMm?: number },
): AutomaticGeometryProfile {
  const nozzle = opts?.nozzleDiameterMm ?? 0.4;
  const bb = geom.fundamentals.boundingBoxMm;
  const shape = geom.shape;
  const p = geom.printability;
  const curv = shape.curvatureDistribution;
  const totalAreaMm2 = Math.max(1, geom.fundamentals.surfaceAreaCm2 * 100);
  const overhangAreaRatio = p.overhangAreaTotalMm2 / totalAreaMm2;

  const attributions: GeometryTagAttribution[] = [];
  const addTag = (
    tag: GeometryProfileTag,
    confidence: number,
    basisMetric: string,
    origin: GeometryMetricOrigin,
  ) => {
    attributions.push({
      tag,
      confidence: Math.round(Math.max(0.1, Math.min(0.99, confidence)) * 100) / 100,
      basisMetric,
      origin,
    });
  };

  // 1-3: Surface curvature class (organic_curved / mechanical_flat / mixed_geometry)
  // Note: Sharp 90-degree CAD edges register as dihedral >= 25deg (highCurvatureRatio),
  // whereas smooth organic surfaces exhibit high moderateCurvatureRatio (5-25deg transitions)
  // and low orthogonal planar face ratio (up + down + vertical walls).
  const norm = shape.surfaceNormalDistribution;
  const orthogonalFaceRatio = Math.min(1, norm.upRatio + norm.downRatio + norm.horizontalWallRatio);
  const curvedRatio = curv.moderateCurvatureRatio + curv.highCurvatureRatio;
  if (
    (curv.flatRatio >= 0.65 && curv.moderateCurvatureRatio < 0.12) ||
    (orthogonalFaceRatio >= 0.85 && curv.moderateCurvatureRatio <= 0.1 && p.shallowSlopeAreaRatio < 0.06)
  ) {
    addTag(
      'mechanical_flat',
      Math.min(0.95, 0.55 + Math.max(curv.flatRatio, orthogonalFaceRatio) * 0.38),
      `orthogonalFaceRatio=${orthogonalFaceRatio.toFixed(2)}, flatRatio=${curv.flatRatio.toFixed(2)}, moderateCurv=${curv.moderateCurvatureRatio.toFixed(2)}`,
      'estimated_geometry',
    );
  } else if (
    (curv.moderateCurvatureRatio >= 0.25 && orthogonalFaceRatio < 0.72) ||
    (curvedRatio >= 0.55 && curv.flatRatio <= 0.45 && orthogonalFaceRatio < 0.65)
  ) {
    addTag(
      'organic_curved',
      Math.min(0.95, 0.5 + Math.max(curv.moderateCurvatureRatio * 1.1, curvedRatio * 0.45)),
      `moderateCurv=${curv.moderateCurvatureRatio.toFixed(2)}, orthogonalFaceRatio=${orthogonalFaceRatio.toFixed(2)}, shallowSlope=${p.shallowSlopeAreaRatio.toFixed(2)}`,
      'estimated_geometry',
    );
  } else {
    addTag(
      'mixed_geometry',
      0.72,
      `orthogonalFaceRatio=${orthogonalFaceRatio.toFixed(2)}, flatRatio=${curv.flatRatio.toFixed(2)}, moderateCurv=${curv.moderateCurvatureRatio.toFixed(2)}`,
      'estimated_geometry',
    );
  }

  // 4-5: Macro proportions (tall_slender / low_wide)
  if (
    shape.slendernessRatio >= 2.0 ||
    p.stabilityIndicators.heightToBaseRatio >= 2.0 ||
    p.stabilityIndicators.tippingRisk === 'high'
  ) {
    addTag(
      'tall_slender',
      Math.min(0.96, 0.55 + Math.min(shape.slendernessRatio, 4) * 0.1),
      `slenderness=${shape.slendernessRatio.toFixed(2)}, heightToBase=${p.stabilityIndicators.heightToBaseRatio.toFixed(2)}`,
      'directly_measured_stl',
    );
  }
  const baseMin = Math.min(bb.x, bb.y);
  if (bb.z > 0 && baseMin / bb.z >= 1.6) {
    addTag(
      'low_wide',
      Math.min(0.95, 0.6 + Math.min(baseMin / bb.z, 4) * 0.08),
      `minXY/Z=${(baseMin / bb.z).toFixed(2)} (${bb.x.toFixed(1)}x${bb.y.toFixed(1)}x${bb.z.toFixed(1)}mm)`,
      'directly_measured_stl',
    );
  }

  // 6: high_overhang
  if (
    p.overhangAreaTotalMm2 >= 40 ||
    p.severeOverhangAreaMm2 >= 15 ||
    overhangAreaRatio >= 0.05 ||
    p.floatingIslandsCount > 0
  ) {
    addTag(
      'high_overhang',
      Math.min(0.96, 0.55 + Math.min(overhangAreaRatio * 3, 0.35) + (p.floatingIslandsCount > 0 ? 0.1 : 0)),
      `overhangArea=${p.overhangAreaTotalMm2.toFixed(1)}mm2 (${(overhangAreaRatio * 100).toFixed(1)}%), floatingIslands=${p.floatingIslandsCount}`,
      'estimated_geometry',
    );
  }

  // 7: bridge_sensitive
  if (p.bridgeCandidates.count > 0 && p.bridgeCandidates.maxEstimatedSpanMm >= 6) {
    addTag(
      'bridge_sensitive',
      Math.min(0.92, 0.55 + Math.min(p.bridgeCandidates.maxEstimatedSpanMm / 40, 0.35)),
      `bridges=${p.bridgeCandidates.count}, maxSpan=${p.bridgeCandidates.maxEstimatedSpanMm.toFixed(1)}mm`,
      'estimated_geometry',
    );
  }

  // 8: thin_wall (separates direct Z-bin local thickness from 2V/A heuristic shell proxy!)
  const minThick = shape.estimatedLocalThicknessMm.min;
  const proxyThick = shape.equivalentThicknessProxyMm;
  if (p.thinWallRegionsCount > 0 || (minThick !== null && minThick <= nozzle * 3.5)) {
    addTag(
      'thin_wall',
      Math.min(
        0.9,
        0.58 +
          (p.thinWallRegionsCount > 0 ? 0.2 : 0) +
          (minThick !== null && minThick <= nozzle * 2.5 ? 0.12 : 0),
      ),
      `thinWallRegions=${p.thinWallRegionsCount}, minLocalThickness=${minThick ?? 'unknown'}mm`,
      'estimated_geometry',
    );
  } else if (
    proxyThick &&
    proxyThick.valueMm !== null &&
    proxyThick.valueMm > 0 &&
    proxyThick.valueMm < 2.0
  ) {
    // Priority 2 #3: Explicitly label 2V/A as heuristic proxy with downgraded confidence on non-watertight meshes!
    const proxyConf = proxyThick.reliability === 'proxy_watertight' ? 0.65 : 0.45;
    addTag(
      'thin_wall',
      proxyConf,
      `equivalentThicknessProxy(2V/A)=${proxyThick.valueMm}mm (reliability=${proxyThick.reliability}; NOT measured local wall thickness)`,
      'heuristic_proxy',
    );
  }

  // 9: fine_detail (uses geometric feature scale + local curvature, NOT triangle count alone!)
  const smallScale = shape.smallFeatureScaleMm;
  if (
    (smallScale !== null && smallScale <= nozzle * 2.5) ||
    (geom.fundamentals.modelScaleMmMax <= 60 && curv.highCurvatureRatio >= 0.2)
  ) {
    addTag(
      'fine_detail',
      0.72,
      `smallFeatureScale=${smallScale ?? 'unknown'}mm, highCurvatureRatio=${curv.highCurvatureRatio.toFixed(2)}`,
      'estimated_geometry',
    );
  }

  // 10: shallow_slope
  if (p.shallowSlopeAreaRatio >= 0.08 || p.stairSteppingSensitivity !== 'low') {
    addTag(
      'shallow_slope',
      Math.min(0.94, 0.55 + Math.min(p.shallowSlopeAreaRatio * 1.5, 0.35)),
      `shallowSlopeAreaRatio=${p.shallowSlopeAreaRatio.toFixed(2)}, stairStepping=${p.stairSteppingSensitivity}`,
      'estimated_geometry',
    );
  }

  // 11: low_bed_contact
  if (shape.baseFootprintRatio < 0.22 || (shape.bedContactAreaMm2 < 120 && bb.z >= 25)) {
    addTag(
      'low_bed_contact',
      Math.min(0.94, 0.6 + (shape.baseFootprintRatio < 0.12 ? 0.25 : 0.12)),
      `baseFootprintRatio=${shape.baseFootprintRatio.toFixed(2)}, bedContact=${shape.bedContactAreaMm2.toFixed(1)}mm2`,
      'directly_measured_stl',
    );
  }

  // 12: complex_mesh
  if (geom.fundamentals.triangleCount >= 50_000 || geom.fundamentals.connectedComponents > 2) {
    addTag(
      'complex_mesh',
      Math.min(0.96, 0.65 + (geom.fundamentals.triangleCount >= 150_000 ? 0.25 : 0.15)),
      `triangles=${geom.fundamentals.triangleCount}, components=${geom.fundamentals.connectedComponents}`,
      'directly_measured_stl',
    );
  }

  return {
    tags: attributions.map((a) => a.tag),
    tagAttributions: attributions,
    continuousFeatures: {
      boundingBoxMm: bb,
      volumeCm3: geom.fundamentals.volumeCm3,
      surfaceAreaCm2: geom.fundamentals.surfaceAreaCm2,
      triangleCount: geom.fundamentals.triangleCount,
      slendernessRatio: shape.slendernessRatio,
      aspectRatioXY: shape.aspectRatioXY,
      baseFootprintRatio: shape.baseFootprintRatio,
      flatRatio: curv.flatRatio,
      highCurvatureRatio: curv.highCurvatureRatio,
      shallowSlopeAreaRatio: p.shallowSlopeAreaRatio,
      overhangAreaTotalMm2: p.overhangAreaTotalMm2,
      severeOverhangAreaMm2: p.severeOverhangAreaMm2,
      floatingIslandsCount: p.floatingIslandsCount,
      bridgeMaxSpanMm: p.bridgeCandidates.maxEstimatedSpanMm,
      bridgeCount: p.bridgeCandidates.count,
      thinWallRegionsCount: p.thinWallRegionsCount,
      estimatedMinThicknessMm: shape.estimatedLocalThicknessMm.min,
      smallFeatureScaleMm: shape.smallFeatureScaleMm,
      tippingRisk: p.stabilityIndicators.tippingRisk,
    },
    provenance: { ...geom.provenance },
    unknownFields: {
      printPurpose:
        opts?.userProvidedPurpose && opts.userProvidedPurpose !== 'unknown' ? 'user_provided' : 'unknown',
      minimumStrength: 'unknown',
      dimensionalToleranceMm: 'unknown',
      stlUnitMetadata: 'unknown_assumed_mm',
      aestheticPriorityZones: 'unknown',
    },
  };
}

const MISSING_TAG_SUGGESTIONS: Record<GeometryProfileTag, string> = {
  organic_curved:
    'Add organic sculptures/figurines/curved vases for stair-stepping & surface gloss coverage.',
  mechanical_flat:
    'Add prismatic brackets/housings/enclosures for dimensional accuracy & flat top-surface coverage.',
  mixed_geometry: 'Add hybrid enclosures with fillets/domes combining flat mounts and curved exteriors.',
  tall_slender:
    'Add tall narrow pillars/towers (height/base >= 2.0) to cover acceleration & tipping stability.',
  low_wide: 'Add flat wide trays/plates to test large bed contact & warping/adhesion behavior.',
  high_overhang:
    'Add cantilevered brackets or statues with >45° overhangs to cover support strategy optimization.',
  bridge_sensitive: 'Add models with >= 8mm horizontal air-gap bridges to cover bridging speed & cooling.',
  thin_wall: 'Add shells/clips with 0.8–1.4mm thin walls to test Arachne vs Classic wall generator.',
  fine_detail: 'Add small high-curvature miniatures/embossed parts for detail sharpness & Local Fine Z.',
  shallow_slope:
    'Add domes/cones/topographic surfaces to cover stair-stepping & adaptive/variable layer height.',
  low_bed_contact: 'Add tapered bases/legs to test brim adhesion & Z-hop knockover protection.',
  complex_mesh:
    'Add high-poly (>50k triangles) sculpted STLs to benchmark streaming & short-segment motion limits.',
};

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0
    ? Math.round(((s[mid - 1] + s[mid]) / 2) * 100) / 100
    : Math.round(s[mid] * 100) / 100;
}

/**
 * Deterministic seeded grouped dataset splitter (Phase 11.1 — Section 5).
 * Groups by `geometryFamilyId` so duplicates, scale variants, and near-duplicates
 * ALWAYS stay in the same split with zero leakage!
 */
export function assignGroupedDatasetSplits(
  models: DiscoveredModelRecord[],
  policy: DatasetSplitPolicy = DEFAULT_DATASET_SPLIT_POLICY,
): DatasetSplitManifest {
  const familyIds = [...new Set(models.map((m) => m.geometryFamilyId))].sort();
  // Seeded deterministic ordering of families using SHA-256(seed:familyId)
  const rankedFamilies = familyIds
    .map((fam) => ({
      fam,
      key: createHash('sha256').update(`p11_split:${policy.seed}:${fam}`).digest('hex'),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((x) => x.fam);

  const familyAssignments: Record<string, ExperimentDatasetSplit> = {};
  const n = rankedFamilies.length;

  if (n === 0) {
    return {
      policy,
      totalValidModels: 0,
      totalFamilies: 0,
      countsBySplit: { development: 0, validation: 0, held_out: 0 },
      familyAssignments: {},
      leakageCheckPassed: true,
      leakageViolations: [],
      retrievalEligibilityNote:
        'validation and held_out splits are excluded from Experience RAG during evaluation.',
    };
  }

  let valCount = 0;
  let heldCount = 0;
  if (n >= 5) {
    valCount = Math.max(1, Math.round(n * policy.validationRatio));
    heldCount = Math.max(1, Math.round(n * policy.heldOutRatio));
    while (valCount + heldCount >= n && (valCount > 1 || heldCount > 1)) {
      if (valCount >= heldCount) valCount--;
      else heldCount--;
    }
  } else if (n >= 3) {
    valCount = 1;
    heldCount = 1;
  } else if (n === 2) {
    valCount = 1;
    heldCount = 0;
  }

  const devCount = Math.max(1, n - valCount - heldCount);
  for (let i = 0; i < n; i++) {
    const fam = rankedFamilies[i];
    if (i < devCount) familyAssignments[fam] = 'development';
    else if (i < devCount + valCount) familyAssignments[fam] = 'validation';
    else familyAssignments[fam] = 'held_out';
  }

  const countsBySplit: Record<ExperimentDatasetSplit, number> = {
    development: 0,
    validation: 0,
    held_out: 0,
  };
  for (const m of models) {
    m.datasetSplit = familyAssignments[m.geometryFamilyId] ?? 'development';
    countsBySplit[m.datasetSplit]++;
  }

  const leakCheck = verifyNoDatasetSplitLeakage(
    models.map((m) => ({
      modelHash: m.stlSha256,
      modelFamily: m.geometryFamilyId,
      datasetSplit: m.datasetSplit,
    })),
  );

  return {
    policy,
    totalValidModels: models.length,
    totalFamilies: n,
    countsBySplit,
    familyAssignments,
    leakageCheckPassed: leakCheck.valid,
    leakageViolations: leakCheck.leakageViolations,
    retrievalEligibilityNote:
      'validation and held_out splits are hard-excluded from Experience RAG during evaluation (development only).',
  };
}

@Injectable()
export class ModelDiscoveryService {
  constructor(private readonly geometryAnalyzer: GeometryAnalysisService) {}

  discoverDirectory(input: {
    modelsDirectory: string;
    hardwareSpecs: PrinterHardwareSpecs;
    nozzleDiameterMm?: number;
    defaultPurpose?: PrintPurpose;
    splitPolicy?: Partial<DatasetSplitPolicy>;
    continueOnModelFailure?: boolean;
  }): ModelDiscoveryResult {
    const absDir = path.resolve(input.modelsDirectory);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      throw new Error(`Models directory does not exist: ${absDir}`);
    }

    const continueOnFailure = input.continueOnModelFailure !== false;
    const defaultPurpose: PrintPurpose = input.defaultPurpose ?? 'unknown';
    const buildVol = input.hardwareSpecs.buildVolumeMm;
    const nozzleMm = input.nozzleDiameterMm ?? 0.4;

    // 1. Recursive case-insensitive `.stl` discovery
    const stlFiles: string[] = [];
    const walk = (dir: string) => {
      const entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.stl')) {
          stlFiles.push(full);
        }
      }
    };
    walk(absDir);

    const models: DiscoveredModelRecord[] = [];
    const exactDuplicates: DuplicateFileEntry[] = [];
    const importErrors: ModelImportError[] = [];
    const canonicalByHash = new Map<string, DiscoveredModelRecord>();

    for (const fullPath of stlFiles) {
      const relPath = path.relative(absDir, fullPath).replace(/\\/g, '/');
      const filename = path.basename(fullPath);

      let buf: Buffer;
      try {
        buf = fs.readFileSync(fullPath);
      } catch (err) {
        const errRec: ModelImportError = {
          relativePath: relPath,
          filename,
          stlBytes: 0,
          stage: 'io_read',
          error: (err as Error).message,
        };
        importErrors.push(errRec);
        if (!continueOnFailure) throw err;
        continue;
      }

      const stlSha256 = sha256Buffer(buf);
      const existingCanon = canonicalByHash.get(stlSha256);
      if (existingCanon) {
        exactDuplicates.push({
          relativePath: relPath,
          filename,
          stlSha256,
          stlBytes: buf.length,
          canonicalModelId: existingCanon.modelId,
          canonicalRelativePath: existingCanon.relativePath,
        });
        continue;
      }

      // Check Binary vs ASCII STL format
      const fmt = inspectStlFormat(buf);
      if (fmt.format === 'invalid') {
        importErrors.push({
          relativePath: relPath,
          filename,
          stlBytes: buf.length,
          stage: 'format_check',
          error: fmt.reason ?? 'Invalid STL format',
        });
        if (!continueOnFailure) {
          throw new Error(`Invalid STL "${relPath}": ${fmt.reason}`);
        }
        continue;
      }

      // Parse & compute full GeometryFeatureVector without modifying STL!
      let geom: GeometryFeatureVector;
      try {
        geom = this.geometryAnalyzer.analyzeStl(filename, buf, {
          buildVolumeMm: buildVol,
        });
      } catch (err) {
        importErrors.push({
          relativePath: relPath,
          filename,
          stlBytes: buf.length,
          stage: 'geometry_parse',
          error: (err as Error).message,
        });
        if (!continueOnFailure) throw err;
        continue;
      }

      const bb = geom.fundamentals.boundingBoxMm;
      const buildVolumeWarnings: string[] = [];
      const fitsBuildVolume =
        bb.x <= buildVol.x + 0.01 && bb.y <= buildVol.y + 0.01 && bb.z <= buildVol.z + 0.01;
      if (!fitsBuildVolume) {
        buildVolumeWarnings.push(
          `Exceeds build volume (${bb.x.toFixed(1)}×${bb.y.toFixed(1)}×${bb.z.toFixed(1)}mm vs printer ${buildVol.x}×${buildVol.y}×${buildVol.z}mm). Not auto-scaled.`,
        );
      }

      // Unitless STL abnormal dimension checks
      const dimensionAnomalyWarnings: string[] = [];
      const maxDim = geom.fundamentals.modelScaleMmMax;
      if (maxDim < 3.0) {
        dimensionAnomalyWarnings.push(
          `Abnormally tiny max dimension (${maxDim.toFixed(2)}mm) — STL files carry no reliable units (assumed mm); file may have been exported in meters or inches.`,
        );
      } else if (maxDim > 1000) {
        dimensionAnomalyWarnings.push(
          `Abnormally huge max dimension (${maxDim.toFixed(1)}mm) — STL files carry no reliable units (assumed mm); verify export scale.`,
        );
      } else if (Math.min(bb.x, bb.y, bb.z) < 0.4) {
        dimensionAnomalyWarnings.push(
          `Extremely thin axis (${Math.min(bb.x, bb.y, bb.z).toFixed(2)}mm < nozzle ${nozzleMm}mm) — may slice empty or fail adhesion.`,
        );
      }

      const meshWarnings: string[] = [];
      if (!geom.fundamentals.meshValid) {
        meshWarnings.push('Mesh validity check failed (degenerate/zero-volume mesh).');
      }
      if (geom.fundamentals.manifoldStatus === 'non_manifold_or_open') {
        meshWarnings.push(
          'Open or non-manifold edges detected; verify watertightness before relying on volume metrics.',
        );
      }

      const profile = profileGeometryTags(geom, {
        userProvidedPurpose: defaultPurpose,
        nozzleDiameterMm: nozzleMm,
      });
      const shapeSignature = computeScaleInvariantShapeSignature(geom);

      // Detect scale variants & near-duplicates against previously discovered models!
      let duplicateKind: DiscoveredModelRecord['duplicateKind'] = 'unique';
      let relatedToModelId: string | null = null;
      let estimatedScaleFactorVsReference: number | null = null;
      let geometryFamilyId = `fam_${stlSha256.slice(0, 10)}`;

      for (const prev of models) {
        const sim = signatureSimilarity(shapeSignature, prev.shapeSignature);
        const sameTris = prev.geometry.fundamentals.triangleCount === geom.fundamentals.triangleCount;
        const scaleRatio =
          prev.geometry.fundamentals.modelScaleMmMax > 1e-6
            ? Math.round((maxDim / prev.geometry.fundamentals.modelScaleMmMax) * 1000) / 1000
            : 1;

        if (sameTris && sim >= 0.96 && Math.abs(scaleRatio - 1) >= 0.02) {
          duplicateKind = 'scale_variant';
          relatedToModelId = prev.modelId;
          estimatedScaleFactorVsReference = scaleRatio;
          geometryFamilyId = prev.geometryFamilyId;
          break;
        }
        if (
          sim >= 0.94 &&
          Math.abs(prev.geometry.fundamentals.triangleCount - geom.fundamentals.triangleCount) /
            Math.max(1, prev.geometry.fundamentals.triangleCount) <=
            0.15
        ) {
          duplicateKind = 'near_duplicate';
          relatedToModelId = prev.modelId;
          estimatedScaleFactorVsReference = scaleRatio;
          geometryFamilyId = prev.geometryFamilyId;
          break;
        }
      }

      const reviewReasons = [
        ...buildVolumeWarnings,
        ...dimensionAnomalyWarnings,
        ...meshWarnings,
        ...(duplicateKind !== 'unique'
          ? [
              `Grouped with "${relatedToModelId}" as ${duplicateKind} (scale×${estimatedScaleFactorVsReference ?? 1}) in family ${geometryFamilyId}`,
            ]
          : []),
      ];

      const rec: DiscoveredModelRecord = {
        modelId: `mdl_${String(models.length + 1).padStart(3, '0')}_${stlSha256.slice(0, 8)}`,
        absolutePath: fullPath,
        relativePath: relPath,
        filename,
        stlSha256,
        stlBytes: buf.length,
        stlFormat: fmt.format,
        unitAssumption: 'mm_assumed_stl_unitless',
        appliedTransform: { rotationDeg: { x: 0, y: 0, z: 0 }, scalePct: { x: 100, y: 100, z: 100 } },
        fitsBuildVolume,
        buildVolumeWarnings,
        dimensionAnomalyWarnings,
        meshWarnings,
        needsReview: reviewReasons.length > 0,
        reviewReasons,
        duplicateKind,
        relatedToModelId,
        estimatedScaleFactorVsReference,
        geometryFamilyId,
        datasetSplit: 'development',
        purpose: defaultPurpose,
        geometry: geom,
        profile,
        shapeSignature,
      };
      canonicalByHash.set(stlSha256, rec);
      models.push(rec);
    }

    // 2. Assign grouped deterministic splits (70/15/15 default, grouped by geometryFamilyId!)
    const splitPolicy: DatasetSplitPolicy = {
      ...DEFAULT_DATASET_SPLIT_POLICY,
      ...(input.splitPolicy ?? {}),
    };
    const splitManifest = assignGroupedDatasetSplits(models, splitPolicy);

    // 3. Build Model Catalog Summary (Section 4)
    const tagDistribution = {} as Record<GeometryProfileTag, { count: number; pctOfValid: number }>;
    for (const tag of ALL_GEOMETRY_PROFILE_TAGS) {
      const count = models.filter((m) => m.profile.tags.includes(tag)).length;
      tagDistribution[tag] = {
        count,
        pctOfValid: models.length > 0 ? Math.round((count / models.length) * 1000) / 10 : 0,
      };
    }

    const xs = models.map((m) => m.geometry.fundamentals.boundingBoxMm.x);
    const ys = models.map((m) => m.geometry.fundamentals.boundingBoxMm.y);
    const zs = models.map((m) => m.geometry.fundamentals.boundingBoxMm.z);

    const byScaleClass = {
      miniature_under_60mm: models.filter(
        (m) => m.geometry.fundamentals.modelScaleClass === 'miniature_under_60mm',
      ).length,
      medium_60_150mm: models.filter((m) => m.geometry.fundamentals.modelScaleClass === 'medium_60_150mm')
        .length,
      large_over_150mm: models.filter((m) => m.geometry.fundamentals.modelScaleClass === 'large_over_150mm')
        .length,
    };

    const complexityDistribution = {
      low_under_5k: models.filter((m) => m.geometry.fundamentals.triangleCount < 5_000).length,
      medium_5k_50k: models.filter(
        (m) =>
          m.geometry.fundamentals.triangleCount >= 5_000 && m.geometry.fundamentals.triangleCount < 50_000,
      ).length,
      high_50k_200k: models.filter(
        (m) =>
          m.geometry.fundamentals.triangleCount >= 50_000 && m.geometry.fundamentals.triangleCount < 200_000,
      ).length,
      ultra_over_200k: models.filter((m) => m.geometry.fundamentals.triangleCount >= 200_000).length,
    };

    const famMap = new Map<string, DiscoveredModelRecord[]>();
    for (const m of models) {
      const list = famMap.get(m.geometryFamilyId) ?? [];
      list.push(m);
      famMap.set(m.geometryFamilyId, list);
    }

    const modelFamilies = [...famMap.entries()].map(([famId, members]) => {
      const tagSet = new Set<GeometryProfileTag>();
      for (const mem of members) {
        for (const t of mem.profile.tags) tagSet.add(t);
      }
      return {
        geometryFamilyId: famId,
        datasetSplit: members[0].datasetSplit,
        memberCount: members.length,
        memberFiles: members.map((m) => m.relativePath),
        hasScaleVariants: members.some((m) => m.duplicateKind === 'scale_variant'),
        hasNearDuplicates: members.some((m) => m.duplicateKind === 'near_duplicate'),
        dominantTags: [...tagSet],
      };
    });

    const missingGeometryCoverage = ALL_GEOMETRY_PROFILE_TAGS.filter(
      (t) => tagDistribution[t].count === 0,
    ).map((tag) => ({
      tag,
      suggestion: MISSING_TAG_SUGGESTIONS[tag],
    }));

    const catalogSummary: ModelCatalogSummary = {
      schemaVersion: '1.0.0',
      scannedAt: new Date().toISOString(),
      modelsDirectory: absDir,
      unitAssumption: 'mm_assumed_stl_unitless',
      printerBuildVolumeMm: buildVol,
      totals: {
        totalStlFilesFound: stlFiles.length,
        validUniqueModels: models.length,
        exactDuplicatesSkipped: exactDuplicates.length,
        invalidModelsFailed: importErrors.length,
        scaleVariantsDetected: models.filter((m) => m.duplicateKind === 'scale_variant').length,
        nearDuplicatesDetected: models.filter((m) => m.duplicateKind === 'near_duplicate').length,
        printerCompatibleModels: models.filter((m) => m.fitsBuildVolume).length,
        printerIncompatibleModels: models.filter((m) => !m.fitsBuildVolume).length,
        modelsNeedingReview: models.filter((m) => m.needsReview).length,
      },
      geometryTagDistribution: tagDistribution,
      dimensionSummaryMm: {
        x: xs.length > 0 ? { min: Math.min(...xs), median: median(xs), max: Math.max(...xs) } : null,
        y: ys.length > 0 ? { min: Math.min(...ys), median: median(ys), max: Math.max(...ys) } : null,
        z: zs.length > 0 ? { min: Math.min(...zs), median: median(zs), max: Math.max(...zs) } : null,
        byScaleClass,
      },
      complexityDistribution,
      modelFamilies,
      missingGeometryCoverage,
      incompatibleWithPrinterModels: models
        .filter((m) => !m.fitsBuildVolume)
        .map((m) => ({
          modelId: m.modelId,
          relativePath: m.relativePath,
          boundingBoxMm: m.geometry.fundamentals.boundingBoxMm,
          reasons: m.buildVolumeWarnings,
        })),
      modelsNeedingReview: models
        .filter((m) => m.needsReview)
        .map((m) => ({
          modelId: m.modelId,
          relativePath: m.relativePath,
          reasons: m.reviewReasons,
        })),
      exactDuplicates,
      importErrors,
      splitManifest,
    };

    return {
      models,
      exactDuplicates,
      importErrors,
      catalogSummary,
    };
  }
}
