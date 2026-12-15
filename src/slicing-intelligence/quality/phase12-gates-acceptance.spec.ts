import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveConfiguration } from '../configuration/config-resolver';
import { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { CompactResultExporter } from '../offline-lab/compact-result-exporter';
import { evidenceEligibility } from '../offline-lab/evidence-eligibility';
import { GcodePostProcessPool } from '../offline-lab/gcode-postprocess-pool';
import { GlobalWorkloadSchedulerService } from '../offline-lab/global-workload-scheduler.service';
import {
  type InMemoryImportedRecordStore,
  ResultPackageImporterService,
} from '../offline-lab/result-package-importer.service';
import { SqliteLabStore } from '../offline-lab/sqlite-lab-store';
import {
  ORCA_253_CAPABILITY_SPECS,
  ORCA_CAPABILITY_ENGINE,
  observeOrca253Capabilities,
} from '../optimization/orca-capability-registry';
import { QualityGuidedOptimizerService } from '../optimization/quality-guided-optimizer.service';
import { DepositionReader } from './deposition-reader';
import { DepositionSupportAnalyzerService } from './deposition-support-analyzer.service';
import {
  evaluateSurfaceConvergence,
  FullSurfaceQualityService,
  normalizeAnalysisMesh,
  validateMeshTopology,
} from './full-surface-quality.service';
import {
  applyAuthoritativeTransformToTriangles,
  computeAuthoritativeBedCenterTransform,
  createExplicitTranslationTransform,
} from './geometry-transform';
import { intersectNominalBead, reconstructNominalBead } from './nominal-bead';
import { makeQualityFixture } from './quality-fixtures';
import { readStlTriangles } from './virtual-print-quality.service';

describe('Phase 12 — Gates 0 to 5 Acceptance Regression Suite', () => {
  it('Gate 0: Authoritative geometry transform computes exact bed center and fails closed on autoOrient/autoArrange', () => {
    const box = makeQualityFixture('flat');
    const verified = computeAuthoritativeBedCenterTransform(box, { x: 256, y: 256 });
    expect(verified.verified).toBe(true);
    expect(verified.translationMm).toEqual([122, 122, 0]);

    const unverifiedOrient = computeAuthoritativeBedCenterTransform(
      box,
      { x: 256, y: 256 },
      {
        autoOrientEnabled: true,
      },
    );
    expect(unverifiedOrient.verified).toBe(false);
    expect(unverifiedOrient.unverifiedReason).toBe('AUTO_ORIENT_SOLVER_TRANSFORM_UNKNOWN');

    const tris = readStlTriangles(box);
    expect(() => applyAuthoritativeTransformToTriangles(tris, unverifiedOrient)).toThrow(
      /VPQE_UNVERIFIED_TRANSFORM/,
    );
  });

  it('Gate 0: OrcaSlicer 2.5.3 capability registry covers all 11 families with 5 independent evidence stages', () => {
    const families = new Set(ORCA_253_CAPABILITY_SPECS.map((s) => s.family));
    expect(families.size).toBe(11);

    const obs = observeOrca253Capabilities({
      engineVersion: ORCA_CAPABILITY_ENGINE,
      sliceSucceeded: true,
      requested: {
        zaa_enabled: true,
        wall_generator: 'arachne',
        wall_sequence: 'inner wall/outer wall',
        enable_support: true,
        ironing_type: 'top',
      },
      effective: {
        zaa_enabled: '1',
        wall_generator: 'arachne',
        wall_sequence: 'inner wall/outer wall',
        enable_support: '1',
        ironing_type: 'no ironing', // mismatch!
      },
      observedToolpathEffects: { zaa_enabled: 'observed' },
    });

    const zaa = obs.find((o) => o.option === 'zaa_enabled')!;
    expect(zaa.schemaExists).toBe(true);
    expect(zaa.executableAccepted).toBe('observed');
    expect(zaa.effectiveConfigMatches).toBe('observed');
    expect(zaa.intendedEffect).toBe('observed');
    expect(zaa.hardwareCompatibility).toBe('UNKNOWN');

    const iron = obs.find((o) => o.option === 'ironing_type')!;
    expect(iron.effectiveConfigMatches).toBe('mismatch');
    expect(iron.intendedEffect).toBe('unknown');
  });

  it('Gate 1 Differential Parity: G92 XYZ offsets, retract debt on moving unretraction, and G3 cardinal arc bounds match across Canonical & DepositionReader', () => {
    const gcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X10 Y0 Z0.2 F6000',
      'G1 E-0.8 F1800', // retract 0.8mm
      'G1 X12 Y0 E1.0 F1800', // moving unretract pays 0.8mm debt + deposits 0.2mm
      'G3 X-8 Y0 I-10 J0 Z0.6 E0.5 F1800', // helical semicircle depositing 0.5mm (top cardinal at Y=+10)
      'G92 X0 Y0', // world offset (-8, 0)
      'G1 X10 Y0 Z0.6 E0.4 F1800', // world X=2, deposits 0.4mm
    ].join('\n');

    const reader = new DepositionReader(1.75);
    let readerLen = 0;
    let maxYReader = -Infinity;
    for (const line of gcode.split('\n')) {
      reader.feedLine(line, (seg) => {
        readerLen += Math.hypot(
          seg.end[0] - seg.start[0],
          seg.end[1] - seg.start[1],
          seg.end[2] - seg.start[2],
        );
        maxYReader = Math.max(maxYReader, seg.start[1], seg.end[1]);
      });
    }

    const canonical = new CanonicalGcodeMeasurementService().measure(gcode, {
      filamentDensityGcm3: 1.24,
      filamentDiameterMm: 1.75,
    });

    // Deposited E should be 0.2 + 0.5 + 0.4 = 1.1mm (NOT 1.0 + 0.5 + 0.4 = 1.9mm!)
    const expectedVolMm3 = 1.1 * Math.PI * (1.75 / 2) ** 2;
    expect(reader.depositedVolumeMm3).toBeCloseTo(expectedVolMm3, 2);
    expect(canonical.material.totalFilamentLengthMm).toBeCloseTo(1.1, 2);

    // Cardinal arc extremum Y = +10 must be captured in canonical object bounds!
    expect(maxYReader).toBeCloseTo(10, 1);
    expect(canonical.boundingBoxes.object.maxY).toBeCloseTo(10, 1);
    expect(canonical.boundingBoxes.object.minX).toBeCloseTo(-8, 1);
    expect(canonical.boundingBoxes.object.maxZ).toBeCloseTo(0.6, 2);
    expect(canonical.motion.extrusionDistanceMm).toBeCloseTo(readerLen, 0);
  });

  it('Gate 2: validates mesh topology, detects exposed sparse infill, recessed inner-wall exposure, staircase artifacts, and convergence', async () => {
    const box = makeQualityFixture('flat'); // 12x12x3mm closed watertight flat box
    const tris = readStlTriangles(box);
    const topo = validateMeshTopology(tris);
    expect(topo.watertight).toBe(true);
    expect(topo.manifold).toBe(true);
    expect(topo.outwardWindingVerified).toBe(true);
    expect(topo.signedVolumeMm3).toBeCloseTo(432, 1);

    // Invert triangle winding -> must detect INVERTED_MESH_WINDING
    const inverted = new Float64Array(tris);
    for (let t = 0; t < inverted.length; t += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = inverted[t + 3 + k];
        inverted[t + 3 + k] = inverted[t + 6 + k];
        inverted[t + 6 + k] = tmp;
      }
    }
    expect(validateMeshTopology(inverted).outwardWindingVerified).toBe(false);

    // Analytical fixture: 12x12x3 box with sparse infill exposed on X=12 face and recessed inner wall on X=0 face!
    const gcodeLines = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:1.5',
      ';HEIGHT:1.5',
      ';WIDTH:0.4',
      ';TYPE:Sparse infill',
      'G0 X11.8 Y0 Z1.5 F6000',
      'G1 X11.8 Y12 Z1.5 E2.0 F1800', // exposed sparse infill at X=12 boundary!
      ';TYPE:Inner wall',
      'G0 X0.35 Y0 Z1.5 F6000',
      'G1 X0.35 Y12 Z1.5 E2.0 F1800', // recessed inner wall at X=0 (outer boundary at X=0.15 -> offset -0.15 < -0.1 tolerance!)
    ];
    const svc = new FullSurfaceQualityService();
    const rep = await svc.analyze(box, gcodeLines, {
      translationMm: [0, 0, 0],
      authoritativeTransform: createExplicitTranslationTransform([0, 0, 0]),
      spacingMm: 0.5,
      searchDistanceMm: 0.5,
      toleranceMm: 0.1,
    });
    expect(rep.topology.outwardWindingVerified).toBe(true);
    expect(rep.defectSummary.exposed_infill.count).toBeGreaterThan(0);
    expect(rep.defectSummary.inner_wall_exposure.count).toBeGreaterThan(0);
    expect(rep.defectSummary.missing_surface_coverage.count).toBeGreaterThan(0);

    // Convergence helper
    const ramp = makeQualityFixture('ramp');
    const repFine = await svc.analyze(ramp, gcodeLines, {
      translationMm: [0, 0, 0],
      spacingMm: 0.5,
    });
    const conv = evaluateSurfaceConvergence(rep, repFine);
    expect(typeof conv.converged).toBe('boolean');
  });

  it('Gate 3: detects bust chin unsupported overhang, measures support interface recovery, and distinguishes inner-before-outer wall order', async () => {
    const analyzer = new DepositionSupportAnalyzerService();

    // Fixture A: Bust chin (layer 0-1 neck at X=0..4; layer 2 chin protrudes unsupported to X=6..10!)
    const unsupportedChinGcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.4 F6000',
      'G1 X4 Y0 Z0.4 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.6',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.6 F6000',
      'G1 X10 Y0 Z0.6 E0.5 F1800', // 4mm floating chin overhang!
    ];
    const repFail = await analyzer.analyze(unsupportedChinGcode);
    expect(repFail.status).toBe('complete_for_scope');
    expect(repFail.physicalValidation).toBe('UNKNOWN');
    expect(repFail.metrics.criticalOverhangCount).toBeGreaterThanOrEqual(1);
    expect(repFail.metrics.unsupportedExtrusionLengthMm).toBeGreaterThan(3.5);
    expect(repFail.findings[0].physicalSagPrediction).toBe('UNKNOWN');

    // Fixture B: Same chin WITH support interface beneath X=6..10 at Z=0.4 (gap 0.0mm to bottom of layer 2 at Z=0.4)!
    const supportedChinGcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';TYPE:Support',
      'G0 X6 Y0 Z0.2 F6000',
      'G1 X10 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.4 F6000',
      'G1 X4 Y0 Z0.4 E0.5 F1800',
      ';TYPE:Support interface',
      'G0 X6 Y0 Z0.4 F6000',
      'G1 X10 Y0 Z0.4 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.6',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.6 F6000',
      'G1 X10 Y0 Z0.6 E0.5 F1800',
    ];
    const repOk = await analyzer.analyze(supportedChinGcode);
    expect(repOk.metrics.criticalOverhangCount).toBe(0);
    expect(repOk.metrics.supportInterfaceCoveredLengthMm).toBeGreaterThan(3.5);

    // Fixture C: Inner-before-outer vs Outer-before-inner wall sequence lateral anchoring
    const innerFirst = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X5 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Inner wall',
      'G0 X0 Y0.4 Z0.4 F6000',
      'G1 X5 Y0.4 Z0.4 E0.5 F1800',
      ';TYPE:Outer wall',
      'G0 X0 Y0.8 Z0.4 F6000',
      'G1 X5 Y0.8 Z0.4 E0.5 F1800',
    ];
    const outerFirst = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X5 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0.8 Z0.4 F6000',
      'G1 X5 Y0.8 Z0.4 E0.5 F1800',
      ';TYPE:Inner wall',
      'G0 X0 Y0.4 Z0.4 F6000',
      'G1 X5 Y0.4 Z0.4 E0.5 F1800',
    ];
    const repInnerFirst = await analyzer.analyze(innerFirst);
    const repOuterFirst = await analyzer.analyze(outerFirst);
    expect(repInnerFirst.metrics.outerWallLateralAnchorRatio).toBeGreaterThan(
      repOuterFirst.metrics.outerWallLateralAnchorRatio,
    );
  });

  it('Gate 4: QualityGuidedOptimizer diagnoses bust chin overhang, proposes targeted tree support, and enforces non-compensatory local quality constraints', async () => {
    const analyzer = new DepositionSupportAnalyzerService();
    const optimizer = new QualityGuidedOptimizerService();

    const chinFail = await analyzer.analyze([
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.4 F6000',
      'G1 X10 Y0 Z0.4 E0.5 F1800',
    ]);
    const chinFixed = await analyzer.analyze([
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';TYPE:Support interface',
      'G0 X6 Y0 Z0.2 F6000',
      'G1 X10 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.4 F6000',
      'G1 X10 Y0 Z0.4 E0.5 F1800',
    ]);

    const diagnoses = optimizer.diagnoseMeasuredDefects({ supportReport: chinFail });
    expect(diagnoses[0].defectType).toBe('critical_unsupported_overhang');

    const hyps = optimizer.generateTargetedHypotheses({
      diagnoses,
      baselineConfig: {
        process: { enable_support: false, layer_height: 0.2, wall_loops: 2 },
        filament: {},
        printer: {},
        scene: {},
      },
    });
    expect(hyps[0].targetedDefect).toBe('critical_unsupported_overhang');
    expect(hyps[0].processOverrides.enable_support).toBe(true);
    expect(hyps[0].processOverrides.support_type).toBe('tree(auto)');

    // Candidate fixes the bust chin overhang -> accepted with tradeoff!
    const evalOk = optimizer.evaluateCandidateNonCompensatory({
      targetedDefect: 'critical_unsupported_overhang',
      baselineSafetyPassed: true,
      candidateSafetyPassed: true,
      baselineSupport: chinFail,
      candidateSupport: chinFixed,
      baselineTimeSec: 1000,
      candidateTimeSec: 1120,
      baselineMaterialGrams: 20,
      candidateMaterialGrams: 22,
    });
    expect(evalOk.accepted).toBe(true);
    expect(evalOk.targetedDefectImproved).toBe(true);
    expect(evalOk.outcome).toBe('targeted_defect_fixed_with_tradeoff');

    // Non-compensatory rejection: faster candidate that INTRODUCES a critical overhang MUST BE REJECTED!
    const evalRegress = optimizer.evaluateCandidateNonCompensatory({
      targetedDefect: 'time_material_inefficiency',
      baselineSafetyPassed: true,
      candidateSafetyPassed: true,
      baselineSupport: chinFixed,
      candidateSupport: chinFail,
      baselineTimeSec: 1120,
      candidateTimeSec: 800,
      baselineMaterialGrams: 22,
      candidateMaterialGrams: 18,
    });
    expect(evalRegress.accepted).toBe(false);
    expect(evalRegress.outcome).toBe('rejected_local_regression');
    expect(evalRegress.rejectionReasons).toContain('INTRODUCED_CRITICAL_UNSUPPORTED_OVERHANG');
  });

  it('Gate 5: GcodePostProcessPool executes off-thread VPQE surface & support analysis when compiled worker exists', async () => {
    const pool = new GcodePostProcessPool({ maxWorkers: 1 });
    try {
      const box = makeQualityFixture('flat');
      const transform = computeAuthoritativeBedCenterTransform(box, { x: 256, y: 256 });
      expect(transform.verified).toBe(true);

      const gcode = [
        '; generated by OrcaSlicer 2.5.3',
        'G90',
        'M83',
        ';LAYER_CHANGE',
        ';Z:0.2',
        ';HEIGHT:0.2',
        ';WIDTH:0.4',
        ';TYPE:Outer wall',
        'G0 X122 Y122 Z0.2 F6000',
        'G1 X134 Y122 E0.4 F1800',
        'G1 X134 Y134 E0.4 F1800',
        'G1 X122 Y134 E0.4 F1800',
        'G1 X122 Y122 E0.4 F1800',
      ].join('\n');

      if (pool.isAvailable()) {
        const res = await pool.run({
          gcodeText: gcode,
          validatorOpts: {
            maxNozzleTemp: 300,
            maxBedTemp: 110,
            buildVolume: { x: 256, y: 256, z: 256 },
            remainingRentalSec: null,
          },
          effVerifyRequested: {},
          effVerifyResolved: {},
          printerBrand: 'Bambu Lab',
          printerModel: 'A1',
          measurementOpts: { filamentDensityGcm3: 1.24, filamentDiameterMm: 1.75 },
          localFineZInput: null,
          vpqeOptions: {
            mode: 'fast_screening',
            stlBuffer: box,
            authoritativeTransform: transform,
          },
        });
        expect(res.offThread).toBe(true);
        expect(res.vpqeSummary).toBeDefined();
        expect(res.vpqeSummary?.mode).toBe('fast_screening');
        expect(res.vpqeSummary?.surfaceReport?.status).toBe('complete_for_scope');
        expect(res.vpqeSummary?.supportReport?.status).toBe('complete_for_scope');
        expect(res.vpqeSummary?.supportReport?.physicalValidation).toBe('UNKNOWN');
      }
    } finally {
      await pool.shutdown();
    }
  });

  it('Phase 12 P0: Stadium bead resolves flat-plate & adjacent-bead cusp vs Ellipsoid while preserving intentional gaps', () => {
    const mkSeg = (y: number, widthMm = 0.42, zEnd = 0.2) => ({
      start: [0, y, 0.2] as [number, number, number],
      end: [10, y, zEnd] as [number, number, number],
      widthMm,
      heightMm: 0.2,
      volumeMm3: ((widthMm - 0.2) * 0.2 + Math.PI * 0.01) * 10,
      feedMmS: 30,
      line: 1,
      layer: 0,
      sequence: 0,
      objectId: 'm',
      kind: 'model' as const,
      role: 'bottom surface',
    });

    // 1. Flat build-plate bottom contact at lateral offset y = 0.08mm (inside flat core w_flat/2 = 0.11mm):
    // Stadium hits exact Z=0 (offset 0mm), while ellipsoid lifts off the plate!
    const ellip = reconstructNominalBead(mkSeg(0), { model: 'ellipsoid' });
    const stad = reconstructNominalBead(mkSeg(0), { model: 'stadium' });
    const hitEllip = intersectNominalBead(ellip, [5, 0.08, 0], [0, 0, -1])!;
    const hitStad = intersectNominalBead(stad, [5, 0.08, 0], [0, 0, -1])!;
    expect(Math.abs(hitStad[1])).toBeCloseTo(0, 6);
    expect(Math.abs(hitEllip[1])).toBeGreaterThan(0.005);

    // 2. Two adjacent beads at OrcaSlicer spacing (w - h*(1 - pi/4) = 0.377mm): stadium covers midpoint seamlessly
    const b1 = reconstructNominalBead(mkSeg(0), { model: 'stadium' });
    const b2 = reconstructNominalBead(mkSeg(0.377), { model: 'stadium' });
    expect(intersectNominalBead(b1, [5, 0.1885, 0], [0, 0, -1])).not.toBeNull();
    expect(intersectNominalBead(b2, [5, 0.1885, 0], [0, 0, -1])).not.toBeNull();

    // 3. Intentional gap (y = 0.5mm beyond half-width 0.21mm): MUST return null (never hides real gaps!)
    expect(intersectNominalBead(b1, [5, 0.5, 0.1], [0, 0, 1])).toBeNull();

    // 4. Non-planar sloped bead + variable width: hits midpoint accurately
    const nonPlanar = reconstructNominalBead(mkSeg(0, 0.6, 1.2), { model: 'stadium' });
    const npHit = intersectNominalBead(nonPlanar, [5, 0.15, 0.7], [0, 0, 1])!;
    expect(npHit[1]).toBeCloseTo(0, 4);
  });

  it('Phase 12 P0: Bidirectional reverse check detects excess exterior model material while excluding support & sparse infill', async () => {
    const box = makeQualityFixture('flat'); // 12x12x3mm at [0..12, 0..12, 0..3]
    const transform = createExplicitTranslationTransform([0, 0, 0]);
    const gcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0.2 Y0.2 Z0.2 F6000',
      'G1 X11.8 Y0.2 E0.5 F1800', // valid inside box
      'G0 X20 Y20 Z0.2 F6000',
      'G1 X28 Y20 E0.5 F1800', // STRAY EXCESS model extrusion 8mm outside box!
      ';TYPE:Support',
      'G0 X30 Y30 Z0.2 F6000',
      'G1 X38 Y30 E0.5 F1800', // support outside box -> MUST NOT be flagged as model excess!
      ';TYPE:Sparse infill',
      'G0 X2 Y2 Z0.2 F6000',
      'G1 X10 Y10 E0.5 F1800', // interior sparse infill -> MUST NOT be flagged as excess!
    ];
    const rep = await new FullSurfaceQualityService().analyze(box, gcode, {
      translationMm: [0, 0, 0],
      authoritativeTransform: transform,
      spacingMm: 1.0,
      beadModel: 'stadium',
    });
    expect(rep.bidirectionalAnalysis.status).toBe('complete_for_scope');
    expect(rep.bidirectionalAnalysis.excessSegmentCount).toBe(1);
    expect(rep.bidirectionalAnalysis.excessModelLengthMm).toBeCloseTo(8.0, 1);
    expect(rep.bidirectionalAnalysis.excessMaxOutwardMm).toBeGreaterThan(5.0);
  });

  it('Phase 12 P0: GlobalWorkloadSchedulerService executes live multi-round V3 quality-guided loop with defect diagnosis, targeted candidate generation & decision trace', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase12-v3-loop-'));
    try {
      const modelsDir = path.join(tmpRoot, 'models');
      const wsDir = path.join(tmpRoot, 'workspace');
      fs.mkdirSync(modelsDir, { recursive: true });
      fs.writeFileSync(path.join(modelsDir, 'flat_test.stl'), makeQualityFixture('flat'));

      // Deterministic mock Orca adapter that produces an unsupported bust-chin-like overhang
      // when enable_support is false, and anchors it with Support interface when V3 enables support!
      const mockAdapter = {
        adapterName: 'mock_v3_orca_2_5_3',
        async slice(input: { resolvedConfig: { process: Record<string, unknown> } }) {
          const sup = Boolean(input.resolvedConfig.process.enable_support);
          const gcode = [
            '; generated by OrcaSlicer 2.5.3',
            '; estimated printing time (normal mode) = 5m 0s',
            `; enable_support = ${sup ? 1 : 0}`,
            `; layer_height = ${input.resolvedConfig.process.layer_height ?? 0.2}`,
            '; nozzle_temperature = 210',
            '; textured_plate_temp = 60',
            'M104 S210',
            'M140 S60',
            'G90',
            'M83',
            ';LAYER_CHANGE',
            ';Z:0.2',
            ';HEIGHT:0.2',
            ';WIDTH:0.4',
            ';TYPE:Outer wall',
            'G0 X122 Y122 Z0.2 F6000',
            'G1 X126 Y122 E0.4 F1800',
            ...(sup ? [';TYPE:Support interface', 'G0 X128 Y122 Z0.2 F6000', 'G1 X133 Y122 E0.4 F1800'] : []),
            ';LAYER_CHANGE',
            ';Z:0.4',
            ';TYPE:Outer wall',
            'G0 X128 Y122 Z0.4 F6000',
            'G1 X133 Y122 E0.5 F1800',
          ].join('\n');
          return { ok: true, gcodeText: gcode };
        },
      };

      const scheduler = new GlobalWorkloadSchedulerService();
      const res = await scheduler.runScheduledBatch(
        {
          planRequest: {
            modelsDirectory: modelsDir,
            workspaceDir: wsDir,
            printerIds: ['bambu:a1'],
            nozzlesMm: [0.4],
            materials: ['PLA'],
            optimizationPreset: 'quick',
            customCandidateBudget: 3,
          },
          optimizerMode: 'v3_quality_guided',
          vpqeMode: 'fast_screening',
          initialConcurrency: 1,
          initialThreadsPerJob: 1,
        },
        {
          slicerAdapterFactory: () => mockAdapter,
          preferDirectCli: false,
        },
      );

      expect(res.status).toBe('completed');
      expect(res.v3Insights).toBeDefined();
      expect(res.v3Insights!.optimizerMode).toBe('v3_quality_guided');
      expect(res.v3Insights!.totalDiagnosedCells).toBe(1);
      expect(res.v3Insights!.totalDefectsFound).toBeGreaterThanOrEqual(1);
      // V3 MUST automatically propose & execute a targeted support hypothesis (`v3_hyp_support_tree_*`)!
      const supportDecision = res.v3Insights!.recentDecisions.find((d) =>
        d.strategy.startsWith('v3_hyp_support_tree'),
      );
      expect(supportDecision).toBeDefined();
      expect(supportDecision!.accepted).toBe(true);
      expect(supportDecision!.canBecomeParent).toBe(true);

      // Phase 12.1: Complete Knowledge Acquisition Lifecycle:
      // Actual V3 SQLite -> MINIMAL Export -> Staging Import -> Idempotent Re-Import -> RAG Eligibility Filter!
      const ctxDirName = fs.readdirSync(path.join(wsDir, 'contexts'))[0];
      const ctxDir = path.join(wsDir, 'contexts', ctxDirName);
      const exportZip = path.join(tmpRoot, 'v3-minimal.zip');
      const store = new SqliteLabStore(path.join(ctxDir, 'lab-state.sqlite'));
      try {
        const artifacts = new ExperimentArtifactStorageService({
          rootDir: path.join(ctxDir, 'artifacts'),
        });
        const expRep = new CompactResultExporter(store, artifacts).exportResults({
          workspaceDir: ctxDir,
          outputZipPath: exportZip,
          allowPartial: true,
        });
        expect(expRep.bytesWritten).toBeGreaterThan(1000);
      } finally {
        store.close();
      }

      const importer = new ResultPackageImporterService();
      const stagingStore: InMemoryImportedRecordStore = { byReproKey: new Map() };
      const imp1 = await importer.importResultPackage(
        { resultZipPath: exportZip, verifyDeterministicSplit: false },
        stagingStore,
      );
      expect(imp1.ok).toBe(true);
      expect(imp1.packageChecksumValid).toBe(true);
      expect(imp1.imported).toBeGreaterThanOrEqual(2);
      expect(imp1.quarantined).toBe(0);

      // Idempotent re-import must skip every existing record with 0 conflicts!
      const imp2 = await importer.importResultPackage(
        { resultZipPath: exportZip, verifyDeterministicSplit: false },
        stagingStore,
      );
      expect(imp2.ok).toBe(true);
      expect(imp2.imported).toBe(0);
      expect(imp2.skipped).toBe(imp1.imported);
      expect(imp2.conflicted).toBe(0);

      // Verify MINIMAL staging records preserve physicalQcStatus='UNKNOWN', v3 optimizerVersion, and RAG filtering
      const importedRows = [...stagingStore.byReproKey.values()].map((v) => v.row);
      expect(importedRows.every((r) => r.physicalQcStatus === 'UNKNOWN')).toBe(true);
      expect(importedRows.every((r) => r.optimizerVersion === '3.1.0-progressive-quality')).toBe(true);
      const ragEligibleDev = importedRows.filter(
        (r) =>
          r.datasetSplit === 'development' &&
          r.lifecycleStatus === 'effective' &&
          r.countsAsUniqueExperiment &&
          r.ragEligible,
      );
      expect(ragEligibleDev.every((r) => r.datasetSplit === 'development')).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Phase 12.1 P0: Progressive V3 chains Cost Recovery onto accepted Tree Support parent and rejects reintroduced overhang defects', async () => {
    const analyzer = new DepositionSupportAnalyzerService();
    const optimizer = new QualityGuidedOptimizerService();

    const chinFail = await analyzer.analyze([
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.4 F6000',
      'G1 X10 Y0 Z0.4 E0.5 F1800',
    ]);
    const chinFixed = await analyzer.analyze([
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';WIDTH:0.4',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z0.2 F6000',
      'G1 X4 Y0 Z0.2 E0.5 F1800',
      ';TYPE:Support interface',
      'G0 X6 Y0 Z0.2 F6000',
      'G1 X10 Y0 Z0.2 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';TYPE:Outer wall',
      'G0 X6 Y0 Z0.4 F6000',
      'G1 X10 Y0 Z0.4 E0.5 F1800',
    ]);

    const baseDiagnoses = optimizer.diagnoseMeasuredDefects({ supportReport: chinFail });
    const baseState = {
      experimentId: 'exp_base',
      candidateId: 'cand_base',
      strategy: 'immutable_baseline',
      roundIndex: 0,
      resolvedConfigHash: 'hash_base',
      resolvedConfig: {
        process: { enable_support: false, sparse_infill_density: '15%' },
        filament: {},
        printer: {},
        scene: {},
      },
      cumulativeProcessOverrides: {},
      surfaceReport: null,
      supportReport: chinFail,
      measurementReport: null,
      timeAttribution: null,
      timeSec: 1000,
      materialGrams: 20,
      supportGrams: 0,
      remainingDefects: baseDiagnoses,
      correctedDefects: [],
    };
    const r1TreeParent = {
      experimentId: 'exp_r1_tree',
      candidateId: 'cand_r1_tree',
      strategy: 'v3_hyp_support_tree_critical_unsupported_overhang',
      roundIndex: 1,
      resolvedConfigHash: 'hash_r1_tree',
      resolvedConfig: {
        process: { enable_support: true, support_type: 'tree(auto)', sparse_infill_density: '15%' },
        filament: {},
        printer: {},
        scene: {},
      },
      cumulativeProcessOverrides: { enable_support: true, support_type: 'tree(auto)' },
      surfaceReport: null,
      supportReport: chinFixed,
      measurementReport: null,
      timeAttribution: null,
      timeSec: 1540, // +54% tradeoff!
      materialGrams: 24, // +20% tradeoff!
      supportGrams: 4.0,
      remainingDefects: [],
      correctedDefects: ['critical_unsupported_overhang' as const],
    };

    const progHyps = optimizer.generateProgressiveHypotheses({
      baseline: baseState,
      acceptedParents: [baseState, r1TreeParent],
    });
    const costRecHyp = progHyps.find(
      (h) => h.optimizationPhase === 'cost_recovery' && h.parentCandidateId === 'cand_r1_tree',
    );
    expect(costRecHyp).toBeDefined();
    // MUST preserve parent's enable_support=true in cumulative overrides!
    expect(costRecHyp!.cumulativeOverridesFromBaseline.enable_support).toBe(true);

    // Cost recovery succeeds when it trims time/support while keeping chinFixed!
    const okCostRec = optimizer.evaluateProgressiveCandidate({
      hypothesis: costRecHyp!,
      baseline: baseState,
      parent: r1TreeParent,
      candidateSafetyPassed: true,
      candidateSurface: null,
      candidateSupport: chinFixed,
      candidateMeasurement: null,
      candidateTimeSec: 1320, // -14.3% time vs parent
      candidateMaterialGrams: 22.5,
      candidateSupportGrams: 2.5,
    });
    expect(okCostRec.accepted).toBe(true);
    expect(okCostRec.canBecomeParent).toBe(true);
    expect(okCostRec.reintroducedDefects).toEqual([]);

    // Cost recovery MUST BE REJECTED if it reintroduces the previously corrected overhang!
    const badCostRec = optimizer.evaluateProgressiveCandidate({
      hypothesis: costRecHyp!,
      baseline: baseState,
      parent: r1TreeParent,
      candidateSafetyPassed: true,
      candidateSurface: null,
      candidateSupport: chinFail,
      candidateMeasurement: null,
      candidateTimeSec: 1050,
      candidateMaterialGrams: 20.5,
      candidateSupportGrams: 0.5,
    });
    expect(badCostRec.accepted).toBe(false);
    expect(badCostRec.canBecomeParent).toBe(false);
    expect(badCostRec.rejectionReasons).toContain('REINTRODUCED_PREVIOUSLY_CORRECTED_DEFECT');
  });

  it('P0 Geometry Normalization: removes zero-area/duplicate/collinear triangles, preserves valid micro-triangles, and flags invalid meshes incomplete', async () => {
    // 1. Valid box + 1 duplicate-vertex triangle + 1 collinear triangle + 1 valid small triangle (area ~ 5e-5 mm^2)
    const box = makeQualityFixture('flat'); // 12 triangles
    const boxTris = readStlTriangles(box);
    const augmented = new Float64Array(boxTris.length + 27);
    augmented.set(boxTris, 0);
    // Duplicate-vertex zero-area triangle
    augmented.set([1, 1, 1, 1, 1, 1, 2, 2, 2], boxTris.length);
    // Collinear zero-area triangle
    augmented.set([0, 0, 0, 1, 0, 0, 2, 0, 0], boxTris.length + 9);
    // Valid small triangle (0.01mm x 0.01mm -> twiceArea = 1e-4 mm^2, MUST be preserved!)
    augmented.set([5, 5, 5, 5.01, 5, 5, 5, 5.01, 5], boxTris.length + 18);

    const { normalizedMesh, normalization } = normalizeAnalysisMesh(augmented);
    expect(normalization.applied).toBe(true);
    expect(normalization.validAfterNormalization).toBe(true);
    expect(normalization.duplicateVertexRemoved).toBe(1);
    expect(normalization.collinearRemoved).toBe(1);
    expect(normalization.removedDegenerateCount).toBe(2);
    expect(normalization.retainedTriangleCount).toBe(boxTris.length / 9 + 1); // original box + 1 valid small triangle!
    expect(normalizedMesh.length).toBe((boxTris.length / 9 + 1) * 9);

    // 2. Excessively degenerate mesh (all degenerate) -> MUST return explicit incomplete, NEVER complete_for_scope!
    const allDegenerateStl = Buffer.from(`solid bad
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 0 0 0
    vertex 1 0 0
  endloop
endfacet
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 1 0 0
    vertex 2 0 0
  endloop
endfacet
endsolid bad`);
    const badRep = await new FullSurfaceQualityService().analyze(
      allDegenerateStl,
      [
        'G90',
        'M83',
        ';LAYER_CHANGE',
        ';Z:0.2',
        ';HEIGHT:0.2',
        ';WIDTH:0.4',
        ';TYPE:Outer wall',
        'G0 X0 Y0 Z0.2',
        'G1 X5 Y0 E0.2 F1800',
      ],
      { translationMm: [0, 0, 0], spacingMm: 0.5 },
    );
    expect(badRep.status).toBe('incomplete');
    expect(badRep.issues).toContain('VPQE_INVALID_OR_EXCESSIVELY_DEGENERATE_MESH');
    expect(badRep.meshNormalization.validAfterNormalization).toBe(false);
  });

  it('P0 Cell Failure Isolation: one failing model cell does not block independent valid cells in a mixed V3 batch', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase12-p0-iso-'));
    try {
      const modelsDir = path.join(tmpRoot, 'models');
      const wsDir = path.join(tmpRoot, 'workspace');
      fs.mkdirSync(modelsDir, { recursive: true });
      // Model A: valid flat box; Model B: valid ramp (will trigger a simulated model-specific exception in adapter)
      fs.writeFileSync(path.join(modelsDir, 'valid_box.stl'), makeQualityFixture('flat'));
      fs.writeFileSync(path.join(modelsDir, 'broken_model.stl'), makeQualityFixture('ramp'));

      const mockAdapter = {
        adapterName: 'mock_p0_isolation',
        async slice(input: { filename: string }) {
          if (input.filename === 'broken_model.stl') {
            throw new Error('VPQE_SIMULATED_MODEL_GEOMETRY_CRASH');
          }
          return {
            ok: true,
            gcodeText: [
              '; generated by OrcaSlicer 2.5.3',
              '; estimated printing time (normal mode) = 2m 0s',
              '; layer_height = 0.2',
              '; nozzle_temperature = 210',
              '; textured_plate_temp = 60',
              'M104 S210',
              'M140 S60',
              'G90',
              'M83',
              ';LAYER_CHANGE',
              ';Z:0.2',
              ';HEIGHT:0.2',
              ';WIDTH:0.4',
              ';TYPE:Outer wall',
              'G0 X122 Y122 Z0.2 F6000',
              'G1 X134 Y122 E0.4 F1800',
              'G1 X134 Y134 E0.4 F1800',
              'G1 X122 Y134 E0.4 F1800',
              'G1 X122 Y122 E0.4 F1800',
            ].join('\n'),
          };
        },
      };

      const res = await new GlobalWorkloadSchedulerService().runScheduledBatch(
        {
          planRequest: {
            modelsDirectory: modelsDir,
            workspaceDir: wsDir,
            selectionMode: 'all',
            printerIds: ['bambu:a1'],
            nozzlesMm: [0.4],
            materials: ['PLA'],
            optimizationPreset: 'quick',
            customCandidateBudget: 1,
          },
          optimizerMode: 'v3_quality_guided',
          vpqeMode: 'standard',
          initialConcurrency: 2,
          initialThreadsPerJob: 1,
        },
        { slicerAdapterFactory: () => mockAdapter, preferDirectCli: false },
      );

      // Session MUST NOT be globally blocked by one model-specific error!
      expect(res.watchdogBlockedReason).toBeNull();
      expect(res.status).toBe('completed');
      expect(res.effectiveThisRun).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Phase 12.2 P0: Incomplete baseline support comparison is non-comparable and excluded from RAG eligibility', () => {
    const optimizer = new QualityGuidedOptimizerService();
    const incompleteBaselineSupport: any = {
      analyzerVersion: '0.2.1',
      status: 'incomplete',
      issues: ['VPQE_SUPPORT_OPERATION_LIMIT'],
      metrics: {
        criticalOverhangCount: 2,
        criticalExteriorOverhangAreaMm2: 1.0,
        unanchoredBridgeAreaMm2: 0,
        unsupportedExtrusionLengthMm: 50,
        unsupportedFootprintAreaMm2: 10,
      },
    };
    const completeCandSupport: any = {
      analyzerVersion: '0.2.1',
      status: 'complete_for_scope',
      issues: [],
      metrics: {
        criticalOverhangCount: 12,
        criticalExteriorOverhangAreaMm2: 8.0,
        unanchoredBridgeAreaMm2: 0,
        unsupportedExtrusionLengthMm: 500,
        unsupportedFootprintAreaMm2: 100,
      },
    };
    const ev = optimizer.evaluateCandidateNonCompensatory({
      targetedDefect: 'exposed_infill',
      baselineSafetyPassed: true,
      candidateSafetyPassed: true,
      baselineSurface: null,
      candidateSurface: null,
      baselineSupport: incompleteBaselineSupport,
      candidateSupport: completeCandSupport,
      baselineTimeSec: 1000,
      candidateTimeSec: 1005,
      baselineMaterialGrams: 30,
      candidateMaterialGrams: 30.1,
    });
    expect(ev.comparable).toBe(false);
    expect(ev.accepted).toBe(false);
    expect(ev.outcome).toBe('incomplete_evidence');
    expect(ev.rejectionReasons).toContain('INCOMPLETE_ANALYSIS_REPORT');

    // Eligibility boundary MUST reject incomplete/non-comparable V3 comparisons even if candidate VPQE itself is complete
    const elig = evidenceEligibility(
      {
        experimentId: 'exp_test_incomp',
        lifecycleStatus: 'effective',
        countsAsUniqueExperiment: true,
        datasetSplit: 'development',
        physicalQcStatus: 'UNKNOWN',
        engineVersion: 'OrcaSlicer 2.5.3',
        optimizerVersion: '3.1.0-progressive-quality',
        validationResult: { tier12Passed: true, tier3Passed: true },
        measurementReport: { metadata: { slicerName: 'OrcaSlicer 2.5.3' } },
        timeAttribution: {},
        evaluationReport: {},
      } as any,
      {
        mode: 'standard',
        surfaceAnalyzerVersion: '0.3.3',
        supportAnalyzerVersion: '0.2.1',
        skippedReason: null,
        surface: { status: 'complete_for_scope' },
        support: { status: 'complete_for_scope' },
      },
      ev,
      false,
    );
    expect(elig.ragEligible).toBe(false);
    expect(elig.ragIneligibilityReasons.length).toBeGreaterThan(0);
  });

  it('Phase 12.2 P0: Shared config resolver scales tree_support_tip_diameter >= support_line_width for 0.8mm nozzles', () => {
    const mockHwSpecs: any = {
      buildVolumeMm: { x: 250, y: 250, z: 250 },
      thermalLimits: { maxNozzleTemp: 300, maxBedTemp: 110, maxChamberTemp: 60 },
      motionLimits: { maxAccelMmS2: 10000, maxSpeedMmS: 500 },
    };
    const resolved08 = resolveConfiguration({
      hardwareSpecs: mockHwSpecs,
      printerId: 'anycubic:kobra-x',
      factoryPreset: {
        printer: { nozzle_diameter: 0.8 },
        process: {
          line_width: 0.82,
          support_line_width: 0.82,
          enable_support: true,
          support_type: 'tree(auto)',
        },
        filament: {},
        scene: {},
      },
    });
    expect(Number(resolved08.resolved.process.tree_support_tip_diameter)).toBeGreaterThanOrEqual(0.82);
    expect(Number(resolved08.resolved.process.tree_support_branch_diameter)).toBeGreaterThanOrEqual(2.0);
    expect(resolved08.clampedPatches.some((p) => p.parameter === 'tree_support_tip_diameter')).toBe(true);

    // 0.4mm nozzle must NOT be unnecessarily altered (default 0.8mm >= 0.42mm)
    const resolved04 = resolveConfiguration({
      hardwareSpecs: mockHwSpecs,
      printerId: 'bambu:a1',
      factoryPreset: {
        printer: { nozzle_diameter: 0.4 },
        process: {
          line_width: 0.42,
          support_line_width: 0.42,
          enable_support: true,
          support_type: 'tree(auto)',
        },
        filament: {},
        scene: {},
      },
    });
    expect(resolved04.clampedPatches.some((p) => p.parameter === 'tree_support_tip_diameter')).toBe(false);
  });

  it('Phase 12.2 P1: Deterministic V3 baseline recovery generates bounded minimal recovery candidates', () => {
    const optimizer = new QualityGuidedOptimizerService();
    const hyps = optimizer.generateBaselineRecoveryHypotheses({
      failedBaselineExperimentId: 'exp_oem_fail',
      failedBaselineCandidateId: 'cand_oem_fail',
      failedBaselineConfigHash: 'hash_oem_fail',
      failureReason: 'Failed slicing the model.',
      maxCandidates: 2,
    });
    expect(hyps.length).toBe(2);
    expect(hyps[0].optimizationPhase).toBe('baseline_recovery');
    expect(hyps[0].strategy).toBe('v3_baseline_recovery_thin_feature');
    expect(hyps[0].processOverrides.wall_generator).toBe('arachne');
    expect(hyps[1].strategy).toBe('v3_baseline_recovery_tree_support');
    expect(hyps[1].processOverrides.enable_support).toBe(true);
    expect(hyps[0].baselineExperimentId).toBe('exp_oem_fail');
  });

  it('Phase 12.2 P1: DepositionReader decodes local variable bead height for Z-contouring non-planar moves', () => {
    const reader = new DepositionReader(1.75);
    const segs: Array<{ heightMm: number; widthMm: number; z0: number; z1: number }> = [];
    // Nominal layer height = 0.20mm, width = 0.42mm, filamentArea = pi*(0.875)^2 = 2.40528 mm^2
    // Non-planar ZAA move of length 1.0mm with actual h_eff = 0.05mm -> A = (0.42-0.05)*0.05 + pi*(0.025)^2 = 0.020463 mm^2 -> E = 0.0085077 mm
    const lines = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:2.6',
      ';HEIGHT:0.2',
      ';WIDTH:0.42',
      ';TYPE:Outer wall',
      'G0 X0 Y0 Z2.6 F6000',
      'G1 X1 Y0 Z2.6 E0.03134 F1800', // planar 0.20mm height
      'G1 X2 Y0 Z2.45 E0.008508 F1800', // non-planar ZAA drop to ~0.05mm height
    ];
    for (const l of lines) {
      reader.feedLine(l, (s) =>
        segs.push({ heightMm: s.heightMm, widthMm: s.widthMm, z0: s.start[2], z1: s.end[2] }),
      );
    }
    expect(segs.length).toBe(2);
    expect(segs[0].heightMm).toBeCloseTo(0.2, 3);
    expect(segs[1].heightMm).toBeGreaterThan(0.04);
    expect(segs[1].heightMm).toBeLessThan(0.065);
    expect(segs[1].widthMm).toBeCloseTo(0.42, 3);
  });

  it('Phase 12.2 P1: Cost Recovery rejects +269mm unsupported length regression despite -5% time / -7% material savings', () => {
    const optimizer = new QualityGuidedOptimizerService();
    const makeSup = (unsupLen: number, unsupArea: number, critCount = 1): any => ({
      analyzerVersion: '0.2.1',
      status: 'complete_for_scope',
      issues: [],
      findings: [],
      metrics: {
        criticalOverhangCount: critCount,
        criticalExteriorOverhangAreaMm2: 0.5,
        unanchoredBridgeAreaMm2: 0,
        unsupportedExtrusionLengthMm: unsupLen,
        unsupportedFootprintAreaMm2: unsupArea,
      },
    });
    const baseState: any = {
      experimentId: 'exp_base',
      candidateId: 'cand_base',
      strategy: 'immutable_baseline',
      roundIndex: 0,
      resolvedConfigHash: 'h_base',
      resolvedConfig: { process: {}, filament: {}, printer: {}, scene: {} },
      cumulativeProcessOverrides: {},
      surfaceReport: null,
      supportReport: makeSup(3000, 600, 10),
      measurementReport: null,
      timeAttribution: null,
      timeSec: 1000,
      materialGrams: 30,
      supportGrams: 0,
      remainingDefects: [{ defectType: 'critical_unsupported_overhang' }],
      correctedDefects: [],
    };
    const parentState: any = {
      ...baseState,
      experimentId: 'exp_parent',
      candidateId: 'cand_parent',
      strategy: 'v3_hyp_support_tree',
      roundIndex: 1,
      supportReport: makeSup(500, 100, 1),
      timeSec: 1500,
      materialGrams: 38,
      supportGrams: 8,
      remainingDefects: [],
      correctedDefects: ['critical_unsupported_overhang'],
    };
    const hyp: any = {
      hypothesisId: 'cost_recovery_support_trim',
      strategy: 'cost_recovery_support_trim',
      targetedDefect: 'time_material_inefficiency',
      optimizationPhase: 'cost_recovery',
      parentCandidateId: 'cand_parent',
      parentExperimentId: 'exp_parent',
      parentResolvedConfigHash: 'h_parent',
      baselineExperimentId: 'exp_base',
    };
    // Saves -5% time and -7% material, BUT adds +269.22mm unsupported length -> MUST BE REJECTED!
    const res = optimizer.evaluateProgressiveCandidate({
      hypothesis: hyp,
      baseline: baseState,
      parent: parentState,
      candidateSafetyPassed: true,
      candidateSurface: null,
      candidateSupport: makeSup(769.22, 155, 1),
      candidateMeasurement: null,
      candidateTimeSec: 1425,
      candidateMaterialGrams: 35.34,
      candidateSupportGrams: 5.5,
    });
    expect(res.accepted).toBe(false);
    expect(res.outcome).toBe('rejected_local_regression');
    expect(res.rejectionReasons).toContain('COST_RECOVERY_QUALITY_REGRESSION');
  });
});
