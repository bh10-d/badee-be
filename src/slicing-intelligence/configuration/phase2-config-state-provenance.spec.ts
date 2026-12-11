import { describe, expect, it } from 'vitest';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { resolveConfiguration } from './config-resolver';
import { resolveParameterConflict } from './conflict-resolver';
import { createOptimizationPatch } from './patch-provenance';
import {
  checkReportFreshness,
  computeModelHash,
  computeSceneHash,
  createIsolatedCandidateSnapshot,
  invalidatePatchesOnTransition,
} from './state-isolation';

describe('Phase 2 — Configuration Resolver, Provenance, Conflict Resolution & State Isolation', () => {
  const kobraSpecs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x', null, {
    thermalLimits: { maxNozzleTemp: 260, maxBedTemp: 95 },
    motionLimits: { maxAccelMmS2: 10000 },
  });

  it('enforces non-overridable hardware_constraints and protects verified calibration from unverified heuristics', () => {
    const communityPatch = createOptimizationPatch({
      parameter: 'nozzle_temperature',
      target: 'filament',
      operation: 'set',
      previousValue: 208,
      proposedValue: 230,
      source: 'community_knowledge',
      scope: 'model',
      evidenceIds: ['yt_tip_1'],
      reason: 'Community video suggested 230C for gloss',
      confidence: 0.5,
    });

    const unsafeUserAccel = createOptimizationPatch({
      parameter: 'outer_wall_acceleration',
      target: 'process',
      operation: 'set',
      previousValue: 2000,
      proposedValue: 25000,
      source: 'physics',
      scope: 'model',
      evidenceIds: [],
      reason: 'High speed test',
      confidence: 0.6,
    });

    const snapshot = resolveConfiguration({
      hardwareSpecs: kobraSpecs,
      printerId: 'p_kobra_1',
      filamentId: 'fil_pla_1',
      modelHash: 'hash_jesus',
      factoryPreset: {
        process: { layer_height: 0.2, wall_loops: 2, outer_wall_acceleration: 2000 },
        filament: { nozzle_temperature: 215, filament_flow_ratio: 0.96 },
        printer: { z_hop: 0.4 },
      },
      filamentCalibration: {
        filament: { nozzle_temperature: 208, filament_flow_ratio: 0.95 },
      },
      userManualOverrides: {
        filament: { hot_plate_temp: 120 }, // Exceeds 95C hardware limit -> MUST be clamped!
      },
      modelOptimizationPatches: [communityPatch, unsafeUserAccel],
    });

    // Verified calibration 208C survived community_knowledge 230C attempt
    expect(snapshot.resolved.filament.nozzle_temperature).toBe(208);
    expect(snapshot.provenance['filament:nozzle_temperature'].layer).toBe('filament_calibration');
    expect(
      snapshot.rejectedPatches.some(
        (r) => r.patch.id === communityPatch.id && r.reason.includes('calibration'),
      ),
    ).toBe(true);

    // Hardware constraints clamped both userManualOverrides hot_plate_temp (120 -> 95) and accel (25000 -> 10000)
    expect(snapshot.resolved.filament.hot_plate_temp).toBe(95);
    expect(snapshot.provenance['filament:hot_plate_temp'].clampedByHardware).toBe(true);
    expect(snapshot.resolved.process.outer_wall_acceleration).toBe(10000);
    expect(snapshot.clampedPatches.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.configHash).toHaveLength(64);
  });

  it('preserves multi-option deferred conflicts when competing advisors lack decisive superiority', () => {
    const physicsPatch = createOptimizationPatch({
      parameter: 'outer_wall_speed',
      target: 'process',
      operation: 'set',
      previousValue: 200,
      proposedValue: 65,
      source: 'physics',
      scope: 'model',
      evidenceIds: ['phys_1'],
      reason: 'Reduce outer wall speed to stabilize gloss',
      confidence: 0.7,
    });
    const knowledgePatch = createOptimizationPatch({
      parameter: 'outer_wall_speed',
      target: 'process',
      operation: 'set',
      previousValue: 200,
      proposedValue: 90,
      source: 'virtual_experiment',
      scope: 'model',
      evidenceIds: ['ve_1'],
      reason: 'Virtual experiment suggested 90mm/s for speed/quality balance',
      confidence: 0.7,
    });

    const decision = resolveParameterConflict([physicsPatch, knowledgePatch]);
    expect(decision.status).toBe('deferred_multi_option');
    expect(decision.winningPatch).toBeNull();
    expect(decision.alternativePatches).toHaveLength(2);
  });

  it('isolates model patches (Bishop -> Jesus) while preserving calibration and invalidates on printer/nozzle/material changes', () => {
    const bishopHash = computeModelHash([{ filename: 'bishop.stl', sha256: 'aaa' }]);
    const jesusHash = computeModelHash([{ filename: 'jesus.stl', sha256: 'bbb' }]);

    const patches = [
      createOptimizationPatch({
        parameter: 'z_hop',
        target: 'printer',
        operation: 'set',
        previousValue: 0.4,
        proposedValue: 0,
        source: 'physics',
        scope: 'model',
        modelHash: bishopHash,
        evidenceIds: [],
        reason: 'Bishop stringing test',
        confidence: 0.6,
      }),
      createOptimizationPatch({
        parameter: 'filament_flow_ratio',
        target: 'filament',
        operation: 'set',
        previousValue: 0.98,
        proposedValue: 0.95,
        source: 'calibration',
        scope: 'printer_material',
        printerId: 'p1',
        evidenceIds: ['cal_flow_1'],
        reason: 'Calibrated flow ratio for Kobra X + PLA',
        confidence: 0.95,
      }),
    ];

    // Transition 1: Bishop -> Jesus (same printer/nozzle/material)
    const onModelSwitch = invalidatePatchesOnTransition(
      patches,
      { modelHash: bishopHash, printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { modelHash: jesusHash, printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
    );
    expect(onModelSwitch.invalidatedPatches.map((i) => i.patch.parameter)).toEqual(['z_hop']);
    expect(onModelSwitch.retainedPatches.map((r) => r.parameter)).toEqual(['filament_flow_ratio']);

    // Transition 2: PLA -> PETG (same model) -> calibration for PLA MUST be invalidated too!
    const onMaterialSwitch = invalidatePatchesOnTransition(
      patches,
      { modelHash: jesusHash, printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PLA' },
      { modelHash: jesusHash, printerId: 'p1', nozzleDiameterMm: 0.4, materialCode: 'PETG' },
    );
    expect(onMaterialSwitch.retainedPatches).toHaveLength(0);
    expect(onMaterialSwitch.invalidatedPatches).toHaveLength(2);
  });

  it('rejects stale reports and creates isolated candidate snapshots without mutating baseline', () => {
    const mHash = computeModelHash([{ filename: 'jesus.stl', sha256: 'bbb' }]);
    const sHash1 = computeSceneHash({ modelHash: mHash, transforms: { rotX: 0 } });
    const sHash2 = computeSceneHash({ modelHash: mHash, transforms: { rotX: 30 } });

    const stale = checkReportFreshness(
      { modelHash: mHash, sceneHash: sHash1, configHash: 'cfg1', sliceJobId: 'job1' },
      { modelHash: mHash, sceneHash: sHash2, configHash: 'cfg1', sliceJobId: 'job2' },
    );
    expect(stale.fresh).toBe(false);
    expect(stale.reasons).toHaveLength(2);

    const baselineInput = {
      hardwareSpecs: kobraSpecs,
      modelHash: mHash,
      sceneHash: sHash1,
      factoryPreset: {
        process: { layer_height: 0.2, wall_loops: 2 },
        filament: { nozzle_temperature: 210 },
      },
    };
    const baseSnap = resolveConfiguration(baselineInput);
    const candidateSnap = createIsolatedCandidateSnapshot(baselineInput, [
      createOptimizationPatch({
        parameter: 'layer_height',
        target: 'process',
        operation: 'set',
        previousValue: 0.2,
        proposedValue: 0.16,
        source: 'virtual_experiment',
        scope: 'experiment',
        evidenceIds: [],
        reason: 'Candidate fine layer height',
        confidence: null,
      }),
    ]);

    expect(baseSnap.resolved.process.layer_height).toBe(0.2);
    expect(candidateSnap.resolved.process.layer_height).toBe(0.16);
    expect(candidateSnap.configHash).not.toBe(baseSnap.configHash);
    // Original baseline input was never mutated
    expect(baselineInput.factoryPreset.process.layer_height).toBe(0.2);
  });
});
