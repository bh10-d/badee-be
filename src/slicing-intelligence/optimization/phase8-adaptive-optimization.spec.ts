import { describe, expect, it } from 'vitest';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { type ResolveConfigurationInput, resolveConfiguration } from '../configuration/config-resolver';
import { createOptimizationPatch } from '../configuration/patch-provenance';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import { buildPrintContext } from '../context/print-context';
import type { EvidenceRecordV2, KnowledgeEntryV2 } from '../knowledge/knowledge-contracts';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import { AdvancedRagService } from '../retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from '../retrieval/knowledge-relationship-graph.service';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';
import { CandidateProposalService } from './candidate-proposal.service';
import { FunctionalAdvisorsService } from './functional-advisors.service';
import {
  CANONICAL_PARAMETER_REGISTRY,
  getOptimizableParameterKeySet,
  validateParameterProposal,
} from './parameter-registry';
import { RefinementStrategiesService } from './refinement-strategies.service';

function makeMockGeometry(
  overrides?: Partial<{
    sizeMm: { x: number; y: number; z: number };
    slenderness: number;
    shallowRatio: number;
    overhangArea: number;
    floatingIslands: number;
    stairSensitivity: 'low' | 'medium' | 'high';
    footprintRatio: number;
  }>,
): GeometryFeatureVector {
  const size = overrides?.sizeMm ?? { x: 60, y: 60, z: 180 };
  const slenderness = overrides?.slenderness ?? 3.0;
  return {
    schemaVersion: '2.0.0',
    filename: 'phase8-mock.stl',
    geometryHash: 'geo_hash_phase8_test',
    appliedTransform: {
      rotationDeg: { x: 0, y: 0, z: 0 },
      scalePct: { x: 100, y: 100, z: 100 },
    },
    fundamentals: {
      boundingBoxMm: size,
      volumeCm3: 140,
      surfaceAreaCm2: 320,
      triangleCount: 50000,
      connectedComponents: 1,
      watertight: true,
      manifoldStatus: 'manifold_watertight',
      meshValid: true,
      modelScaleMmMax: Math.max(size.x, size.y, size.z),
      modelScaleClass: Math.max(size.x, size.y, size.z) > 150 ? 'large_over_150mm' : 'medium_60_150mm',
    },
    shape: {
      aspectRatioXY: 1,
      slendernessRatio: slenderness,
      centerOfMassMm: { x: 0, y: 0, z: size.z * 0.45 },
      bedContactAreaMm2: 1200,
      baseFootprintMm2: 3600,
      baseFootprintRatio: overrides?.footprintRatio ?? 0.25,
      crossSectionProfileByZ: [
        {
          zMinMm: 0,
          zMaxMm: 30,
          spanXMm: 60,
          spanYMm: 60,
          estimatedAreaMm2: 1800,
          overhangAreaMm2: 50,
          triangleCount: 15000,
        },
        {
          zMinMm: 60,
          zMaxMm: 120,
          spanXMm: 22,
          spanYMm: 22,
          estimatedAreaMm2: 350,
          overhangAreaMm2: 200,
          triangleCount: 15000,
        },
        {
          zMinMm: 120,
          zMaxMm: 180,
          spanXMm: 50,
          spanYMm: 50,
          estimatedAreaMm2: 1400,
          overhangAreaMm2: 120,
          triangleCount: 20000,
        },
      ],
      surfaceNormalDistribution: {
        upRatio: 0.25,
        downRatio: 0.2,
        horizontalWallRatio: 0.55,
        shallowUpSlopeRatio: overrides?.shallowRatio ?? 0.14,
        overhangDownSlopeRatio: 0.15,
      },
      curvatureDistribution: { flatRatio: 0.2, moderateCurvatureRatio: 0.5, highCurvatureRatio: 0.3 },
      estimatedLocalThicknessMm: { min: 1.8, p10: 4.0, median: 12 },
      smallFeatureScaleMm: 0.9,
    },
    printability: {
      overhangAngleHistogramPct: {
        deg0_30: 55,
        deg30_45: 20,
        deg45_60: 15,
        deg60_75: 7,
        deg75_90: 3,
      },
      overhangAreaTotalMm2: overrides?.overhangArea ?? 530,
      severeOverhangAreaMm2: 180,
      overhangAreaByZ: [{ zMinMm: 80, zMaxMm: 120, areaMm2: 300 }],
      unsupportedRegionsCount: 4,
      bridgeCandidates: { count: 0, maxEstimatedSpanMm: 0, meanEstimatedSpanMm: 0 },
      shallowSlopeAreaRatio: overrides?.shallowRatio ?? 0.14,
      stairSteppingSensitivity: overrides?.stairSensitivity ?? 'high',
      thinWallRegionsCount: 0,
      floatingIslandsCount: overrides?.floatingIslands ?? 1,
      stabilityIndicators: {
        heightToBaseRatio: slenderness,
        comHeightRatio: 0.45,
        comOffsetFromBaseCenterMm: 1.2,
        tippingRisk: slenderness >= 2.5 ? 'high' : 'low',
      },
    },
    orientation: {
      currentAxis: '+Z',
      candidates: [
        {
          axis: '+Z',
          label: 'upright',
          transformedBuildVolumeMm: size,
          bedContactAreaMm2: 1200,
          overhangAreaMm2: 530,
          severeOverhangAreaMm2: 180,
          overhangDeltaVsCurrentPct: 0,
          centerOfMassZMm: size.z * 0.45,
          stabilityRatio: slenderness,
          fitsBuildVolume: true,
          aestheticZonesProtected: null,
        },
      ],
    },
    provenance: {},
    analysisDurationMs: 12,
  };
}

function makeBaseConfigInput(overrides?: Partial<ResolveConfigurationInput>): ResolveConfigurationInput {
  return {
    hardwareSpecs: resolvePrinterHardwareSpecs('anycubic', 'kobra-x'),
    printerId: 'printer-kx-1',
    filamentId: 'fil-pla-1',
    modelHash: 'model_hash_abc',
    sceneHash: 'scene_hash_abc',
    factoryPreset: {
      process: {
        layer_height: 0.2,
        wall_loops: 2,
        sparse_infill_density: '15%',
        sparse_infill_pattern: 'grid',
        outer_wall_speed: 140,
        default_acceleration: 7000,
        outer_wall_acceleration: 5000,
        enable_support: true,
        support_type: 'tree(auto)',
        support_style: 'organic',
        tree_support_branch_diameter: 2.0,
        support_top_z_distance: 0.2,
        brim_type: 'no_brim',
        brim_width: 0,
        only_one_wall_top: true,
        precise_outer_wall: false,
        top_surface_pattern: 'monotonicline',
        infill_combination: false,
      },
      filament: {
        nozzle_temperature: 215,
        nozzle_temperature_initial_layer: 220,
        textured_plate_temp: 60,
        filament_flow_ratio: 0.95,
        filament_max_volumetric_speed: 18,
        filament_retraction_length: 0.8,
        filament_retraction_speed: 35,
        filament_z_hop: 0,
        filament_z_hop_types: 'Normal Lift',
        slow_down_layer_time: 6,
        overhang_fan_speed: 70,
      },
      printer: {},
      scene: {},
    },
    ...overrides,
  };
}

describe('Phase 8 — Parameter Registry, Functional Advisors, Refinement Strategies & Candidate Proposals', () => {
  const safetyGate = new HardwareSafetyGateService(new GcodeValidatorService());
  const advisors = new FunctionalAdvisorsService();
  const refinement = new RefinementStrategiesService(safetyGate);
  const candidateService = new CandidateProposalService(advisors, refinement, safetyGate);

  it('Canonical Parameter Registry validates nozzle-proportional rules and blocks unknown/protected keys', () => {
    expect(Object.keys(CANONICAL_PARAMETER_REGISTRY).length).toBeGreaterThanOrEqual(35);
    const optKeys = getOptimizableParameterKeySet();
    expect(optKeys.has('layer_height')).toBe(true);
    expect(optKeys.has('gcode_flavor')).toBe(false);
    expect(optKeys.has('machine_start_gcode')).toBe(false);
    expect(optKeys.has('nozzle_diameter')).toBe(false);

    // 0.40mm layer height rejected on 0.4mm nozzle (max 0.30mm), ACCEPTED on 0.6mm nozzle (max 0.45mm)!
    const badLh04 = validateParameterProposal({
      parameter: 'layer_height',
      target: 'process',
      value: 0.4,
      nozzleDiameterMm: 0.4,
    });
    expect(badLh04.valid).toBe(false);

    const goodLh06 = validateParameterProposal({
      parameter: 'layer_height',
      target: 'process',
      value: 0.4,
      nozzleDiameterMm: 0.6,
    });
    expect(goodLh06.valid).toBe(true);

    // Unknown AI hallucinated key rejected
    const fakeKey = validateParameterProposal({
      parameter: 'magic_ultra_smooth_turbo',
      target: 'process',
      value: true,
    });
    expect(fakeKey.valid).toBe(false);

    // Protected key rejected
    const protectedKey = validateParameterProposal({
      parameter: 'machine_start_gcode',
      target: 'printer',
      value: 'M104 S350',
    });
    expect(protectedKey.valid).toBe(false);
  });

  it('Functional Advisors adapt strictly to context instead of hardcoded legacy rules', () => {
    const baseCfg = resolveConfiguration(makeBaseConfigInput()).resolved;

    // Case A: Tall 160mm prototype on 0.6mm nozzle with high speed priority -> MUST NOT force 0.16mm or flow=0.98!
    const protoCtx = buildPrintContext({
      geometry: makeMockGeometry({
        sizeMm: { x: 80, y: 80, z: 160 },
        slenderness: 2.0,
        stairSensitivity: 'low',
        shallowRatio: 0.02,
      }),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.6,
      materialCode: 'PLA',
      purpose: 'prototype',
      objective: {
        qualityPriority: 0.1,
        speedPriority: 0.65,
        materialPriority: 0.15,
        strengthPriority: 0.05,
        reliabilityPriority: 0.05,
      },
    });
    const protoOut = advisors.runAllAdvisors({
      context: protoCtx,
      currentConfig: baseCfg,
    });
    const lhPatch = protoOut.byAdvisor.LayerHeightAdvisor.patches.find((p) => p.parameter === 'layer_height');
    expect(lhPatch).toBeDefined();
    expect(Number(lhPatch?.proposedValue)).toBeGreaterThanOrEqual(0.32); // Coarser for 0.6mm speed prototype — NEVER 0.16mm!

    // Uncalibrated PLA MUST NOT force filament_flow_ratio = 0.98 — emits calibration recommendation instead!
    const flowPatch = protoOut.byAdvisor.ThermalAdvisor.patches.find(
      (p) => p.parameter === 'filament_flow_ratio',
    );
    expect(flowPatch).toBeUndefined();
    expect(protoOut.calibrationRecommendations.some((r) => r.calibrationType === 'flow_rate')).toBe(true);

    // Case B: Tall slender statue on bed-slinger -> enables Z-hop + Spiral Lift (NEVER forces z_hop=0!) & widens tree branch diameter!
    const statueCtx = buildPrintContext({
      geometry: makeMockGeometry({ sizeMm: { x: 55, y: 55, z: 190 }, slenderness: 3.45 }),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA SILK',
      purpose: 'decorative',
      objective: {
        qualityPriority: 0.55,
        speedPriority: 0.1,
        materialPriority: 0.1,
        strengthPriority: 0.05,
        reliabilityPriority: 0.2,
      },
    });
    const statueOut = advisors.runAllAdvisors({
      context: statueCtx,
      currentConfig: baseCfg,
    });
    const zHopPatch = statueOut.byAdvisor.RetractionAdvisor.patches.find(
      (p) => p.parameter === 'filament_z_hop',
    );
    expect(Number(zHopPatch?.proposedValue)).toBeGreaterThan(0);
    const branchPatch = statueOut.byAdvisor.SupportAdvisor.patches.find(
      (p) => p.parameter === 'tree_support_branch_diameter',
    );
    expect(Number(branchPatch?.proposedValue)).toBeGreaterThanOrEqual(4.0);
    // PLA SILK gets steady outer wall speed
    const silkSpeedPatch = statueOut.byAdvisor.SpeedAndMotionAdvisor.patches.find(
      (p) => p.parameter === 'outer_wall_speed',
    );
    expect(Number(silkSpeedPatch?.proposedValue)).toBeLessThanOrEqual(65);
  });

  it('Refinement Strategies enforce applicability rejections, produce rollback plans, and verify effective output', () => {
    // 1. Precision mechanical part MUST reject tilt_statue_reorient
    const mechCtx = buildPrintContext({
      geometry: makeMockGeometry({ sizeMm: { x: 80, y: 80, z: 80 }, slenderness: 1.0, shallowRatio: 0.12 }),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PETG',
      purpose: 'precision_mechanical',
    });
    const mechStrats = refinement.evaluateAllStrategies({
      context: mechCtx,
      baselineConfigInput: makeBaseConfigInput({ purpose: 'precision_mechanical' }),
    });
    const mechTilt = mechStrats.find((s) => s.strategyId === 'tilt_statue_reorient');
    expect(mechTilt?.eligible).toBe(false);
    expect(mechTilt?.rejectionReasons.some((r) => r.includes('precision_mechanical'))).toBe(true);

    // 2. Oversized 240mm statue MUST reject tilt_statue_reorient (build volume overflow)
    const hugeCtx = buildPrintContext({
      geometry: makeMockGeometry({
        sizeMm: { x: 100, y: 100, z: 245 },
        slenderness: 2.45,
        shallowRatio: 0.15,
      }),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
      purpose: 'decorative',
    });
    const hugeTilt = refinement
      .evaluateAllStrategies({ context: hugeCtx, baselineConfigInput: makeBaseConfigInput() })
      .find((s) => s.strategyId === 'tilt_statue_reorient');
    expect(hugeTilt?.eligible).toBe(false);
    expect(hugeTilt?.rejectionReasons.some((r) => r.includes('exceeds build volume'))).toBe(true);

    // 3. Moderate decorative statue IS eligible for local_fine_z_bands & tilt_statue_reorient with rollback plan
    const decCtx = buildPrintContext({
      geometry: makeMockGeometry({ sizeMm: { x: 60, y: 60, z: 140 }, slenderness: 2.33, shallowRatio: 0.15 }),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
      purpose: 'decorative',
    });
    const decStrats = refinement.evaluateAllStrategies({
      context: decCtx,
      baselineConfigInput: makeBaseConfigInput(),
    });
    const zBands = decStrats.find((s) => s.strategyId === 'local_fine_z_bands');
    expect(zBands?.eligible).toBe(true);
    expect(zBands?.rollbackPlan?.parentConfigHash).toBeTruthy();
    expect(zBands?.isolatedSnapshot).not.toBeNull();

    // Verify effective output check catches non-effective vs effective variable layer height
    const dummyMeas = {
      layers: {
        variableLayerRanges: [],
        actualLayerHeightsMm: { min: 0.2, max: 0.2, median: 0.2, uniqueRoundedHeights: [0.2] },
      },
      boundingBoxes: { object: { sizeMm: { x: 60, y: 60, z: 140 } } },
      support: { supportTotalMassGrams: 10, supportOnlyLayerCount: 5 },
      material: { totalMaterialGrams: 50 },
    } as unknown as ToolpathFeatureVector;
    const afterMeas = {
      ...dummyMeas,
      layers: {
        variableLayerRanges: [
          { startLayer: 450, endLayer: 700, zMinMm: 90, zMaxMm: 140, layerHeightMm: 0.1 },
        ],
        actualLayerHeightsMm: { min: 0.1, max: 0.2, median: 0.2, uniqueRoundedHeights: [0.1, 0.2] },
      },
    } as unknown as ToolpathFeatureVector;

    expect(
      refinement.verifyEffectiveOutput('local_fine_z_bands', dummyMeas, dummyMeas).verifiedEffective,
    ).toBe(false);
    expect(
      refinement.verifyEffectiveOutput('local_fine_z_bands', dummyMeas, afterMeas).verifiedEffective,
    ).toBe(true);
  });

  it('CandidateProposalService generates isolated multi-strategy candidates, protects calibration, traces RAG evidence, and rejects bad AI proposals', async () => {
    const gov = new KnowledgeGovernanceService();
    const graph = new KnowledgeRelationshipGraphService();
    const rag = new AdvancedRagService(gov, graph);

    const silkEvidence: EvidenceRecordV2 = {
      id: 'ev_silk_speed_01',
      evidenceType: 'controlled_experiment',
      sourceUrl: 'https://example.org/silk-sheen-study',
      authorCreator: 'PrintLab',
      publicationDate: '2026-01-10',
      timestampOrLocation: 'table-2',
      extractedClaim: 'PLA Silk outer wall speed 55mm/s prevents gloss banding',
      originalReportedConfig: { outer_wall_speed: 55 },
      observedOutcome: 'Uniform sheen across curved surfaces',
      missingInformation: [],
      extractionVersion: '2.0.0',
      isIndependentReplication: true,
      relatedKnowledgeIds: ['kn_silk_01'],
    };
    const silkEntry: KnowledgeEntryV2 = {
      id: 'kn_silk_01',
      type: 'configuration_strategy',
      title: 'PLA Silk Steady Outer Wall Speed',
      description: 'Use steady 55mm/s outer wall speed on PLA Silk for uniform luster.',
      defectTags: ['gloss_banding', 'sheen'],
      geometryTags: ['organic_curved'],
      applicability: {
        materialVariants: ['PLA SILK'],
        extruderTypes: ['direct_drive'],
        nozzleRangeMm: [0.4, 0.6],
      },
      exclusions: [],
      interventions: [
        { target: 'process', parameter: 'outer_wall_speed', operation: 'set', value: 55 },
        // Also tries to overwrite calibrated flow ratio with unverified community value 0.99
        { target: 'filament', parameter: 'filament_flow_ratio', operation: 'set', value: 0.99 },
      ],
      expectedEffects: { quality: 'Uniform silk gloss' },
      sourceIds: ['src_printlab'],
      evidenceIds: ['ev_silk_speed_01'],
      evidenceType: 'controlled_experiment',
      verificationStatus: 'evidence_backed',
      confidence: 0.84,
      version: 1,
    };
    rag.registerKnowledge([silkEntry], [silkEvidence]);

    const ctx = buildPrintContext({
      geometry: makeMockGeometry({ sizeMm: { x: 60, y: 60, z: 150 }, slenderness: 2.5 }),
      printerId: 'printer-kx-1',
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA SILK',
      purpose: 'decorative',
      calibration: {
        calibratedFlowRatio: 0.945,
        calibratedNozzleTempC: 212,
      },
    });

    const baselineInput = makeBaseConfigInput({
      filamentCalibration: {
        filament: {
          filament_flow_ratio: 0.945,
          nozzle_temperature: 212,
        },
      },
    });
    const baselineSnapshotBefore = resolveConfiguration(baselineInput);
    const baselineJsonBefore = JSON.stringify(baselineInput);

    const retrieval = await rag.retrieveTechnicalKnowledge(ctx, { defectTags: ['gloss_banding'] });
    const proposals = candidateService.generateCandidateProposals({
      context: ctx,
      baselineConfigInput: baselineInput,
      retrieval,
      modelHash: 'model_hash_abc',
      sceneHash: 'scene_hash_abc',
    });

    // 1. Multiple valid isolated candidates generated
    expect(proposals.length).toBeGreaterThanOrEqual(4);
    expect(proposals.every((p) => p.safetyValidationPassed)).toBe(true);

    // 2. Active baseline input was NEVER mutated!
    expect(JSON.stringify(baselineInput)).toBe(baselineJsonBefore);

    // 3. Verified calibration (filament_flow_ratio=0.945, nozzle_temperature=212) is PROTECTED against community overwrite!
    const balanced = proposals.find((p) => p.strategy === 'adaptive_balanced')!;
    expect(balanced.resolvedSnapshot.resolved.filament.filament_flow_ratio).toBe(0.945);
    expect(balanced.resolvedSnapshot.resolved.filament.nozzle_temperature).toBe(212);

    // 4. Baseline diff traces exact evidenceIds and preserved calibrations!
    const diff = candidateService.compareProposalToBaseline(baselineSnapshotBefore, balanced);
    expect(diff.preservedCalibratedParameters).toContain('filament:filament_flow_ratio');
    expect(diff.changedParameters.length).toBeGreaterThan(0);

    // 5. Explicit AI proposal with ungrounded citation or unregistered parameter is REJECTED
    const badAi = candidateService.createCandidateFromAiProposal({
      rawAiProposal: {
        problem: 'Stringing',
        possibleCauses: ['High temp'],
        supportingEvidenceIds: ['hallucinated_ev_999'],
        proposedInterventions: [
          {
            parameter: 'outer_wall_speed',
            target: 'process',
            operation: 'set',
            proposedValue: 60,
            rationale: 'Slow down outer wall',
          },
        ],
        expectedBenefits: { quality: 'Less stringing' },
        tradeOffs: ['Longer print time'],
        uncertainty: 'Medium',
        missingInformation: [],
        suggestedExperiment: null,
      },
      allowedEvidenceIds: new Set(['ev_silk_speed_01']),
      context: ctx,
      baselineConfigInput: baselineInput,
      modelHash: 'model_hash_abc',
      sceneHash: 'scene_hash_abc',
    });
    expect(badAi.proposal).toBeNull();
    expect(badAi.violations.some((v) => v.includes('Hallucinated'))).toBe(true);

    // 6. Valid AI proposal grounded in retrieved evidence & canonical registry succeeds safely
    const goodAi = candidateService.createCandidateFromAiProposal({
      rawAiProposal: {
        problem: 'PLA Silk gloss banding on outer perimeters',
        possibleCauses: ['Variable outer perimeter speed'],
        supportingEvidenceIds: ['ev_silk_speed_01'],
        proposedInterventions: [
          {
            parameter: 'outer_wall_speed',
            target: 'process',
            operation: 'set',
            proposedValue: 55,
            rationale: 'Keep outer wall speed steady for uniform silk gloss',
          },
        ],
        expectedBenefits: { quality: 'Uniform silk luster' },
        tradeOffs: ['Slightly increased print duration'],
        uncertainty: 'Low — backed by controlled experiment',
        missingInformation: [],
        suggestedExperiment: 'Print curved gloss cylinder at 55 vs 100 mm/s',
      },
      allowedEvidenceIds: new Set(['ev_silk_speed_01']),
      context: ctx,
      baselineConfigInput: baselineInput,
      modelHash: 'model_hash_abc',
      sceneHash: 'scene_hash_abc',
    });
    expect(goodAi.violations).toHaveLength(0);
    expect(goodAi.proposal?.safetyValidationPassed).toBe(true);
    expect(goodAi.proposal?.evidenceIds).toContain('ev_silk_speed_01');
    expect(goodAi.proposal?.resolvedSnapshot.resolved.process.outer_wall_speed).toBe(55);

    // 7. Hardware constraints are enforced even on explicit experimental patches
    const hwClamped = candidateService.buildIsolatedProposal({
      strategy: 'unsafe_temp_test',
      rationale: 'Verify hardware ceiling clamps 340C on 300C Kobra X hotend',
      context: ctx,
      baselineConfigInput: baselineInput,
      patches: [
        createOptimizationPatch({
          parameter: 'nozzle_temperature',
          target: 'filament',
          operation: 'set',
          previousValue: 212,
          proposedValue: 340,
          source: 'virtual_experiment',
          scope: 'experiment',
          evidenceIds: ['test:hw'],
          reason: 'Test hardware ceiling clamp',
          confidence: 0.5,
        }),
      ],
      modelHash: 'model_hash_abc',
      sceneHash: 'scene_hash_abc',
    });
    expect(Number(hwClamped.resolvedSnapshot.resolved.filament.nozzle_temperature)).toBeLessThanOrEqual(300);
  });
});
