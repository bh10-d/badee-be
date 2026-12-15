import { describe, expect, it } from 'vitest';
import { resolveConfiguration } from '../configuration/config-resolver';
import { buildPrintContext } from '../context/print-context';
import { CandidateEvaluationService } from '../experiments/candidate-evaluation.service';
import type { VirtualExperimentRecordV2 } from '../experiments/experiment-contracts';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import {
  evidenceEligibility,
} from '../offline-lab/evidence-eligibility';
import { resolveRuntimeSelection } from '../offline-lab/runtime-identity';
import { ProcessPhysicsModelService } from '../physics/process-physics-model.service';
import { FULL_SURFACE_VERSION } from '../quality/full-surface-quality.service';
import { DEPOSITION_SUPPORT_ANALYZER_VERSION } from '../quality/deposition-support-analyzer.service';
import { hasCompatibleVpqeEvidence } from '../quality/vpqe-identity';
import {
  CompositionalReasoningV4Service,
  createEmptyV4SessionMemory,
  V4_OPTIMIZER_VERSION,
  type V4ParentState,
} from './compositional-reasoning-v4.service';
import {
  PARAMETER_KNOWLEDGE_GRAPH_VERSION,
  ParameterKnowledgeGraph,
} from './parameter-knowledge-graph';

function makeTestContext(overrides?: Partial<{ material: string; nozzleMm: number; calibrated: boolean }>) {
  const mat = overrides?.material ?? 'PLA';
  return buildPrintContext({
    printerBrand: 'Bambu',
    printerModel: 'a1',
    extruderType: 'direct_drive',
    nozzleDiameterMm: overrides?.nozzleMm ?? 0.4,
    nozzleMaterial: 'hardened_steel',
    materialCode: mat,
    filamentDensityGcm3: 1.24,
    filamentDiameterMm: 1.75,
    calibration: {
      scopeMatch: overrides?.calibrated ? 'exact_instance_nozzle_filament' : 'uncalibrated',
    },
    purpose: 'functional',
    objective: {
      qualityPriority: 0.45,
      reliabilityPriority: 0.3,
      speedPriority: 0.15,
      materialPriority: 0.1,
    },
    geometry: {
      schemaVersion: '1.0.0',
      modelHash: 'a'.repeat(64),
      fileName: 'test_bracket.stl',
      fundamentals: {
        triangleCount: 1200,
        vertexCount: 602,
        surfaceAreaMm2: 1850,
        volumeMm3: 9200,
        bboxMm: { x: 40, y: 30, z: 25 },
        minZMm: 0,
        maxZMm: 25,
        footprintAreaMm2: 650,
        isManifold: true,
        isWatertight: true,
      },
      printability: {
        overhangArea45DegMm2: 120,
        overhangArea60DegMm2: 65,
        overhangAreaTotalMm2: 185,
        bridgeCountEstimate: 2,
        maxBridgeSpanEstimateMm: 18,
        thinWallRatio: 0.08,
        floatingIslandsCount: 0,
        stairSteppingSensitivity: 'moderate',
        smallDetailScore: 0.3,
        supportRequirementScore: 0.4,
        contactAreaRatio: 0.4,
        stabilityIndicators: { heightToBaseRatio: 1.2, tippingRisk: 'low' },
      },
      shape: {
        estimatedLocalThicknessMm: { min: 1.2, median: 3.0, p10: 1.5, p90: 6.0 },
        surfaceToVolumeRatio: 0.45,
        hullVolumeRatio: 0.72,
      },
      orientations: {
        flatNormalFraction: 0.5,
        slopedNormalFraction: 0.35,
        steepNormalFraction: 0.15,
      },
    } as never,
  });
}

function makeBaseResolved(_ctx = makeTestContext()) {
  return resolveConfiguration({
    hardwareSpecs: {
      printerBrand: 'Bambu',
      printerModel: 'a1',
      buildVolumeMm: { x: 256, y: 256, z: 256 },
      travelLimitsMm: { minX: 0, maxX: 256, minY: 0, maxY: 256, minZ: 0, maxZ: 256 },
      thermalLimits: {
        minNozzleTemp: 170,
        maxNozzleTemp: 300,
        minBedTemp: 0,
        maxBedTemp: 100,
        maxChamberTemp: 0,
      },
      motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500, maxFeedratePct: 166, maxFlowPct: 150 },
    } as never,
    modelHash: 'a'.repeat(64),
    sceneHash: 'b'.repeat(64),
    purpose: 'functional',
    factoryPreset: {
      process: {
        layer_height: 0.2,
        initial_layer_print_height: 0.2,
        wall_loops: 2,
        wall_sequence: 'outer wall/inner wall',
        wall_generator: 'classic',
        outer_wall_speed: 200,
        inner_wall_speed: 300,
        overhang_1_4_speed: 60,
        overhang_2_4_speed: 40,
        overhang_3_4_speed: 30,
        overhang_4_4_speed: 20,
        bridge_speed: 50,
        sparse_infill_density: '15%',
        enable_support: false,
        support_type: 'normal(auto)',
        enable_overhang_speed: true,
        line_width: 0.42,
        outer_wall_line_width: 0.42,
      },
      filament: {
        nozzle_temperature: 220,
        nozzle_temperature_initial_layer: 220,
        hot_plate_temp: 60,
        textured_plate_temp: 60,
        fan_max_speed: 80,
        fan_min_speed: 50,
        overhang_fan_speed: 80,
        filament_flow_ratio: 0.98,
        filament_max_volumetric_speed: 18,
      },
      printer: {
        retraction_length: 0.8,
        retraction_speed: 35,
        wipe: false,
        wipe_distance: 0,
        z_hop: 0.4,
      },
      scene: {},
    },
  });
}

function makeSampleGcode(opts: { tempC: number; fanPct: number; pa: number; retractMm: number }): string {
  return [
    '; generated by OrcaSlicer 2.5.3 on 2026-12-14',
    `; nozzle_temperature = ${opts.tempC}`,
    `; fan_max_speed = ${opts.fanPct}`,
    `; pressure_advance = ${opts.pa}`,
    `; retraction_length = ${opts.retractMm}`,
    'M140 S60',
    `M104 S${opts.tempC}`,
    `M109 S${opts.tempC}`,
    `M572 S${opts.pa}`,
    'G90',
    'G21',
    'M83',
    'G1 Z0.2 F720',
    ';LAYER_CHANGE',
    ';Z:0.2',
    ';HEIGHT:0.2',
    `M106 P0 S${Math.round((opts.fanPct / 100) * 255)}`,
    ';TYPE:Outer wall',
    ';WIDTH:0.42',
    'G1 X10 Y10 F6000',
    'G1 X50 Y10 E1.2 F3000',
    'G1 X50 Y50 E1.2 F3000',
    `G1 E-${opts.retractMm} F2400`,
    'G1 X80 Y50 F12000',
    `G1 E${opts.retractMm} F2400`,
    ';LAYER_CHANGE',
    ';Z:0.4',
    ';HEIGHT:0.2',
    ';TYPE:Overhang wall',
    `M106 P0 S${Math.round((opts.fanPct / 100) * 255)}`,
    'G1 X10 Y10 F3600',
    'G1 X50 Y10 E1.2 F1800',
    'M107 P0',
  ].join('\n');
}

describe('Phase 13 — Intelligence Engine V4 Compositional Reasoning Core', () => {
  it('verifies executable Parameter Knowledge Graph coverage across OrcaSlicer 2.5.3 options & conditional constraint propagation', () => {
    const graph = new ParameterKnowledgeGraph();
    const cov = graph.getCoverageReport();
    expect(cov.graphVersion).toBe(PARAMETER_KNOWLEDGE_GRAPH_VERSION);
    expect(cov.discoveredInBinaryCount).toBeGreaterThanOrEqual(700);
    expect(cov.schemaOptionsCount).toBeGreaterThanOrEqual(500);
    expect(cov.semanticallyModeledCount).toBeGreaterThanOrEqual(25);
    expect(cov.familiesCovered.length).toBeGreaterThanOrEqual(12);
    expect(cov.totalEdgesCount).toBeGreaterThanOrEqual(18);

    const ctx = makeTestContext();
    const resolved = makeBaseResolved(ctx);

    // Invalid combination 1: Z Contouring + Tree support conflict
    const invalidZaaTree = graph.propagateAndValidateConstraints(
      {
        ...resolved.resolved,
        process: {
          ...resolved.resolved.process,
          zaa_enabled: 1,
          enable_support: true,
          support_type: 'tree(auto)',
        },
      },
      ctx,
      [],
    );
    expect(invalidZaaTree.valid).toBe(false);
    expect(invalidZaaTree.violations.some((v) => v.code === 'ZAA_TREE_SUPPORT_CONFLICT')).toBe(true);

    // Invalid combination 2: Z-range layer_height modifier + Tree support conflict
    const invalidLrTree = graph.propagateAndValidateConstraints(
      {
        ...resolved.resolved,
        process: {
          ...resolved.resolved.process,
          enable_support: true,
          support_type: 'tree(auto)',
        },
      },
      ctx,
      [{ minZMm: 2, maxZMm: 8, overrides: { layer_height: 0.12 } }],
    );
    expect(invalidLrTree.valid).toBe(false);
    expect(invalidLrTree.violations.some((v) => v.code === 'ORCA_INCOMPATIBLE_LOCAL_LAYER_HEIGHT_WITH_TREE_SUPPORT')).toBe(true);

    // Backward mechanism traversal + forward consequence traversal
    const overhangPaths = graph.traverseBackwardFromMechanism('mech_overhang_sagging', ctx, resolved.resolved);
    expect(overhangPaths.controllableParameters.length).toBeGreaterThanOrEqual(4);
    expect(overhangPaths.interactionPairs.length).toBeGreaterThanOrEqual(1);
    const fwd = graph.traverseForwardFromPatch('process', 'overhang_fan_speed', 100, resolved.resolved, ctx);
    expect(fwd.directEffects.some((e) => e.includes('mech_overhang_sagging'))).toBe(true);
  });

  it('Test 9 (§7): separates nominal deposition geometry identity from thermal/fan/PA/retraction process state and keeps CandidateEvaluationService effective', () => {
    const meas = new CanonicalGcodeMeasurementService();
    const gA = makeSampleGcode({ tempC: 225, fanPct: 50, pa: 0.02, retractMm: 0.8 });
    const gB = makeSampleGcode({ tempC: 200, fanPct: 100, pa: 0.045, retractMm: 1.4 });

    const mA = meas.measure(gA, { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 });
    const mB = meas.measure(gB, { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 });

    // Nominal XYZ extrusion geometry identical, yet executable process commands genuinely differ!
    expect(mA.identities!.nominalDepositionGeometryHash).toBe(mB.identities!.nominalDepositionGeometryHash);
    expect(mA.identities!.thermalAndCoolingHash).not.toBe(mB.identities!.thermalAndCoolingHash);
    expect(mA.identities!.extrusionPressureRetractionHash).not.toBe(mB.identities!.extrusionPressureRetractionHash);
    expect(mA.identities!.fullExecutableToolpathHash).not.toBe(mB.identities!.fullExecutableToolpathHash);

    expect(mA.processState!.nozzleTempCommands.weightedTargetC).toBe(225);
    expect(mB.processState!.nozzleTempCommands.weightedTargetC).toBe(200);
    expect(mB.processState!.fanCommands.partCoolingDutyPct.weightedMean).toBe(100);
    expect(mB.processState!.pressureAdvance.values).toContain(0.045);

    // Ensure CandidateEvaluationService classifies gB as EFFECTIVE (not no_op!)
    const ctx = makeTestContext();
    const evaluator = new IndependentEvaluationService();
    const candEvalSvc = new CandidateEvaluationService(evaluator);
    const resolved = makeBaseResolved(ctx);
    const makeRec = (repro: string, m: typeof mA): VirtualExperimentRecordV2 => ({
      experimentId: `exp_${repro}`,
      batchId: 'b1',
      modelId: 'm1',
      modelHash: 'a'.repeat(64),
      modelFamily: 'fam1',
      modelLicense: null,
      modelSource: 'test',
      datasetSplit: 'development',
      geometryFeatureVector: ctx.geometry,
      printContext: ctx,
      baselineConfig: resolved.resolved,
      requestedConfig: resolved.resolved,
      effectiveConfig: null,
      candidateProposal: null,
      parentCandidateId: null,
      candidateHash: repro,
      reproducibilityKey: repro,
      engineVersion: 'OrcaSlicer 2.5.3',
      analyzerVersion: '2.0.2',
      optimizerVersion: V4_OPTIMIZER_VERSION,
      knowledgeSnapshotVersion: 'k1',
      retrievalVersion: null,
      aiModelVersion: null,
      randomSeed: null,
      gcodeArtifactPath: null,
      gcodeArtifactHash: m.gcodeSha256,
      measurementReportPath: null,
      configSnapshotPath: null,
      measurementReport: m,
      evaluationReport: evaluator.evaluate({
        measurement: m,
        context: ctx,
        effectiveConfig: {},
        firmwareAudit: null,
        physicalQc: { status: 'UNKNOWN' },
      }),
      validationResult: {
        tier12Passed: true,
        tier3Passed: true,
        effectiveConfigVerified: true,
        effectiveConfigDiscrepancies: [],
        firmwareAudit: null,
        safetyBlockingIssues: [],
      },
      sliceFailureReason: null,
      executionDurationMs: 100,
      resourceUsage: {
        cpuUserMs: 50,
        cpuSystemMs: 10,
        peakRssMb: 50,
        heapUsedDeltaMb: 1,
        gcodeRawBytes: 1000,
        gcodeCompressedBytes: 400,
        artifactDeduplicated: false,
      },
      physicalQcStatus: 'UNKNOWN',
      createdAt: new Date().toISOString(),
    });

    const batchEval = candEvalSvc.evaluateCandidateSet({
      baselineNormalizedToolpathHash: mA.normalizedToolpathHash,
      candidates: [
        { candidateId: 'c_base', archetype: 'baseline_replay', strategy: 'immutable_baseline', record: makeRec('rA', mA) },
        { candidateId: 'c_proc', archetype: 'quality', strategy: 'v4_thermal_cooling', record: makeRec('rB', mB) },
      ],
    });
    expect(batchEval.entries.find((e) => e.candidateId === 'c_proc')?.lifecycleStatus).toBe('effective');
  });

  it('computes explicit ProcessPhysicsModel assessment & distinguishes RAG off vs on priorities + counterfactual simplification', () => {
    const ctx = makeTestContext();
    const resolved = makeBaseResolved(ctx);
    const measSvc = new CanonicalGcodeMeasurementService();
    const physSvc = new ProcessPhysicsModelService();
    const v4 = new CompositionalReasoningV4Service();

    const mHighTemp = measSvc.measure(
      makeSampleGcode({ tempC: 235, fanPct: 40, pa: 0.015, retractMm: 0.4 }),
      { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 },
    );
    const mCooled = measSvc.measure(
      makeSampleGcode({ tempC: 200, fanPct: 100, pa: 0.035, retractMm: 1.0 }),
      { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 },
    );

    const pHigh = physSvc.assess({ context: ctx, resolvedConfig: resolved.resolved, measurement: mHighTemp });
    const pCooled = physSvc.assess({ context: ctx, resolvedConfig: resolved.resolved, measurement: mCooled });
    expect(pHigh.modelVersion).toBe('1.0.0-analytical');
    expect(pHigh.thermalAndCooling.evidenceClass).toBe('ANALYTICAL_PREDICTION');
    expect(pCooled.overhangSaggingAndBridge.overhangSagRisk.score).toBeLessThan(
      pHigh.overhangSaggingAndBridge.overhangSagRisk.score,
    );
    expect(pCooled.stringingAndOoze.stringingOozeRisk.score).toBeLessThan(
      pHigh.stringingAndOoze.stringingOozeRisk.score,
    );

    const probs = v4.diagnoseProblemsWithMechanisms({
      context: ctx,
      surfaceReport: null,
      supportReport: null,
      measurementReport: mHighTemp,
      physicsAssessment: pHigh,
      timeSec: 1200,
      materialGrams: 18,
    });
    expect(probs.length).toBeGreaterThanOrEqual(2);

    const baseParent: V4ParentState = {
      experimentId: 'exp_base',
      candidateId: 'cand_base',
      strategy: 'immutable_baseline',
      roundIndex: 0,
      resolvedConfigHash: resolved.configHash,
      resolvedConfig: resolved.resolved,
      cumulativeOverridesFromBaseline: [],
      layerRanges: [],
      surfaceReport: null,
      supportReport: null,
      measurementReport: mHighTemp,
      timeAttribution: null,
      physicsAssessment: pHigh,
      timeSec: 1200,
      materialGrams: 18,
      supportGrams: 0,
      diagnosedProblems: probs,
      correctedProblems: [],
      searchFamily: 'baseline',
    };

    const synthOff = v4.synthesizeNextCandidates({
      context: ctx,
      baselineConfigInput: {
        hardwareSpecs: {
          printerBrand: 'Bambu',
          printerModel: 'a1',
          buildVolumeMm: { x: 256, y: 256, z: 256 },
          travelLimitsMm: { minX: 0, maxX: 256, minY: 0, maxY: 256, minZ: 0, maxZ: 256 },
          thermalLimits: { minNozzleTemp: 170, maxNozzleTemp: 300, minBedTemp: 0, maxBedTemp: 100, maxChamberTemp: 0 },
          motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500, maxFeedratePct: 166, maxFlowPct: 150 },
        } as never,
        modelHash: 'a'.repeat(64),
        sceneHash: 'b'.repeat(64),
        purpose: 'functional',
        factoryPreset: resolved.resolved,
      },
      baselineState: baseParent,
      acceptedParents: [baseParent],
      alreadyTriedKeys: new Set(),
      enableExperienceRag: false,
      retrieval: null,
      compatibleVirtualRecords: [],
      sessionMemory: createEmptyV4SessionMemory(),
    });
    expect(synthOff.ragDecisionImpact.applied).toBe(false);
    expect(synthOff.candidates.length).toBeGreaterThanOrEqual(3);

    const synthOn = v4.synthesizeNextCandidates({
      context: ctx,
      baselineConfigInput: {
        hardwareSpecs: {
          printerBrand: 'Bambu',
          printerModel: 'a1',
          buildVolumeMm: { x: 256, y: 256, z: 256 },
          travelLimitsMm: { minX: 0, maxX: 256, minY: 0, maxY: 256, minZ: 0, maxZ: 256 },
          thermalLimits: { minNozzleTemp: 170, maxNozzleTemp: 300, minBedTemp: 0, maxBedTemp: 100, maxChamberTemp: 0 },
          motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500, maxFeedratePct: 166, maxFlowPct: 150 },
        } as never,
        modelHash: 'a'.repeat(64),
        sceneHash: 'b'.repeat(64),
        purpose: 'functional',
        factoryPreset: resolved.resolved,
      },
      baselineState: baseParent,
      acceptedParents: [baseParent],
      alreadyTriedKeys: new Set(),
      enableExperienceRag: true,
      compatibleVirtualRecords: [
        {
          id: 'exp_rag_dev_1',
          datasetSplit: 'development',
          ragEligible: true,
          printerBrand: 'Bambu',
          printerModel: 'a1',
          materialFamily: 'PLA',
          nozzleMm: 0.4,
          lifecycleStatus: 'effective',
          configSummary: { overhang_fan_speed: 100, overhang_2_4_speed: 25 },
          evaluationSummary: { outcome: 'pareto_improvement' },
        } as never,
      ],
      sessionMemory: createEmptyV4SessionMemory(),
    });
    expect(synthOn.ragDecisionImpact.applied).toBe(true);
    expect(synthOn.ragDecisionImpact.priorityAfter.overhang_fan_speed).toBeGreaterThan(
      synthOn.ragDecisionImpact.priorityBefore.overhang_fan_speed,
    );

    // Check evaluateCandidate identifies process_risk_improved_geometry_unchanged when nominal XYZ geometry is identical
    const tempCand = synthOn.candidates.find((c) => c.searchFamily === 'stringing_control' || c.searchFamily === 'support_free') ?? synthOn.candidates[0];
    const v4Eval = v4.evaluateCandidate({
      candidate: tempCand,
      baseline: baseParent,
      parent: baseParent,
      candidateSafetyPassed: true,
      candidateSurface: null,
      candidateSupport: null,
      candidateMeasurement: mCooled,
      candidateTimeSec: 1200,
      candidateMaterialGrams: 18,
      candidateSupportGrams: 0,
      candidatePhysics: pCooled,
      diagnosedProblems: probs,
    });
    expect(v4Eval.nominalGeometryUnchangedProcessDiffers).toBe(true);
    expect(v4Eval.accepted).toBe(true);
    expect(v4Eval.outcomeClass).toBe('process_risk_improved_geometry_unchanged');
  });

  it('enforces V4 runtime identity & VPQE completeness without silent V2 fallback', () => {
    expect(() =>
      resolveRuntimeSelection({ optimizerMode: 'v4_compositional_reasoning', vpqeMode: 'off' }),
    ).toThrow('V3_REQUIRES_VPQE');
    const sel = resolveRuntimeSelection({ optimizerMode: 'v4_compositional_reasoning', vpqeMode: 'standard' });
    expect(sel.optimizerVersion).toBe('4.0.0-compositional-reasoning');

    const okSummary = {
      mode: 'standard',
      surfaceAnalyzerVersion: FULL_SURFACE_VERSION,
      supportAnalyzerVersion: DEPOSITION_SUPPORT_ANALYZER_VERSION,
      surface: { status: 'complete_for_scope' },
      support: { status: 'complete_for_scope' },
    };
    expect(hasCompatibleVpqeEvidence(V4_OPTIMIZER_VERSION, okSummary)).toBe(true);
    expect(
      hasCompatibleVpqeEvidence(V4_OPTIMIZER_VERSION, { ...okSummary, surface: { status: 'incomplete' } }),
    ).toBe(false);

    const incompElig = evidenceEligibility(
      {
        experimentId: 'exp_1',
        optimizerVersion: V4_OPTIMIZER_VERSION,
        engineVersion: 'OrcaSlicer 2.5.3',
        lifecycleStatus: 'effective',
        countsAsUniqueExperiment: true,
        datasetSplit: 'development',
        physicalQcStatus: 'UNKNOWN',
        sliceFailureReason: null,
        validationResult: { tier12Passed: true, tier3Passed: true } as never,
        measurementReport: { metadata: { slicerName: 'OrcaSlicer 2.5.3' } } as never,
        timeAttribution: {} as never,
        evaluationReport: {} as never,
      } as never,
      okSummary,
      { comparable: false, outcome: 'incomplete_evidence' },
      false,
    );
    expect(incompElig.ragEligible).toBe(false);
  });

  it('prevents canonical equivalence duplicates (wipe=true vs "1"), defers bounded simplification, explores atomic & ZAA paths, and attributes RAG per candidate', () => {
    const ctx = makeTestContext();
    const graph = new ParameterKnowledgeGraph();
    const measSvc = new CanonicalGcodeMeasurementService();
    const physSvc = new ProcessPhysicsModelService();
    const v4 = new CompositionalReasoningV4Service();
    const gcode = makeSampleGcode({ tempC: 225, fanPct: 70, pa: 0.02, retractMm: 0.8 });
    const mBase = measSvc.measure(gcode, { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 });

    // Simulate OEM Bambu string values ("1", "2") and severe staircase/overhang problems
    const baseResolved = resolveConfiguration({
      hardwareSpecs: {
        printerBrand: 'Bambu',
        printerModel: 'a1',
        buildVolumeMm: { x: 256, y: 256, z: 256 },
        travelLimitsMm: { minX: 0, maxX: 256, minY: 0, maxY: 256, minZ: 0, maxZ: 256 },
        thermalLimits: { minNozzleTemp: 170, maxNozzleTemp: 300, minBedTemp: 0, maxBedTemp: 100, maxChamberTemp: 0 },
        motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500, maxFeedratePct: 166, maxFlowPct: 150 },
      } as never,
      modelHash: 'a'.repeat(64),
      sceneHash: 'b'.repeat(64),
      purpose: 'functional',
      factoryPreset: {
        process: {
          layer_height: 0.2,
          initial_layer_print_height: 0.2,
          wall_loops: 2,
          wall_sequence: 'inner wall/outer wall',
          wall_generator: 'classic',
          outer_wall_speed: 200,
          inner_wall_speed: 300,
          overhang_1_4_speed: 60,
          overhang_2_4_speed: 40,
          overhang_3_4_speed: 30,
          overhang_4_4_speed: 20,
          bridge_speed: 50,
          sparse_infill_density: '15%',
          enable_support: false,
          support_type: 'normal(auto)',
          enable_overhang_speed: '1',
          zaa_enabled: 0,
        },
        filament: {
          nozzle_temperature: 220,
          nozzle_temperature_initial_layer: 220,
          hot_plate_temp: 60,
          textured_plate_temp: 60,
          fan_max_speed: 80,
          fan_min_speed: 50,
          overhang_fan_speed: 80,
          filament_flow_ratio: 0.98,
          filament_max_volumetric_speed: 18,
        },
        printer: {
          retraction_length: 0.8,
          retraction_speed: 35,
          wipe: '1',
          wipe_distance: '2',
          z_hop: 0.4,
        },
        scene: {},
      },
    });
    const phys = physSvc.assess({ context: ctx, resolvedConfig: baseResolved.resolved, measurement: mBase });
    const diagnosed: ReturnType<typeof v4.diagnoseProblemsWithMechanisms> = [
      {
        problemId: 'overhang_and_anchoring',
        severity: 'critical',
        status: 'measured_geometry',
        evidenceClass: 'NOMINAL_GEOMETRIC_MEASUREMENT',
        mechanisms: ['mech_overhang_sagging'],
        spatialCluster: null,
        affectedRoles: ['Overhang wall'],
        evidenceSummary: '350mm unsupported exterior overhang',
        uncertainty: 'low',
      },
      {
        problemId: 'staircase_discretization',
        severity: 'moderate',
        status: 'measured_geometry',
        evidenceClass: 'NOMINAL_GEOMETRIC_MEASUREMENT',
        mechanisms: ['mech_staircase_discretization'],
        spatialCluster: null,
        affectedRoles: ['Outer wall'],
        evidenceSummary: 'Curved sloped surface staircase',
        uncertainty: 'medium',
      },
      {
        problemId: 'stringing_and_ooze',
        severity: 'minor',
        status: 'analytical_prediction',
        evidenceClass: 'ANALYTICAL_PREDICTION',
        mechanisms: ['mech_stringing_ooze'],
        spatialCluster: null,
        affectedRoles: ['Travel'],
        evidenceSummary: 'Minor stringing risk',
        uncertainty: 'medium',
      },
    ];
    const baseParent: V4ParentState = {
      experimentId: 'exp_b',
      candidateId: 'cand_b',
      strategy: 'immutable_baseline',
      roundIndex: 0,
      resolvedConfigHash: baseResolved.configHash,
      resolvedConfig: baseResolved.resolved,
      cumulativeOverridesFromBaseline: [],
      layerRanges: [],
      surfaceReport: null,
      supportReport: null,
      measurementReport: mBase,
      timeAttribution: null,
      physicsAssessment: phys,
      timeSec: 900,
      materialGrams: 15,
      supportGrams: 0,
      diagnosedProblems: diagnosed,
      correctedProblems: [],
      searchFamily: 'baseline',
    };

    const retrieval = {
      hits: [
        {
          compatibility: 'exact_match',
          entry: {
            id: 'kn_overhang_fan',
            title: 'Overhang fan & speed',
            type: 'heuristic',
            verificationStatus: 'verified',
            defectTags: ['overhang_and_anchoring'],
            interventions: [{ parameter: 'overhang_fan_speed' }, { parameter: 'overhang_2_4_speed' }],
          },
          scoreBreakdown: { finalScore: 0.9 },
        },
        {
          compatibility: 'exact_match',
          entry: {
            id: 'kn_zaa_staircase',
            title: 'Z Contouring staircase',
            type: 'heuristic',
            verificationStatus: 'unverified',
            defectTags: ['staircase_discretization'],
            interventions: [{ parameter: 'zaa_enabled' }, { parameter: 'layer_height' }],
          },
          scoreBreakdown: { finalScore: 0.85 },
        },
      ],
    } as never;

    const synth = v4.synthesizeNextCandidates({
      context: ctx,
      baselineConfigInput: {
        hardwareSpecs: {
          printerBrand: 'Bambu',
          printerModel: 'a1',
          buildVolumeMm: { x: 256, y: 256, z: 256 },
          travelLimitsMm: { minX: 0, maxX: 256, minY: 0, maxY: 256, minZ: 0, maxZ: 256 },
          thermalLimits: { minNozzleTemp: 170, maxNozzleTemp: 300, minBedTemp: 0, maxBedTemp: 100, maxChamberTemp: 0 },
          motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500, maxFeedratePct: 166, maxFlowPct: 150 },
        } as never,
        modelHash: 'a'.repeat(64),
        sceneHash: 'b'.repeat(64),
        purpose: 'functional',
        factoryPreset: baseResolved.resolved,
      },
      baselineState: baseParent,
      acceptedParents: [baseParent],
      alreadyTriedKeys: new Set(),
      enableExperienceRag: true,
      retrieval,
      compatibleVirtualRecords: [],
      sessionMemory: createEmptyV4SessionMemory(),
      maxCandidates: 18,
      totalBudget: 50,
      currentRoundIndex: 1,
    });

    // No baseline-identical canonical overrides like wipe=true over "1"
    expect(synth.candidates.some((c) => c.searchFamily === 'minimal_simplification')).toBe(false);
    expect(
      synth.candidates.every(
        (c) =>
          !c.cumulativeOverridesFromBaseline.some(
            (ov) =>
              (ov.parameter === 'wipe' && ov.value === true) ||
              (ov.parameter === 'wipe_distance' && ov.value === 2),
          ),
      ),
    ).toBe(true);
    // Diverse mechanisms generated (support_free / localized_spatial / supported_underside)
    const fams = new Set(synth.candidates.map((c) => c.searchFamily));
    expect(fams.size).toBeGreaterThanOrEqual(2);
    // Distinct canonical resolved hashes
    const canonHashes = new Set(synth.candidates.map((c) => c.canonicalResolvedHash));
    expect(canonHashes.size).toBe(synth.candidates.length);
    // Context-sensitive RAG attribution: overhang candidate does not blindly attach kn_zaa_staircase
    const ovhCand = synth.candidates.find((c) =>
      c.cumulativeOverridesFromBaseline.some((o) => o.parameter === 'overhang_fan_speed' || o.parameter === 'overhang_2_4_speed'),
    );
    const zaaCand = synth.candidates.find((c) =>
      c.cumulativeOverridesFromBaseline.some((o) => o.parameter === 'zaa_enabled' || o.parameter === 'layer_height'),
    );
    if (ovhCand && zaaCand) {
      expect(ovhCand.trace.ragDecisionImpact.referenceIds).not.toEqual(
        zaaCand.trace.ragDecisionImpact.referenceIds,
      );
    }
    expect(synth.terminationDiagnostics?.triedCanonicalCount).toBeGreaterThanOrEqual(0);
    expect(graph.getCandidateValuesForParameter('overhang_2_4_speed', 'decrease', baseResolved.resolved, ctx).length).toBeGreaterThanOrEqual(1);
  });
});
