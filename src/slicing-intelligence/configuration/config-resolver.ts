import { createHash } from 'crypto';
import type { PrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { type PatchConflictResolution, resolveParameterConflict } from './conflict-resolver';
import { createOptimizationPatch, type OptimizationPatch, type PatchTarget } from './patch-provenance';

/**
 * Unified 9-Layer Configuration Resolver (Master Plan V2 — Phase 2.1).
 *
 * Explicit configuration layers:
 *   1. factory_preset
 *   2. hardware_constraints (NON-OVERRIDABLE invariant envelope enforced on every resolved value)
 *   3. printer_calibration  (protected against unverified heuristics)
 *   4. filament_calibration (protected against unverified heuristics)
 *   5. user_preferences
 *   6. user_manual_overrides
 *   7. model_optimization
 *   8. scene_optimization
 *   9. experimental_candidate_overrides (isolated — never mutates active Studio state)
 */

export type ConfigLayerName =
  | 'factory_preset'
  | 'hardware_constraints'
  | 'printer_calibration'
  | 'filament_calibration'
  | 'user_preferences'
  | 'user_manual_overrides'
  | 'model_optimization'
  | 'scene_optimization'
  | 'experimental_candidate_overrides';

export type ScalarParamValue = string | number | boolean;
export type ConfigLayerMap = Record<string, ScalarParamValue>;

export interface ConfigurationTargetBundle {
  process: ConfigLayerMap;
  filament: ConfigLayerMap;
  printer: ConfigLayerMap;
  scene: ConfigLayerMap;
}

export interface ParameterProvenanceEntry {
  target: PatchTarget;
  parameter: string;
  effectiveValue: ScalarParamValue;
  layer: ConfigLayerName;
  source: OptimizationPatch['source'];
  scope: OptimizationPatch['scope'];
  patchId: string;
  evidenceIds: string[];
  reason: string;
  confidence: number | null;
  clampedByHardware: boolean;
  preClampValue?: unknown;
}

export interface ResolveConfigurationInput {
  hardwareSpecs: PrinterHardwareSpecs;
  printerId?: string;
  filamentId?: string;
  modelHash?: string;
  sceneHash?: string;
  purpose?: 'decorative' | 'functional' | 'precision_mechanical' | 'prototype' | 'unknown';
  factoryPreset: Partial<ConfigurationTargetBundle>;
  printerCalibration?: Partial<ConfigurationTargetBundle>;
  filamentCalibration?: Partial<ConfigurationTargetBundle>;
  userPreferences?: Partial<ConfigurationTargetBundle>;
  userManualOverrides?: Partial<ConfigurationTargetBundle>;
  modelOptimizationPatches?: OptimizationPatch[];
  sceneOptimizationPatches?: OptimizationPatch[];
  experimentalCandidatePatches?: OptimizationPatch[];
}

export interface ResolvedConfigurationSnapshot {
  version: string;
  configHash: string;
  modelHash: string | null;
  sceneHash: string | null;
  printerId: string | null;
  filamentId: string | null;
  resolved: ConfigurationTargetBundle;
  provenance: Record<string, ParameterProvenanceEntry>;
  acceptedPatches: OptimizationPatch[];
  rejectedPatches: Array<{ patch: OptimizationPatch; reason: string }>;
  clampedPatches: Array<{
    target: PatchTarget;
    parameter: string;
    originalValue: unknown;
    clampedValue: ScalarParamValue;
    reason: string;
  }>;
  deferredConflicts: PatchConflictResolution[];
  resolvedAt: string;
}

const NOZZLE_KEYS = new Set([
  'nozzle_temperature',
  'nozzle_temperature_initial_layer',
  'nozzle_temperature_range_high',
]);
const BED_KEYS = new Set([
  'hot_plate_temp',
  'hot_plate_temp_initial_layer',
  'textured_plate_temp',
  'textured_plate_temp_initial_layer',
  'cool_plate_temp',
  'cool_plate_temp_initial_layer',
  'eng_plate_temp',
  'eng_plate_temp_initial_layer',
  'supertack_plate_temp',
  'supertack_plate_temp_initial_layer',
]);
const CHAMBER_KEYS = new Set(['chamber_temperature', 'chamber_minimal_temperature']);
const ACCEL_KEYS = new Set([
  'default_acceleration',
  'outer_wall_acceleration',
  'inner_wall_acceleration',
  'sparse_infill_acceleration',
  'top_surface_acceleration',
  'travel_acceleration',
  'initial_layer_acceleration',
  'machine_max_acceleration_x',
  'machine_max_acceleration_y',
  'machine_max_acceleration_travel',
]);

function enforceHardwareConstraint(
  target: PatchTarget,
  parameter: string,
  value: ScalarParamValue,
  specs: PrinterHardwareSpecs,
): { value: ScalarParamValue; clamped: boolean; reason?: string } {
  if (typeof value === 'boolean') return { value, clamped: false };
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num)) return { value, clamped: false };

  const formatLike = (n: number): ScalarParamValue => (typeof value === 'number' ? n : String(n));

  if (NOZZLE_KEYS.has(parameter)) {
    if (num > specs.thermalLimits.maxNozzleTemp) {
      return {
        value: formatLike(specs.thermalLimits.maxNozzleTemp),
        clamped: true,
        reason: `Hardware thermal ceiling: ${parameter} clamped ${num}°C -> ${specs.thermalLimits.maxNozzleTemp}°C`,
      };
    }
    if (num < 0) {
      return {
        value: formatLike(0),
        clamped: true,
        reason: `Hardware thermal floor: ${parameter} clamped ${num}°C -> 0°C`,
      };
    }
  }
  if (BED_KEYS.has(parameter)) {
    if (num > specs.thermalLimits.maxBedTemp) {
      return {
        value: formatLike(specs.thermalLimits.maxBedTemp),
        clamped: true,
        reason: `Hardware bed ceiling: ${parameter} clamped ${num}°C -> ${specs.thermalLimits.maxBedTemp}°C`,
      };
    }
    if (num < 0) {
      return {
        value: formatLike(0),
        clamped: true,
        reason: `Hardware bed floor: ${parameter} clamped ${num}°C -> 0°C`,
      };
    }
  }
  if (CHAMBER_KEYS.has(parameter) && num > specs.thermalLimits.maxChamberTemp) {
    return {
      value: formatLike(specs.thermalLimits.maxChamberTemp),
      clamped: true,
      reason: `Hardware chamber ceiling: ${parameter} clamped ${num}°C -> ${specs.thermalLimits.maxChamberTemp}°C`,
    };
  }
  if (ACCEL_KEYS.has(parameter) && num > specs.motionLimits.maxAccelMmS2) {
    return {
      value: formatLike(specs.motionLimits.maxAccelMmS2),
      clamped: true,
      reason: `Hardware acceleration ceiling: ${parameter} clamped ${num} -> ${specs.motionLimits.maxAccelMmS2} mm/s²`,
    };
  }
  if (target === 'printer' && parameter === 'printable_height' && num > specs.buildVolumeMm.z) {
    return {
      value: formatLike(specs.buildVolumeMm.z),
      clamped: true,
      reason: `Hardware Z build ceiling: clamped ${num} -> ${specs.buildVolumeMm.z}mm`,
    };
  }
  return { value, clamped: false };
}

export function stableConfigHash(bundle: ConfigurationTargetBundle): string {
  const canonicalize = (map: ConfigLayerMap) =>
    Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256')
    .update(
      JSON.stringify({
        process: canonicalize(bundle.process),
        filament: canonicalize(bundle.filament),
        printer: canonicalize(bundle.printer),
        scene: canonicalize(bundle.scene),
      }),
    )
    .digest('hex');
}

/**
 * Resolves all 9 configuration layers deterministically into an immutable snapshot
 * with full per-parameter provenance and hardware safety clamping.
 */
export function resolveConfiguration(input: ResolveConfigurationInput): ResolvedConfigurationSnapshot {
  const resolved: ConfigurationTargetBundle = {
    process: {},
    filament: {},
    printer: {},
    scene: {},
  };
  const provenance: Record<string, ParameterProvenanceEntry> = {};
  const acceptedPatches: OptimizationPatch[] = [];
  const rejectedPatches: Array<{ patch: OptimizationPatch; reason: string }> = [];
  const clampedPatches: ResolvedConfigurationSnapshot['clampedPatches'] = [];
  const deferredConflicts: PatchConflictResolution[] = [];
  const calibratedKeys = new Set<string>();

  const applyScalar = (
    target: PatchTarget,
    parameter: string,
    rawVal: ScalarParamValue,
    layer: ConfigLayerName,
    patch: OptimizationPatch,
  ) => {
    const checked = enforceHardwareConstraint(target, parameter, rawVal, input.hardwareSpecs);
    resolved[target][parameter] = checked.value;
    const key = `${target}:${parameter}`;
    provenance[key] = {
      target,
      parameter,
      effectiveValue: checked.value,
      layer,
      source: patch.source,
      scope: patch.scope,
      patchId: patch.id,
      evidenceIds: [...patch.evidenceIds],
      reason: checked.clamped ? `${patch.reason} [${checked.reason}]` : patch.reason,
      confidence: patch.confidence,
      clampedByHardware: checked.clamped,
      ...(checked.clamped ? { preClampValue: rawVal } : {}),
    };
    if (checked.clamped && checked.reason) {
      clampedPatches.push({
        target,
        parameter,
        originalValue: rawVal,
        clampedValue: checked.value,
        reason: checked.reason,
      });
    }
  };

  const ingestMapLayer = (
    bundle: Partial<ConfigurationTargetBundle> | undefined,
    layer: ConfigLayerName,
    source: OptimizationPatch['source'],
    scope: OptimizationPatch['scope'],
    reasonPrefix: string,
    markCalibrated = false,
  ) => {
    if (!bundle) return;
    for (const target of ['process', 'filament', 'printer', 'scene'] as const) {
      const map = bundle[target];
      if (!map) continue;
      for (const [parameter, val] of Object.entries(map)) {
        if (val === undefined || val === null) continue;
        const prev = resolved[target][parameter];
        const patch = createOptimizationPatch({
          parameter,
          target,
          operation: 'set',
          previousValue: prev ?? null,
          proposedValue: val,
          source,
          scope,
          evidenceIds: markCalibrated ? [`cal:${input.printerId ?? 'printer'}:${parameter}`] : [],
          reason: `${reasonPrefix}: ${parameter}=${String(val)}`,
          confidence: markCalibrated ? 0.95 : source === 'user' ? 1.0 : 0.8,
          printerId: input.printerId,
          filamentId: input.filamentId,
        });
        applyScalar(target, parameter, val, layer, patch);
        if (markCalibrated) calibratedKeys.add(`${target}:${parameter}`);
      }
    }
  };

  // Layer 1: Factory preset baseline
  ingestMapLayer(input.factoryPreset, 'factory_preset', 'factory', 'printer_material', 'Factory preset');

  // Layer 3 & 4: Verified Printer & Filament Calibration (protected!)
  ingestMapLayer(
    input.printerCalibration,
    'printer_calibration',
    'calibration',
    'printer_material',
    'Verified printer calibration',
    true,
  );
  ingestMapLayer(
    input.filamentCalibration,
    'filament_calibration',
    'calibration',
    'printer_material',
    'Verified filament calibration',
    true,
  );

  // Layer 5: User Preferences
  ingestMapLayer(input.userPreferences, 'user_preferences', 'user', 'user_preference', 'User preference');

  // Layer 6: Explicit User Manual Overrides
  const userOverrideKeys = new Set<string>();
  if (input.userManualOverrides) {
    for (const target of ['process', 'filament', 'printer', 'scene'] as const) {
      for (const k of Object.keys(input.userManualOverrides[target] ?? {})) {
        userOverrideKeys.add(`${target}:${k}`);
      }
    }
  }
  ingestMapLayer(
    input.userManualOverrides,
    'user_manual_overrides',
    'user',
    'user_preference',
    'User manual override',
  );

  // Layers 7, 8, 9: Model optimization + Scene optimization + Isolated Experiment candidate overrides
  const dynamicPatches: Array<{ patch: OptimizationPatch; layer: ConfigLayerName }> = [
    ...(input.modelOptimizationPatches ?? []).map((patch) => ({
      patch,
      layer: 'model_optimization' as ConfigLayerName,
    })),
    ...(input.sceneOptimizationPatches ?? []).map((patch) => ({
      patch,
      layer: 'scene_optimization' as ConfigLayerName,
    })),
    ...(input.experimentalCandidatePatches ?? []).map((patch) => ({
      patch,
      layer: 'experimental_candidate_overrides' as ConfigLayerName,
    })),
  ];

  // Group dynamic patches by target:parameter and pass through Conflict Resolver
  const grouped = new Map<string, Array<{ patch: OptimizationPatch; layer: ConfigLayerName }>>();
  for (const item of dynamicPatches) {
    const key = `${item.patch.target}:${item.patch.parameter}`;
    const arr = grouped.get(key) ?? [];
    arr.push(item);
    grouped.set(key, arr);
  }

  for (const [paramKey, group] of grouped.entries()) {
    const hasExp = group.some((g) => g.layer === 'experimental_candidate_overrides');
    // Respect explicit user manual overrides unless running an isolated experimental candidate
    if (userOverrideKeys.has(paramKey) && !hasExp) {
      for (const g of group) {
        rejectedPatches.push({
          patch: g.patch,
          reason: `Preserved explicit user manual override for ${paramKey}`,
        });
      }
      continue;
    }

    const decision = resolveParameterConflict(
      group.map((g) => g.patch),
      {
        purpose: input.purpose,
        hasVerifiedCalibrationForParam: (t, p) => calibratedKeys.has(`${t}:${p}`),
        allowExperimentOverride: hasExp,
      },
    );

    for (const rej of decision.rejectedPatches) {
      rejectedPatches.push(rej);
    }

    if (decision.status === 'deferred_multi_option') {
      deferredConflicts.push(decision);
      continue;
    }

    if (decision.status === 'accepted' && decision.winningPatch) {
      const winner = decision.winningPatch;
      const val = winner.proposedValue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const winLayer = group.find((g) => g.patch.id === winner.id)?.layer ?? 'model_optimization';
        applyScalar(winner.target, winner.parameter, val, winLayer, winner);
        acceptedPatches.push(winner);
      } else {
        rejectedPatches.push({
          patch: winner,
          reason: `Unsupported non-scalar proposedValue for ${paramKey}`,
        });
      }
    }
  }

  // Phase 12.2 P0: Authoritative OrcaSlicer Tree Support nozzle-compatibility invariant.
  // OrcaSlicer C++ Print::validate() rejects tree support with exit 205 ("Organic support tree tip
  // diameter must not be smaller than support material extrusion width") whenever support_line_width
  // exceeds tree_support_tip_diameter (default 0.8mm, exceeded by 0.82mm on 0.8mm nozzles).
  const supportEnabled =
    resolved.process.enable_support === true ||
    resolved.process.enable_support === 1 ||
    resolved.process.enable_support === '1' ||
    resolved.process.enable_support === 'true';
  const supportTypeStr = String(resolved.process.support_type ?? '').toLowerCase();
  if (supportEnabled && supportTypeStr.startsWith('tree')) {
    const rawNozzle = resolved.printer.nozzle_diameter;
    const nozzleMm =
      typeof rawNozzle === 'number' && Number.isFinite(rawNozzle) && rawNozzle > 0
        ? rawNozzle
        : typeof rawNozzle === 'string' && Number.isFinite(Number(rawNozzle)) && Number(rawNozzle) > 0
          ? Number(rawNozzle)
          : 0.4;
    const parseLineWidthMm = (val: unknown): number | null => {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.endsWith('%')) {
          const pct = Number(trimmed.slice(0, -1));
          if (Number.isFinite(pct) && pct > 0) return (nozzleMm * pct) / 100;
        } else {
          const n = Number(trimmed);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      return null;
    };
    const supportLineWidthMm =
      parseLineWidthMm(resolved.process.support_line_width) ??
      parseLineWidthMm(resolved.process.line_width) ??
      Math.round(nozzleMm * 1.05 * 100) / 100;
    const currentTipRaw = resolved.process.tree_support_tip_diameter;
    const currentTipMm =
      typeof currentTipRaw === 'number' && Number.isFinite(currentTipRaw) && currentTipRaw > 0
        ? currentTipRaw
        : typeof currentTipRaw === 'string' && Number.isFinite(Number(currentTipRaw)) && Number(currentTipRaw) > 0
          ? Number(currentTipRaw)
          : 0.8; // OrcaSlicer upstream default
    if (currentTipMm < supportLineWidthMm) {
      const minSafeTipMm = Math.round(Math.max(supportLineWidthMm + 0.05, nozzleMm * 1.15) * 100) / 100;
      resolved.process.tree_support_tip_diameter = minSafeTipMm;
      provenance['process:tree_support_tip_diameter'] = {
        parameter: 'tree_support_tip_diameter',
        target: 'process',
        effectiveValue: minSafeTipMm,
        layer: 'hardware_constraints',
        source: 'physics',
        scope: 'experiment',
        patchId: 'hw_tree_tip_diameter',
        evidenceIds: [`nozzle:${nozzleMm}mm`, `support_line_width:${supportLineWidthMm.toFixed(2)}mm`],
        reason: `Scaled tree_support_tip_diameter ${currentTipMm}mm -> ${minSafeTipMm}mm (>= support_line_width ${supportLineWidthMm.toFixed(2)}mm on ${nozzleMm}mm nozzle)`,
        confidence: 1.0,
        clampedByHardware: true,
        preClampValue: currentTipRaw ?? 0.8,
      };
      clampedPatches.push({
        target: 'process',
        parameter: 'tree_support_tip_diameter',
        originalValue: currentTipRaw ?? 0.8,
        clampedValue: minSafeTipMm,
        reason: `OrcaSlicer tree support constraint: scaled tree_support_tip_diameter ${currentTipMm}mm -> ${minSafeTipMm}mm (>= support_line_width ${supportLineWidthMm.toFixed(2)}mm on ${nozzleMm}mm nozzle)`,
      });
    }
    const effectiveTipMm = Number(resolved.process.tree_support_tip_diameter ?? currentTipMm);
    const currentBranchRaw = resolved.process.tree_support_branch_diameter;
    const currentBranchMm =
      typeof currentBranchRaw === 'number' && Number.isFinite(currentBranchRaw) && currentBranchRaw > 0
        ? currentBranchRaw
        : typeof currentBranchRaw === 'string' && Number.isFinite(Number(currentBranchRaw)) && Number(currentBranchRaw) > 0
          ? Number(currentBranchRaw)
          : 2.0;
    const minSafeBranchMm = Math.round(Math.max(2.0, effectiveTipMm * 2.2) * 100) / 100;
    if (currentBranchMm < minSafeBranchMm) {
      resolved.process.tree_support_branch_diameter = minSafeBranchMm;
      provenance['process:tree_support_branch_diameter'] = {
        parameter: 'tree_support_branch_diameter',
        target: 'process',
        effectiveValue: minSafeBranchMm,
        layer: 'hardware_constraints',
        source: 'physics',
        scope: 'experiment',
        patchId: 'hw_tree_branch_diameter',
        evidenceIds: [`tree_support_tip_diameter:${effectiveTipMm}mm`],
        reason: `Scaled tree_support_branch_diameter ${currentBranchMm}mm -> ${minSafeBranchMm}mm (>= 2.2x tip diameter ${effectiveTipMm}mm)`,
        confidence: 1.0,
        clampedByHardware: true,
        preClampValue: currentBranchRaw ?? 2.0,
      };
      clampedPatches.push({
        target: 'process',
        parameter: 'tree_support_branch_diameter',
        originalValue: currentBranchRaw ?? 2.0,
        clampedValue: minSafeBranchMm,
        reason: `OrcaSlicer tree support constraint: scaled tree_support_branch_diameter ${currentBranchMm}mm -> ${minSafeBranchMm}mm (>= 2.2x tip diameter ${effectiveTipMm}mm)`,
      });
    }
  }

  // Deep-freeze resolved config maps to guarantee snapshot immutability
  const frozenResolved: ConfigurationTargetBundle = Object.freeze({
    process: Object.freeze({ ...resolved.process }),
    filament: Object.freeze({ ...resolved.filament }),
    printer: Object.freeze({ ...resolved.printer }),
    scene: Object.freeze({ ...resolved.scene }),
  });

  return Object.freeze({
    version: '2.0.0',
    configHash: stableConfigHash(frozenResolved),
    modelHash: input.modelHash ?? null,
    sceneHash: input.sceneHash ?? null,
    printerId: input.printerId ?? null,
    filamentId: input.filamentId ?? null,
    resolved: frozenResolved,
    provenance: Object.freeze({ ...provenance }),
    acceptedPatches,
    rejectedPatches,
    clampedPatches,
    deferredConflicts,
    resolvedAt: new Date().toISOString(),
  });
}
