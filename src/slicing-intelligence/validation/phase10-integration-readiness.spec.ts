import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { gunzipSync } from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { parseGcodeForAnalysis } from '../../print-config/gcode-analyzer.util';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { type ResolveConfigurationInput, resolveConfiguration } from '../configuration/config-resolver';
import { resolveParameterConflict } from '../configuration/conflict-resolver';
import { createOptimizationPatch } from '../configuration/patch-provenance';
import { checkReportFreshness, invalidatePatchesOnTransition } from '../configuration/state-isolation';
import { GeometryAnalysisService } from '../context/geometry-analysis.service';
import { buildPrintContext, parseMaterialClassification } from '../context/print-context';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import {
  type VirtualExperimentRecordV2,
  verifyNoDatasetSplitLeakage,
} from '../experiments/experiment-contracts';
import { HeadlessSlicingService, type SlicerExecutionAdapter } from '../experiments/headless-slicing.service';
import type { EvidenceRecordV2, KnowledgeEntryV2 } from '../knowledge/knowledge-contracts';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { CandidateProposalService } from '../optimization/candidate-proposal.service';
import { FunctionalAdvisorsService } from '../optimization/functional-advisors.service';
import { RefinementStrategiesService } from '../optimization/refinement-strategies.service';
import { AdvancedRagService } from '../retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from '../retrieval/knowledge-relationship-graph.service';
import { auditGcodeFirmwareCompatibility } from '../safety/firmware-capability-registry';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';

const BACKEND_ROOT = path.resolve(__dirname, '../../..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');

function loadGcodeFixture(relFromBackend: string): string {
  const full = path.join(BACKEND_ROOT, relFromBackend);
  const raw = fs.readFileSync(full);
  return full.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
}

function buildBoxTris(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): Array<[[number, number, number], [number, number, number], [number, number, number]]> {
  return [
    [
      [x0, y0, z0],
      [x1, y1, z0],
      [x1, y0, z0],
    ],
    [
      [x0, y0, z0],
      [x0, y1, z0],
      [x1, y1, z0],
    ],
    [
      [x0, y0, z1],
      [x1, y0, z1],
      [x1, y1, z1],
    ],
    [
      [x0, y0, z1],
      [x1, y1, z1],
      [x0, y1, z1],
    ],
    [
      [x0, y0, z0],
      [x1, y0, z0],
      [x1, y0, z1],
    ],
    [
      [x0, y0, z0],
      [x1, y0, z1],
      [x0, y0, z1],
    ],
    [
      [x0, y1, z0],
      [x1, y1, z1],
      [x1, y1, z0],
    ],
    [
      [x0, y1, z0],
      [x0, y1, z1],
      [x1, y1, z1],
    ],
    [
      [x0, y0, z0],
      [x0, y0, z1],
      [x0, y1, z1],
    ],
    [
      [x0, y0, z0],
      [x0, y1, z1],
      [x0, y1, z0],
    ],
    [
      [x1, y0, z0],
      [x1, y1, z0],
      [x1, y1, z1],
    ],
    [
      [x1, y0, z0],
      [x1, y1, z1],
      [x1, y0, z1],
    ],
  ];
}

function trisToBinaryStl(
  tris: Array<[[number, number, number], [number, number, number], [number, number, number]]>,
  label: string,
): Buffer {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write(label.slice(0, 79), 0, 'ascii');
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const [v1, v2, v3] of tris) {
    buf.writeFloatLE(0, off);
    buf.writeFloatLE(0, off + 4);
    buf.writeFloatLE(0, off + 8);
    buf.writeFloatLE(v1[0], off + 12);
    buf.writeFloatLE(v1[1], off + 16);
    buf.writeFloatLE(v1[2], off + 20);
    buf.writeFloatLE(v2[0], off + 24);
    buf.writeFloatLE(v2[1], off + 28);
    buf.writeFloatLE(v2[2], off + 32);
    buf.writeFloatLE(v3[0], off + 36);
    buf.writeFloatLE(v3[1], off + 40);
    buf.writeFloatLE(v3[2], off + 44);
    buf.writeUInt16LE(0, off + 48);
    off += 50;
  }
  return buf;
}

/** Builds a minimal valid uncompressed ZIP (STORED) `.3mf` containing an embedded plate G-code file. */
function buildMinimalStoredZip(entryName: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  // CRC-32 IEEE 802.3
  let crc = 0xffffffff;
  for (let i = 0; i < content.length; i++) {
    crc ^= content[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8); // STORED
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(content.length, 18);
  localHeader.writeUInt32LE(content.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(content.length, 20);
  centralHeader.writeUInt32LE(content.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const cdOffset = localHeader.length + content.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, content, centralHeader, eocd]);
}

describe('Phase 10 — Integration Tests, Golden Benchmark Validation, 20 Regressions & Small Pilot', () => {
  const geoService = new GeometryAnalysisService();
  const measService = new CanonicalGcodeMeasurementService();
  const evalService = new IndependentEvaluationService();
  const gcodeValidator = new GcodeValidatorService();
  const safetyGate = new HardwareSafetyGateService(gcodeValidator);
  const govService = new KnowledgeGovernanceService();
  const graphService = new KnowledgeRelationshipGraphService();
  const advisorsService = new FunctionalAdvisorsService();
  const refinementService = new RefinementStrategiesService(safetyGate);
  const candidateService = new CandidateProposalService(advisorsService, refinementService, safetyGate);
  const headlessService = new HeadlessSlicingService(
    geoService,
    safetyGate,
    gcodeValidator,
    measService,
    evalService,
  );

  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  // =========================================================================
  // 10.1 GOLDEN BENCHMARK VALIDATION (Before vs After Phase 0 Baseline)
  // =========================================================================
  it('10.1 Golden Benchmark Validation verifies Jesus STL, Bishop OEM, Jesus System & GPT-OPT-V1 against Phase 0 baseline', async () => {
    const baselinePath = path.join(BACKEND_ROOT, 'docs/baselines/phase0-golden-baseline.json');
    const phase0 = JSON.parse(fs.readFileSync(baselinePath, 'utf8').replace(/^\uFEFF/, ''));

    // 1. Jesus STL pre-slicing geometry matches independent dimensions/volume/area cleanly
    const jesusStlPath = path.join(BACKEND_ROOT, 'gpt-opt-v1/jesus-in-prayer_1778879932_generate.stl');
    const jesusBuf = fs.readFileSync(jesusStlPath);
    const jesusGeo = geoService.analyzeStl('jesus-in-prayer_1778879932_generate.stl', jesusBuf);
    expect(jesusGeo.fundamentals.triangleCount).toBe(367246);
    expect(jesusGeo.fundamentals.boundingBoxMm.x).toBeCloseTo(70.5, 0);
    expect(jesusGeo.fundamentals.boundingBoxMm.y).toBeCloseTo(66.8, 0);
    expect(jesusGeo.fundamentals.boundingBoxMm.z).toBeCloseTo(200, 0);
    expect(jesusGeo.fundamentals.volumeCm3).toBeCloseTo(315.69, 0);

    // 2. Worker parseGcodeStats no longer double-counts layerCount (was 990/2000/2864 in Phase 0!)
    const gcodeTemplatesUrl = pathToFileURL(
      path.join(BACKEND_ROOT, 'slicer-worker/gcode-templates.mjs'),
    ).href;
    const { parseGcodeStats } = (await import(gcodeTemplatesUrl)) as {
      parseGcodeStats: (text: string) => { layerCount: number; filamentGrams: number; estimatedSec: number };
    };

    const bishopOemText = loadGcodeFixture(
      'tai-lieu-check/1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
    );
    const bishopStats = parseGcodeStats(bishopOemText);
    expect(bishopStats.layerCount).toBe(495); // Phase 0 was 990!

    const bishopMeas = measService.measure(bishopOemText);
    expect(bishopMeas.layers.objectLayerCount).toBe(495);
    expect(bishopMeas.layers.supportOnlyLayerCount).toBe(0);
    expect(bishopMeas.material.totalMaterialGrams).toBeCloseTo(23.9, 0);
    // Firmware compatibility audit on OEM Kobra X confirms Kobra X hybrid dialect
    const bishopFw = auditGcodeFirmwareCompatibility(bishopOemText, 'anycubic', 'kobra-x');
    expect(bishopFw.profileId).toBe('anycubic_kobra_x_hybrid');
    expect(bishopFw.unsupportedCommands).toHaveLength(0);

    // 3. Jesus System Baseline: G9111 temperatures now validated (Phase 0 validator reported 0C!)
    const jesusSysBase = loadGcodeFixture('uploads/slice-history/sl_1796847071655_a262f5b3.gcode.gz');
    const jesusSysVal = gcodeValidator.validate(jesusSysBase, {
      maxNozzleTemp: 300,
      maxBedTemp: 110,
      buildVolume: { x: 260, y: 260, z: 260 },
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      remainingRentalSec: null,
    });
    expect(jesusSysVal.stats.maxNozzleTemp).toBe(220); // Phase 0 was 0!
    expect(jesusSysVal.stats.maxBedTemp).toBe(60); // Phase 0 was 0!

    // 4. GPT-OPT-V1 (83.78MB): separate object/support layers, uncontaminated object bounds, mass support ratio, invariant shortLayerStreak!
    const gptText = loadGcodeFixture('gpt-opt-v1/GPT-OPT-V1_KOBRA-X_jesus-in-prayer_PLA_0.2mm.gcode');
    const gptStats = parseGcodeStats(gptText);
    expect(gptStats.layerCount).toBe(1432); // Phase 0 was 2864!

    const gptMeas = measService.measure(gptText);
    expect(gptMeas.layers.objectLayerCount).toBe(1000);
    expect(gptMeas.layers.supportOnlyLayerCount).toBeGreaterThanOrEqual(400);
    // True object bounds (~65.8 x 70 x 200mm), NOT brim/support-contaminated 82.4 x 79mm!
    expect(gptMeas.boundingBoxes.object.sizeMm.x).toBeLessThan(72);
    expect(gptMeas.boundingBoxes.object.sizeMm.z).toBeCloseTo(200, 0);
    // Mass-based support ratio ~0.279 (NOT segment-inflated 0.5527!)
    expect(gptMeas.support.supportMassRatio).toBeCloseTo(0.279, 2);
    // Full-resolution shortLayerStreak is real (~3, NOT decimation-inflated 850 / 1341!)
    expect(gptMeas.layers.shortLayerStreakUnder6Sec).toBeLessThan(15);

    // Independent evaluation preserves UNKNOWN physical QC
    const gptCtx = buildPrintContext({
      geometry: jesusGeo,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
      purpose: 'decorative',
    });
    const gptEval = evalService.evaluate({
      measurement: gptMeas,
      context: gptCtx,
      firmwareAudit: auditGcodeFirmwareCompatibility(gptText, 'anycubic', 'kobra-x'),
    });
    expect(gptEval.physicalQc.status).toBe('UNKNOWN');
    expect(phase0.gcodeBaselines.length).toBe(7);
  }, 45_000);

  // =========================================================================
  // 10.2 ALL 20 MANDATORY REGRESSION CASES
  // =========================================================================
  it('10.2 Mandatory Regression Cases 1–10 (state isolation, conflicts, concurrency, 3MF, VLH)', () => {
    const calPatch = createOptimizationPatch({
      parameter: 'filament_flow_ratio',
      target: 'filament',
      operation: 'set',
      previousValue: 0.98,
      proposedValue: 0.945,
      source: 'calibration',
      scope: 'printer_material',
      evidenceIds: ['cal:kx:flow'],
      reason: 'Verified Kobra X flow calibration',
      confidence: 0.96,
    });
    const modelPatch = createOptimizationPatch({
      parameter: 'outer_wall_speed',
      target: 'process',
      operation: 'set',
      previousValue: 200,
      proposedValue: 60,
      source: 'physics',
      scope: 'model',
      evidenceIds: ['geo:bishop'],
      reason: 'Bishop surface tuning',
      confidence: 0.8,
      modelHash: 'bishop_hash',
    });
    const userPrefPatch = createOptimizationPatch({
      parameter: 'seam_position',
      target: 'process',
      operation: 'set',
      previousValue: 'aligned',
      proposedValue: 'back',
      source: 'user',
      scope: 'user_preference',
      evidenceIds: [],
      reason: 'User prefers rear seam',
      confidence: 1.0,
    });

    // Case 1: Model switch after optimization -> drops Bishop model patch, PRESERVES calibration & user preference
    const c1 = invalidatePatchesOnTransition(
      [calPatch, modelPatch, userPrefPatch],
      { modelHash: 'bishop_hash', printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { modelHash: 'jesus_hash', printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
    );
    expect(c1.invalidatedPatches.map((x) => x.patch.parameter)).toContain('outer_wall_speed');
    expect(c1.retainedPatches.map((x) => x.parameter)).toContain('filament_flow_ratio');

    // Case 2: Printer switch -> invalidates printer_material calibration & model patches
    const c2 = invalidatePatchesOnTransition(
      [calPatch, modelPatch, userPrefPatch],
      { printerId: 'kobra-x-1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { printerId: 'cc1-2', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
    );
    expect(c2.invalidatedPatches.map((x) => x.patch.parameter)).toContain('filament_flow_ratio');
    expect(c2.retainedPatches.map((x) => x.parameter)).toContain('seam_position');

    // Case 3: Nozzle switch (0.4mm -> 0.6mm) -> invalidates printer_material & model patches
    const c3 = invalidatePatchesOnTransition(
      [calPatch, modelPatch],
      { printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { printerId: 'p1', nozzleDiameterMm: 0.6, materialCode: 'PLA' },
    );
    expect(c3.invalidatedPatches).toHaveLength(2);

    // Case 4: Material switch PLA -> PETG / TPU / ABS
    const c4 = invalidatePatchesOnTransition(
      [calPatch, modelPatch],
      { printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'TPU 95A' },
    );
    expect(c4.invalidatedPatches).toHaveLength(2);
    const tpuCtx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'TPU 95A',
    });
    const absCtx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'ABS',
    });
    expect(tpuCtx.filament.isFlexible).toBe(true);
    expect(absCtx.filament.requiresEnclosure).toBe(true);
    expect(absCtx.printer.enclosure).toBe('open_frame');

    // Case 5: Calibration vs community knowledge conflict -> calibration wins deterministically!
    const commPatch = createOptimizationPatch({
      parameter: 'filament_flow_ratio',
      target: 'filament',
      operation: 'set',
      previousValue: 0.945,
      proposedValue: 1.0,
      source: 'community_knowledge',
      scope: 'model',
      evidenceIds: ['ev_creator_flow'],
      reason: 'Creator recommends 1.0 flow',
      confidence: 0.5,
    });
    const c5 = resolveParameterConflict([commPatch], {
      hasVerifiedCalibrationForParam: (t, p) => t === 'filament' && p === 'filament_flow_ratio',
    });
    expect(c5.status).toBe('rejected');

    // Case 6: Knowledge vs Physics Advisor conflict -> explicit conflict resolution (no silent overwrite)
    const empKnowPatch = createOptimizationPatch({
      parameter: 'outer_wall_speed',
      target: 'process',
      operation: 'set',
      previousValue: 150,
      proposedValue: 55,
      source: 'empirical_knowledge',
      scope: 'model',
      evidenceIds: ['ev_emp_1'],
      reason: 'Controlled silk test',
      confidence: 0.85,
    });
    const physPatch = createOptimizationPatch({
      parameter: 'outer_wall_speed',
      target: 'process',
      operation: 'set',
      previousValue: 150,
      proposedValue: 90,
      source: 'physics',
      scope: 'model',
      evidenceIds: ['phys:bed_slinger'],
      reason: 'Bed-slinger ringing limit',
      confidence: 0.82,
    });
    const c6 = resolveParameterConflict([empKnowPatch, physPatch], {});
    expect(['accepted', 'deferred_multi_option']).toContain(c6.status);
    expect(c6.decisionReason.length).toBeGreaterThan(10);

    // Case 7: Stale analysis rejection
    const c7 = checkReportFreshness(
      { modelHash: 'm1', configHash: 'cfg1', sliceJobId: 'job_old' },
      { modelHash: 'm1', configHash: 'cfg2', sliceJobId: 'job_new' },
    );
    expect(c7.fresh).toBe(false);
    expect(c7.reasons.length).toBeGreaterThanOrEqual(2);

    // Case 8: Concurrent slicing isolation (independent snapshots produce distinct hashes without shared mutation)
    const specs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x');
    const snapA = resolveConfiguration({
      hardwareSpecs: specs,
      factoryPreset: { process: { layer_height: 0.16 }, filament: { nozzle_temperature: 210 } },
    });
    const snapB = resolveConfiguration({
      hardwareSpecs: specs,
      factoryPreset: { process: { layer_height: 0.24 }, filament: { nozzle_temperature: 220 } },
    });
    expect(snapA.configHash).not.toBe(snapB.configHash);
    expect(snapA.resolved.process.layer_height).toBe(0.16);
    expect(snapB.resolved.process.layer_height).toBe(0.24);

    // Case 9: Rich-scene 3MF embedded G-code safety validation catches unsafe thermal command inside ZIP!
    const bad3mfGcode = Buffer.from('M109 S360\nG1 X10 Y10 E1 F1200\n', 'utf8');
    const bad3mfZip = buildMinimalStoredZip('Metadata/plate_1.gcode', bad3mfGcode);
    const c9 = gcodeValidator.validateArtifact('unsafe-scene.3mf', bad3mfZip, {
      maxNozzleTemp: 300,
      maxBedTemp: 110,
      buildVolume: { x: 260, y: 260, z: 260 },
      remainingRentalSec: null,
    });
    expect(c9.safe).toBe(false);
    expect(c9.violations.some((v) => v.includes('360'))).toBe(true);

    // Case 10: Variable layer height detection
    const vlhGcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';TYPE:Outer wall',
      'G1 X0 Y0 Z0.2 F3000',
      'G1 X20 Y0 E1 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';HEIGHT:0.2',
      ';TYPE:Outer wall',
      'G1 X20 Y20 Z0.4 E1 F1800',
      ';LAYER_CHANGE',
      ';Z:0.5',
      ';HEIGHT:0.1',
      ';TYPE:Outer wall',
      'G1 X0 Y20 Z0.5 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.6',
      ';HEIGHT:0.1',
      ';TYPE:Outer wall',
      'G1 X0 Y0 Z0.6 E0.5 F1800',
    ].join('\n');
    const c10 = measService.measure(vlhGcode);
    expect(c10.layers.actualLayerHeightsMm.uniqueRoundedHeights).toEqual([0.1, 0.2]);
    expect(c10.layers.variableLayerRanges.length).toBeGreaterThanOrEqual(2);
  });

  it('10.2 Mandatory Regression Cases 11–20 (support-only, G2/G3 arcs, 84MB, unknown mat/geo, offline RAG, bad AI, candidate isolation, held-out block)', async () => {
    // Case 11: Tree support with support-only layers & separate bounds
    const supOnlyGcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';TYPE:Outer wall',
      'G1 X10 Y10 Z0.2 F3000',
      'G1 X20 Y10 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.4',
      ';HEIGHT:0.2',
      ';TYPE:Support',
      'G1 X40 Y40 Z0.4 F3000',
      'G1 X50 Y40 E0.5 F1800',
      ';LAYER_CHANGE',
      ';Z:0.6',
      ';HEIGHT:0.2',
      ';TYPE:Outer wall',
      'G1 X10 Y10 Z0.6 F3000',
      'G1 X20 Y20 E0.5 F1800',
    ].join('\n');
    const c11 = measService.measure(supOnlyGcode);
    expect(c11.layers.objectLayerCount).toBe(2);
    expect(c11.layers.supportOnlyLayerCount).toBe(1);
    expect(c11.boundingBoxes.object.maxX).toBe(20);
    expect(c11.boundingBoxes.support.maxX).toBe(50);

    // Case 12: Arc fitting (G2/G3) exact arc length + out-of-bounds arc detection
    const arcGcode = [
      'G90',
      'M83',
      ';LAYER_CHANGE',
      ';Z:0.2',
      ';HEIGHT:0.2',
      ';TYPE:Outer wall',
      'G1 X20 Y10 Z0.2 F3000',
      'G3 X10 Y20 I-10 J0 E1.0 F1800', // Quarter circle R=10 -> arc length = 5*pi ≈ 15.708mm
    ].join('\n');
    const c12 = measService.measure(arcGcode);
    expect(c12.motion.arcMoveCount).toBe(1);
    expect(c12.motion.extrusionDistanceMm).toBeCloseTo((Math.PI * 10) / 2, 1);

    const oobArc = gcodeValidator.validate('G90\nG1 X250 Y100 Z0.2\nG2 X250 Y100 I15 J0 E1 F1200\n', {
      maxNozzleTemp: 300,
      maxBedTemp: 110,
      buildVolume: { x: 256, y: 256, z: 256 },
      remainingRentalSec: null,
    });
    expect(oobArc.safe).toBe(false);

    // Case 13: Large 84MB G-code streaming performance & preview-decimation invariance
    const gptText = loadGcodeFixture('gpt-opt-v1/GPT-OPT-V1_KOBRA-X_jesus-in-prayer_PLA_0.2mm.gcode');
    const t0 = Date.now();
    const bigMeas = measService.measure(gptText, { skipCache: true });
    const parseMs = Date.now() - t0;
    expect(parseMs).toBeLessThan(12_000);
    expect(bigMeas.layers.objectLayerCount).toBe(1000);
    // Legacy analyzer also invariant across 200k vs 800k preview limits
    const prev200k = parseGcodeForAnalysis(gptText, 200_000);
    const prev800k = parseGcodeForAnalysis(gptText, 800_000);
    expect(prev200k.layerTimesSec?.length).toBe(prev800k.layerTimesSec?.length);
    const total200k = prev200k.filamentUsage.reduce((a, b) => a + b.filamentGrams, 0);
    const total800k = prev800k.filamentUsage.reduce((a, b) => a + b.filamentGrams, 0);
    expect(total200k).toBeCloseTo(total800k, 0);

    // Case 14: Unknown material variant handling
    const unkMat = parseMaterialClassification('');
    expect(unkMat.family).toBe('UNKNOWN');
    expect(unkMat.variant).toBe('unknown');
    const customMat = parseMaterialClassification('BIO-POLYMER-Z9');
    expect(customMat.variant).toBe('BIO-POLYMER-Z9');

    // Case 15: Missing geometry features fallback (on toolpath with active support -> unknown_no_geometry!)
    const noGeoCtx = buildPrintContext({
      geometry: null,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      materialCode: 'PLA',
    });
    const noGeoEval = evalService.evaluate({ measurement: bigMeas, context: noGeoCtx });
    expect(noGeoEval.cost.supportNecessityAssessment).toBe('unknown_no_geometry');
    expect(noGeoEval.confidence.unknownFactors.some((u) => u.includes('GeometryFeatureVector'))).toBe(true);

    // Case 16: No matching knowledge found -> clean empty response (zero hallucination!)
    const emptyRag = new AdvancedRagService(govService, graphService);
    const emptyRes = await emptyRag.retrieveTechnicalKnowledge(noGeoCtx, { defectTags: ['layer_shift'] });
    expect(emptyRes.hits).toHaveLength(0);
    expect(emptyRag.retrieveSimilarVirtualExperiments(noGeoCtx).status).toBe('empty_no_virtual_experiments');

    // Case 17: LLM / Embedding service offline fallback -> seamless lexical + structured retrieval
    const sampleEv: EvidenceRecordV2 = {
      id: 'ev_p10_1',
      evidenceType: 'controlled_experiment',
      sourceUrl: 'https://example.org/p10',
      authorCreator: 'Lab',
      publicationDate: '2026-10-01',
      timestampOrLocation: 'p1',
      extractedClaim: 'Reduce overhang curling with higher fan',
      originalReportedConfig: { overhang_fan_speed: 100 },
      observedOutcome: 'Clean overhangs',
      missingInformation: [],
      extractionVersion: '2.0.0',
      relatedKnowledgeIds: ['kn_p10_1'],
      isIndependentReplication: false,
    };
    const sampleKn: KnowledgeEntryV2 = {
      id: 'kn_p10_1',
      type: 'configuration_strategy',
      title: 'PLA Overhang Fan Boost',
      description: 'Boost overhang_fan_speed to 100% for PLA overhangs',
      defectTags: ['overhang_sag'],
      geometryTags: ['overhang'],
      applicability: { materials: ['PLA'], extruderTypes: ['direct_drive'] },
      exclusions: [],
      interventions: [{ target: 'filament', parameter: 'overhang_fan_speed', operation: 'set', value: 100 }],
      expectedEffects: { quality: 'Less overhang curling' },
      sourceIds: ['src_p10'],
      evidenceIds: ['ev_p10_1'],
      evidenceType: 'controlled_experiment',
      verificationStatus: 'evidence_backed',
      confidence: 0.85,
      version: 1,
    };
    emptyRag.registerKnowledge([sampleKn], [sampleEv]);
    const offlineEmbedRes = await emptyRag.retrieveTechnicalKnowledge(noGeoCtx, {
      defectTags: ['overhang_sag'],
      embedder: async () => {
        throw new Error('ECONNREFUSED: embedding service offline');
      },
    });
    expect(offlineEmbedRes.semanticFallbackUsed).toBe(true);
    expect(offlineEmbedRes.hits.length).toBe(1);
    expect(offlineEmbedRes.hits[0].entry.id).toBe('kn_p10_1');

    // Case 18: Invalid AI-generated patch rejection (unregistered / protected key + hallucinated citation)
    const baseCfgIn: ResolveConfigurationInput = {
      hardwareSpecs: resolvePrinterHardwareSpecs('anycubic', 'kobra-x'),
      factoryPreset: { process: { layer_height: 0.2 }, filament: { nozzle_temperature: 210 } },
    };
    const badAi = candidateService.createCandidateFromAiProposal({
      rawAiProposal: {
        problem: 'Overheat',
        possibleCauses: ['Limit too low'],
        supportingEvidenceIds: ['fake_id_123'],
        proposedInterventions: [
          {
            parameter: 'maxNozzleTemp',
            target: 'printer',
            operation: 'set',
            proposedValue: 450,
            rationale: 'Bypass limit',
          },
        ],
        expectedBenefits: {},
        tradeOffs: ['Fire hazard'],
        uncertainty: 'High',
        missingInformation: [],
        suggestedExperiment: null,
      },
      allowedEvidenceIds: new Set(['ev_p10_1']),
      context: noGeoCtx,
      baselineConfigInput: baseCfgIn,
      modelHash: 'mh_18',
      sceneHash: 'sh_18',
    });
    expect(badAi.proposal).toBeNull();
    expect(badAi.violations.length).toBeGreaterThanOrEqual(2);

    // Case 19: Candidate configuration isolation (baseline config input completely untouched)
    const snapBefore = JSON.stringify(baseCfgIn);
    const candidates = candidateService.generateCandidateProposals({
      context: noGeoCtx,
      baselineConfigInput: baseCfgIn,
      modelHash: 'mh_19',
      sceneHash: 'sh_19',
    });
    expect(candidates.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(baseCfgIn)).toBe(snapBefore);

    // Case 20: Held-out dataset split non-leakage in RAG
    emptyRag.registerVirtualExperiments([
      {
        ragEligible: true, measurementComplete: true, lifecycleStatus: 'effective', provenanceVerified: true,
        id: 've_dev_1',
        modelHash: 'm_dev',
        modelFamily: 'fam_dev',
        datasetSplit: 'development',
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        materialFamily: 'PLA',
        materialVariant: 'PLA',
        nozzleMm: 0.4,
        configSummary: {},
        evaluationSummary: {},
      },
      {
        ragEligible: true, measurementComplete: true, lifecycleStatus: 'effective', provenanceVerified: true,
        id: 've_held_1',
        modelHash: 'm_held',
        modelFamily: 'fam_held',
        datasetSplit: 'held_out',
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        materialFamily: 'PLA',
        materialVariant: 'PLA',
        nozzleMm: 0.4,
        configSummary: {},
        evaluationSummary: {},
      },
    ]);
    const virtRes = emptyRag.retrieveSimilarVirtualExperiments(noGeoCtx);
    expect(virtRes.heldOutExcludedCount).toBe(1);
    expect(virtRes.items.map((x) => x.id)).toEqual(['ve_dev_1']);
  }, 30_000);

  // =========================================================================
  // 10.3 SMALL INTEGRATION PILOT (3 Models × 2 Candidates = 6 Headless Runs — NOT 2,000!)
  // =========================================================================
  it('10.3 Small Integration Pilot executes end-to-end headless pipeline across 3 diverse STLs with deduplication & zero split leakage', async () => {
    const pilotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-p10-'));
    tmpDirs.push(pilotDir);
    const artifactStore = new ExperimentArtifactStorageService({
      rootDir: pilotDir,
      maxTotalBytes: 256 * 1024 * 1024,
    });
    const specs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x');

    // 3 diverse STL models:
    //  1) Real workspace Jesus statue STL (367k tris, tall organic with overhangs)
    //  2) Synthetic Mechanical L-Bracket with 45mm horizontal overhang shelf
    //  3) Synthetic Slender Bridge Arch Tower (tall thin pillars + horizontal bridge span)
    const jesusStl = fs.readFileSync(
      path.join(BACKEND_ROOT, 'gpt-opt-v1/jesus-in-prayer_1778879932_generate.stl'),
    );
    const mechOverhangStl = trisToBinaryStl(
      [...buildBoxTris(0, 0, 0, 20, 40, 60), ...buildBoxTris(20, 0, 45, 65, 40, 60)],
      'pilot_mechanical_overhang_bracket',
    );
    const slenderBridgeStl = trisToBinaryStl(
      [
        ...buildBoxTris(0, 0, 0, 12, 12, 95),
        ...buildBoxTris(42, 0, 0, 54, 12, 95),
        ...buildBoxTris(0, 0, 95, 54, 12, 105),
      ],
      'pilot_slender_bridge_tower',
    );

    const pilotModels = [
      {
        filename: 'jesus-in-prayer_1778879932_generate.stl',
        modelFamily: 'statue_jesus_organic',
        purpose: 'decorative' as const,
        stlBuffer: jesusStl,
      },
      {
        filename: 'pilot_mechanical_overhang.stl',
        modelFamily: 'mech_bracket_overhang',
        purpose: 'functional' as const,
        stlBuffer: mechOverhangStl,
      },
      {
        filename: 'pilot_slender_bridge.stl',
        modelFamily: 'arch_slender_bridge',
        purpose: 'prototype' as const,
        stlBuffer: slenderBridgeStl,
      },
    ];

    // Deterministic offline headless replay adapter (emits standards-compliant Kobra X G-code reflecting requested config!)
    const pilotAdapter: SlicerExecutionAdapter = {
      adapterName: 'pilot_deterministic_kobrax_adapter',
      async slice(input) {
        const lh = Number(input.resolvedConfig.process.layer_height ?? 0.2);
        const walls = Number(input.resolvedConfig.process.wall_loops ?? 2);
        const outerSpd = Number(input.resolvedConfig.process.outer_wall_speed ?? 120);
        const noz = Number(input.resolvedConfig.filament.nozzle_temperature ?? 215);
        const bed = Number(input.resolvedConfig.filament.textured_plate_temp ?? 60);
        const flow = Number(input.resolvedConfig.filament.filament_flow_ratio ?? 0.96);
        const sup = Boolean(input.resolvedConfig.process.enable_support);
        const fOuter = Math.round(outerSpd * 60);
        const lines = [
          `; generated by ${input.engineVersion}`,
          '; estimated printing time (normal mode) = 42m 15s',
          'G90',
          'M83',
          `G9111 bedTemp=${bed} extruderTemp=${noz}`,
          `M104 S${noz}`,
          `M140 S${bed}`,
          'M204 S4000',
          'M900 K0.04',
        ];
        for (let i = 1; i <= 10; i++) {
          const z = (i * lh).toFixed(2);
          lines.push(';LAYER_CHANGE', `;Z:${z}`, `;HEIGHT:${lh}`);
          lines.push(
            ';TYPE:Outer wall',
            `G1 X10 Y10 Z${z} F6000`,
            `G1 X40 Y10 E${(1.2 * flow).toFixed(3)} F${fOuter}`,
          );
          lines.push(`G1 X40 Y40 E${(1.2 * flow).toFixed(3)} F${fOuter}`);
          if (sup) {
            lines.push(';TYPE:Support', `G1 X45 Y10 Z${z} F6000`, `G1 X55 Y10 E0.4 F3600`);
          }
        }
        lines.push(
          '; CONFIG_BLOCK_START',
          `; layer_height = ${lh}`,
          `; wall_loops = ${walls}`,
          `; outer_wall_speed = ${outerSpd}`,
          `; nozzle_temperature = ${noz}`,
          `; nozzle_temperature_initial_layer = ${noz}`,
          `; textured_plate_temp = ${bed}`,
          `; filament_flow_ratio = ${flow}`,
          '; filament_density = 1.24',
          '; filament_diameter = 1.75',
          '; CONFIG_BLOCK_END',
        );
        return { ok: true, gcodeText: lines.join('\n') };
      },
    };

    const records: VirtualExperimentRecordV2[] = [];
    headlessService.clearCache();

    for (const m of pilotModels) {
      const geo = geoService.analyzeStl(m.filename, m.stlBuffer, { buildVolumeMm: specs.buildVolumeMm });
      const ctx = buildPrintContext({
        geometry: geo,
        printerBrand: 'anycubic',
        printerModel: 'kobra-x',
        nozzleDiameterMm: 0.4,
        materialCode: 'PLA',
        purpose: m.purpose,
      });
      const baseIn: ResolveConfigurationInput = {
        hardwareSpecs: specs,
        factoryPreset: {
          process: {
            layer_height: 0.2,
            wall_loops: 2,
            outer_wall_speed: 140,
            default_acceleration: 6000,
            enable_support: geo.printability.overhangAreaTotalMm2 > 100,
            support_type: 'tree(auto)',
            brim_type: 'no_brim',
            brim_width: 0,
          },
          filament: {
            nozzle_temperature: 215,
            nozzle_temperature_initial_layer: 215,
            textured_plate_temp: 60,
            filament_flow_ratio: 0.96,
            filament_z_hop: 0,
            filament_z_hop_types: 'Normal Lift',
          },
        },
      };

      const proposals = candidateService
        .generateCandidateProposals({
          context: ctx,
          baselineConfigInput: baseIn,
          modelHash: geo.geometryHash,
          sceneHash: `scene_${m.modelFamily}`,
        })
        .slice(0, 2); // Minimal pilot: 2 candidates per model!

      for (const prop of proposals) {
        const res = await headlessService.sliceImmutableSnapshot({
          modelArtifact: {
            filename: m.filename,
            modelFamily: m.modelFamily,
            stlBuffer: m.stlBuffer,
          },
          sceneSnapshot: {},
          resolvedConfiguration: prop.resolvedSnapshot,
          baselineConfiguration: resolveConfiguration(baseIn).resolved,
          printContext: ctx,
          hardwareSpecs: specs,
          engineVersion: 'OrcaSlicer 2.3.0',
          knowledgeSnapshotVersion: 'kb_v2_pilot',
          executionMode: 'validation_pilot',
          batchId: 'pilot_p10_01',
          candidateProposal: prop,
          precomputedGeometry: geo,
          slicerAdapter: pilotAdapter,
          artifactStorage: artifactStore,
        });
        expect(res.record.sliceFailureReason).toBeNull();
        expect(res.record.physicalQcStatus).toBe('UNKNOWN');
        expect(res.record.validationResult.tier12Passed).toBe(true);
        expect(res.record.validationResult.tier3Passed).toBe(true);
        expect(res.record.validationResult.effectiveConfigVerified).toBe(true);
        expect(res.record.gcodeArtifactPath).toBeTruthy();
        records.push(res.record);
      }
    }

    expect(records.length).toBe(6);

    // Verify exact reproducibility replay on first record
    const first = records[0];
    expect(headlessService.getCachedRecordByReproducibilityKey(first.reproducibilityKey)).toBe(first);

    // Verify zero cross-split leakage across all pilot records
    const splitCheck = verifyNoDatasetSplitLeakage(records);
    expect(splitCheck.valid).toBe(true);

    // Verify deduplicated artifact storage captured STLs (3 unique), gzipped G-codes, measurements & configs
    const usage = artifactStore.getStorageUsage();
    expect(usage.byKind.stl.files).toBe(3);
    expect(usage.byKind.gcode_gz.files).toBeGreaterThanOrEqual(1);
    expect(usage.byKind.measurement_json_gz.files).toBeGreaterThanOrEqual(1);
    expect(usage.totalBytes).toBeGreaterThan(0);
    // Keep REPO_ROOT referenced cleanly
    expect(fs.existsSync(REPO_ROOT)).toBe(true);
  }, 30_000);
});
