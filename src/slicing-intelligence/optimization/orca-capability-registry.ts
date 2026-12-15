/** Tag-pinned schema evidence. Runtime acceptance is recorded per experiment, never inferred from this table. */
export const ORCA_CAPABILITY_REGISTRY_VERSION = '0.2.0';
export const ORCA_CAPABILITY_ENGINE = 'OrcaSlicer 2.5.3';
export const ORCA_SCHEMA_SOURCE =
  'https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.3/src/libslic3r/PrintConfig.cpp#L4799-L4831';

export type CapabilityFamilyId =
  | 'z_contouring'
  | 'arachne'
  | 'wall_sequence'
  | 'variable_line_width'
  | 'adaptive_layer_height'
  | 'local_fine_z'
  | 'overhang_bridge'
  | 'support_interface'
  | 'ironing'
  | 'feature_speed'
  | 'spatial_modifiers';

export interface OrcaCapabilitySpec {
  family: CapabilityFamilyId;
  option: string;
  type: 'boolean' | 'number' | 'enum' | 'scene_modifier';
  defaultValue: boolean | number | string;
  min?: number;
  max?: number;
  enumValues?: readonly string[];
  unit?: string;
  spatialScope:
    | 'global_process_only_verified'
    | 'object_or_global_process'
    | 'z_layer_range_3mf'
    | 'scene_modifier_3mf';
  schemaPinnedTo253: boolean;
}

export const ORCA_253_CAPABILITY_SPECS: readonly OrcaCapabilitySpec[] = [
  // 1. Z Contouring (verified upstream OrcaSlicer 2.5.3)
  {
    family: 'z_contouring',
    option: 'zaa_enabled',
    type: 'boolean',
    defaultValue: false,
    spatialScope: 'global_process_only_verified',
    schemaPinnedTo253: true,
  },
  {
    family: 'z_contouring',
    option: 'zaa_min_z',
    type: 'number',
    defaultValue: 0.05,
    min: 0,
    max: 100,
    unit: 'mm',
    spatialScope: 'global_process_only_verified',
    schemaPinnedTo253: true,
  },
  {
    family: 'z_contouring',
    option: 'zaa_minimize_perimeter_height',
    type: 'number',
    defaultValue: 35,
    min: 0,
    max: 90,
    unit: 'degrees',
    spatialScope: 'global_process_only_verified',
    schemaPinnedTo253: true,
  },
  {
    family: 'z_contouring',
    option: 'zaa_dont_alternate_fill_direction',
    type: 'boolean',
    defaultValue: false,
    spatialScope: 'global_process_only_verified',
    schemaPinnedTo253: true,
  },
  // 2. Arachne variable-width wall generator
  {
    family: 'arachne',
    option: 'wall_generator',
    type: 'enum',
    defaultValue: 'classic',
    enumValues: ['classic', 'arachne'],
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'arachne',
    option: 'min_bead_width',
    type: 'number',
    defaultValue: 85,
    min: 50,
    max: 100,
    unit: '%',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'arachne',
    option: 'min_feature_size',
    type: 'number',
    defaultValue: 25,
    min: 5,
    max: 100,
    unit: '%',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 3. Wall sequence & outer wall precision
  {
    family: 'wall_sequence',
    option: 'wall_sequence',
    type: 'enum',
    defaultValue: 'inner wall/outer wall',
    enumValues: ['inner wall/outer wall', 'outer wall/inner wall', 'inner/outer/inner wall'],
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'wall_sequence',
    option: 'precise_outer_wall',
    type: 'boolean',
    defaultValue: false,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 4. Variable line width
  {
    family: 'variable_line_width',
    option: 'outer_wall_line_width',
    type: 'number',
    defaultValue: 0.42,
    min: 0.15,
    max: 1.6,
    unit: 'mm',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'variable_line_width',
    option: 'inner_wall_line_width',
    type: 'number',
    defaultValue: 0.45,
    min: 0.15,
    max: 1.6,
    unit: 'mm',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'variable_line_width',
    option: 'top_surface_line_width',
    type: 'number',
    defaultValue: 0.42,
    min: 0.15,
    max: 1.6,
    unit: 'mm',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 5. Adaptive layer height
  {
    family: 'adaptive_layer_height',
    option: 'enable_adaptive_layer_height',
    type: 'boolean',
    defaultValue: false,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 6. Local Fine Z (3MF layerRanges)
  {
    family: 'local_fine_z',
    option: 'layer_ranges.layer_height',
    type: 'scene_modifier',
    defaultValue: 0.12,
    min: 0.04,
    max: 0.6,
    unit: 'mm',
    spatialScope: 'z_layer_range_3mf',
    schemaPinnedTo253: true,
  },
  // 7. Overhang & bridge parameters
  {
    family: 'overhang_bridge',
    option: 'detect_overhang_wall',
    type: 'boolean',
    defaultValue: true,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'overhang_bridge',
    option: 'overhang_2_4_speed',
    type: 'number',
    defaultValue: 50,
    min: 5,
    max: 200,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'overhang_bridge',
    option: 'overhang_3_4_speed',
    type: 'number',
    defaultValue: 30,
    min: 5,
    max: 200,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'overhang_bridge',
    option: 'overhang_4_4_speed',
    type: 'number',
    defaultValue: 10,
    min: 5,
    max: 200,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'overhang_bridge',
    option: 'bridge_speed',
    type: 'number',
    defaultValue: 50,
    min: 5,
    max: 200,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'overhang_bridge',
    option: 'bridge_flow',
    type: 'number',
    defaultValue: 0.95,
    min: 0.5,
    max: 1.5,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 8. Support & support interfaces
  {
    family: 'support_interface',
    option: 'enable_support',
    type: 'boolean',
    defaultValue: false,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'support_interface',
    option: 'support_type',
    type: 'enum',
    defaultValue: 'tree(auto)',
    enumValues: ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)'],
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'support_interface',
    option: 'support_top_z_distance',
    type: 'number',
    defaultValue: 0.2,
    min: 0,
    max: 1.0,
    unit: 'mm',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'support_interface',
    option: 'support_interface_top_layers',
    type: 'number',
    defaultValue: 2,
    min: 0,
    max: 6,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'support_interface',
    option: 'support_interface_spacing',
    type: 'number',
    defaultValue: 0.5,
    min: 0,
    max: 2.0,
    unit: 'mm',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 9. Ironing
  {
    family: 'ironing',
    option: 'ironing_type',
    type: 'enum',
    defaultValue: 'no ironing',
    enumValues: ['no ironing', 'top', 'topmost', 'all solid'],
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'ironing',
    option: 'ironing_flow',
    type: 'number',
    defaultValue: 10,
    min: 5,
    max: 35,
    unit: '%',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'ironing',
    option: 'ironing_speed',
    type: 'number',
    defaultValue: 30,
    min: 5,
    max: 150,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 10. Feature-specific speed & wall loops
  {
    family: 'feature_speed',
    option: 'outer_wall_speed',
    type: 'number',
    defaultValue: 120,
    min: 10,
    max: 500,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'feature_speed',
    option: 'inner_wall_speed',
    type: 'number',
    defaultValue: 180,
    min: 10,
    max: 600,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'feature_speed',
    option: 'top_surface_speed',
    type: 'number',
    defaultValue: 150,
    min: 10,
    max: 400,
    unit: 'mm/s',
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  {
    family: 'feature_speed',
    option: 'wall_loops',
    type: 'number',
    defaultValue: 2,
    min: 1,
    max: 10,
    spatialScope: 'object_or_global_process',
    schemaPinnedTo253: true,
  },
  // 11. Spatial modifiers (3MF)
  {
    family: 'spatial_modifiers',
    option: 'scene_parts.modifier_volume',
    type: 'scene_modifier',
    defaultValue: 'none',
    spatialScope: 'scene_modifier_3mf',
    schemaPinnedTo253: true,
  },
] as const;

export interface GeneralCapabilityObservation {
  registryVersion: string;
  engineVersion: string | null;
  family: CapabilityFamilyId;
  option: string;
  /** Stage 1: Parameter exists in pinned OrcaSlicer 2.5.3 schema */
  schemaExists: boolean;
  /** Stage 2: Executable accepted parameter without rejecting/failing slice */
  executableAccepted: 'observed' | 'unknown';
  /** Stage 3: Parameter appears with matching value in effective G-code config */
  effectiveConfigMatches: 'observed' | 'mismatch' | 'unknown';
  /** Stage 4: Parameter produced intended toolpath effect (distinct from footer match) */
  intendedEffect: 'observed' | 'not_observed' | 'unknown';
  /** Stage 5: Hardware context compatibility (UNKNOWN unless explicitly verified) */
  hardwareCompatibility: 'compatible' | 'incompatible' | 'UNKNOWN';
  spatialScope: OrcaCapabilitySpec['spatialScope'];
}

function normalizeSpecValue(spec: OrcaCapabilitySpec, value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (spec.type === 'boolean') {
    if (value === true || value === 1 || value === '1' || value === 'true') return 1;
    if (value === false || value === 0 || value === '0' || value === 'false') return 0;
    return null;
  }
  if (spec.type === 'number') {
    const raw = typeof value === 'string' ? value.replace(/%/g, '').trim() : value;
    if (raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    if (spec.min !== undefined && n < spec.min) return null;
    if (spec.max !== undefined && n > spec.max) return null;
    return Math.round(n * 10000) / 10000;
  }
  if (spec.type === 'enum') {
    const s = String(value).trim().toLowerCase();
    if (!s) return null;
    if (spec.enumValues && !spec.enumValues.map((v) => v.toLowerCase()).includes(s)) return null;
    return s;
  }
  return String(value);
}

/**
 * Evaluates the 5-stage capability observation matrix across all pinned OrcaSlicer 2.5.3
 * capabilities present in a slicing experiment's requested vs effective config.
 */
export function observeOrca253Capabilities(input: {
  engineVersion: string | null;
  sliceSucceeded: boolean;
  requested: Record<string, unknown>;
  effective: Record<string, unknown>;
  observedToolpathEffects?: Partial<Record<string, 'observed' | 'not_observed'>>;
  hardwareCompatibilityByFamily?: Partial<
    Record<CapabilityFamilyId, 'compatible' | 'incompatible' | 'UNKNOWN'>
  >;
}): GeneralCapabilityObservation[] {
  const pinned = input.engineVersion === ORCA_CAPABILITY_ENGINE;
  const out: GeneralCapabilityObservation[] = [];

  for (const spec of ORCA_253_CAPABILITY_SPECS) {
    if (spec.type === 'scene_modifier') continue;
    if (input.requested[spec.option] === undefined && input.effective[spec.option] === undefined) continue;
    const reqVal = normalizeSpecValue(spec, input.requested[spec.option]);
    const effVal = normalizeSpecValue(spec, input.effective[spec.option]);
    const matches = reqVal !== null && effVal !== null && reqVal === effVal;
    const accepted = pinned && input.sliceSucceeded && reqVal !== null;
    const effect = input.observedToolpathEffects?.[spec.option] ?? 'unknown';
    const hwCompat = input.hardwareCompatibilityByFamily?.[spec.family] ?? 'UNKNOWN';

    out.push({
      registryVersion: ORCA_CAPABILITY_REGISTRY_VERSION,
      engineVersion: input.engineVersion,
      family: spec.family,
      option: spec.option,
      schemaExists: pinned && spec.schemaPinnedTo253,
      executableAccepted: accepted ? 'observed' : 'unknown',
      effectiveConfigMatches: !pinned || reqVal === null ? 'unknown' : matches ? 'observed' : 'mismatch',
      intendedEffect: accepted && matches ? effect : 'unknown',
      hardwareCompatibility: hwCompat,
      spatialScope: spec.spatialScope,
    });
  }
  return out;
}

export const ZAA_OPTIONS = {
  zaa_enabled: { type: 'boolean', default: false },
  zaa_min_z: { type: 'number', default: 0.05, min: 0, max: 100, unit: 'mm' },
  zaa_minimize_perimeter_height: { type: 'number', default: 35, min: 0, max: 90, unit: 'degrees' },
  zaa_dont_alternate_fill_direction: { type: 'boolean', default: false },
} as const;
export type ZaaOption = keyof typeof ZAA_OPTIONS;
export const ZAA_KEYS = Object.keys(ZAA_OPTIONS) as ZaaOption[];

export interface CapabilityObservation {
  registryVersion: string;
  engineVersion: string | null;
  option: ZaaOption;
  schemaExists: boolean;
  executableAccepted: 'observed' | 'unknown';
  effectiveConfigMatches: 'observed' | 'mismatch' | 'unknown';
  /** Footer values and changed hashes alone cannot establish the intended effect. */
  intendedEffect: 'observed' | 'not_observed' | 'unknown';
  hardwareCompatibility: 'UNKNOWN';
  spatialScope: 'global_process_only_verified';
  productionEligible: false;
}

function schemaValue(key: ZaaOption, value: unknown): number | null {
  const spec = ZAA_OPTIONS[key];
  if (spec.type === 'boolean') {
    if (value === true || value === 1 || value === '1') return 1;
    if (value === false || value === 0 || value === '0') return 0;
    return null;
  }
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= spec.min && number <= spec.max ? number : null;
}

export function observeZaaCapabilities(input: {
  engineVersion: string | null;
  sliceSucceeded: boolean;
  requested: Record<string, unknown>;
  effective: Record<string, unknown>;
  /** Supply only from a matched fixture/context with complete decoding. */
  matchedMotion?: {
    baselineEnabled: boolean;
    baselineNonPlanarSegments: number;
    candidateNonPlanarSegments: number;
    baselineToolpathHash: string;
    candidateToolpathHash: string;
  };
}): CapabilityObservation[] {
  const pinned = input.engineVersion === ORCA_CAPABILITY_ENGINE;
  return ZAA_KEYS.map((option) => {
    const requested = schemaValue(option, input.requested[option]);
    const effective = schemaValue(option, input.effective[option]);
    const matches = requested !== null && effective !== null && requested === effective;
    const accepted = pinned && input.sliceSucceeded && requested !== null;
    let intendedEffect: CapabilityObservation['intendedEffect'] = 'unknown';
    const motion = input.matchedMotion;
    if (
      option === 'zaa_enabled' &&
      accepted &&
      matches &&
      requested === 1 &&
      motion &&
      !motion.baselineEnabled
    ) {
      intendedEffect =
        motion.candidateNonPlanarSegments > motion.baselineNonPlanarSegments &&
        motion.baselineToolpathHash !== motion.candidateToolpathHash
          ? 'observed'
          : 'not_observed';
    }
    return {
      registryVersion: ORCA_CAPABILITY_REGISTRY_VERSION,
      engineVersion: input.engineVersion,
      option,
      schemaExists: pinned,
      executableAccepted: accepted ? 'observed' : 'unknown',
      effectiveConfigMatches: !pinned || requested === null ? 'unknown' : matches ? 'observed' : 'mismatch',
      intendedEffect,
      hardwareCompatibility: 'UNKNOWN',
      spatialScope: 'global_process_only_verified',
      productionEligible: false,
    };
  });
}

/** Explicit audit backlog: no automatic candidate may treat these as verified by the ZAA tests. */
export const ORCA_CAPABILITIES_PENDING_EFFECT_VERIFICATION = [
  'adaptive_layer_height',
  'variable_layer_height',
  'local_fine_z',
  'arachne',
  'classic_walls',
  'variable_width',
  'wall_sequence',
  'overhang_parameters',
  'bridge_parameters',
  'support_generation',
  'support_interface',
  'ironing',
  'seam',
  'feature_speed',
  'feature_acceleration',
  'cooling',
  'volumetric_limits',
  'object_modifiers',
  'z_range_modifiers',
  'xy_spatial_modifiers',
] as const;
