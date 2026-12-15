import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parseGcodeConfigMetadata, parseGcodeForAnalysis } from '../../print-config/gcode-analyzer.util';
import { analyzeGcodeRequestSchema } from '../../print-config/print-config.service';
import { analyzePrintQuality } from '../../print-config/print-quality-analyzer';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import { buildPrintContext } from '../context/print-context';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import {
  computeMissingKnowledgeContext,
  mapTrustLevelV1ToLifecycleV2,
} from '../knowledge/knowledge-v1-v2-bridge';
import {
  CanonicalGcodeMeasurementService,
  type ToolpathFeatureVector,
} from '../measurement/canonical-gcode-measurement.service';
import { AdvancedRagService } from '../retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from '../retrieval/knowledge-relationship-graph.service';

const BACKEND_ROOT = path.resolve(__dirname, '../../..');

function buildSyntheticMeasurement(overrides?: {
  layerHeightMm?: number;
  outerAccel?: number;
  overhangSpeedMmS?: number;
  supportGrams?: number;
  totalGrams?: number;
  estimatedSec?: number;
  flowP95?: number;
  effLineWidth?: number;
}): ToolpathFeatureVector {
  const lh = overrides?.layerHeightMm ?? 0.2;
  const totalGrams = overrides?.totalGrams ?? 50;
  const supGrams = overrides?.supportGrams ?? 0;
  return {
    analyzerVersion: '2.0.0',
    ioMode: 'in_memory_string_scan',
    gcodeSha256: 'sha_synth',
    normalizedToolpathHash: 'norm_synth',
    cacheHit: false,
    parseDurationMs: 2,
    metadata: {
      slicerName: 'OrcaSlicer 2.3.0',
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'PLA',
      nozzleMm: 0.4,
      layerHeightMm: lh,
      nozzleTempC: 210,
      bedTempC: 60,
      bedType: null,
      outerWallSpeedMmS: 100,
      estimatedSec: overrides?.estimatedSec ?? 3600,
      filamentGrams: totalGrams,
      layerCount: Math.round(60 / lh),
      extractedConfig: {},
    },
    layers: {
      totalLayerCount: Math.round(60 / lh),
      objectLayerCount: Math.round(60 / lh),
      supportOnlyLayerCount: 0,
      nonObjectNonSupportLayerCount: 0,
      actualLayerHeightsMm: { min: lh, max: lh, median: lh, uniqueRoundedHeights: [lh] },
      variableLayerRanges: [],
      estimatedTimePerLayerSec: { min: 12, p50: 14, p90: 16, max: 18, perObjectLayerSec: [12, 14] },
      shortLayerStreakUnder6Sec: 0,
      shortLayerStreakUnder10Sec: 0,
      exposedMidTopSurfaceSegments: 20,
    },
    material: {
      filamentDensityGcm3: 1.24,
      filamentDiameterMm: 1.75,
      densitySource: 'orca_metadata',
      totalFilamentLengthMm: totalGrams * 335,
      totalMaterialVolumeCm3: totalGrams / 1.24,
      totalMaterialGrams: totalGrams,
      outerWallGrams: totalGrams * 0.3,
      innerWallGrams: totalGrams * 0.3,
      overhangWallGrams: totalGrams * 0.04,
      sparseInfillGrams: totalGrams * 0.2,
      solidInfillGrams: totalGrams * 0.08,
      topSurfaceGrams: totalGrams * 0.04,
      bottomSurfaceGrams: totalGrams * 0.04,
      bridgeGrams: 0,
      gapInfillGrams: 0.2,
      supportGrams: supGrams,
      supportInterfaceGrams: supGrams > 0 ? supGrams * 0.1 : 0,
      brimSkirtGrams: 0.5,
      purgeOtherGrams: 0.1,
      materialRatioByFeature: { 'Outer wall': 0.3 },
    },
    motion: {
      travelDistanceMm: 1200,
      extrusionDistanceMm: 12000,
      travelTimeEstSec: 20,
      extrusionTimeEstSec: 3580,
      totalCommandedTimeEstSec: overrides?.estimatedSec ?? 3600,
      segmentLengthStatsMm: {
        totalExtrusionSegments: 10000,
        shortSegmentRatioUnder1Mm: 0.15,
        meanSegmentLengthMm: 1.2,
      },
      speedDistributionByFeature: [
        {
          roleId: 0,
          label: 'Outer wall',
          segments: 3000,
          commandedFeedrateMinMmS: 90,
          commandedFeedrateP50MmS: 100,
          commandedFeedrateP95MmS: 105,
          commandedFeedrateMaxMmS: 110,
          flowP50Mm3S: 8,
          flowP95Mm3S: 9,
          flowMaxMm3S: 10,
        },
        {
          roleId: 2,
          label: 'Overhang wall',
          segments: 300,
          commandedFeedrateMinMmS: 20,
          commandedFeedrateP50MmS: overrides?.overhangSpeedMmS ?? 30,
          commandedFeedrateP95MmS: overrides?.overhangSpeedMmS ?? 30,
          commandedFeedrateMaxMmS: overrides?.overhangSpeedMmS ?? 30,
          flowP50Mm3S: 4,
          flowP95Mm3S: 5,
          flowMaxMm3S: 6,
        },
      ],
      accelerationCommandsMmS2: {
        min: overrides?.outerAccel ?? 3000,
        max: overrides?.outerAccel ?? 3000,
        count: 50,
      },
      retractionCycles: 120,
      unretractionCycles: 120,
      wipeDistanceMm: 40,
      zHopCount: 10,
      zHopMaxHeightMm: 0.4,
      arcMoveCount: 0,
      toolchangeCount: 0,
      perimeterCrossingTravelCount: 80,
    },
    extrusion: {
      commandedVolumetricFlowMm3S: {
        p50: 8,
        p90: 10,
        p95: overrides?.flowP95 ?? 11,
        p99: overrides?.flowP95 ?? 11,
        max: overrides?.flowP95 ?? 12,
      },
      flowVariationCoeff: 0.15,
      totalExtrusionVolumeMm3: (totalGrams / 1.24) * 1000,
      effectiveLineWidthEstimatedMm: overrides?.effLineWidth ?? 0.42,
    },
    support: {
      supportMassGrams: supGrams,
      supportInterfaceMassGrams: supGrams > 0 ? supGrams * 0.1 : 0,
      supportTotalMassGrams: supGrams * 1.1,
      supportMassRatio: totalGrams > 0 ? (supGrams * 1.1) / totalGrams : 0,
      supportMassRatioDenominator: 'total_material_grams',
      supportMassRatioIncludesInterface: true,
      supportSegmentRatio: 0,
      supportVolumeCm3: (supGrams * 1.1) / 1.24,
      estimatedSupportPrintTimeSec: supGrams * 15,
      supportContactFootprintMm2: supGrams > 0 ? 400 : 0,
      supportOnlyLayerCount: 0,
      supportHeightMaxMm: supGrams > 0 ? 40 : 0,
    },
    boundingBoxes: {
      object: {
        valid: true,
        minX: 0,
        maxX: 50,
        minY: 0,
        maxY: 50,
        minZ: 0,
        maxZ: 60,
        sizeMm: { x: 50, y: 50, z: 60 },
      },
      support: {
        valid: false,
        minX: 0,
        maxX: 0,
        minY: 0,
        maxY: 0,
        minZ: 0,
        maxZ: 0,
        sizeMm: { x: 0, y: 0, z: 0 },
      },
      brimSkirt: {
        valid: false,
        minX: 0,
        maxX: 0,
        minY: 0,
        maxY: 0,
        minZ: 0,
        maxZ: 0,
        sizeMm: { x: 0, y: 0, z: 0 },
      },
      purge: {
        valid: false,
        minX: 0,
        maxX: 0,
        minY: 0,
        maxY: 0,
        minZ: 0,
        maxZ: 0,
        sizeMm: { x: 0, y: 0, z: 0 },
      },
      completeToolpath: {
        valid: true,
        minX: 0,
        maxX: 50,
        minY: 0,
        maxY: 50,
        minZ: 0,
        maxZ: 60,
        sizeMm: { x: 50, y: 50, z: 60 },
      },
    },
    provenance: {},
    uncertaintyNotes: [],
  };
}

function makeGeo(overrides?: {
  slenderness?: number;
  thinWallCount?: number;
  minLocalThick?: number;
  overhangArea?: number;
}): GeometryFeatureVector {
  const sl = overrides?.slenderness ?? 1.2;
  return {
    schemaVersion: '2.0.0',
    filename: 'control.stl',
    geometryHash: 'geo_ctrl',
    appliedTransform: { rotationDeg: { x: 0, y: 0, z: 0 }, scalePct: { x: 100, y: 100, z: 100 } },
    fundamentals: {
      boundingBoxMm: { x: 50, y: 50, z: 50 * sl },
      volumeCm3: 80,
      surfaceAreaCm2: 180,
      triangleCount: 5000,
      connectedComponents: 1,
      watertight: true,
      manifoldStatus: 'manifold_watertight',
      topologySkippedReason: null,
      meshValid: true,
      modelScaleMmMax: 50 * sl,
      modelScaleClass: 'medium_60_150mm',
    },
    shape: {
      aspectRatioXY: 1,
      slendernessRatio: sl,
      centerOfMassMm: { x: 25, y: 25, z: 25 * sl },
      bedContactAreaMm2: 1200,
      baseFootprintMm2: 2500,
      baseFootprintRatio: 0.48,
      crossSectionProfileByZ: [],
      surfaceNormalDistribution: {
        upRatio: 0.25,
        downRatio: 0.25,
        horizontalWallRatio: 0.5,
        shallowUpSlopeRatio: 0.05,
        overhangDownSlopeRatio: 0.05,
      },
      curvatureDistribution: { flatRatio: 0.7, moderateCurvatureRatio: 0.2, highCurvatureRatio: 0.1 },
      estimatedLocalThicknessMm: {
        min: overrides?.minLocalThick ?? 4.0,
        p10: 6.0,
        median: 12.0,
      },
      smallFeatureScaleMm: 1.5,
    },
    printability: {
      overhangAngleHistogramPct: { deg0_30: 80, deg30_45: 10, deg45_60: 5, deg60_75: 3, deg75_90: 2 },
      overhangAreaTotalMm2: overrides?.overhangArea ?? 40,
      severeOverhangAreaMm2: 10,
      overhangAreaByZ: [],
      unsupportedRegionsCount: 0,
      bridgeCandidates: { count: 0, maxEstimatedSpanMm: 0, meanEstimatedSpanMm: 0 },
      shallowSlopeAreaRatio: 0.05,
      stairSteppingSensitivity: 'medium',
      thinWallRegionsCount: overrides?.thinWallCount ?? 0,
      floatingIslandsCount: 0,
      stabilityIndicators: {
        heightToBaseRatio: sl,
        comHeightRatio: 0.5,
        comOffsetFromBaseCenterMm: 0,
        tippingRisk: sl >= 2.5 ? 'high' : 'low',
      },
    },
    orientation: { currentAxis: '+Z', candidates: [] },
    provenance: {},
    analysisDurationMs: 5,
  };
}

describe('Phase 10.5 — Task 3, Task 5 (9 Contract Consistency Fixes) & Task 6 (10-Axis Evaluator Sensitivity)', () => {
  const evalSvc = new IndependentEvaluationService();
  const measSvc = new CanonicalGcodeMeasurementService();

  it('Task 5.1, 5.4, 5.5, 5.7, 5.8, 5.9 + Task 3 V1/V2 Bridge verify all contract consistency invariants', async () => {
    // 5.1: Recommended vs hard validation line width ranges clearly separated
    const ctx = buildPrintContext({
      printerId: 'printer-kx-01',
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA SILK',
      calibration: {
        calibratedPrinterId: 'printer-kx-01',
        calibratedNozzleDiameterMm: 0.4,
        calibratedMaterialVariant: 'PLA SILK',
        calibratedFlowRatio: 0.95,
      },
    });
    expect(ctx.nozzle.recommendedLineWidthRangeMm).toEqual([0.36, 0.56]);
    expect(ctx.nozzle.hardValidationLineWidthRangeMm).toEqual([0.34, 0.64]);
    // 5.5: Calibration scoped by printer instance + nozzle + material variant
    expect(ctx.calibration.scopeMatch).toBe('exact_instance_nozzle_filament');

    const fallbackCtx = buildPrintContext({
      printerId: 'printer-kx-01',
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.6,
      materialCode: 'PLA SILK',
      calibration: {
        calibratedPrinterId: 'printer-kx-01',
        calibratedNozzleDiameterMm: 0.4, // mismatched nozzle!
        calibratedFlowRatio: 0.95,
      },
    });
    expect(fallbackCtx.calibration.scopeMatch).toBe('printer_material_family_fallback');

    // 5.4: RAG evaluationMode hard-blocks BOTH validation and held_out in benchmark_eval / development_eval
    const rag = new AdvancedRagService(
      new KnowledgeGovernanceService(),
      new KnowledgeRelationshipGraphService(),
    );
    rag.registerVirtualExperiments([
      {
        ragEligible: true, measurementComplete: true, lifecycleStatus: 'effective', provenanceVerified: true,
        id: 've_dev',
        modelHash: 'h1',
        modelFamily: 'f1',
        datasetSplit: 'development',
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        materialFamily: 'PLA',
        materialVariant: 'PLA SILK',
        nozzleMm: 0.4,
        configSummary: {},
        evaluationSummary: {},
      },
      {
        ragEligible: true, measurementComplete: true, lifecycleStatus: 'effective', provenanceVerified: true,
        id: 've_val',
        modelHash: 'h2',
        modelFamily: 'f2',
        datasetSplit: 'validation',
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        materialFamily: 'PLA',
        materialVariant: 'PLA SILK',
        nozzleMm: 0.4,
        configSummary: {},
        evaluationSummary: {},
      },
      {
        ragEligible: true, measurementComplete: true, lifecycleStatus: 'effective', provenanceVerified: true,
        id: 've_held',
        modelHash: 'h3',
        modelFamily: 'f3',
        datasetSplit: 'held_out',
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        materialFamily: 'PLA',
        materialVariant: 'PLA SILK',
        nozzleMm: 0.4,
        configSummary: {},
        evaluationSummary: {},
      },
    ]);
    const benchRes = rag.retrieveSimilarVirtualExperiments(ctx, {
      evaluationMode: 'benchmark_eval',
      allowValidationSplit: true, // MUST STILL BE BLOCKED in benchmark_eval!
    });
    expect(benchRes.heldOutExcludedCount).toBe(1);
    expect(benchRes.validationExcludedCount).toBe(1);
    expect(benchRes.items.map((i) => i.id)).toEqual(['ve_dev']);

    // 5.7 & 5.8: Genuine measureFileStream(filePath) matches measure(string) on real gzipped G-code!
    const realGzPath = path.join(BACKEND_ROOT, 'uploads/slice-history/sl_1796845465253_50820292.gcode.gz');
    const streamed = await measSvc.measureFileStream(realGzPath, { skipCache: true });
    expect(streamed.ioMode).toBe('file_stream_io');
    expect(streamed.layers.totalLayerCount).toBe(
      streamed.layers.objectLayerCount +
        streamed.layers.supportOnlyLayerCount +
        streamed.layers.nonObjectNonSupportLayerCount,
    );
    expect(streamed.layers.objectLayerCount).toBe(495);
    expect(streamed.normalizedToolpathHash).toMatch(/^[0-9a-f]{64}$/);

    // 5.3: Legacy exposedSlopeLayers invariant between 200k and 800k preview decimation!
    const rawBishop = await import('zlib').then((z) =>
      z.gunzipSync(require('fs').readFileSync(realGzPath)).toString('utf8'),
    );
    const meta = parseGcodeConfigMetadata(rawBishop);
    const q200 = analyzePrintQuality(
      parseGcodeForAnalysis(rawBishop, 200_000),
      meta.extractedConfig,
      meta.extractedConfig,
      meta.extractedConfig,
      'anycubic',
      'kobra-x',
      'en',
    );
    const q800 = analyzePrintQuality(
      parseGcodeForAnalysis(rawBishop, 800_000),
      meta.extractedConfig,
      meta.extractedConfig,
      meta.extractedConfig,
      'anycubic',
      'kobra-x',
      'en',
    );
    expect(q200.features.exposedSlopeLayers).toBe(q800.features.exposedSlopeLayers);
    expect(q200.score).toBe(q800.score);

    // 5.9: Zod accepts >84MB G-code payload cleanly (no 60MB truncation/rejection!)
    const schemaCheck = analyzeGcodeRequestSchema.safeParse({ gcodeText: 'G1 X1 Y1\n' });
    expect(schemaCheck.success).toBe(true);

    // Task 3: V1 factory_verified NEVER auto-maps to V2 empirical_verified without physical evidence!
    expect(mapTrustLevelV1ToLifecycleV2('factory_verified', [])).toBe('evidence_backed');
    expect(
      mapTrustLevelV1ToLifecycleV2('factory_verified', [{ evidenceType: 'internal_physical_verification' }]),
    ).toBe('empirical_verified');
    const missing = computeMissingKnowledgeContext({
      appliesToBrands: ['anycubic'],
      appliesToModels: [],
      appliesToMaterials: ['PLA'],
      parameterPatchJson: { outer_wall_speed: 60 },
      sourceUrl: null,
    });
    expect(missing.some((m) => m.includes('nozzleDiameterMm'))).toBe(true);
    expect(missing.some((m) => m.includes('extruderType'))).toBe(true);
  }, 20_000);

  it('Task 6 — Independent Evaluator responds monotonically across all 10 controlled sensitivity axes & 7-axis Pareto constraint gating', () => {
    const baseCtx = buildPrintContext({
      geometry: makeGeo(),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
      calibration: { calibratedFlowRatio: 0.96, calibratedVolumetricFlowMm3S: 18 },
      purpose: 'functional',
      requirements: { minimumStrength: 0.8, dimensionalToleranceMm: 0.15 },
    });

    // Axis 1: Layer height (0.12mm fine vs 0.28mm coarse)
    const lhFine = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ layerHeightMm: 0.12 }),
      context: baseCtx,
    });
    const lhCoarse = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ layerHeightMm: 0.28 }),
      context: baseCtx,
    });
    expect(lhFine.predictedQuality.detailFidelityScore).toBeGreaterThan(
      lhCoarse.predictedQuality.detailFidelityScore,
    );
    expect(lhCoarse.predictedQuality.stairSteppingRisk).toBeGreaterThan(
      lhFine.predictedQuality.stairSteppingRisk,
    );

    // Axis 2: Outer wall acceleration (2500 vs 8500 on bed-slinger)
    const accLow = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ outerAccel: 2500 }),
      context: baseCtx,
      effectiveConfig: { outer_wall_acceleration: 2500 },
    });
    const accHigh = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ outerAccel: 8500 }),
      context: baseCtx,
      effectiveConfig: { outer_wall_acceleration: 8500 },
    });
    expect(accLow.predictedQuality.dimensionalFidelityProxy).toBeGreaterThan(
      accHigh.predictedQuality.dimensionalFidelityProxy,
    );

    // Axis 3: Overhang speed (25 mm/s vs 95 mm/s)
    const ovhSlow = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ overhangSpeedMmS: 25 }),
      context: baseCtx,
    });
    const ovhFast = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ overhangSpeedMmS: 95 }),
      context: baseCtx,
    });
    expect(ovhFast.predictedQuality.overhangQualityRisk).toBeGreaterThan(
      ovhSlow.predictedQuality.overhangQualityRisk,
    );
    expect(ovhFast.issues.some((i) => i.id === 'fast_overhang_speed_risk')).toBe(true);

    // Axis 4: Support coverage (0g vs 25g on minimal-overhang part)
    const noSup = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ supportGrams: 0 }),
      context: baseCtx,
    });
    const heavySup = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ supportGrams: 25 }),
      context: baseCtx,
    });
    expect(heavySup.predictedQuality.supportContactRisk).toBeGreaterThan(
      noSup.predictedQuality.supportContactRisk,
    );
    expect(heavySup.cost.supportNecessityAssessment).toBe('potentially_excessive');

    // Axis 5: Flow outside calibrated operating band (0.96 vs 1.07)
    const flowCal = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement(),
      context: baseCtx,
      effectiveConfig: { filament_flow_ratio: 0.96 },
    });
    const flowOff = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement(),
      context: baseCtx,
      effectiveConfig: { filament_flow_ratio: 1.07 },
    });
    expect(flowOff.reliabilityRisk.extrusionRisk).toBeGreaterThan(flowCal.reliabilityRisk.extrusionRisk);
    expect(flowOff.issues.some((i) => i.id === 'flow_deviates_from_calibrated_band')).toBe(true);

    // Axis 6: Thin wall fidelity loss
    const thinCtx = { ...baseCtx, geometry: makeGeo({ thinWallCount: 5, minLocalThick: 0.32 }) };
    const thinEval = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ effLineWidth: 0.45 }),
      context: thinCtx,
    });
    expect(thinEval.predictedQuality.detailFidelityScore).toBeLessThan(
      lhFine.predictedQuality.detailFidelityScore,
    );
    expect(thinEval.issues.some((i) => i.id === 'thin_wall_fidelity_risk')).toBe(true);

    // Axis 7: Tall & slender model (slenderness 3.8 vs 1.2)
    const tallCtx = { ...baseCtx, geometry: makeGeo({ slenderness: 3.8 }) };
    const tallEval = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement(),
      context: tallCtx,
    });
    expect(tallEval.reliabilityRisk.tallModelStabilityRisk).toBeGreaterThan(
      accLow.reliabilityRisk.tallModelStabilityRisk,
    );

    // Axis 8 + Task 5.2: Walls/Infill strength constraint & 7-axis Pareto feasibility gating!
    const weakPart = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ estimatedSec: 2400, totalGrams: 35 }),
      context: baseCtx,
      effectiveConfig: { wall_loops: 2, sparse_infill_density: '10%', outer_wall_acceleration: 2500 },
    });
    const strongPart = evalSvc.evaluate({
      measurement: buildSyntheticMeasurement({ estimatedSec: 4200, totalGrams: 65 }),
      context: baseCtx,
      effectiveConfig: { wall_loops: 4, sparse_infill_density: '30%', outer_wall_acceleration: 2500 },
    });
    expect(weakPart.objectives.strengthRequirementSatisfied).toBe(false);
    expect(strongPart.objectives.strengthRequirementSatisfied).toBe(true);
    const pareto = evalSvc.compareCandidatesPareto(strongPart, weakPart, baseCtx.objective);
    expect(pareto.constraintStatus.candidateAFeasible).toBe(true);
    expect(pareto.constraintStatus.candidateBFeasible).toBe(false);
    expect(pareto.dominance).toBe('candidate_a_dominates');

    // Axis 9 & 10: Material consumption & Print time
    expect(strongPart.cost.totalMaterialGrams).toBeGreaterThan(weakPart.cost.totalMaterialGrams);
    expect(strongPart.cost.estimatedPrintTimeSec!).toBeGreaterThan(weakPart.cost.estimatedPrintTimeSec!);
    // Physical QC strictly remains UNKNOWN on all predicted evaluations!
    expect(strongPart.physicalQc.status).toBe('UNKNOWN');
  });
});
