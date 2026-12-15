import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ConfigurationTargetBundle, ScalarParamValue } from '../configuration/config-resolver';
import type { PatchTarget } from '../configuration/patch-provenance';
import type { PrintContext } from '../context/print-context';
import { ORCA_253_DISCOVERED_KEYS, ORCA_253_DISCOVERED_SET } from './orca-253-discovered-keys';
import { ORCA_253_CAPABILITY_SPECS } from './orca-capability-registry';
import { CANONICAL_PARAMETER_REGISTRY } from './parameter-registry';

/**
 * Executable Slicer Parameter Knowledge Graph (Phase 13 — Intelligence Engine V4).
 *
 * NOT a static glossary: supports programmatic inventory over OrcaSlicer 2.5.3 + slicer-schema.json,
 * 6 independent evidence levels, 20 typed conditional relation edges, backward mechanism-to-parameter
 * traversal, forward effect propagation, and constraint validation prior to slicing.
 */

const BOOLEAN_LIKE_PARAM_KEYS = new Set<string>([
  'enable_support',
  'enable_overhang_speed',
  'wipe',
  'adaptive_layer_height',
  'reduce_crossing_wall',
  'only_one_wall_top',
  'precise_outer_wall',
  'enable_pressure_advance',
  'zaa_enabled',
  'zaa_dont_alternate_fill_direction',
  'bridge_no_support',
  'detect_overhang_wall',
  'detect_thin_wall',
]);

/**
 * Normalizes semantically equivalent OrcaSlicer parameter representations
 * (e.g. `1` / `"1"` / `true`, `"2"` / `2`, `"15%"` / `15`) into one canonical form
 * BEFORE config hashing, reproducibility keying, or override comparisons.
 */
export function canonicalizeScalarValue(
  parameterKey: string,
  value: unknown,
  node?: ParameterGraphNode,
): ScalarParamValue | null {
  if (value === undefined || value === null) return null;
  const isBoolType = node?.dataType === 'boolean' || BOOLEAN_LIKE_PARAM_KEYS.has(parameterKey);
  if (isBoolType) {
    if (value === true || value === 1 || value === '1' || String(value).trim().toLowerCase() === 'true') {
      return parameterKey.startsWith('zaa_') ? 1 : true;
    }
    if (value === false || value === 0 || value === '0' || String(value).trim().toLowerCase() === 'false') {
      return parameterKey.startsWith('zaa_') ? 0 : false;
    }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 10000) / 10000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return '';
    if (trimmed.endsWith('%')) {
      const n = Number(trimmed.slice(0, -1).trim());
      if (Number.isFinite(n)) return `${Math.round(n * 1000) / 1000}%`;
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return Math.round(n * 10000) / 10000;
    }
    return trimmed;
  }
  if (typeof value === 'boolean') return value;
  return String(value);
}

export function canonicalValuesEqual(
  parameterKey: string,
  a: unknown,
  b: unknown,
  node?: ParameterGraphNode,
): boolean {
  const ca = canonicalizeScalarValue(parameterKey, a, node);
  const cb = canonicalizeScalarValue(parameterKey, b, node);
  if (ca === cb) return true;
  // Also treat numeric string vs number identically if percentage differs only by % on percentage fields
  if (node?.allowsPercentage && ca !== null && cb !== null) {
    const na = Number(String(ca).replace(/%$/, ''));
    const nb = Number(String(cb).replace(/%$/, ''));
    if (Number.isFinite(na) && Number.isFinite(nb) && Math.abs(na - nb) <= 1e-6) return true;
  }
  return false;
}

export function canonicalResolvedBundleHash(
  bundle: ConfigurationTargetBundle,
  layerRanges: Array<{ minZMm: number; maxZMm: number; overrides: Record<string, ScalarParamValue> }> = [],
  lookupNode?: (key: string) => ParameterGraphNode | undefined,
): string {
  const normLayer = (map: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(map)
        .filter(([, v]) => v !== undefined && v !== null)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalizeScalarValue(k, v, lookupNode?.(k))]),
    );
  const normRanges = [...layerRanges]
    .sort((a, b) => a.minZMm - b.minZMm || a.maxZMm - b.maxZMm)
    .map((r) => ({
      minZMm: Math.round(r.minZMm * 1000) / 1000,
      maxZMm: Math.round(r.maxZMm * 1000) / 1000,
      overrides: normLayer(r.overrides),
    }));
  return createHash('sha256')
    .update(
      JSON.stringify({
        process: normLayer(bundle.process),
        filament: normLayer(bundle.filament),
        printer: normLayer(bundle.printer),
        scene: normLayer(bundle.scene),
        layerRanges: normRanges,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

export const PARAMETER_KNOWLEDGE_GRAPH_VERSION = '1.0.0-orca253';

export type ParameterFamily =
  | 'layer_geometry'
  | 'extrusion_width_flow'
  | 'wall_generation_ordering'
  | 'arachne_thin_feature'
  | 'motion_speed_accel'
  | 'volumetric_flow_limits'
  | 'cooling_layer_time'
  | 'nozzle_temperature'
  | 'overhang_bridge'
  | 'retraction_wipe_travel_pressure'
  | 'support_interface'
  | 'infill'
  | 'top_bottom_surfaces'
  | 'surface_refinement_z_contouring'
  | 'dimensional_compensation'
  | 'seam_travel_placement'
  | 'orientation'
  | 'local_modifiers_variable_z'
  | 'multimaterial_constraints'
  | 'unclassified';

export type GraphRelationType =
  | 'REQUIRES'
  | 'ENABLES'
  | 'DISABLES'
  | 'CONFLICTS_WITH'
  | 'CONSTRAINS'
  | 'INCREASES'
  | 'DECREASES'
  | 'CONDITIONALLY_INFLUENCES'
  | 'COMPENSATES_FOR'
  | 'AMPLIFIES'
  | 'DIMINISHES'
  | 'SUBSTITUTES_FOR'
  | 'INTERACTS_WITH'
  | 'CHANGES_EFFECTIVE_VALUE_OF'
  | 'DEPENDS_ON_MACHINE'
  | 'DEPENDS_ON_MATERIAL'
  | 'AFFECTS_GEOMETRY'
  | 'AFFECTS_THERMAL_HISTORY'
  | 'AFFECTS_EXTRUSION_PRESSURE'
  | 'AFFECTS_COST';

export type MechanismNodeId =
  | 'mech_geometric_overlap'
  | 'mech_lateral_anchoring'
  | 'mech_thermal_cooling_opportunity'
  | 'mech_heat_accumulation'
  | 'mech_interlayer_bonding'
  | 'mech_overhang_sagging'
  | 'mech_bridge_droop'
  | 'mech_stringing_ooze'
  | 'mech_extrusion_pressure_transient'
  | 'mech_volumetric_flow_saturation'
  | 'mech_thin_feature_continuity'
  | 'mech_wall_exposure_cavity'
  | 'mech_staircase_discretization'
  | 'mech_support_interface_separation'
  | 'mech_print_time_cost'
  | 'mech_material_waste_cost'
  | 'mech_localized_z_resolution';

export type ParameterObservability =
  | 'gcode_command'
  | 'vpqe_surface'
  | 'vpqe_support'
  | 'canonical_time_material'
  | 'physical_only_unknown';

export type ParameterSafetyClass =
  | 'safe_process'
  | 'bounded_quality'
  | 'thermal_or_flow_critical'
  | 'hardware_ceiling'
  | 'non_overridable';

export interface ParameterGraphNode {
  parameterKey: string;
  targetScope: PatchTarget;
  family: ParameterFamily;
  dataType: 'number' | 'integer' | 'boolean' | 'enum' | 'percent_string' | 'string';
  unit: string;
  defaultValue: ScalarParamValue | null;
  minValue?: number;
  maxValue?: number;
  enumValues?: readonly string[];
  allowsPercentage: boolean;
  spatialScope: 'global' | 'object' | 'z_layer_range' | 'modifier_mesh' | 'feature';
  affectedRoles: readonly string[];
  mechanismLinks: readonly MechanismNodeId[];
  observability: readonly ParameterObservability[];
  safetyClass: ParameterSafetyClass;
  evidenceStages: {
    existsInBinary: boolean;
    acceptedByCli: boolean;
    forwardedToSlicer: boolean;
    hasExecutableConstraints: boolean;
    hasPhysicalMechanismModel: boolean;
    hasExperimentalVerification: boolean;
  };
  semanticsKnown: boolean;
  confidence: number;
  uncertaintyNote: string | null;
}

export interface ConditionalEdgeEvaluation {
  active: boolean;
  polarity: 'positive' | 'negative' | 'mixed' | 'neutral';
  strength: number;
  uncertainty: 'low' | 'medium' | 'high';
  note: string;
}

export interface ParameterGraphEdge {
  id: string;
  from: string; // e.g. `param:overhang_fan_speed` or `mech:mech_stringing_ooze`
  to: string; // e.g. `mech:mech_overhang_sagging` or `param:layer_height`
  relation: GraphRelationType;
  targetSide?: 'increase' | 'decrease' | 'set' | 'localize' | 'any';
  conditionDescription: string;
  evaluate: (ctx: PrintContext, bundle: ConfigurationTargetBundle) => ConditionalEdgeEvaluation;
}

export interface BackwardMechanismPath {
  mechanismId: MechanismNodeId;
  controllableParameters: Array<{
    parameterKey: string;
    targetScope: PatchTarget;
    recommendedDirection: 'increase' | 'decrease' | 'set' | 'localize';
    strength: number;
    polarity: ConditionalEdgeEvaluation['polarity'];
    uncertainty: ConditionalEdgeEvaluation['uncertainty'];
    companionParams: string[];
    potentialContradictions: string[];
    conditionNote: string;
  }>;
  interactionPairs: Array<{ paramA: string; paramB: string; mechanismId: MechanismNodeId; rationale: string }>;
  missingEvidence: string[];
}

export interface ForwardEffectPrediction {
  parameterKey: string;
  targetScope: PatchTarget;
  proposedValue: ScalarParamValue;
  directEffects: string[];
  secondaryEffects: string[];
  conflicts: string[];
  safetyImplications: string[];
  observability: readonly ParameterObservability[];
  expectedCostDirection: 'increases_cost' | 'decreases_cost' | 'neutral' | 'mixed';
  uncertainty: 'low' | 'medium' | 'high';
}

export interface GraphConstraintPropagationResult {
  valid: boolean;
  violations: Array<{ code: string; parameters: string[]; message: string }>;
  autoClamps: Array<{
    target: PatchTarget;
    parameter: string;
    originalValue: unknown;
    clampedValue: ScalarParamValue;
    reason: string;
  }>;
  derivedMetrics: {
    nozzleMm: number;
    effectiveLineWidthMm: number;
    effectiveLayerHeightMm: number;
    estimatedPeakNominalFlowMm3S: number;
    filamentMaxVolumetricFlowMm3S: number;
    effectiveTipDiaMm: number | null;
    effectiveSupportLineWidthMm: number;
  };
}

export interface ParameterKnowledgeCoverageReport {
  graphVersion: string;
  engineVersion: string;
  discoveredInBinaryCount: number;
  schemaOptionsCount: number;
  canonicalRegistryCount: number;
  totalNodesCount: number;
  forwardedByPipelineCount: number;
  semanticallyModeledCount: number;
  executableConstraintsCount: number;
  physicallyModeledCount: number;
  experimentallyVerifiedCount: number;
  totalEdgesCount: number;
  familiesCovered: ParameterFamily[];
  unknownSemanticCount: number;
}

function numVal(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/%/g, '').trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function boolVal(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function parseWidthMm(val: unknown, nozzleMm: number, fallbackFactor = 1.05): number {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string') {
    const t = val.trim();
    if (t.endsWith('%')) {
      const p = Number(t.slice(0, -1));
      if (Number.isFinite(p) && p > 0) return (nozzleMm * p) / 100;
    }
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return Math.round(nozzleMm * fallbackFactor * 100) / 100;
}

/** Programmatically maps keys verified to pass through `profile-builders.mjs` (`normalizeOrcaMap` + `buildOrcaProfiles`) and `threemf-builder.mjs`. */
const VERIFIED_LOCAL_MODIFIER_KEYS = new Set<string>([
  'layer_height',
  'wall_loops',
  'outer_wall_line_width',
  'inner_wall_line_width',
  'sparse_infill_density',
  'sparse_infill_pattern',
  'outer_wall_speed',
  'inner_wall_speed',
  'top_surface_pattern',
  'only_one_wall_top',
  'precise_outer_wall',
]);

function inferFamilyFromKey(key: string): ParameterFamily {
  if (key.startsWith('zaa_') || key.startsWith('ironing')) return 'surface_refinement_z_contouring';
  if (key.includes('layer_height') || key === 'adaptive_layer_height' || key === 'precise_z_height')
    return 'layer_geometry';
  if (key.includes('line_width') || key.includes('flow_ratio') || key.includes('volumetric'))
    return key.includes('volumetric') ? 'volumetric_flow_limits' : 'extrusion_width_flow';
  if (key === 'wall_generator' || key === 'min_bead_width' || key === 'min_feature_size')
    return 'arachne_thin_feature';
  if (key.startsWith('wall_') || key === 'precise_outer_wall' || key === 'only_one_wall_top')
    return 'wall_generation_ordering';
  if (key.includes('overhang') || key.includes('bridge')) return 'overhang_bridge';
  if (key.includes('retract') || key.includes('wipe') || key.includes('z_hop') || key.includes('pressure_advance'))
    return 'retraction_wipe_travel_pressure';
  if (key.includes('support') || key.startsWith('tree_support')) return 'support_interface';
  if (key.includes('fan') || key.includes('slow_down')) return 'cooling_layer_time';
  if (key.includes('temperature') || key.includes('plate_temp')) return 'nozzle_temperature';
  if (key.includes('infill')) return 'infill';
  if (key.includes('top_shell') || key.includes('bottom_shell') || key.includes('top_surface') || key.includes('bottom_surface'))
    return 'top_bottom_surfaces';
  if (key.includes('speed') || key.includes('acceleration') || key.includes('jerk'))
    return 'motion_speed_accel';
  if (key.includes('compensation') || key.includes('shrink') || key === 'resolution')
    return 'dimensional_compensation';
  if (key.includes('seam') || key.includes('reduce_crossing_wall') || key.includes('travel'))
    return 'seam_travel_placement';
  if (key.includes('toolchange') || key.includes('filament_') || key.includes('prime_tower') || key.includes('flush'))
    return 'multimaterial_constraints';
  return 'unclassified';
}

interface SemanticSpecOverride {
  targetScope: PatchTarget;
  family: ParameterFamily;
  unit: string;
  minValue?: number;
  maxValue?: number;
  enumValues?: readonly string[];
  allowsPercentage?: boolean;
  spatialScope?: ParameterGraphNode['spatialScope'];
  affectedRoles: readonly string[];
  mechanismLinks: readonly MechanismNodeId[];
  observability: readonly ParameterObservability[];
  safetyClass: ParameterSafetyClass;
  hasPhysicalModel?: boolean;
  hasExperimentalVerification?: boolean;
  uncertaintyNote?: string;
}

const CORE_SEMANTIC_OVERRIDES: Record<string, SemanticSpecOverride> = {
  layer_height: {
    targetScope: 'process',
    family: 'layer_geometry',
    unit: 'mm',
    minValue: 0.04,
    maxValue: 0.64,
    spatialScope: 'z_layer_range',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_staircase_discretization', 'mech_geometric_overlap', 'mech_overhang_sagging', 'mech_print_time_cost'],
    observability: ['gcode_command', 'vpqe_surface', 'vpqe_support', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  adaptive_layer_height: {
    targetScope: 'process',
    family: 'local_modifiers_variable_z',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_staircase_discretization', 'mech_localized_z_resolution', 'mech_print_time_cost'],
    observability: ['gcode_command', 'vpqe_surface', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasExperimentalVerification: true,
  },
  outer_wall_line_width: {
    targetScope: 'process',
    family: 'extrusion_width_flow',
    unit: 'mm',
    minValue: 0.16,
    maxValue: 1.4,
    allowsPercentage: true,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['outer wall', 'overhang wall'],
    mechanismLinks: ['mech_geometric_overlap', 'mech_overhang_sagging', 'mech_thin_feature_continuity', 'mech_volumetric_flow_saturation'],
    observability: ['gcode_command', 'vpqe_surface', 'vpqe_support'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  inner_wall_line_width: {
    targetScope: 'process',
    family: 'extrusion_width_flow',
    unit: 'mm',
    minValue: 0.16,
    maxValue: 1.4,
    allowsPercentage: true,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['inner wall'],
    mechanismLinks: ['mech_lateral_anchoring', 'mech_wall_exposure_cavity', 'mech_volumetric_flow_saturation'],
    observability: ['gcode_command', 'vpqe_surface'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  wall_loops: {
    targetScope: 'process',
    family: 'wall_generation_ordering',
    unit: 'count',
    minValue: 1,
    maxValue: 12,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['outer wall', 'inner wall'],
    mechanismLinks: ['mech_wall_exposure_cavity', 'mech_lateral_anchoring', 'mech_print_time_cost', 'mech_material_waste_cost'],
    observability: ['vpqe_surface', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasExperimentalVerification: true,
  },
  wall_sequence: {
    targetScope: 'process',
    family: 'wall_generation_ordering',
    unit: 'enum',
    enumValues: ['inner wall/outer wall', 'outer wall/inner wall', 'inner/outer/inner wall'],
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'inner wall', 'overhang wall'],
    mechanismLinks: ['mech_lateral_anchoring', 'mech_overhang_sagging', 'mech_wall_exposure_cavity'],
    observability: ['vpqe_support', 'vpqe_surface'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  precise_outer_wall: {
    targetScope: 'process',
    family: 'wall_generation_ordering',
    unit: 'boolean',
    spatialScope: 'modifier_mesh',
    affectedRoles: ['outer wall'],
    mechanismLinks: ['mech_wall_exposure_cavity', 'mech_staircase_discretization'],
    observability: ['vpqe_surface'],
    safetyClass: 'safe_process',
  },
  wall_generator: {
    targetScope: 'process',
    family: 'arachne_thin_feature',
    unit: 'enum',
    enumValues: ['classic', 'arachne'],
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'inner wall'],
    mechanismLinks: ['mech_thin_feature_continuity', 'mech_wall_exposure_cavity'],
    observability: ['vpqe_surface', 'gcode_command'],
    safetyClass: 'safe_process',
    hasExperimentalVerification: true,
  },
  min_feature_size: {
    targetScope: 'process',
    family: 'arachne_thin_feature',
    unit: '%',
    minValue: 5,
    maxValue: 80,
    allowsPercentage: true,
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'inner wall'],
    mechanismLinks: ['mech_thin_feature_continuity'],
    observability: ['vpqe_surface', 'gcode_command'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  min_bead_width: {
    targetScope: 'process',
    family: 'arachne_thin_feature',
    unit: '%',
    minValue: 50,
    maxValue: 100,
    allowsPercentage: true,
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'inner wall'],
    mechanismLinks: ['mech_thin_feature_continuity'],
    observability: ['vpqe_surface', 'gcode_command'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  detect_thin_wall: {
    targetScope: 'process',
    family: 'arachne_thin_feature',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'gap infill'],
    mechanismLinks: ['mech_thin_feature_continuity'],
    observability: ['vpqe_surface', 'gcode_command'],
    safetyClass: 'safe_process',
  },
  enable_overhang_speed: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['overhang wall', 'outer wall'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  overhang_1_4_speed: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'mm/s',
    minValue: 10,
    maxValue: 200,
    spatialScope: 'object',
    affectedRoles: ['overhang wall'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging', 'mech_print_time_cost'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  overhang_2_4_speed: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'mm/s',
    minValue: 10,
    maxValue: 150,
    spatialScope: 'object',
    affectedRoles: ['overhang wall'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging', 'mech_print_time_cost'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  overhang_3_4_speed: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'mm/s',
    minValue: 8,
    maxValue: 100,
    spatialScope: 'object',
    affectedRoles: ['overhang wall'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging', 'mech_print_time_cost'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  bridge_speed: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'mm/s',
    minValue: 10,
    maxValue: 150,
    spatialScope: 'object',
    affectedRoles: ['bridge'],
    mechanismLinks: ['mech_bridge_droop', 'mech_thermal_cooling_opportunity'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  bridge_flow: {
    targetScope: 'process',
    family: 'overhang_bridge',
    unit: 'ratio',
    minValue: 0.7,
    maxValue: 1.2,
    spatialScope: 'object',
    affectedRoles: ['bridge'],
    mechanismLinks: ['mech_bridge_droop', 'mech_extrusion_pressure_transient'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  outer_wall_speed: {
    targetScope: 'process',
    family: 'motion_speed_accel',
    unit: 'mm/s',
    minValue: 20,
    maxValue: 400,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['outer wall'],
    mechanismLinks: ['mech_print_time_cost', 'mech_volumetric_flow_saturation', 'mech_thermal_cooling_opportunity'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  inner_wall_speed: {
    targetScope: 'process',
    family: 'motion_speed_accel',
    unit: 'mm/s',
    minValue: 30,
    maxValue: 500,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['inner wall'],
    mechanismLinks: ['mech_print_time_cost', 'mech_volumetric_flow_saturation'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  sparse_infill_speed: {
    targetScope: 'process',
    family: 'motion_speed_accel',
    unit: 'mm/s',
    minValue: 40,
    maxValue: 600,
    spatialScope: 'object',
    affectedRoles: ['sparse infill'],
    mechanismLinks: ['mech_print_time_cost', 'mech_volumetric_flow_saturation'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  travel_speed: {
    targetScope: 'process',
    family: 'seam_travel_placement',
    unit: 'mm/s',
    minValue: 100,
    maxValue: 700,
    spatialScope: 'object',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_print_time_cost'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  reduce_crossing_wall: {
    targetScope: 'process',
    family: 'seam_travel_placement',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_print_time_cost'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  sparse_infill_density: {
    targetScope: 'process',
    family: 'infill',
    unit: '%',
    minValue: 5,
    maxValue: 100,
    allowsPercentage: true,
    spatialScope: 'modifier_mesh',
    affectedRoles: ['sparse infill'],
    mechanismLinks: ['mech_material_waste_cost', 'mech_print_time_cost', 'mech_geometric_overlap'],
    observability: ['canonical_time_material', 'vpqe_surface'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  top_shell_layers: {
    targetScope: 'process',
    family: 'top_bottom_surfaces',
    unit: 'count',
    minValue: 1,
    maxValue: 12,
    spatialScope: 'object',
    affectedRoles: ['top surface', 'internal solid infill'],
    mechanismLinks: ['mech_wall_exposure_cavity', 'mech_material_waste_cost'],
    observability: ['vpqe_surface', 'canonical_time_material'],
    safetyClass: 'safe_process',
  },
  enable_support: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['support', 'support interface'],
    mechanismLinks: ['mech_geometric_overlap', 'mech_material_waste_cost', 'mech_print_time_cost', 'mech_support_interface_separation'],
    observability: ['vpqe_support', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  support_type: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'enum',
    enumValues: ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)'],
    spatialScope: 'object',
    affectedRoles: ['support', 'support interface'],
    mechanismLinks: ['mech_geometric_overlap', 'mech_support_interface_separation', 'mech_material_waste_cost'],
    observability: ['vpqe_support', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasExperimentalVerification: true,
  },
  support_top_z_distance: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'mm',
    minValue: 0.08,
    maxValue: 0.45,
    spatialScope: 'object',
    affectedRoles: ['support interface', 'overhang wall'],
    mechanismLinks: ['mech_support_interface_separation', 'mech_overhang_sagging'],
    observability: ['vpqe_support'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
    hasExperimentalVerification: true,
  },
  support_interface_top_layers: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'count',
    minValue: 0,
    maxValue: 5,
    spatialScope: 'object',
    affectedRoles: ['support interface'],
    mechanismLinks: ['mech_support_interface_separation', 'mech_geometric_overlap'],
    observability: ['vpqe_support', 'canonical_time_material'],
    safetyClass: 'safe_process',
    hasExperimentalVerification: true,
  },
  support_interface_spacing: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'mm',
    minValue: 0,
    maxValue: 1.5,
    spatialScope: 'object',
    affectedRoles: ['support interface'],
    mechanismLinks: ['mech_support_interface_separation', 'mech_geometric_overlap', 'mech_material_waste_cost'],
    observability: ['vpqe_support', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  support_threshold_angle: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'deg',
    minValue: 10,
    maxValue: 60,
    spatialScope: 'object',
    affectedRoles: ['support'],
    mechanismLinks: ['mech_geometric_overlap', 'mech_material_waste_cost', 'mech_print_time_cost'],
    observability: ['vpqe_support', 'canonical_time_material'],
    safetyClass: 'safe_process',
  },
  tree_support_tip_diameter: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'mm',
    minValue: 0.4,
    maxValue: 3.0,
    spatialScope: 'object',
    affectedRoles: ['support'],
    mechanismLinks: ['mech_support_interface_separation'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  tree_support_branch_diameter: {
    targetScope: 'process',
    family: 'support_interface',
    unit: 'mm',
    minValue: 1.0,
    maxValue: 10.0,
    spatialScope: 'object',
    affectedRoles: ['support'],
    mechanismLinks: ['mech_material_waste_cost'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  zaa_enabled: {
    targetScope: 'process',
    family: 'surface_refinement_z_contouring',
    unit: 'boolean',
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'top surface'],
    mechanismLinks: ['mech_staircase_discretization'],
    observability: ['gcode_command', 'vpqe_surface'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
    uncertaintyNote: 'Non-planar nozzle head clearance not modeled from nominal toolpaths',
  },
  zaa_min_z: {
    targetScope: 'process',
    family: 'surface_refinement_z_contouring',
    unit: 'mm',
    minValue: 0.04,
    maxValue: 0.3,
    spatialScope: 'object',
    affectedRoles: ['outer wall', 'top surface'],
    mechanismLinks: ['mech_staircase_discretization', 'mech_overhang_sagging'],
    observability: ['gcode_command', 'vpqe_surface'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  zaa_minimize_perimeter_height: {
    targetScope: 'process',
    family: 'surface_refinement_z_contouring',
    unit: 'deg',
    minValue: 5,
    maxValue: 60,
    spatialScope: 'object',
    affectedRoles: ['outer wall'],
    mechanismLinks: ['mech_staircase_discretization', 'mech_overhang_sagging'],
    observability: ['gcode_command', 'vpqe_surface'],
    safetyClass: 'bounded_quality',
    hasExperimentalVerification: true,
  },
  fan_max_speed: {
    targetScope: 'filament',
    family: 'cooling_layer_time',
    unit: '%',
    minValue: 0,
    maxValue: 100,
    spatialScope: 'global',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging', 'mech_bridge_droop', 'mech_interlayer_bonding'],
    observability: ['gcode_command'],
    safetyClass: 'thermal_or_flow_critical',
    hasPhysicalModel: true,
    uncertaintyNote: 'Fan PWM % does not equal calibrated airflow CFM or heat-transfer coefficient',
  },
  overhang_fan_speed: {
    targetScope: 'filament',
    family: 'cooling_layer_time',
    unit: '%',
    minValue: 0,
    maxValue: 100,
    spatialScope: 'feature',
    affectedRoles: ['overhang wall', 'bridge'],
    mechanismLinks: ['mech_thermal_cooling_opportunity', 'mech_overhang_sagging', 'mech_bridge_droop'],
    observability: ['gcode_command'],
    safetyClass: 'thermal_or_flow_critical',
    hasPhysicalModel: true,
  },
  slow_down_layer_time: {
    targetScope: 'filament',
    family: 'cooling_layer_time',
    unit: 's',
    minValue: 1,
    maxValue: 30,
    spatialScope: 'global',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_heat_accumulation', 'mech_thermal_cooling_opportunity', 'mech_print_time_cost'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  nozzle_temperature: {
    targetScope: 'filament',
    family: 'nozzle_temperature',
    unit: '°C',
    minValue: 170,
    maxValue: 320,
    spatialScope: 'global',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_overhang_sagging', 'mech_interlayer_bonding', 'mech_volumetric_flow_saturation'],
    observability: ['gcode_command'],
    safetyClass: 'thermal_or_flow_critical',
    hasPhysicalModel: true,
    uncertaintyNote: 'Commanded target temp != measured melt pool temperature',
  },
  filament_flow_ratio: {
    targetScope: 'filament',
    family: 'extrusion_width_flow',
    unit: 'ratio',
    minValue: 0.85,
    maxValue: 1.15,
    spatialScope: 'global',
    affectedRoles: ['all_model'],
    mechanismLinks: ['mech_volumetric_flow_saturation', 'mech_overhang_sagging', 'mech_extrusion_pressure_transient'],
    observability: ['gcode_command', 'canonical_time_material'],
    safetyClass: 'thermal_or_flow_critical',
    hasPhysicalModel: true,
  },
  retraction_length: {
    targetScope: 'printer',
    family: 'retraction_wipe_travel_pressure',
    unit: 'mm',
    minValue: 0,
    maxValue: 8,
    spatialScope: 'global',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_extrusion_pressure_transient'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
    uncertaintyNote: 'Physical stringing elimination requires printed verification',
  },
  retraction_speed: {
    targetScope: 'printer',
    family: 'retraction_wipe_travel_pressure',
    unit: 'mm/s',
    minValue: 15,
    maxValue: 100,
    spatialScope: 'global',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_extrusion_pressure_transient'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
  wipe: {
    targetScope: 'printer',
    family: 'retraction_wipe_travel_pressure',
    unit: 'boolean',
    spatialScope: 'global',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  wipe_distance: {
    targetScope: 'printer',
    family: 'retraction_wipe_travel_pressure',
    unit: 'mm',
    minValue: 0,
    maxValue: 5,
    spatialScope: 'global',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_print_time_cost'],
    observability: ['gcode_command'],
    safetyClass: 'safe_process',
    hasPhysicalModel: true,
  },
  z_hop: {
    targetScope: 'printer',
    family: 'retraction_wipe_travel_pressure',
    unit: 'mm',
    minValue: 0,
    maxValue: 2.0,
    spatialScope: 'global',
    affectedRoles: ['travel'],
    mechanismLinks: ['mech_stringing_ooze', 'mech_print_time_cost'],
    observability: ['gcode_command'],
    safetyClass: 'bounded_quality',
    hasPhysicalModel: true,
  },
};

export class ParameterKnowledgeGraph {
  private readonly nodes = new Map<string, ParameterGraphNode>();
  private readonly edges: ParameterGraphEdge[] = [];
  private schemaOptionsCount = 0;

  constructor() {
    this.buildGraph();
  }

  private buildGraph(): void {
    const schemaOptions = this.loadSlicerSchemaOptions();
    this.schemaOptionsCount = Object.keys(schemaOptions).length;

    const capByOpt = new Map(ORCA_253_CAPABILITY_SPECS.map((s) => [s.option, s]));
    const allKeys = new Set<string>([
      ...ORCA_253_DISCOVERED_KEYS,
      ...Object.keys(schemaOptions),
      ...Object.keys(CANONICAL_PARAMETER_REGISTRY),
      ...Object.keys(CORE_SEMANTIC_OVERRIDES),
    ]);

    for (const key of allKeys) {
      const schema = schemaOptions[key];
      const canonical = CANONICAL_PARAMETER_REGISTRY[key];
      const cap = capByOpt.get(key);
      const sem = CORE_SEMANTIC_OVERRIDES[key];

      const rawType = String(schema?.type ?? canonical?.type ?? cap?.type ?? 'string').toLowerCase();
      const dataType: ParameterGraphNode['dataType'] =
        rawType === 'boolean' || rawType === 'cobool'
          ? 'boolean'
          : rawType === 'integer' || rawType === 'coint'
            ? 'integer'
            : rawType === 'enum' || rawType === 'coenum'
              ? 'enum'
              : rawType === 'percent_string' || rawType === 'cofloatOrPercent' || rawType === 'copercent'
                ? 'percent_string'
                : rawType.includes('float') || rawType === 'number'
                  ? 'number'
                  : 'string';

      const inBinary = ORCA_253_DISCOVERED_SET.has(key);
      const semanticsKnown = Boolean(sem || canonical || cap);

      this.nodes.set(key, {
        parameterKey: key,
        targetScope: sem?.targetScope ?? canonical?.scope ?? 'process',
        family: sem?.family ?? inferFamilyFromKey(key),
        dataType,
        unit: sem?.unit ?? canonical?.unit ?? schema?.unit ?? cap?.unit ?? 'none',
        defaultValue: (cap?.defaultValue ?? schema?.defaultValue ?? null) as ScalarParamValue | null,
        minValue: sem?.minValue ?? canonical?.validRange?.[0] ?? cap?.min ?? schema?.min,
        maxValue: sem?.maxValue ?? canonical?.validRange?.[1] ?? cap?.max ?? schema?.max,
        enumValues: sem?.enumValues ?? canonical?.enumValues ?? cap?.enumValues,
        allowsPercentage: sem?.allowsPercentage ?? String(schema?.unit ?? '').includes('%'),
        spatialScope:
          sem?.spatialScope ??
          (cap?.spatialScope === 'z_layer_range_3mf'
            ? 'z_layer_range'
            : cap?.spatialScope === 'object_or_global_process'
              ? 'object'
              : 'global'),
        affectedRoles: sem?.affectedRoles ?? [],
        mechanismLinks: sem?.mechanismLinks ?? [],
        observability: sem?.observability ?? (semanticsKnown ? ['gcode_command'] : ['physical_only_unknown']),
        safetyClass: sem?.safetyClass ?? 'safe_process',
        evidenceStages: {
          existsInBinary: inBinary,
          acceptedByCli: inBinary || Boolean(cap),
          forwardedToSlicer: inBinary || VERIFIED_LOCAL_MODIFIER_KEYS.has(key),
          hasExecutableConstraints: Boolean(sem || canonical || cap),
          hasPhysicalMechanismModel: Boolean(sem?.hasPhysicalModel),
          hasExperimentalVerification: Boolean(sem?.hasExperimentalVerification),
        },
        semanticsKnown,
        confidence: sem?.hasExperimentalVerification ? 0.85 : sem?.hasPhysicalModel ? 0.72 : semanticsKnown ? 0.55 : 0.1,
        uncertaintyNote:
          sem?.uncertaintyNote ?? (semanticsKnown ? null : 'Discovered key without modeled causal semantics (UNKNOWN)'),
      });
    }

    this.buildExecutableEdges();
  }

  private loadSlicerSchemaOptions(): Record<
    string,
    { type?: string; unit?: string; min?: number; max?: number; defaultValue?: unknown }
  > {
    const candidates = [
      path.resolve(__dirname, '../../print-config/data/slicer-schema.json'),
      path.resolve(process.cwd(), 'src/print-config/data/slicer-schema.json'),
      path.resolve(process.cwd(), 'backend/src/print-config/data/slicer-schema.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
          return (parsed?.options ?? {}) as Record<
            string,
            { type?: string; unit?: string; min?: number; max?: number; defaultValue?: unknown }
          >;
        } catch {
          return {};
        }
      }
    }
    return {};
  }

  private buildExecutableEdges(): void {
    const add = (edge: ParameterGraphEdge) => this.edges.push(edge);

    // ---- 1. Cooling & thermal history conditional relationships ----
    add({
      id: 'edge_fan_cooling_overhang',
      from: 'param:overhang_fan_speed',
      to: 'mech:mech_overhang_sagging',
      relation: 'CONDITIONALLY_INFLUENCES',
      targetSide: 'increase',
      conditionDescription: 'Reduces overhang sagging when printer has part-cooling fan & material is not high-warp ABS/ASA',
      evaluate: (ctx) => {
        if (!ctx.printer.coolingCapability.hasPartCoolingFan) {
          return { active: false, polarity: 'neutral', strength: 0, uncertainty: 'low', note: 'Printer has no part cooling fan' };
        }
        const fam = ctx.filament.family.toUpperCase();
        if (fam === 'ABS' || fam === 'ASA' || fam === 'PC') {
          return { active: true, polarity: 'mixed', strength: 0.35, uncertainty: 'high', note: 'High cooling risks warping/delamination in ABS/ASA' };
        }
        return {
          active: true,
          polarity: 'positive',
          strength: fam === 'PLA' ? 0.8 : 0.65,
          uncertainty: 'medium',
          note: 'Higher PWM on overhangs accelerates solidification before droop (uncalibrated heat-transfer coeff)',
        };
      },
    });
    add({
      id: 'edge_fan_max_bonding',
      from: 'param:fan_max_speed',
      to: 'mech:mech_interlayer_bonding',
      relation: 'DECREASES',
      targetSide: 'increase',
      conditionDescription: 'Excess cooling suppresses polymer chain diffusion across layer boundary',
      evaluate: (ctx) => {
        const fam = ctx.filament.family.toUpperCase();
        return {
          active: true,
          polarity: 'negative',
          strength: fam === 'PETG' || fam === 'ABS' ? 0.8 : 0.45,
          uncertainty: 'medium',
          note: `${fam} interlayer adhesion degrades with excessive fan duty`,
        };
      },
    });
    add({
      id: 'edge_nozzle_temp_stringing',
      from: 'param:nozzle_temperature',
      to: 'mech:mech_stringing_ooze',
      relation: 'DECREASES',
      targetSide: 'decrease',
      conditionDescription: 'Lowering nozzle temperature within filament window increases melt viscosity and reduces ooze',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.75,
        uncertainty: 'medium',
        note: 'Lower viscosity sensitivity within OEM temperature bounds',
      }),
    });
    add({
      id: 'edge_nozzle_temp_flow',
      from: 'param:nozzle_temperature',
      to: 'mech:mech_volumetric_flow_saturation',
      relation: 'COMPENSATES_FOR',
      targetSide: 'increase',
      conditionDescription: 'Higher melt temp lowers viscosity and increases safe volumetric melt rate',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.6,
        uncertainty: 'medium',
        note: 'Reduces extrusion backpressure at high speeds',
      }),
    });
    add({
      id: 'edge_slow_layer_heat',
      from: 'param:slow_down_layer_time',
      to: 'mech:mech_heat_accumulation',
      relation: 'DECREASES',
      targetSide: 'increase',
      conditionDescription: 'Increases minimum layer time threshold to allow cooling on small cross-sections',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.7,
        uncertainty: 'medium',
        note: 'Extends layer cooling time when layer duration falls below threshold',
      }),
    });

    // ---- 2. Geometric overhang & bridging mechanisms (Support-Free & Supported) ----
    add({
      id: 'edge_lh_overlap',
      from: 'param:layer_height',
      to: 'mech:mech_geometric_overlap',
      relation: 'INCREASES',
      targetSide: 'decrease',
      conditionDescription: 'Smaller layer height reduces horizontal step-over dx per layer, increasing bead overlap',
      evaluate: (ctx) => ({
        active: true,
        polarity: 'positive',
        strength: ctx.nozzle.diameterMm >= 0.4 ? 0.85 : 0.75,
        uncertainty: 'low',
        note: 'Purely geometric step-over improvement (dx = h * tan(theta)); increases print time',
      }),
    });
    add({
      id: 'edge_width_overlap',
      from: 'param:outer_wall_line_width',
      to: 'mech:mech_geometric_overlap',
      relation: 'INCREASES',
      targetSide: 'increase',
      conditionDescription: 'Wider outer wall bead increases previous-layer contact width w - dx without halving layer count',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.78,
        uncertainty: 'low',
        note: 'Wider bead increases overlap ratio and flow rate demand',
      }),
    });
    add({
      id: 'edge_wall_seq_anchor',
      from: 'param:wall_sequence',
      to: 'mech:mech_lateral_anchoring',
      relation: 'ENABLES',
      targetSide: 'set',
      conditionDescription: 'inner wall/outer wall provides lateral weld shelf before outer overhang contour',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.82,
        uncertainty: 'low',
        note: 'Same-layer lateral anchoring shelf improves overhang stability geometrically',
      }),
    });
    add({
      id: 'edge_overhang_speed_cooling',
      from: 'param:overhang_2_4_speed',
      to: 'mech:mech_overhang_sagging',
      relation: 'DECREASES',
      targetSide: 'decrease',
      conditionDescription: 'Slowing overhang extrusion increases residence time under nozzle cooling airflow',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.72,
        uncertainty: 'medium',
        note: 'Requires enable_overhang_speed=true; amplifies overhang_fan_speed effectiveness',
      }),
    });
    add({
      id: 'edge_overhang_34_sagging',
      from: 'param:overhang_3_4_speed',
      to: 'mech:mech_overhang_sagging',
      relation: 'DECREASES',
      targetSide: 'decrease',
      conditionDescription: 'Slowing severe overhangs (50-75%) lowers melt momentum and extends localized fan residence',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.78,
        uncertainty: 'medium',
        note: 'High impact for steep overhangs when combined with overhang cooling',
      }),
    });
    add({
      id: 'edge_overhang_44_sagging',
      from: 'param:overhang_4_4_speed',
      to: 'mech:mech_overhang_sagging',
      relation: 'DECREASES',
      targetSide: 'decrease',
      conditionDescription: 'Slowing extreme overhangs (>75%) allows thin molten beads to solidify cleanly',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.8,
        uncertainty: 'medium',
        note: 'Targets steepest support-free overhang curls',
      }),
    });
    add({
      id: 'edge_lh_overhang_step',
      from: 'param:layer_height',
      to: 'mech:mech_overhang_sagging',
      relation: 'INCREASES',
      targetSide: 'decrease',
      conditionDescription: 'Thinner layer height reduces per-layer XY overhang step-out (dx = lh * cot(theta)), increasing previous-layer overlap',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.86,
        uncertainty: 'low',
        note: 'Thinner layers shrink step-out geometrically and lower thermal mass per bead',
      }),
    });
    add({
      id: 'edge_temp_overhang_sagging',
      from: 'param:nozzle_temperature',
      to: 'mech:mech_overhang_sagging',
      relation: 'INCREASES',
      targetSide: 'decrease',
      conditionDescription: 'Lower extrusion temperature reduces time above polymer softening temperature on unsupported overhangs',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.65,
        uncertainty: 'medium',
        note: 'Bounded by layer adhesion floor for the filament family',
      }),
    });
    add({
      id: 'edge_overhang_speed_req',
      from: 'param:overhang_2_4_speed',
      to: 'param:enable_overhang_speed',
      relation: 'REQUIRES',
      conditionDescription: 'Overhang speed tiers require enable_overhang_speed enabled',
      evaluate: () => ({ active: true, polarity: 'neutral', strength: 1, uncertainty: 'low', note: 'Companion toggle required' }),
    });
    add({
      id: 'edge_bridge_flow',
      from: 'param:bridge_flow',
      to: 'mech:mech_bridge_droop',
      relation: 'CONDITIONALLY_INFLUENCES',
      targetSide: 'decrease',
      conditionDescription: 'Moderately lower bridge flow (0.85-0.95) increases strand tension across unsupported spans',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.68,
        uncertainty: 'medium',
        note: 'Too low (<0.75) risks snapping; 0.85-0.95 adds axial cooling tension',
      }),
    });
    add({
      id: 'edge_bridge_speed',
      from: 'param:bridge_speed',
      to: 'mech:mech_bridge_droop',
      relation: 'DECREASES',
      targetSide: 'decrease',
      conditionDescription: 'Controlled bridge speed lets cooling fan solidify filament before mid-span sag',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.65, uncertainty: 'medium', note: 'Interacts with bridge_flow and fan' }),
    });

    // ---- 3. Support & Support Interface Relationships ----
    add({
      id: 'edge_enable_support_geo',
      from: 'param:enable_support',
      to: 'mech:mech_geometric_overlap',
      relation: 'INCREASES',
      targetSide: 'set',
      conditionDescription: 'Adds sacrificial support structures below severe overhangs and unanchored islands',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.9,
        uncertainty: 'low',
        note: 'Trades material waste, print time, and underside surface marks for geometric support',
      }),
    });
    add({
      id: 'edge_support_cost',
      from: 'param:enable_support',
      to: 'mech:mech_material_waste_cost',
      relation: 'AFFECTS_COST',
      targetSide: 'set',
      conditionDescription: 'Enabling supports adds sacrificial support material & removal effort',
      evaluate: () => ({ active: true, polarity: 'negative', strength: 0.75, uncertainty: 'low', note: 'Increases support waste & print time' }),
    });
    add({
      id: 'edge_tip_line_width',
      from: 'param:tree_support_tip_diameter',
      to: 'param:support_line_width',
      relation: 'CONSTRAINS',
      conditionDescription: 'OrcaSlicer Print::validate() requires tree_support_tip_diameter >= support_line_width',
      evaluate: () => ({ active: true, polarity: 'neutral', strength: 1, uncertainty: 'low', note: 'Hard C++ validation invariant' }),
    });
    add({
      id: 'edge_branch_tip_width',
      from: 'param:tree_support_branch_diameter',
      to: 'param:tree_support_tip_diameter',
      relation: 'DEPENDS_ON_MACHINE',
      conditionDescription: 'Tree branch diameter scales with nozzle/tip diameter',
      evaluate: () => ({ active: true, polarity: 'neutral', strength: 0.9, uncertainty: 'low', note: '>= 2.2 * tip_diameter' }),
    });
    add({
      id: 'edge_sup_top_z',
      from: 'param:support_top_z_distance',
      to: 'mech:mech_support_interface_separation',
      relation: 'INTERACTS_WITH',
      targetSide: 'decrease',
      conditionDescription: 'Tighter top Z distance improves underside anchoring at cost of harder support breakaway',
      evaluate: () => ({
        active: true,
        polarity: 'mixed',
        strength: 0.8,
        uncertainty: 'medium',
        note: '0.16-0.22mm tighter contact vs 0.25-0.30mm easier removal',
      }),
    });
    add({
      id: 'edge_sup_iface_spacing',
      from: 'param:support_interface_spacing',
      to: 'mech:mech_support_interface_separation',
      relation: 'INTERACTS_WITH',
      targetSide: 'decrease',
      conditionDescription: 'Denser interface spacing increases underside support contact grid',
      evaluate: () => ({
        active: true,
        polarity: 'positive',
        strength: 0.72,
        uncertainty: 'medium',
        note: 'Paired with support_top_z_distance & support_interface_top_layers',
      }),
    });

    // ---- 4. Stringing, Ooze & Extrusion Pressure Control ----
    add({
      id: 'edge_retract_len_ooze',
      from: 'param:retraction_length',
      to: 'mech:mech_stringing_ooze',
      relation: 'CONDITIONALLY_INFLUENCES',
      targetSide: 'increase',
      conditionDescription: 'Increases chamber pressure relief up to extruder architecture limit before clog/void risk rises',
      evaluate: (ctx, bundle) => {
        const cur = numVal(bundle.printer.retraction_length, 0.8);
        const safeCap = ctx.printer.extruderType === 'bowden' ? 6.0 : ctx.filament.isFlexible ? 1.5 : 2.2;
        if (cur >= safeCap) {
          return { active: true, polarity: 'negative', strength: 0.7, uncertainty: 'medium', note: `Retract already near ${safeCap}mm architectural ceiling; further increase risks under-extrusion/clog` };
        }
        return {
          active: true,
          polarity: 'positive',
          strength: ctx.filament.family.toUpperCase() === 'PETG' ? 0.85 : 0.75,
          uncertainty: 'medium',
          note: 'Relieves nozzle pressure during travel within safe extruder limit',
        };
      },
    });
    add({
      id: 'edge_retract_speed_pressure',
      from: 'param:retraction_speed',
      to: 'mech:mech_extrusion_pressure_transient',
      relation: 'AFFECTS_EXTRUSION_PRESSURE',
      targetSide: 'increase',
      conditionDescription: 'Faster snap retraction breaks melt filament thread quicker',
      evaluate: (ctx) => ({
        active: !ctx.filament.isFlexible,
        polarity: ctx.filament.isFlexible ? 'negative' : 'positive',
        strength: 0.65,
        uncertainty: 'medium',
        note: ctx.filament.isFlexible ? 'Fast retract jams flexible TPU' : 'Effective for PLA/PETG',
      }),
    });
    add({
      id: 'edge_wipe_ooze',
      from: 'param:wipe',
      to: 'mech:mech_stringing_ooze',
      relation: 'AMPLIFIES',
      targetSide: 'set',
      conditionDescription: 'Wiping nozzle across inner perimeter bleeds residual melt before open travel',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.65, uncertainty: 'low', note: 'Low-risk anti-ooze companion to retraction' }),
    });
    add({
      id: 'edge_travel_speed_ooze',
      from: 'param:travel_speed',
      to: 'mech:mech_stringing_ooze',
      relation: 'DECREASES',
      targetSide: 'increase',
      conditionDescription: 'Higher non-extruding travel speed reduces dwell time over open gaps',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.6, uncertainty: 'low', note: 'Faster travel also reduces print time' }),
    });
    add({
      id: 'edge_crossing_wall_ooze',
      from: 'param:reduce_crossing_wall',
      to: 'mech:mech_stringing_ooze',
      relation: 'SUBSTITUTES_FOR',
      targetSide: 'set',
      conditionDescription: 'Detours travels inside printed contours to keep ooze internal without retraction increase',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.72, uncertainty: 'low', note: 'Adds minor travel distance to reduce exterior stringing' }),
    });

    // ---- 5. Walls, Arachne, Infill, Staircase & Volumetric Flow ----
    add({
      id: 'edge_arachne_thin',
      from: 'param:wall_generator',
      to: 'mech:mech_thin_feature_continuity',
      relation: 'ENABLES',
      targetSide: 'set',
      conditionDescription: 'Arachne variable perimeter width avoids gaps on thin sections',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.85, uncertainty: 'low', note: 'Often pairs with min_feature_size & min_bead_width' }),
    });
    add({
      id: 'edge_wall_loops_exposure',
      from: 'param:wall_loops',
      to: 'mech:mech_wall_exposure_cavity',
      relation: 'DECREASES',
      targetSide: 'increase',
      conditionDescription: 'Additional perimeters prevent sparse infill/cavity bleed-through on sloped shells',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.8, uncertainty: 'low', note: 'Increases wall material/time proportionally' }),
    });
    add({
      id: 'edge_zaa_staircase',
      from: 'param:zaa_enabled',
      to: 'mech:mech_staircase_discretization',
      relation: 'CONFLICTS_WITH',
      targetSide: 'set',
      conditionDescription: 'Z Contouring non-planar surfacing smooths shallow top slopes (<=25 deg)',
      evaluate: () => ({
        active: true,
        polarity: 'mixed',
        strength: 0.75,
        uncertainty: 'medium',
        note: 'Can increase overhang steps on steep walls unless zaa_min_z >= 0.08 and perimeter angle capped',
      }),
    });
    add({
      id: 'edge_adaptive_lh_staircase',
      from: 'param:adaptive_layer_height',
      to: 'mech:mech_staircase_discretization',
      relation: 'SUBSTITUTES_FOR',
      targetSide: 'set',
      conditionDescription: 'Variable planar layer height refines shallow curves without non-planar nozzle clearance risks',
      evaluate: () => ({ active: true, polarity: 'positive', strength: 0.78, uncertainty: 'low', note: 'Fully planar; preserves nozzle clearance' }),
    });
    add({
      id: 'edge_infill_density_cost',
      from: 'param:sparse_infill_density',
      to: 'mech:mech_material_waste_cost',
      relation: 'AFFECTS_COST',
      targetSide: 'decrease',
      conditionDescription: 'Lower sparse infill cuts material and time; constrained for functional parts',
      evaluate: (ctx) => ({
        active: ctx.purpose !== 'functional' && ctx.purpose !== 'precision_mechanical',
        polarity: ctx.purpose === 'functional' ? 'negative' : 'positive',
        strength: ctx.purpose === 'functional' ? 0.2 : 0.72,
        uncertainty: 'low',
        note: ctx.purpose === 'functional' ? 'Functional load requirement limits infill reduction' : 'Safe cost reduction for decorative/prototype parts',
      }),
    });
    add({
      id: 'edge_speed_volumetric',
      from: 'param:inner_wall_speed',
      to: 'mech:mech_volumetric_flow_saturation',
      relation: 'INCREASES',
      targetSide: 'increase',
      conditionDescription: 'Higher motion speed pushes Q = v * w * h toward hotend melt ceiling',
      evaluate: () => ({ active: true, polarity: 'mixed', strength: 0.8, uncertainty: 'low', note: 'Capped by filament_max_volumetric_speed' }),
    });
    add({
      id: 'edge_local_z_fine',
      from: 'param:layer_height',
      to: 'mech:mech_localized_z_resolution',
      relation: 'AFFECTS_GEOMETRY',
      targetSide: 'localize',
      conditionDescription: '3MF Z-range modifier refines layer height only inside defect Z band; incompatible with tree support in OrcaSlicer',
      evaluate: (_ctx, bundle) => {
        const treeSup = boolVal(bundle.process.enable_support) && String(bundle.process.support_type ?? '').startsWith('tree');
        return {
          active: !treeSup,
          polarity: treeSup ? 'negative' : 'positive',
          strength: treeSup ? 0 : 0.88,
          uncertainty: 'low',
          note: treeSup ? 'OrcaSlicer cannot combine Z-range layer_height modifiers with tree supports' : 'Applies fine Z exclusively inside defect Z region',
        };
      },
    });
  }

  getNode(key: string): ParameterGraphNode | undefined {
    return this.nodes.get(key);
  }

  listNodes(): ParameterGraphNode[] {
    return [...this.nodes.values()];
  }

  getEdges(): readonly ParameterGraphEdge[] {
    return this.edges;
  }

  getCoverageReport(): ParameterKnowledgeCoverageReport {
    const all = this.listNodes();
    const families = new Set<ParameterFamily>();
    let binaryCount = 0;
    let forwardedCount = 0;
    let semanticCount = 0;
    let constraintCount = 0;
    let physicalCount = 0;
    let verifiedCount = 0;
    let unknownCount = 0;
    for (const n of all) {
      if (n.evidenceStages.existsInBinary) binaryCount++;
      if (n.evidenceStages.forwardedToSlicer) forwardedCount++;
      if (n.semanticsKnown) semanticCount++;
      else unknownCount++;
      if (n.evidenceStages.hasExecutableConstraints) constraintCount++;
      if (n.evidenceStages.hasPhysicalMechanismModel) physicalCount++;
      if (n.evidenceStages.hasExperimentalVerification) verifiedCount++;
      if (n.family !== 'unclassified') families.add(n.family);
    }
    return {
      graphVersion: PARAMETER_KNOWLEDGE_GRAPH_VERSION,
      engineVersion: 'OrcaSlicer 2.5.3',
      discoveredInBinaryCount: binaryCount,
      schemaOptionsCount: this.schemaOptionsCount,
      canonicalRegistryCount: Object.keys(CANONICAL_PARAMETER_REGISTRY).length,
      totalNodesCount: all.length,
      forwardedByPipelineCount: forwardedCount,
      semanticallyModeledCount: semanticCount,
      executableConstraintsCount: constraintCount,
      physicallyModeledCount: physicalCount,
      experimentallyVerifiedCount: verifiedCount,
      totalEdgesCount: this.edges.length,
      familiesCovered: [...families],
      unknownSemanticCount: unknownCount,
    };
  }

  /** Backward reasoning: Mechanism -> Controllable parameter primitives + companion constraints + interactions. */
  traverseBackwardFromMechanism(
    mechanismId: MechanismNodeId,
    ctx: PrintContext,
    bundle: ConfigurationTargetBundle,
  ): BackwardMechanismPath {
    const targetRef = `mech:${mechanismId}`;
    const matchedEdges = this.edges.filter((e) => e.to === targetRef);
    const controllableParameters: BackwardMechanismPath['controllableParameters'] = [];
    const missingEvidence: string[] = [];

    if (!ctx.calibration.hasPrinterTunedProfile) {
      missingEvidence.push(`Uncalibrated filament flow/PA/retract (${ctx.calibration.scopeMatch})`);
    }
    if (!ctx.printer.coolingCapability.hasPartCoolingFan && mechanismId === 'mech_thermal_cooling_opportunity') {
      missingEvidence.push('Printer lacks controllable part cooling fan');
    }

    for (const edge of matchedEdges) {
      const paramKey = edge.from.replace(/^param:/, '');
      const node = this.nodes.get(paramKey);
      if (!node?.evidenceStages.forwardedToSlicer) continue;
      const evalRes = edge.evaluate(ctx, bundle);
      if (!evalRes.active) continue;

      const companionParams = this.edges
        .filter((re) => re.from === edge.from && re.relation === 'REQUIRES')
        .map((re) => re.to.replace(/^param:/, ''));

      const potentialContradictions = this.edges
        .filter((ce) => ce.from === edge.from && (ce.relation === 'DECREASES' || ce.relation === 'AFFECTS_COST'))
        .map((ce) => `${ce.relation}:${ce.to.replace(/^(mech|param):/, '')} (${ce.conditionDescription})`);

      controllableParameters.push({
        parameterKey: paramKey,
        targetScope: node.targetScope,
        recommendedDirection: !edge.targetSide || edge.targetSide === 'any' ? 'set' : edge.targetSide,
        strength: evalRes.strength,
        polarity: evalRes.polarity,
        uncertainty: evalRes.uncertainty,
        companionParams,
        potentialContradictions,
        conditionNote: evalRes.note,
      });
    }

    controllableParameters.sort((a, b) => b.strength - a.strength || a.parameterKey.localeCompare(b.parameterKey));

    // Synthesize pairwise interaction hypotheses dynamically from shared mechanism nodes
    const interactionPairs: BackwardMechanismPath['interactionPairs'] = [];
    for (let i = 0; i < Math.min(4, controllableParameters.length); i++) {
      for (let j = i + 1; j < Math.min(4, controllableParameters.length); j++) {
        const a = controllableParameters[i];
        const b = controllableParameters[j];
        if (a.targetScope === b.targetScope || (a.parameterKey !== b.parameterKey)) {
          interactionPairs.push({
            paramA: a.parameterKey,
            paramB: b.parameterKey,
            mechanismId,
            rationale: `${a.parameterKey} and ${b.parameterKey} both modulate ${mechanismId}`,
          });
        }
      }
    }

    return { mechanismId, controllableParameters, interactionPairs, missingEvidence };
  }

  /** Forward reasoning: Intervention -> Expected direct & secondary consequences + conflicts + observability. */
  traverseForwardFromPatch(
    target: PatchTarget,
    parameterKey: string,
    proposedValue: ScalarParamValue,
    bundle: ConfigurationTargetBundle,
    ctx: PrintContext,
  ): ForwardEffectPrediction {
    const node = this.nodes.get(parameterKey);
    const paramRef = `param:${parameterKey}`;
    const outgoing = this.edges.filter((e) => e.from === paramRef);
    const directEffects: string[] = [];
    const secondaryEffects: string[] = [];
    const conflicts: string[] = [];
    const safetyImplications: string[] = [];
    let costVotes = 0;
    let maxUncertainty: 'low' | 'medium' | 'high' = 'low';

    for (const edge of outgoing) {
      const ev = edge.evaluate(ctx, bundle);
      const targetName = edge.to.replace(/^(mech|param):/, '');
      if (edge.relation === 'AFFECTS_COST' || targetName === 'mech_print_time_cost' || targetName === 'mech_material_waste_cost') {
        costVotes += ev.polarity === 'negative' ? -1 : 1;
        secondaryEffects.push(`${edge.relation} ${targetName}: ${ev.note}`);
      } else if (edge.relation === 'CONFLICTS_WITH' || edge.relation === 'CONSTRAINS') {
        conflicts.push(`${edge.relation} ${targetName}: ${edge.conditionDescription}`);
      } else if (edge.relation === 'DECREASES' && targetName === 'mech_interlayer_bonding') {
        secondaryEffects.push(`Tradeoff: ${edge.conditionDescription}`);
      } else {
        directEffects.push(`${edge.relation} ${targetName} (${ev.polarity}, str=${ev.strength.toFixed(2)}): ${ev.note}`);
      }
      if (ev.uncertainty === 'high' || (ev.uncertainty === 'medium' && maxUncertainty === 'low')) {
        maxUncertainty = ev.uncertainty;
      }
    }

    if (node?.safetyClass === 'thermal_or_flow_critical') {
      safetyImplications.push(`${parameterKey} is thermal/flow critical — verify thermal ceiling & volumetric flow rate`);
    }

    return {
      parameterKey,
      targetScope: target,
      proposedValue,
      directEffects,
      secondaryEffects,
      conflicts,
      safetyImplications,
      observability: node?.observability ?? ['gcode_command'],
      expectedCostDirection: costVotes > 0 ? 'decreases_cost' : costVotes < 0 ? 'increases_cost' : 'neutral',
      uncertainty: maxUncertainty,
    };
  }

  /**
   * Executable constraint propagation BEFORE invoking OrcaSlicer:
   * prevents invalid configs (0.8mm tip width, over-flow speed, excessive retract,
   * temp outside hardware limits, and tree-support + local fine-Z incompatibility).
   */
  propagateAndValidateConstraints(
    bundle: ConfigurationTargetBundle,
    ctx: PrintContext,
    layerRanges?: Array<{ minZMm: number; maxZMm: number; overrides: Record<string, ScalarParamValue> }>,
  ): GraphConstraintPropagationResult {
    const violations: GraphConstraintPropagationResult['violations'] = [];
    const autoClamps: GraphConstraintPropagationResult['autoClamps'] = [];

    const nozzleMm = ctx.nozzle.diameterMm;
    const effLh = numVal(bundle.process.layer_height, nozzleMm * 0.5);
    const effLw = parseWidthMm(bundle.process.outer_wall_line_width ?? bundle.process.line_width, nozzleMm, 1.05);
    const supLw = parseWidthMm(bundle.process.support_line_width ?? bundle.process.line_width, nozzleMm, 1.05);

    const minLh = Math.max(0.04, Math.round(nozzleMm * 0.18 * 100) / 100);
    const maxLh = Math.round(nozzleMm * 0.78 * 100) / 100;
    if (effLh < minLh || effLh > maxLh) {
      violations.push({
        code: 'LAYER_HEIGHT_NOZZLE_OUT_OF_RANGE',
        parameters: ['layer_height', 'nozzle_diameter'],
        message: `layer_height ${effLh}mm outside safe nozzle range [${minLh}, ${maxLh}]mm for ${nozzleMm}mm nozzle`,
      });
    }

    const outerSpd = numVal(bundle.process.outer_wall_speed, 120);
    const innerSpd = numVal(bundle.process.inner_wall_speed, 180);
    const infillSpd = numVal(bundle.process.sparse_infill_speed, 200);
    const peakSpd = Math.max(outerSpd, innerSpd, infillSpd);
    const maxVol = numVal(bundle.filament.filament_max_volumetric_speed, ctx.printer.hotendMaxVolumetricMm3S);
    const peakFlow = Math.round(peakSpd * effLw * effLh * 100) / 100;

    if (peakFlow > maxVol * 1.15) {
      const safeMaxSpeed = Math.max(20, Math.floor((maxVol * 0.95) / Math.max(0.05, effLw * effLh)));
      for (const spdKey of ['sparse_infill_speed', 'inner_wall_speed', 'outer_wall_speed'] as const) {
        const curSpd = numVal(bundle.process[spdKey], 0);
        if (curSpd > safeMaxSpeed) {
          autoClamps.push({
            target: 'process',
            parameter: spdKey,
            originalValue: curSpd,
            clampedValue: safeMaxSpeed,
            reason: `Volumetric flow limit (${peakFlow.toFixed(1)} > ${maxVol} mm3/s): clamped ${spdKey} to ${safeMaxSpeed} mm/s`,
          });
        }
      }
    }

    // Nozzle thermal validation
    const nTemp = numVal(bundle.filament.nozzle_temperature, 210);
    const lowTemp = numVal(bundle.filament.nozzle_temperature_range_low, 175);
    const highTemp = Math.min(
      ctx.printer.hotendMaxTempC,
      numVal(bundle.filament.nozzle_temperature_range_high, ctx.printer.hotendMaxTempC),
    );
    if (nTemp < lowTemp - 5 || nTemp > highTemp + 5) {
      violations.push({
        code: 'NOZZLE_TEMP_OUT_OF_FILAMENT_OR_HOTEND_ENVELOPE',
        parameters: ['nozzle_temperature'],
        message: `nozzle_temperature=${nTemp}°C outside safe window [${lowTemp}, ${highTemp}]°C`,
      });
    }

    // Extruder retraction architecture bounds
    const retractLen = numVal(bundle.printer.retraction_length ?? bundle.filament.filament_retraction_length, 0.8);
    const maxSafeRetract =
      ctx.printer.extruderType === 'bowden' ? 7.5 : ctx.filament.isFlexible ? 1.8 : 2.8;
    if (retractLen > maxSafeRetract) {
      violations.push({
        code: 'RETRACTION_EXCEEDS_EXTRUDER_ARCHITECTURE_LIMIT',
        parameters: ['retraction_length'],
        message: `retraction_length=${retractLen}mm exceeds safe limit ${maxSafeRetract}mm for ${ctx.printer.extruderType}`,
      });
    }

    // OrcaSlicer Tree Support nozzle-tip validation
    const supOn = boolVal(bundle.process.enable_support);
    const supType = String(bundle.process.support_type ?? '').toLowerCase();
    let effTip: number | null = null;
    if (supOn && supType.startsWith('tree')) {
      const tip = numVal(bundle.process.tree_support_tip_diameter, 0.8);
      if (tip < supLw) {
        const safeTip = Math.round(Math.max(supLw + 0.05, nozzleMm * 1.15) * 100) / 100;
        autoClamps.push({
          target: 'process',
          parameter: 'tree_support_tip_diameter',
          originalValue: tip,
          clampedValue: safeTip,
          reason: `OrcaSlicer Print::validate() requires tree_support_tip_diameter >= support_line_width (${supLw.toFixed(2)}mm)`,
        });
        effTip = safeTip;
      } else {
        effTip = tip;
      }
      if (boolVal(bundle.process.zaa_enabled)) {
        violations.push({
          code: 'ZAA_TREE_SUPPORT_CONFLICT',
          parameters: ['zaa_enabled', 'support_type'],
          message: 'Z Contouring (zaa_enabled) is incompatible with tree support in OrcaSlicer 2.5.3',
        });
      }
      if (layerRanges?.some((r) => r.overrides.layer_height !== undefined)) {
        violations.push({
          code: 'ORCA_INCOMPATIBLE_LOCAL_LAYER_HEIGHT_WITH_TREE_SUPPORT',
          parameters: ['layerRanges.layer_height', 'support_type'],
          message: 'OrcaSlicer rejects Z-range layer_height modifiers when tree support is active',
        });
      }
    }

    // Hardware fan existence check
    const auxFan = numVal(bundle.filament.additional_cooling_fan_speed, 0);
    if (auxFan > 0 && !ctx.printer.coolingCapability.hasAuxFan) {
      violations.push({
        code: 'AUX_FAN_UNSUPPORTED_ON_HARDWARE',
        parameters: ['additional_cooling_fan_speed'],
        message: 'Hardware context reports hasAuxFan=false',
      });
    }

    return {
      valid: violations.length === 0,
      violations,
      autoClamps,
      derivedMetrics: {
        nozzleMm,
        effectiveLineWidthMm: effLw,
        effectiveLayerHeightMm: effLh,
        estimatedPeakNominalFlowMm3S: peakFlow,
        filamentMaxVolumetricFlowMm3S: maxVol,
        effectiveTipDiaMm: effTip,
        effectiveSupportLineWidthMm: supLw,
      },
    };
  }

  /**
   * Generates multi-level continuous & discrete candidate values directly from the graph node's
   * domain, unit semantics, nozzle/extruder constraints, and optional RAG hints — omitting values
   * canonically equal to `currentCfg`.
   */
  getCandidateValuesForParameter(
    paramKey: string,
    direction: 'increase' | 'decrease' | 'set' | 'localize' | 'explore',
    currentCfg: ConfigurationTargetBundle,
    ctx: PrintContext,
    preferredRagValues: ScalarParamValue[] = [],
  ): Array<{ target: PatchTarget; value: ScalarParamValue; note: string }> {
    const node = this.nodes.get(paramKey);
    if (!node) return [];
    const target = node.targetScope;
    const curRaw = currentCfg[target]?.[paramKey];
    const nozzleMm = ctx.nozzle.diameterMm;
    const matFam = ctx.filament.family.toUpperCase();
    const out: Array<{ target: PatchTarget; value: ScalarParamValue; note: string }> = [];
    const seen = new Set<string>();

    const pushVal = (val: ScalarParamValue, note: string) => {
      if (canonicalValuesEqual(paramKey, val, curRaw, node)) return;
      const canon = canonicalizeScalarValue(paramKey, val, node);
      if (canon === null) return;
      const key = `${typeof canon}:${String(canon)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ target, value: val, note });
    };

    const roundMm = (v: number) => Math.round(v * 100) / 100;

    if (node.dataType === 'boolean' || BOOLEAN_LIKE_PARAM_KEYS.has(paramKey)) {
      const curBool = Boolean(canonicalizeScalarValue(paramKey, curRaw, node));
      if (direction === 'set' || !curBool) {
        if (!curBool) pushVal(paramKey.startsWith('zaa_') ? 1 : true, `enable ${paramKey}`);
      } else {
        pushVal(paramKey.startsWith('zaa_') ? 0 : false, `disable ${paramKey}`);
      }
      return out;
    }

    if (node.dataType === 'enum' && node.enumValues) {
      const curWallLoops = numVal(currentCfg.process.wall_loops, 2);
      for (const opt of node.enumValues) {
        // 'inner-outer-inner wall' produces identical 2-wall toolpaths to 'inner wall/outer wall' when wall_loops < 3
        if (paramKey === 'wall_sequence' && opt === 'inner-outer-inner wall' && curWallLoops < 3) {
          continue;
        }
        if (!canonicalValuesEqual(paramKey, opt, curRaw, node)) {
          pushVal(opt, `switch ${paramKey} -> ${opt}`);
        }
      }
      return out;
    }

    const curNum = numVal(curRaw, numVal(node.defaultValue, 0));
    const minB = node.minValue ?? curNum * 0.4;
    const maxB = node.maxValue ?? curNum * 1.8;
    const clampBound = (v: number) => Math.max(minB, Math.min(maxB, v));
    const wantsPct = node.allowsPercentage && String(curRaw ?? '').includes('%');
    const fmtVal = (v: number): ScalarParamValue => {
      const n = node.unit === '%' || node.unit === 'mm/s' || node.unit === 'count' || node.unit === '°C'
        ? Math.round(clampBound(v))
        : roundMm(clampBound(v));
      return wantsPct ? `${n}%` : n;
    };

    for (const pv of preferredRagValues.slice(0, 2)) {
      const pn = Number(String(pv).replace(/%/g, ''));
      if (Number.isFinite(pn) && pn >= minB && pn <= maxB) {
        pushVal(fmtVal(pn), `RAG-preferred ${paramKey}=${pn}`);
      }
    }

    if (paramKey === 'layer_height') {
      const minNoz = Math.max(0.08, roundMm(nozzleMm * 0.25));
      if (direction === 'decrease' || direction === 'explore') {
        for (const f of [0.8, 0.65, 0.5]) {
          const lh = roundMm(Math.max(minNoz, curNum * f));
          if (lh < curNum - 0.01) pushVal(lh, `finer layer_height ${curNum}->${lh}mm`);
        }
      }
      if (direction === 'increase' || direction === 'explore') {
        const thicker = roundMm(Math.min(nozzleMm * 0.72, Math.max(curNum + 0.04, curNum * 1.25)));
        if (thicker > curNum + 0.01) pushVal(thicker, `faster layer_height ${curNum}->${thicker}mm`);
      }
    } else if (paramKey === 'outer_wall_line_width' || paramKey === 'inner_wall_line_width') {
      for (const factor of [1.15, 1.28, 1.4, 0.95]) {
        const w = roundMm(Math.max(nozzleMm * 0.88, nozzleMm * factor));
        if (Math.abs(w - curNum) > 0.02) pushVal(w, `bead width ${curNum}->${w}mm`);
      }
    } else if (paramKey === 'nozzle_temperature') {
      const low = Math.max(180, numVal(currentCfg.filament.nozzle_temperature_range_low, matFam === 'PLA' ? 190 : 220));
      const high = Math.min(ctx.printer.hotendMaxTempC, numVal(currentCfg.filament.nozzle_temperature_range_high, matFam === 'PLA' ? 235 : 265));
      for (const delta of [-10, -18, 8]) {
        const t = Math.round(Math.max(low, Math.min(high, curNum + delta)));
        if (t !== Math.round(curNum)) pushVal(t, `nozzle_temperature ${curNum}->${t}°C`);
      }
    } else if (paramKey === 'overhang_fan_speed' || paramKey === 'fan_max_speed' || paramKey === 'fan_min_speed') {
      if (ctx.printer.coolingCapability.hasPartCoolingFan) {
        for (const targetPct of [85, 100, 60]) {
          const v = Math.max(minB, Math.min(100, targetPct));
          if (Math.abs(v - curNum) >= 5) pushVal(Math.round(v), `fan ${paramKey}=${v}%`);
        }
      }
    } else if (paramKey === 'retraction_length') {
      const maxRet = ctx.printer.extruderType === 'bowden' ? 5.5 : ctx.filament.isFlexible ? 1.4 : 2.0;
      const steps = ctx.printer.extruderType === 'bowden' ? [1.0, 2.0, -0.5] : [0.3, 0.6, -0.2];
      for (const d of steps) {
        const v = roundMm(Math.max(0.2, Math.min(maxRet, curNum + d)));
        if (Math.abs(v - curNum) >= 0.08) pushVal(v, `retraction_length ${curNum}->${v}mm`);
      }
    } else if (paramKey === 'retraction_speed') {
      for (const d of [15, -10]) {
        const v = Math.round(clampBound(curNum + d));
        if (Math.abs(v - curNum) >= 3) pushVal(v, `retraction_speed ${curNum}->${v}mm/s`);
      }
    } else if (paramKey === 'wall_loops') {
      for (const d of [1, 2, -1]) {
        const v = Math.round(clampBound(curNum + d));
        if (v >= 1 && v !== Math.round(curNum)) pushVal(v, `wall_loops ${curNum}->${v}`);
      }
    } else if (paramKey === 'sparse_infill_density') {
      for (const targetPct of [10, 8, 25, 35]) {
        if (Math.abs(targetPct - curNum) >= 3) pushVal(`${targetPct}%`, `infill ${curNum}%->${targetPct}%`);
      }
    } else if (paramKey.includes('speed')) {
      const mults =
        direction === 'decrease'
          ? [0.72, 0.52, 0.38]
          : direction === 'increase'
            ? [1.22, 1.42]
            : [0.7, 1.25];
      for (const m of mults) {
        const v = Math.round(clampBound(curNum * m));
        if (Math.abs(v - curNum) >= 4) pushVal(v, `${paramKey} ${curNum}->${v}mm/s`);
      }
    } else {
      // Generic continuous domain bracket from node metadata
      const span = Math.max(0.05, maxB - minB);
      const step = Math.max(span * 0.15, Math.abs(curNum) * 0.15);
      if (direction === 'decrease' || direction === 'explore') pushVal(fmtVal(curNum - step), `decrease ${paramKey}`);
      if (direction === 'increase' || direction === 'explore') pushVal(fmtVal(curNum + step), `increase ${paramKey}`);
      if (direction === 'decrease' || direction === 'explore') pushVal(fmtVal(curNum - step * 2), `strong decrease ${paramKey}`);
    }
    return out;
  }
}
