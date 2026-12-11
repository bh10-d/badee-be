import { describe, expect, it } from 'vitest';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { buildPrintContext } from '../context/print-context';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import {
  CandidateEvaluationService,
  checkLocalFineZEngineSupport,
  verifyEffectiveLocalFineZFromGcode,
} from '../experiments/candidate-evaluation.service';
import type { VirtualExperimentRecordV2 } from '../experiments/experiment-contracts';
import type { KnowledgeEntryV2 } from '../knowledge/knowledge-contracts';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { PrintTimeAttributionService } from '../measurement/print-time-attribution.service';
import { CandidateProposalService } from '../optimization/candidate-proposal.service';
import { FunctionalAdvisorsService } from '../optimization/functional-advisors.service';
import { RefinementStrategiesService } from '../optimization/refinement-strategies.service';
import { AdvancedRagService } from '../retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from '../retrieval/knowledge-relationship-graph.service';
import {
  DualModeRagComparisonService,
  type EmbeddingProvider,
  enforceLlmProposalSecurityBoundary,
  type LlmReasoningProvider,
} from '../retrieval/rag-providers';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';

describe('Phase 10.6 — Print Time Attribution, Local Fine Z, Community Hypothesis, Candidate Lifecycle & RAG Providers', () => {
  it('Task B: PrintTimeAttributionService separates Orca metadata, naive d/F, trapezoidal motion model & flags machine accel clamp bottleneck', () => {
    const svc = new PrintTimeAttributionService();
    const gcodeSlowMachine = [
      '; estimated printing time (normal mode) = 2h 0m 0s',
      'G9111 bedTemp=60 extruderTemp=220',
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      'M204 S6500',
      ';TYPE:Outer wall',
      'G1 X10 Y10 Z0.2 F8400',
      'G1 X11 Y10 E0.05 F8400',
      'G1 X11 Y11 E0.05 F8400',
      'G1 X10 Y11 E0.05 F8400',
      ';TYPE:Support',
      'G1 X20 Y10 F18000',
      'G1 X21 Y10 E0.05 F7200',
      'G1 E-0.8 F1800',
      'G1 Z0.6 F720',
      'G1 X30 Y10 F18000',
      'G1 Z0.2 F720',
      'G1 E0.8 F1800',
      '; CONFIG_BLOCK_START',
      '; gcode_flavor = klipper',
      '; default_acceleration = 6500',
      '; outer_wall_acceleration = 5000',
      '; machine_max_acceleration_x = 1000,1000',
      '; machine_max_acceleration_y = 1000,1000',
      '; machine_max_acceleration_extruding = 1500,1250',
      '; machine_max_acceleration_travel = 0,0',
      '; machine_max_jerk_x = 10,10',
      '; machine_max_jerk_y = 10,10',
      '; machine_max_jerk_z = 0.2,0.4',
      '; CONFIG_BLOCK_END',
    ].join('\n');

    const report = svc.analyze(gcodeSlowMachine);
    expect(report.timeEstimates.orcaMetadataEstimatedSec).toBe(7200);
    expect(report.timeEstimates.physicalPrintTimeSec).toBeNull();
    expect(report.timeEstimates.naiveKinematicProvenance).toBe('naive_kinematic_d_over_f_not_physical');
    expect(report.timeEstimates.trapezoidalMotionModelSec).toBeGreaterThan(
      report.timeEstimates.naiveKinematicDFSec,
    );
    expect(report.categories.outerWall.segmentCount).toBeGreaterThan(0);
    expect(report.categories.retraction.segmentCount).toBe(2);
    expect(report.categories.zHop.segmentCount).toBe(2);
    expect(report.unexplainedResidual.vsOrcaMetadataSec).not.toBeNull();
    const machineSig = report.rootCauseSignals.find((s) => s.factor === 'effective_machine_profile');
    expect(machineSig?.status).toBe('bottleneck_detected');
  });

  it('Task D: Local Fine Z verifier detects effective Z-band, rejects tree support as unsupported, and catches global leakage / no-op', () => {
    expect(
      checkLocalFineZEngineSupport({
        layerRanges: [{ minZMm: 10, maxZMm: 20, overrides: { layer_height: 0.1 } }],
        supportEnabled: true,
        supportType: 'tree(auto)',
      }).supported,
    ).toBe(false);

    expect(
      checkLocalFineZEngineSupport({
        layerRanges: [{ minZMm: 10, maxZMm: 20, overrides: { layer_height: 0.1 } }],
        supportEnabled: true,
        supportType: 'normal(auto)',
      }).supported,
    ).toBe(true);

    // Construct synthetic G-code: Z=0.2..10.0 at 0.2mm, Z=10.1..20.0 at 0.1mm,
    // including interleaved independent support-only Z-layers with unretract E-moves before ;TYPE:Support
    const lines: string[] = [];
    for (let z = 0.2; z <= 10.001; z += 0.2) {
      lines.push(`;Z:${z.toFixed(2)}`, ';TYPE:Outer wall', 'G1 X10 Y10 E0.2 F3000');
      lines.push(`;Z:${(z + 0.07).toFixed(3)}`, 'G1 E0.8 F1800', ';TYPE:Support', 'G1 X5 Y5 E0.15 F3000');
    }
    for (let z = 10.1; z <= 20.001; z += 0.1) {
      lines.push(`;Z:${z.toFixed(2)}`, ';TYPE:Outer wall', 'G1 X10 Y10 E0.1 F3000');
      lines.push(`;Z:${(z + 0.04).toFixed(3)}`, 'G1 E0.8 F1800', ';TYPE:Support', 'G1 X5 Y5 E0.15 F3000');
    }
    const ok = verifyEffectiveLocalFineZFromGcode({
      gcodeText: lines.join('\n'),
      baseLayerHeightMm: 0.2,
      layerRanges: [{ minZMm: 10, maxZMm: 20, overrides: { layer_height: 0.1 } }],
      supportEnabled: true,
      supportType: 'normal(auto)',
    });
    expect(ok.effective).toBe(true);
    expect(ok.status).toBe('effective');
    expect(ok.bandsChecked[0].noGlobalLeakage).toBe(true);

    // No-op G-code (uniform 0.2mm everywhere despite requesting 0.1mm in [10..20])
    const flatLines: string[] = [];
    for (let z = 0.2; z <= 20.001; z += 0.2) {
      flatLines.push(`;Z:${z.toFixed(2)}`, ';TYPE:Outer wall', 'G1 X10 Y10 E0.2 F3000');
    }
    const noOp = verifyEffectiveLocalFineZFromGcode({
      gcodeText: flatLines.join('\n'),
      baseLayerHeightMm: 0.2,
      layerRanges: [{ minZMm: 10, maxZMm: 20, overrides: { layer_height: 0.1 } }],
      supportEnabled: true,
      supportType: 'normal(auto)',
    });
    expect(noOp.effective).toBe(false);
    expect(noOp.status).toBe('no_op');
  });

  it('Task E: Community Knowledge Hypothesis Mode enforces 3 permissions, generates isolated creator hypothesis & blocks hardware_constraint targets', async () => {
    const gov = new KnowledgeGovernanceService();
    const graph = new KnowledgeRelationshipGraphService();
    const rag = new AdvancedRagService(gov, graph);
    const safety = new HardwareSafetyGateService(new GcodeValidatorService());
    const proposalSvc = new CandidateProposalService(
      new FunctionalAdvisorsService(),
      new RefinementStrategiesService(safety),
      safety,
      gov,
    );

    const creatorOverhangEntry: KnowledgeEntryV2 = {
      id: 'kn_creator_overhang_25',
      type: 'configuration_strategy',
      title: 'Creator Tip: PLA Overhang 3/4 Speed 25mm/s on Kobra X',
      description: 'Slowing 75-100% overhang wall speed to 25mm/s reduces curling on PLA.',
      defectTags: ['overhang_sag'],
      geometryTags: ['steep_overhang'],
      applicability: {
        printerBrands: ['anycubic'],
        materials: ['PLA'],
        extruderTypes: ['direct_drive'],
      },
      exclusions: [],
      interventions: [{ target: 'process', parameter: 'overhang_3_4_speed', operation: 'set', value: 25 }],
      expectedEffects: { quality: 'Cleaner steep overhangs', time: 'Slight time increase' },
      sourceIds: ['https://example.org/creator-overhang-25'],
      evidenceIds: ['ev_creator_1'],
      evidenceType: 'creator_claim',
      verificationStatus: 'pending_review',
      confidence: 0.6,
      version: 1,
    };

    const hardwareCeilingEntry: KnowledgeEntryV2 = {
      id: 'kn_hw_ceiling',
      type: 'hardware_constraint',
      title: 'Kobra X Max Machine Acceleration Envelope',
      description: 'Hardware ceiling 20000 mm/s².',
      defectTags: ['overhang_sag'],
      geometryTags: [],
      applicability: { printerBrands: ['anycubic'], materials: ['PLA'] },
      exclusions: [],
      interventions: [
        { target: 'process', parameter: 'default_acceleration', operation: 'set', value: 20000 },
      ],
      expectedEffects: {},
      sourceIds: ['oem-spec'],
      evidenceIds: ['ev_hw_1'],
      evidenceType: 'manufacturer_documentation',
      verificationStatus: 'production_eligible',
      confidence: 1.0,
      version: 1,
    };

    const incompleteCommunityEntry: KnowledgeEntryV2 = {
      id: 'kn_incomplete',
      type: 'configuration_strategy',
      title: 'Vague Tip Without Scope',
      description: 'Use 25mm/s.',
      defectTags: ['overhang_sag'],
      geometryTags: [],
      applicability: {},
      exclusions: [],
      interventions: [{ target: 'process', parameter: 'overhang_3_4_speed', operation: 'set', value: 25 }],
      expectedEffects: {},
      sourceIds: ['forum'],
      evidenceIds: ['ev_vague_1'],
      evidenceType: 'creator_claim',
      verificationStatus: 'pending_review',
      confidence: 0.3,
      version: 1,
    };

    expect(gov.classifyKnowledgeUsagePermission(creatorOverhangEntry).permission).toBe(
      'eligible_for_virtual_hypothesis',
    );
    expect(gov.classifyKnowledgeUsagePermission(hardwareCeilingEntry).permission).toBe('advisory_only');
    expect(gov.classifyKnowledgeUsagePermission(incompleteCommunityEntry).permission).toBe('advisory_only');

    rag.registerKnowledge([creatorOverhangEntry, hardwareCeilingEntry, incompleteCommunityEntry]);
    const ctx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      extruderType: 'direct_drive',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
    });
    const retrieval = await rag.retrieveTechnicalKnowledge(ctx, {
      queryText: 'overhang speed PLA Kobra X',
      defectTags: ['overhang_sag'],
    });
    const baselineInput = {
      hardwareSpecs: resolvePrinterHardwareSpecs('anycubic', 'kobra-x'),
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'PLA',
      nozzleDiameterMm: 0.4,
      factoryPreset: {
        process: { overhang_3_4_speed: 35, layer_height: 0.2, outer_wall_speed: 140 },
        filament: { nozzle_temperature: 215, textured_plate_temp: 60 },
        printer: { nozzle_diameter: 0.4 },
        scene: {},
      },
    };
    const res = proposalSvc.generateKnowledgeHypothesisCandidates({
      context: ctx,
      baselineConfigInput: baselineInput,
      retrieval,
      modelHash: 'mh_1',
      sceneHash: 'sh_1',
    });

    // Only the scoped creator entry becomes a virtual hypothesis (hardware_constraint & unscoped are skipped!)
    expect(res.hypotheses.length).toBe(1);
    expect(res.hypotheses[0].knowledgeId).toBe('kn_creator_overhang_25');
    expect(res.hypotheses[0].permission).toBe('eligible_for_virtual_hypothesis');
    expect(res.hypotheses[0].proposal.resolvedSnapshot.resolved.process.overhang_3_4_speed).toBe(25);
    expect(res.hypotheses[0].proposal.requiresPhysicalValidation).toBe(true);
    // Original baseline input was NEVER mutated!
    expect(baselineInput.factoryPreset.process.overhang_3_4_speed).toBe(35);
    expect(res.skippedEntries.some((s) => s.knowledgeId === 'kn_hw_ceiling')).toBe(true);
  });

  it('Task F & H: CandidateEvaluationService classifies all lifecycle states, excludes duplicates/no-ops, preserves Pareto frontier & verifies supportMassRatio semantics', () => {
    const evalSvc = new IndependentEvaluationService();
    const measSvc = new CanonicalGcodeMeasurementService();
    const candEval = new CandidateEvaluationService();

    const gcodeA = [
      '; estimated printing time (normal mode) = 1h 0m 0s',
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';TYPE:Outer wall',
      'G1 X0 Y0 F6000',
      'G1 X50 Y0 E200.0 F6000',
      ';TYPE:Support',
      'G1 X0 Y5 F6000',
      'G1 X20 Y5 E40.0 F6000',
      ';TYPE:Support interface',
      'G1 X0 Y6 F6000',
      'G1 X10 Y6 E10.0 F3000',
    ].join('\n');
    const gcodeB = [
      '; estimated printing time (normal mode) = 2h 0m 0s',
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.12',
      ';TYPE:Outer wall',
      'G1 X0 Y0 F3600',
      'G1 X50 Y0 E180.0 F3600',
      ';TYPE:Support',
      'G1 X0 Y5 F3600',
      'G1 X15 Y5 E30.0 F3600',
    ].join('\n');

    const ctx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'PLA',
      nozzleDiameterMm: 0.4,
    });
    const mA = measSvc.measure(gcodeA);
    const mB = measSvc.measure(gcodeB);
    // Task H: supportMassRatio denominator & interface inclusion consistency
    expect(mA.support.supportMassRatioDenominator).toBe('total_material_grams');
    expect(mA.support.supportMassRatioIncludesInterface).toBe(true);
    expect(mA.support.supportTotalMassGrams).toBeCloseTo(
      mA.support.supportMassGrams + mA.support.supportInterfaceMassGrams,
      2,
    );
    expect(mA.support.supportMassRatio).toBeCloseTo(
      mA.support.supportTotalMassGrams / mA.material.totalMaterialGrams,
      2,
    );

    const eA = evalSvc.evaluate({ measurement: mA, context: ctx });
    const eB = evalSvc.evaluate({ measurement: mB, context: ctx });

    const makeRec = (
      id: string,
      rk: string,
      m: typeof mA | null,
      e: typeof eA | null,
      fail?: string,
      safe = true,
    ): VirtualExperimentRecordV2 => ({
      experimentId: id,
      batchId: 'b1',
      modelId: 'm1',
      modelHash: 'mh',
      modelFamily: 'mf',
      modelLicense: null,
      modelSource: null,
      datasetSplit: 'development',
      geometryFeatureVector: null,
      printContext: ctx,
      baselineConfig: { process: {}, filament: {}, printer: {}, scene: {} },
      requestedConfig: { process: {}, filament: {}, printer: {}, scene: {} },
      effectiveConfig: {},
      candidateProposal: null,
      parentCandidateId: null,
      candidateHash: id,
      reproducibilityKey: rk,
      engineVersion: 'OrcaSlicer 2.3.0',
      analyzerVersion: '2.0.0',
      optimizerVersion: '2.0.0',
      knowledgeSnapshotVersion: 'kb',
      retrievalVersion: null,
      aiModelVersion: null,
      randomSeed: null,
      gcodeArtifactPath: null,
      gcodeArtifactHash: m?.gcodeSha256 ?? null,
      measurementReportPath: null,
      configSnapshotPath: null,
      measurementReport: m,
      evaluationReport: e,
      validationResult: {
        tier12Passed: safe,
        tier3Passed: safe,
        effectiveConfigVerified: safe,
        effectiveConfigDiscrepancies: [],
        firmwareAudit: null,
        safetyBlockingIssues: safe ? [] : ['NOZZLE_TEMP_EXCEEDS_HARDWARE'],
      },
      sliceFailureReason: fail ?? null,
      executionDurationMs: 100,
      resourceUsage: {
        cpuUserMs: 10,
        cpuSystemMs: 2,
        peakRssMb: 50,
        heapUsedDeltaMb: 1,
        gcodeRawBytes: 200,
        gcodeCompressedBytes: 100,
        artifactDeduplicated: false,
      },
      physicalQcStatus: 'UNKNOWN',
      createdAt: new Date().toISOString(),
    });

    const summary = candEval.evaluateCandidateSet({
      baselineNormalizedToolpathHash: mA.normalizedToolpathHash,
      candidates: [
        {
          candidateId: 'c_base',
          archetype: 'baseline_replay',
          strategy: 'baseline',
          record: makeRec('r1', 'rk1', mA, eA),
        },
        {
          candidateId: 'c_qual',
          archetype: 'quality',
          strategy: 'quality',
          record: makeRec('r2', 'rk2', mB, eB),
        },
        {
          candidateId: 'c_noop',
          archetype: 'controlled_ablation',
          strategy: 'noop',
          record: makeRec('r3', 'rk3', mA, eA),
        },
        {
          candidateId: 'c_dup',
          archetype: 'efficiency',
          strategy: 'dup',
          record: makeRec('r4', 'rk2', mB, eB),
        },
        {
          candidateId: 'c_unsup',
          archetype: 'local_refinement',
          strategy: 'tree_local_z',
          unsupportedReason: 'Organic support incompatible',
        },
        {
          candidateId: 'c_unsafe',
          archetype: 'knowledge_hypothesis',
          strategy: 'unsafe',
          record: makeRec('r5', 'rk5', null, null, 'Blocked 360C', false),
        },
        {
          candidateId: 'c_fail',
          archetype: 'controlled_ablation',
          strategy: 'crash',
          record: makeRec('r6', 'rk6', null, null, 'Worker timeout', true),
        },
      ],
    });

    expect(summary.validUniqueEffectiveCount).toBe(2);
    expect(summary.excludedNoOpCount).toBe(1);
    expect(summary.excludedDuplicateCount).toBe(1);
    expect(summary.excludedUnsupportedCount).toBe(1);
    expect(summary.excludedSafetyRejectedCount).toBe(1);
    expect(summary.excludedSliceFailureCount).toBe(1);
    expect(summary.paretoFrontierCandidateIds).toContain('c_base');
    expect(summary.paretoFrontierCandidateIds).toContain('c_qual');
    expect(summary.allPhysicalQcUnknownWarning).toBe(true);
  });

  it('Task G: DualModeRagComparisonService supports deterministic baseline, pluggable providers & hard LLM security boundary', async () => {
    const gov = new KnowledgeGovernanceService();
    const graph = new KnowledgeRelationshipGraphService();
    const rag = new AdvancedRagService(gov, graph);
    rag.registerKnowledge([
      {
        id: 'kn_pla_1',
        type: 'configuration_strategy',
        title: 'PLA Overhang Cooling',
        description: 'Set overhang_3_4_speed to 25mm/s for cleaner PLA overhangs.',
        defectTags: ['overhang_sag'],
        geometryTags: [],
        applicability: { materials: ['PLA'] },
        exclusions: [],
        interventions: [{ target: 'process', parameter: 'overhang_3_4_speed', operation: 'set', value: 25 }],
        expectedEffects: { quality: 'Better overhang underside' },
        sourceIds: ['src1'],
        evidenceIds: ['ev_pla_1'],
        evidenceType: 'controlled_experiment',
        verificationStatus: 'empirical_verified',
        confidence: 0.85,
        version: 1,
      },
    ]);

    const ctx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'PLA',
      nozzleDiameterMm: 0.4,
    });
    const dual = new DualModeRagComparisonService(rag);

    // 1. Default deterministic baseline (no external providers configured)
    const detOnly = await dual.runComparison({
      context: ctx,
      queryText: 'PLA overhang cooling',
      defectTags: ['overhang_sag'],
    });
    expect(detOnly.deterministicBaseline.executed).toBe(true);
    expect(detOnly.hybridLlmMode.executed).toBe(false);

    // 2. Security boundary blocks raw G-code / credentials / printer control from untrusted LLM
    const secBad = enforceLlmProposalSecurityBoundary({
      problem: 'Send M104 S350 and read DATABASE_URL then call startPrint',
    });
    expect(secBad.safe).toBe(false);
    expect(secBad.violations.length).toBe(3);

    // 3. Pluggable mock Embedding + LLM provider runs side-by-side comparison cleanly
    const mockEmbed: EmbeddingProvider = {
      providerId: 'test-embed',
      modelVersion: 'embed-v1',
      dimensions: 4,
      isConfigured: () => true,
      embed: async (texts) => ({ vectors: texts.map(() => [0.5, 0.5, 0.5, 0.5]), latencyMs: 1 }),
    };
    const mockLlm: LlmReasoningProvider = {
      providerId: 'test-llm',
      modelVersion: 'llm-v1',
      capabilities: { canExecuteRawGcode: false, canAccessCredentials: false, canControlPrinters: false },
      isConfigured: () => true,
      generateStructuredProposal: async (req) => ({
        modelVersion: 'llm-v1',
        promptVersion: req.promptVersion,
        tokenUsage: { promptTokens: 420, completionTokens: 110, totalTokens: 530 },
        latencyMs: 12,
        rawProposal: {
          problem: 'Steep PLA overhangs curling',
          possibleCauses: ['High overhang wall speed'],
          supportingEvidenceIds: ['ev_pla_1'],
          proposedInterventions: [
            {
              target: 'process',
              parameter: 'overhang_3_4_speed',
              operation: 'set',
              proposedValue: 25,
              rationale: 'Grounded in ev_pla_1',
            },
          ],
          expectedBenefits: { quality: 'Cleaner overhangs' },
          tradeOffs: ['Minor print time increase'],
          uncertainty: 'Requires physical confirmation',
          missingInformation: ['Nozzle calibration status'],
          suggestedExperiment: 'Run overhang test coupon',
        },
      }),
    };
    dual.registerProviders({ embedding: mockEmbed, llm: mockLlm });
    const both = await dual.runComparison({
      context: ctx,
      queryText: 'PLA overhang cooling',
      defectTags: ['overhang_sag'],
    });
    expect(both.comparisonSummary.bothModesExecuted).toBe(true);
    expect(both.hybridLlmMode.securityBoundaryPassed).toBe(true);
    expect(both.hybridLlmMode.proposalValidation?.valid).toBe(true);
    expect(both.hybridLlmMode.tokenUsage?.totalTokens).toBe(530);
  });
});
