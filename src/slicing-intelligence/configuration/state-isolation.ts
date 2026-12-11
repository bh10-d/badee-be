import { createHash } from 'crypto';
import {
  type ResolveConfigurationInput,
  type ResolvedConfigurationSnapshot,
  resolveConfiguration,
} from './config-resolver';
import type { OptimizationPatch } from './patch-provenance';

/**
 * State Isolation & Stale-Report Guard (Master Plan V2 — Phase 2.3).
 *
 * Guarantees:
 *  - Model-scoped patches (e.g. Bishop) NEVER leak to another model (e.g. Jesus).
 *  - Valid printer/material calibration survives model changes.
 *  - Switching printer, nozzle, or material invalidates incompatible scoped patches.
 *  - Stale analysis reports or out-of-order slice jobs are rejected deterministically.
 *  - Candidate configurations are created on isolated immutable snapshots without mutating Studio state.
 */

export interface StateIdentity {
  modelHash: string | null;
  sceneHash: string | null;
  configHash: string;
  printerId: string | null;
  nozzleDiameterMm: number | null;
  materialCode: string | null;
  sliceJobId: string | null;
}

export interface TransitionInvalidationResult {
  retainedPatches: OptimizationPatch[];
  invalidatedPatches: Array<{ patch: OptimizationPatch; reason: string }>;
}

export interface StaleReportCheckResult {
  fresh: boolean;
  reasons: string[];
}

export function computeModelHash(files: Array<{ filename: string; sha256: string }>): string {
  const sorted = [...files].sort((a, b) => a.filename.localeCompare(b.filename));
  const h = createHash('sha256');
  for (const f of sorted) {
    h.update(`${f.filename}:${f.sha256}|`);
  }
  return h.digest('hex');
}

export function computeSceneHash(scene: {
  modelHash: string;
  transforms?: Record<string, unknown>;
  layerRanges?: unknown[];
  extruders?: Record<string, number>;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        modelHash: scene.modelHash,
        transforms: scene.transforms ?? {},
        layerRanges: scene.layerRanges ?? [],
        extruders: scene.extruders ?? {},
      }),
    )
    .digest('hex');
}

/**
 * Determines which active OptimizationPatches survive vs get invalidated when
 * model, scene, printer, nozzle, or material changes.
 */
export function invalidatePatchesOnTransition(
  activePatches: OptimizationPatch[],
  prev: Partial<StateIdentity>,
  next: Partial<StateIdentity>,
): TransitionInvalidationResult {
  const modelChanged = prev.modelHash != null && next.modelHash != null && prev.modelHash !== next.modelHash;
  const sceneChanged = prev.sceneHash != null && next.sceneHash != null && prev.sceneHash !== next.sceneHash;
  const printerChanged =
    prev.printerId != null && next.printerId != null && prev.printerId !== next.printerId;
  const nozzleChanged =
    prev.nozzleDiameterMm != null &&
    next.nozzleDiameterMm != null &&
    Math.abs(prev.nozzleDiameterMm - next.nozzleDiameterMm) > 0.01;
  const materialChanged =
    prev.materialCode != null &&
    next.materialCode != null &&
    prev.materialCode.toUpperCase() !== next.materialCode.toUpperCase();

  const retainedPatches: OptimizationPatch[] = [];
  const invalidatedPatches: Array<{ patch: OptimizationPatch; reason: string }> = [];

  for (const p of activePatches) {
    // Hardware constraints always stay enforced
    if (p.scope === 'hardware') {
      retainedPatches.push(p);
      continue;
    }

    // Printer, nozzle, or material switch invalidates printer_material, model, scene, and experiment patches
    if (printerChanged || nozzleChanged || materialChanged) {
      if (p.scope === 'user_preference') {
        retainedPatches.push(p);
        continue;
      }
      const changedFactors = [
        printerChanged ? 'printer' : null,
        nozzleChanged ? 'nozzle' : null,
        materialChanged ? 'material' : null,
      ]
        .filter(Boolean)
        .join('/');
      invalidatedPatches.push({
        patch: p,
        reason: `Invalidated ${p.scope} patch (${p.parameter}) because ${changedFactors} changed`,
      });
      continue;
    }

    // Model switch drops model, scene, and experiment patches — PRESERVES printer_material calibration & user_preference!
    if (modelChanged) {
      if (p.scope === 'model' || p.scope === 'scene' || p.scope === 'experiment') {
        invalidatedPatches.push({
          patch: p,
          reason: `Invalidated ${p.scope} patch (${p.parameter}) on model change to prevent cross-model leakage`,
        });
        continue;
      }
      retainedPatches.push(p);
      continue;
    }

    // Scene/orientation/layer-range change drops scene patches while preserving model & calibration patches
    if (sceneChanged && p.scope === 'scene') {
      invalidatedPatches.push({
        patch: p,
        reason: `Invalidated scene patch (${p.parameter}) because scene transform/layout changed`,
      });
      continue;
    }

    retainedPatches.push(p);
  }

  return { retainedPatches, invalidatedPatches };
}

/**
 * Verifies whether an analysis report / slice response is still valid for the current Studio state.
 */
export function checkReportFreshness(
  reportState: Partial<StateIdentity>,
  currentState: Partial<StateIdentity>,
): StaleReportCheckResult {
  const reasons: string[] = [];
  if (reportState.modelHash && currentState.modelHash && reportState.modelHash !== currentState.modelHash) {
    reasons.push('Model hash changed since report was computed');
  }
  if (reportState.sceneHash && currentState.sceneHash && reportState.sceneHash !== currentState.sceneHash) {
    reasons.push('Scene layout/orientation changed since report was computed');
  }
  if (
    reportState.configHash &&
    currentState.configHash &&
    reportState.configHash !== currentState.configHash
  ) {
    reasons.push('Configuration changed since report was computed');
  }
  if (
    reportState.sliceJobId &&
    currentState.sliceJobId &&
    reportState.sliceJobId !== currentState.sliceJobId
  ) {
    reasons.push('Superseded by a newer slice job');
  }
  if (reportState.printerId && currentState.printerId && reportState.printerId !== currentState.printerId) {
    reasons.push('Target printer changed since report was computed');
  }
  return { fresh: reasons.length === 0, reasons };
}

/**
 * Generates an isolated experimental candidate configuration snapshot from a baseline
 * ResolveConfigurationInput WITHOUT mutating any baseline input or Studio state.
 */
export function createIsolatedCandidateSnapshot(
  baselineInput: ResolveConfigurationInput,
  candidatePatches: OptimizationPatch[],
): ResolvedConfigurationSnapshot {
  const experimentScoped = candidatePatches.map((p) => ({
    ...p,
    scope: 'experiment' as const,
  }));
  return resolveConfiguration({
    ...baselineInput,
    factoryPreset: {
      process: { ...(baselineInput.factoryPreset.process ?? {}) },
      filament: { ...(baselineInput.factoryPreset.filament ?? {}) },
      printer: { ...(baselineInput.factoryPreset.printer ?? {}) },
      scene: { ...(baselineInput.factoryPreset.scene ?? {}) },
    },
    experimentalCandidatePatches: [
      ...(baselineInput.experimentalCandidatePatches ?? []),
      ...experimentScoped,
    ],
  });
}
