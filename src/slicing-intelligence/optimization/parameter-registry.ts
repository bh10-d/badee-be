import type { PatchTarget } from '../configuration/patch-provenance';

/**
 * Canonical Parameter Registry (Master Plan V2 — Phase 8.4).
 *
 * Single source of truth for slicer parameter metadata, cross-slicer mapping,
 * valid bounds, conditional dependencies, calibration sensitivity, and
 * optimization eligibility.
 *
 * Prevents AI reasoning and advisors from inventing unsupported keys or
 * mutating hardware/governance fields that OrcaSlicer or the worker rejects.
 */

export type ParameterValueType = 'number' | 'integer' | 'boolean' | 'enum' | 'percent_string' | 'string';

export type ParameterUnit =
  | 'mm'
  | 'mm/s'
  | 'mm/s²'
  | 'mm³/s'
  | '°C'
  | '%'
  | 'deg'
  | 's'
  | 'count'
  | 'ratio'
  | 'g/cm³'
  | 'none';

export interface ParameterDependency {
  parameter: string;
  requirement: string;
}

export interface CanonicalParameterSpec {
  canonicalKey: string;
  slicerKeys: {
    orca: string | null;
    bambu?: string | null;
    prusa?: string | null;
    cura?: string | null;
  };
  type: ParameterValueType;
  unit: ParameterUnit;
  scope: PatchTarget;
  validRange?: [number, number];
  enumValues?: readonly string[];
  conditionalDependencies: ParameterDependency[];
  nozzleDependent: boolean;
  materialDependent: boolean;
  machineDependent: boolean;
  calibrationSensitive: boolean;
  supportedEngineVersions: readonly string[];
  affectsGcode: boolean;
  eligibleForOptimization: boolean;
  requiresPhysicalValidation: boolean;
  description: string;
}

const ORCA_230 = ['OrcaSlicer 2.3.0'] as const;

export const CANONICAL_PARAMETER_REGISTRY: Readonly<Record<string, CanonicalParameterSpec>> = {
  // =========================================================================
  // PROCESS — LAYER & QUALITY
  // =========================================================================
  layer_height: {
    canonicalKey: 'layer_height',
    slicerKeys: {
      orca: 'layer_height',
      bambu: 'layer_height',
      prusa: 'layer_height',
      cura: 'layer_height',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.04, 0.8],
    conditionalDependencies: [
      {
        parameter: 'nozzle_diameter',
        requirement: 'Must remain within [0.20 * nozzle_diameter, 0.75 * nozzle_diameter]',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Nominal layer height; scales directly with nozzle diameter, detail fidelity, and print time.',
  },
  initial_layer_print_height: {
    canonicalKey: 'initial_layer_print_height',
    slicerKeys: {
      orca: 'initial_layer_print_height',
      bambu: 'initial_layer_print_height',
      prusa: 'first_layer_height',
      cura: 'layer_height_0',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.08, 0.8],
    conditionalDependencies: [
      {
        parameter: 'nozzle_diameter',
        requirement: 'Recommended [0.35 * nozzle_diameter, 0.75 * nozzle_diameter] for reliable bed adhesion',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'First layer height affecting bed adhesion margin against slight bed mesh variance.',
  },
  line_width: {
    canonicalKey: 'line_width',
    slicerKeys: {
      orca: 'line_width',
      bambu: 'line_width',
      prusa: 'extrusion_width',
      cura: 'line_width',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.18, 1.6],
    conditionalDependencies: [
      {
        parameter: 'nozzle_diameter',
        requirement: 'Typically [0.90 * nozzle_diameter, 1.40 * nozzle_diameter]',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Default extrusion line width.',
  },
  outer_wall_line_width: {
    canonicalKey: 'outer_wall_line_width',
    slicerKeys: {
      orca: 'outer_wall_line_width',
      bambu: 'outer_wall_line_width',
      prusa: 'external_perimeter_extrusion_width',
      cura: 'wall_line_width_0',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.18, 1.5],
    conditionalDependencies: [
      { parameter: 'nozzle_diameter', requirement: 'Must remain >= 0.85 * nozzle_diameter' },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Outer perimeter extrusion width governing XY detail crispness and seam appearance.',
  },
  inner_wall_line_width: {
    canonicalKey: 'inner_wall_line_width',
    slicerKeys: {
      orca: 'inner_wall_line_width',
      bambu: 'inner_wall_line_width',
      prusa: 'perimeter_extrusion_width',
      cura: 'wall_line_width_x',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.2, 1.6],
    conditionalDependencies: [
      {
        parameter: 'nozzle_diameter',
        requirement: 'Typically [1.0 * nozzle_diameter, 1.35 * nozzle_diameter]',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Inner perimeter extrusion width.',
  },
  wall_generator: {
    canonicalKey: 'wall_generator',
    slicerKeys: { orca: 'wall_generator', bambu: 'wall_generator', prusa: 'perimeter_generator', cura: null },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: ['classic', 'arachne'],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Perimeter generator (Arachne variable width vs Classic fixed width).',
  },
  wall_loops: {
    canonicalKey: 'wall_loops',
    slicerKeys: { orca: 'wall_loops', bambu: 'wall_loops', prusa: 'perimeters', cura: 'wall_line_count' },
    type: 'integer',
    unit: 'count',
    scope: 'process',
    validRange: [1, 12],
    conditionalDependencies: [],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Perimeter loop count affecting part strength, top-slope sealing, and shell mass.',
  },
  top_shell_layers: {
    canonicalKey: 'top_shell_layers',
    slicerKeys: {
      orca: 'top_shell_layers',
      bambu: 'top_shell_layers',
      prusa: 'top_solid_layers',
      cura: 'top_layers',
    },
    type: 'integer',
    unit: 'count',
    scope: 'process',
    validRange: [0, 20],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Solid top shell layer count preventing pillowing over sparse infill.',
  },
  bottom_shell_layers: {
    canonicalKey: 'bottom_shell_layers',
    slicerKeys: {
      orca: 'bottom_shell_layers',
      bambu: 'bottom_shell_layers',
      prusa: 'bottom_solid_layers',
      cura: 'bottom_layers',
    },
    type: 'integer',
    unit: 'count',
    scope: 'process',
    validRange: [0, 20],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Solid bottom shell layer count.',
  },
  sparse_infill_density: {
    canonicalKey: 'sparse_infill_density',
    slicerKeys: {
      orca: 'sparse_infill_density',
      bambu: 'sparse_infill_density',
      prusa: 'fill_density',
      cura: 'infill_sparse_density',
    },
    type: 'percent_string',
    unit: '%',
    scope: 'process',
    validRange: [0, 100],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Internal sparse infill percentage.',
  },
  sparse_infill_pattern: {
    canonicalKey: 'sparse_infill_pattern',
    slicerKeys: {
      orca: 'sparse_infill_pattern',
      bambu: 'sparse_infill_pattern',
      prusa: 'fill_pattern',
      cura: 'infill_pattern',
    },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: [
      'gyroid',
      'cubic',
      'adaptivecubic',
      'supportcubic',
      'crosshatch',
      'grid',
      'rectilinear',
      'triangles',
      'honeycomb',
      '3dhoneycomb',
      'lightning',
      'alignedrectilinear',
      'monotonic',
      'monotonicline',
      'concentric',
    ],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Sparse infill geometry pattern (non-crossing patterns like gyroid/crosshatch reduce nozzle scraping).',
  },
  infill_combination: {
    canonicalKey: 'infill_combination',
    slicerKeys: {
      orca: 'infill_combination',
      bambu: 'infill_combination',
      prusa: 'infill_every_layers',
      cura: null,
    },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [
      {
        parameter: 'layer_height',
        requirement:
          'Combined infill height (2x layer_height) must stay <= 0.75 * nozzle_diameter and within max volumetric flow',
      },
    ],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description:
      'Combines sparse infill across multiple layers to save time when nozzle and hotend flow allow.',
  },
  seam_position: {
    canonicalKey: 'seam_position',
    slicerKeys: {
      orca: 'seam_position',
      bambu: 'seam_position',
      prusa: 'seam_position',
      cura: 'z_seam_type',
    },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: ['aligned', 'back', 'nearest', 'random'],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Z-seam placement policy.',
  },
  only_one_wall_top: {
    canonicalKey: 'only_one_wall_top',
    slicerKeys: {
      orca: 'only_one_wall_top',
      bambu: 'only_one_wall_top',
      prusa: 'only_one_perimeter_top',
      cura: null,
    },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Restricts top surfaces to a single perimeter loop (good for crisp flat text, can expose stair-stepping on organic slopes).',
  },
  precise_outer_wall: {
    canonicalKey: 'precise_outer_wall',
    slicerKeys: { orca: 'precise_outer_wall', bambu: 'precise_outer_wall', prusa: null, cura: null },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Reduces inner-to-outer wall overlap for tighter dimensional tolerances on mechanical parts.',
  },
  top_surface_pattern: {
    canonicalKey: 'top_surface_pattern',
    slicerKeys: {
      orca: 'top_surface_pattern',
      bambu: 'top_surface_pattern',
      prusa: 'top_fill_pattern',
      cura: null,
    },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: [
      'monotonicline',
      'monotonic',
      'rectilinear',
      'concentric',
      'hilbertcurve',
      'archimedeanchords',
    ],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Top solid surface infill pattern.',
  },
  infill_wall_overlap: {
    canonicalKey: 'infill_wall_overlap',
    slicerKeys: {
      orca: 'infill_wall_overlap',
      bambu: 'infill_wall_overlap',
      prusa: 'infill_overlap',
      cura: 'infill_overlap',
    },
    type: 'percent_string',
    unit: '%',
    scope: 'process',
    validRange: [5, 50],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Overlap percentage between infill/solid-fill and inner perimeter walls.',
  },
  enable_arc_fitting: {
    canonicalKey: 'enable_arc_fitting',
    slicerKeys: { orca: 'enable_arc_fitting', bambu: 'enable_arc_fitting', prusa: 'arc_fitting', cura: null },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [
      { parameter: 'gcode_flavor', requirement: 'Requires firmware support for G2/G3 arcs' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Converts co-planar linear segments into G2/G3 arcs.',
  },
  adaptive_layer_height: {
    canonicalKey: 'adaptive_layer_height',
    slicerKeys: {
      orca: 'adaptive_layer_height',
      bambu: 'adaptive_layer_height',
      prusa: 'variable_layer_height',
      cura: 'adaptive_layer_height_enabled',
    },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [
      {
        parameter: 'support_type',
        requirement: 'OrcaSlicer blocks variable layer height when organic/tree supports are active',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Automatically varies layer thickness across Z according to surface slope curvature.',
  },

  // =========================================================================
  // PROCESS — SPEED & ACCELERATION
  // =========================================================================
  outer_wall_speed: {
    canonicalKey: 'outer_wall_speed',
    slicerKeys: {
      orca: 'outer_wall_speed',
      bambu: 'outer_wall_speed',
      prusa: 'external_perimeter_speed',
      cura: 'speed_wall_0',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [15, 350],
    conditionalDependencies: [
      {
        parameter: 'filament_max_volumetric_speed',
        requirement: 'Effective speed is bounded by volumetric flow cap',
      },
    ],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Outer wall print speed controlling gloss consistency, ringing, and cycle time.',
  },
  inner_wall_speed: {
    canonicalKey: 'inner_wall_speed',
    slicerKeys: {
      orca: 'inner_wall_speed',
      bambu: 'inner_wall_speed',
      prusa: 'perimeter_speed',
      cura: 'speed_wall_x',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [20, 450],
    conditionalDependencies: [],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Inner perimeter print speed.',
  },
  sparse_infill_speed: {
    canonicalKey: 'sparse_infill_speed',
    slicerKeys: {
      orca: 'sparse_infill_speed',
      bambu: 'sparse_infill_speed',
      prusa: 'infill_speed',
      cura: 'speed_infill',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [20, 600],
    conditionalDependencies: [],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Sparse infill print speed.',
  },
  top_surface_speed: {
    canonicalKey: 'top_surface_speed',
    slicerKeys: {
      orca: 'top_surface_speed',
      bambu: 'top_surface_speed',
      prusa: 'top_solid_infill_speed',
      cura: 'speed_topbottom',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [15, 250],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Top exposed surface print speed.',
  },
  travel_speed: {
    canonicalKey: 'travel_speed',
    slicerKeys: { orca: 'travel_speed', bambu: 'travel_speed', prusa: 'travel_speed', cura: 'speed_travel' },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [40, 800],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Non-extruding travel speed.',
  },
  initial_layer_speed: {
    canonicalKey: 'initial_layer_speed',
    slicerKeys: {
      orca: 'initial_layer_speed',
      bambu: 'initial_layer_speed',
      prusa: 'first_layer_speed',
      cura: 'speed_layer_0',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [10, 120],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'First layer print speed governing bed adhesion reliability.',
  },
  internal_solid_infill_speed: {
    canonicalKey: 'internal_solid_infill_speed',
    slicerKeys: {
      orca: 'internal_solid_infill_speed',
      bambu: 'internal_solid_infill_speed',
      prusa: 'solid_infill_speed',
      cura: 'speed_topbottom',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [20, 400],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Internal solid infill extrusion speed.',
  },
  support_speed: {
    canonicalKey: 'support_speed',
    slicerKeys: {
      orca: 'support_speed',
      bambu: 'support_speed',
      prusa: 'support_material_speed',
      cura: 'speed_support',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [20, 300],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Support structure extrusion speed.',
  },
  bridge_speed: {
    canonicalKey: 'bridge_speed',
    slicerKeys: {
      orca: 'bridge_speed',
      bambu: 'bridge_speed',
      prusa: 'bridge_speed',
      cura: 'bridge_wall_speed',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [10, 150],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Unsupported bridge extrusion speed.',
  },
  overhang_1_4_speed: {
    canonicalKey: 'overhang_1_4_speed',
    slicerKeys: {
      orca: 'overhang_1_4_speed',
      bambu: 'overhang_1_4_speed',
      prusa: 'overhang_speed_0',
      cura: null,
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [5, 150],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Speed for 10-25% overhang walls.',
  },
  overhang_2_4_speed: {
    canonicalKey: 'overhang_2_4_speed',
    slicerKeys: {
      orca: 'overhang_2_4_speed',
      bambu: 'overhang_2_4_speed',
      prusa: 'overhang_speed_1',
      cura: null,
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [5, 120],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Speed for 25-50% overhang walls.',
  },
  overhang_3_4_speed: {
    canonicalKey: 'overhang_3_4_speed',
    slicerKeys: {
      orca: 'overhang_3_4_speed',
      bambu: 'overhang_3_4_speed',
      prusa: 'overhang_speed_2',
      cura: null,
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [5, 100],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Speed for 50-75% steep overhang walls.',
  },
  overhang_4_4_speed: {
    canonicalKey: 'overhang_4_4_speed',
    slicerKeys: {
      orca: 'overhang_4_4_speed',
      bambu: 'overhang_4_4_speed',
      prusa: 'overhang_speed_3',
      cura: null,
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'process',
    validRange: [5, 80],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Speed for 75-100% severe overhang walls.',
  },
  default_acceleration: {
    canonicalKey: 'default_acceleration',
    slicerKeys: {
      orca: 'default_acceleration',
      bambu: 'default_acceleration',
      prusa: 'default_acceleration',
      cura: 'acceleration_print',
    },
    type: 'number',
    unit: 'mm/s²',
    scope: 'process',
    validRange: [500, 20000],
    conditionalDependencies: [
      {
        parameter: 'machine_max_acceleration_x',
        requirement: 'Never exceeds hardware motionLimits.maxAccelMmS2',
      },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Default print acceleration; bed-slingers require tighter limits on tall/slender parts.',
  },
  outer_wall_acceleration: {
    canonicalKey: 'outer_wall_acceleration',
    slicerKeys: {
      orca: 'outer_wall_acceleration',
      bambu: 'outer_wall_acceleration',
      prusa: 'external_perimeter_acceleration',
      cura: 'acceleration_wall_0',
    },
    type: 'number',
    unit: 'mm/s²',
    scope: 'process',
    validRange: [500, 12000],
    conditionalDependencies: [
      { parameter: 'default_acceleration', requirement: 'Should remain <= default_acceleration' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Outer wall acceleration governing ghosting/ringing and dimensional crispness.',
  },

  // =========================================================================
  // PROCESS — SUPPORT & BED ADHESION
  // =========================================================================
  enable_support: {
    canonicalKey: 'enable_support',
    slicerKeys: {
      orca: 'enable_support',
      bambu: 'enable_support',
      prusa: 'support_material',
      cura: 'support_enable',
    },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Enables overhang and floating-island support generation.',
  },
  support_type: {
    canonicalKey: 'support_type',
    slicerKeys: {
      orca: 'support_type',
      bambu: 'support_type',
      prusa: 'support_material_style',
      cura: 'support_structure',
    },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)'],
    conditionalDependencies: [{ parameter: 'enable_support', requirement: 'Requires enable_support=true' }],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Support geometry type (Tree/Organic vs Normal grid/snug).',
  },
  support_style: {
    canonicalKey: 'support_style',
    slicerKeys: {
      orca: 'support_style',
      bambu: 'support_style',
      prusa: 'support_material_style',
      cura: null,
    },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: ['default', 'grid', 'snug', 'tree_slim', 'tree_strong', 'tree_hybrid', 'organic'],
    conditionalDependencies: [
      { parameter: 'support_type', requirement: 'Style must match chosen normal vs tree support family' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Sub-style for Normal or Tree supports.',
  },
  support_threshold_angle: {
    canonicalKey: 'support_threshold_angle',
    slicerKeys: {
      orca: 'support_threshold_angle',
      bambu: 'support_threshold_angle',
      prusa: 'support_material_threshold',
      cura: 'support_angle',
    },
    type: 'number',
    unit: 'deg',
    scope: 'process',
    validRange: [15, 70],
    conditionalDependencies: [{ parameter: 'enable_support', requirement: 'Requires enable_support=true' }],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Overhang angle threshold from horizontal (Orca convention) triggering support generation.',
  },
  support_top_z_distance: {
    canonicalKey: 'support_top_z_distance',
    slicerKeys: {
      orca: 'support_top_z_distance',
      bambu: 'support_top_z_distance',
      prusa: 'support_material_contact_distance',
      cura: 'support_z_distance',
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.08, 0.4],
    conditionalDependencies: [
      {
        parameter: 'layer_height',
        requirement: 'Typically 1.0x to 1.4x layer_height depending on material bonding',
      },
    ],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Vertical breakaway gap between support interface and supported overhang.',
  },
  support_on_build_plate_only: {
    canonicalKey: 'support_on_build_plate_only',
    slicerKeys: {
      orca: 'support_on_build_plate_only',
      bambu: 'support_on_build_plate_only',
      prusa: 'support_material_buildplate_only',
      cura: 'support_type',
    },
    type: 'boolean',
    unit: 'none',
    scope: 'process',
    conditionalDependencies: [{ parameter: 'enable_support', requirement: 'Requires enable_support=true' }],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Restricts supports to originate from build plate only.',
  },
  tree_support_branch_diameter: {
    canonicalKey: 'tree_support_branch_diameter',
    slicerKeys: {
      orca: 'tree_support_branch_diameter',
      bambu: 'tree_support_branch_diameter',
      prusa: null,
      cura: null,
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [1.0, 10.0],
    conditionalDependencies: [
      { parameter: 'support_type', requirement: 'Applies only when tree support is active' },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Minimum tree support branch trunk diameter; tall bed-slinger prints need thicker branches for stability.',
  },
  tree_support_tip_diameter: {
    canonicalKey: 'tree_support_tip_diameter',
    slicerKeys: {
      orca: 'tree_support_tip_diameter',
      bambu: 'tree_support_tip_diameter',
      prusa: null,
      cura: null,
    },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0.4, 3.0],
    conditionalDependencies: [
      { parameter: 'support_type', requirement: 'Applies only when tree support is active' },
      {
        parameter: 'support_line_width',
        requirement: 'OrcaSlicer 2.3.0 requires tree_support_tip_diameter >= support_line_width',
      },
    ],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description:
      'Minimum tree support tip contact diameter; must be >= support_line_width on wide nozzles (e.g., >=0.92mm for 0.8mm nozzle).',
  },
  brim_type: {
    canonicalKey: 'brim_type',
    slicerKeys: { orca: 'brim_type', bambu: 'brim_type', prusa: 'brim_type', cura: 'adhesion_type' },
    type: 'enum',
    unit: 'none',
    scope: 'process',
    enumValues: ['no_brim', 'auto_brim', 'outer_only', 'inner_only', 'outer_and_inner', 'painted'],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Build plate brim adhesion mode.',
  },
  brim_width: {
    canonicalKey: 'brim_width',
    slicerKeys: { orca: 'brim_width', bambu: 'brim_width', prusa: 'brim_width', cura: 'brim_width' },
    type: 'number',
    unit: 'mm',
    scope: 'process',
    validRange: [0, 20],
    conditionalDependencies: [{ parameter: 'brim_type', requirement: 'Effective when brim_type != no_brim' }],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Horizontal brim width in millimeters.',
  },

  // =========================================================================
  // FILAMENT — THERMAL, FLOW, COOLING, RETRACTION, PA
  // =========================================================================
  nozzle_temperature: {
    canonicalKey: 'nozzle_temperature',
    slicerKeys: {
      orca: 'nozzle_temperature',
      bambu: 'nozzle_temperature',
      prusa: 'temperature',
      cura: 'material_print_temperature',
    },
    type: 'number',
    unit: '°C',
    scope: 'filament',
    validRange: [150, 350],
    conditionalDependencies: [
      {
        parameter: 'hotendMaxTempC',
        requirement: 'Clamped strictly to printer hardware thermalLimits.maxNozzleTemp',
      },
    ],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Steady-state nozzle temperature for layers >= 2.',
  },
  nozzle_temperature_initial_layer: {
    canonicalKey: 'nozzle_temperature_initial_layer',
    slicerKeys: {
      orca: 'nozzle_temperature_initial_layer',
      bambu: 'nozzle_temperature_initial_layer',
      prusa: 'first_layer_temperature',
      cura: 'material_print_temperature_layer_0',
    },
    type: 'number',
    unit: '°C',
    scope: 'filament',
    validRange: [150, 350],
    conditionalDependencies: [
      {
        parameter: 'hotendMaxTempC',
        requirement: 'Clamped strictly to printer hardware thermalLimits.maxNozzleTemp',
      },
    ],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'First layer nozzle temperature.',
  },
  textured_plate_temp: {
    canonicalKey: 'textured_plate_temp',
    slicerKeys: {
      orca: 'textured_plate_temp',
      bambu: 'textured_plate_temp',
      prusa: 'bed_temperature',
      cura: 'material_bed_temperature',
    },
    type: 'number',
    unit: '°C',
    scope: 'filament',
    validRange: [0, 120],
    conditionalDependencies: [
      {
        parameter: 'bedMaxTempC',
        requirement: 'Clamped strictly to printer hardware thermalLimits.maxBedTemp',
      },
    ],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Textured PEI bed temperature.',
  },
  filament_flow_ratio: {
    canonicalKey: 'filament_flow_ratio',
    slicerKeys: {
      orca: 'filament_flow_ratio',
      bambu: 'filament_flow_ratio',
      prusa: 'extrusion_multiplier',
      cura: 'material_flow',
    },
    type: 'number',
    unit: 'ratio',
    scope: 'filament',
    validRange: [0.8, 1.15],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description:
      'Extrusion flow multiplier — MUST respect calibrated PrinterTunedProfile over generic heuristics.',
  },
  filament_max_volumetric_speed: {
    canonicalKey: 'filament_max_volumetric_speed',
    slicerKeys: {
      orca: 'filament_max_volumetric_speed',
      bambu: 'filament_max_volumetric_speed',
      prusa: 'filament_max_volumetric_speed',
      cura: null,
    },
    type: 'number',
    unit: 'mm³/s',
    scope: 'filament',
    validRange: [1.5, 45],
    conditionalDependencies: [
      {
        parameter: 'hotendMaxVolumetricMm3S',
        requirement: 'Must not exceed hotend/material volumetric melt limit',
      },
    ],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Maximum volumetric melt flow cap enforced automatically by OrcaSlicer.',
  },
  pressure_advance: {
    canonicalKey: 'pressure_advance',
    slicerKeys: { orca: 'pressure_advance', bambu: 'pressure_advance', prusa: null, cura: null },
    type: 'number',
    unit: 'none',
    scope: 'filament',
    validRange: [0, 1.2],
    conditionalDependencies: [
      {
        parameter: 'enable_pressure_advance',
        requirement: 'Requires enable_pressure_advance=true and firmware support',
      },
    ],
    nozzleDependent: true,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Pressure Advance / Linear Advance K-factor (requires physical PA calibration).',
  },
  filament_retraction_length: {
    canonicalKey: 'filament_retraction_length',
    slicerKeys: {
      orca: 'filament_retraction_length',
      bambu: 'filament_retraction_length',
      prusa: 'filament_retract_length',
      cura: 'retraction_amount',
    },
    type: 'number',
    unit: 'mm',
    scope: 'filament',
    validRange: [0, 8],
    conditionalDependencies: [
      {
        parameter: 'extruderType',
        requirement: 'Direct-drive typically 0.4-1.5mm; Bowden typically 3-6.5mm',
      },
    ],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Filament retraction distance.',
  },
  filament_retraction_speed: {
    canonicalKey: 'filament_retraction_speed',
    slicerKeys: {
      orca: 'filament_retraction_speed',
      bambu: 'filament_retraction_speed',
      prusa: 'filament_retract_speed',
      cura: 'retraction_speed',
    },
    type: 'number',
    unit: 'mm/s',
    scope: 'filament',
    validRange: [10, 80],
    conditionalDependencies: [
      { parameter: 'material', requirement: 'Flexible TPU requires slow retraction (15-25mm/s)' },
    ],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: true,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: true,
    description: 'Filament retraction speed.',
  },
  filament_z_hop: {
    canonicalKey: 'filament_z_hop',
    slicerKeys: {
      orca: 'filament_z_hop',
      bambu: 'filament_z_hop',
      prusa: 'filament_retract_lift',
      cura: 'retraction_hop',
    },
    type: 'number',
    unit: 'mm',
    scope: 'filament',
    validRange: [0, 2.0],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Z-lift height during travel moves to avoid knocking tall slender models.',
  },
  filament_z_hop_types: {
    canonicalKey: 'filament_z_hop_types',
    slicerKeys: { orca: 'filament_z_hop_types', bambu: 'filament_z_hop_types', prusa: null, cura: null },
    type: 'enum',
    unit: 'none',
    scope: 'filament',
    enumValues: ['Normal Lift', 'Slope Lift', 'Spiral Lift', 'Auto Lift'],
    conditionalDependencies: [
      { parameter: 'filament_z_hop', requirement: 'Only active when filament_z_hop > 0' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Z-hop trajectory type (Spiral Lift reduces stringing only when filament_z_hop > 0).',
  },
  fan_min_speed: {
    canonicalKey: 'fan_min_speed',
    slicerKeys: {
      orca: 'fan_min_speed',
      bambu: 'fan_min_speed',
      prusa: 'min_fan_speed',
      cura: 'cool_fan_speed_min',
    },
    type: 'number',
    unit: '%',
    scope: 'filament',
    validRange: [0, 100],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Minimum part-cooling fan percentage.',
  },
  fan_max_speed: {
    canonicalKey: 'fan_max_speed',
    slicerKeys: {
      orca: 'fan_max_speed',
      bambu: 'fan_max_speed',
      prusa: 'max_fan_speed',
      cura: 'cool_fan_speed_max',
    },
    type: 'number',
    unit: '%',
    scope: 'filament',
    validRange: [0, 100],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Maximum part-cooling fan percentage.',
  },
  slow_down_layer_time: {
    canonicalKey: 'slow_down_layer_time',
    slicerKeys: {
      orca: 'slow_down_layer_time',
      bambu: 'slow_down_layer_time',
      prusa: 'slowdown_below_layer_time',
      cura: 'cool_min_layer_time',
    },
    type: 'number',
    unit: 's',
    scope: 'filament',
    validRange: [2, 30],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Minimum layer time threshold triggering automatic cooling slowdown on short layers.',
  },
  overhang_fan_speed: {
    canonicalKey: 'overhang_fan_speed',
    slicerKeys: {
      orca: 'overhang_fan_speed',
      bambu: 'overhang_fan_speed',
      prusa: 'overhang_fan_speed',
      cura: null,
    },
    type: 'number',
    unit: '%',
    scope: 'filament',
    validRange: [0, 100],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Part-cooling fan speed override for overhangs and bridges.',
  },

  // =========================================================================
  // SCENE — ORIENTATION & LOCAL MODIFIERS
  // =========================================================================
  scene_rotation_x_deg: {
    canonicalKey: 'scene_rotation_x_deg',
    slicerKeys: { orca: null, bambu: null, prusa: null, cura: null },
    type: 'number',
    unit: 'deg',
    scope: 'scene',
    validRange: [-180, 180],
    conditionalDependencies: [
      { parameter: 'buildVolumeMm', requirement: 'Transformed bounding box must fit printer build volume' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Scene-level X-axis orientation adjustment (applied in 3MF mesh transform).',
  },
  scene_rotation_y_deg: {
    canonicalKey: 'scene_rotation_y_deg',
    slicerKeys: { orca: null, bambu: null, prusa: null, cura: null },
    type: 'number',
    unit: 'deg',
    scope: 'scene',
    validRange: [-180, 180],
    conditionalDependencies: [
      { parameter: 'buildVolumeMm', requirement: 'Transformed bounding box must fit printer build volume' },
    ],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: true,
    requiresPhysicalValidation: false,
    description: 'Scene-level Y-axis orientation adjustment.',
  },

  // =========================================================================
  // PROTECTED / NON-OPTIMIZABLE HARDWARE & METADATA PARAMETERS
  // =========================================================================
  gcode_flavor: {
    canonicalKey: 'gcode_flavor',
    slicerKeys: {
      orca: 'gcode_flavor',
      bambu: 'gcode_flavor',
      prusa: 'gcode_flavor',
      cura: 'machine_gcode_flavor',
    },
    type: 'enum',
    unit: 'none',
    scope: 'printer',
    enumValues: ['klipper', 'marlin2', 'marlin', 'reprapfirmware'],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: false,
    requiresPhysicalValidation: true,
    description:
      'Firmware dialect governed strictly by FirmwareCapabilityRegistry — NOT eligible for optimizer mutation.',
  },
  nozzle_diameter: {
    canonicalKey: 'nozzle_diameter',
    slicerKeys: {
      orca: 'nozzle_diameter',
      bambu: 'nozzle_diameter',
      prusa: 'nozzle_diameter',
      cura: 'machine_nozzle_size',
    },
    type: 'number',
    unit: 'mm',
    scope: 'printer',
    validRange: [0.2, 1.2],
    conditionalDependencies: [],
    nozzleDependent: true,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: false,
    requiresPhysicalValidation: true,
    description: 'Physical installed nozzle diameter — hardware fact, NOT optimizable via software patch.',
  },
  filament_density: {
    canonicalKey: 'filament_density',
    slicerKeys: {
      orca: 'filament_density',
      bambu: 'filament_density',
      prusa: 'filament_density',
      cura: null,
    },
    type: 'number',
    unit: 'g/cm³',
    scope: 'filament',
    validRange: [0.8, 4.5],
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: true,
    machineDependent: false,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: false,
    eligibleForOptimization: false,
    requiresPhysicalValidation: false,
    description:
      'Physical polymer density used for mass estimation — material fact, not an optimization knob.',
  },
  machine_start_gcode: {
    canonicalKey: 'machine_start_gcode',
    slicerKeys: {
      orca: 'machine_start_gcode',
      bambu: 'machine_start_gcode',
      prusa: 'start_gcode',
      cura: 'machine_start_gcode',
    },
    type: 'string',
    unit: 'none',
    scope: 'printer',
    conditionalDependencies: [],
    nozzleDependent: false,
    materialDependent: false,
    machineDependent: true,
    calibrationSensitive: false,
    supportedEngineVersions: ORCA_230,
    affectsGcode: true,
    eligibleForOptimization: false,
    requiresPhysicalValidation: true,
    description: 'Machine startup G-code macro — strictly blocked from optimizer/AI mutation.',
  },
};

export interface ParameterProposalValidationResult {
  valid: boolean;
  spec: CanonicalParameterSpec | null;
  errors: string[];
  warnings: string[];
}

export function getCanonicalParameterSpec(canonicalKey: string): CanonicalParameterSpec | null {
  return CANONICAL_PARAMETER_REGISTRY[canonicalKey] ?? null;
}

export function getOptimizableParameterKeySet(): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const spec of Object.values(CANONICAL_PARAMETER_REGISTRY)) {
    if (spec.eligibleForOptimization) keys.add(spec.canonicalKey);
  }
  return keys;
}

/**
 * Validates any proposed parameter key, target scope, value type, valid bounds,
 * optimization eligibility, and nozzle-dependent geometric limits.
 */
export function validateParameterProposal(input: {
  parameter: string;
  target: PatchTarget;
  value: unknown;
  nozzleDiameterMm?: number;
  engineVersion?: string;
}): ParameterProposalValidationResult {
  const spec = getCanonicalParameterSpec(input.parameter);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!spec) {
    return {
      valid: false,
      spec: null,
      errors: [`Unknown parameter "${input.parameter}" is not in the Canonical Parameter Registry`],
      warnings: [],
    };
  }

  if (!spec.eligibleForOptimization) {
    errors.push(`Parameter "${spec.canonicalKey}" is protected and not eligible for optimization proposals`);
  }

  if (spec.scope !== input.target) {
    errors.push(
      `Target scope mismatch for "${spec.canonicalKey}": expected "${spec.scope}", received "${input.target}"`,
    );
  }

  if (input.engineVersion && !spec.supportedEngineVersions.includes(input.engineVersion)) {
    warnings.push(
      `Parameter "${spec.canonicalKey}" has not been verified for engine "${input.engineVersion}"`,
    );
  }

  // Value type & range checks
  if (spec.type === 'boolean') {
    if (typeof input.value !== 'boolean') {
      errors.push(`Parameter "${spec.canonicalKey}" requires boolean value, got ${typeof input.value}`);
    }
  } else if (spec.type === 'enum') {
    if (typeof input.value !== 'string' || !spec.enumValues?.includes(input.value)) {
      errors.push(
        `Parameter "${spec.canonicalKey}" must be one of [${(spec.enumValues ?? []).join(', ')}], got "${String(input.value)}"`,
      );
    }
  } else if (spec.type === 'number' || spec.type === 'integer' || spec.type === 'percent_string') {
    const rawStr = typeof input.value === 'string' ? input.value.replace(/%/g, '').trim() : input.value;
    const num = typeof rawStr === 'number' ? rawStr : Number(rawStr);
    if (!Number.isFinite(num)) {
      errors.push(
        `Parameter "${spec.canonicalKey}" requires finite numeric value, got "${String(input.value)}"`,
      );
    } else {
      if (spec.type === 'integer' && !Number.isInteger(num)) {
        errors.push(`Parameter "${spec.canonicalKey}" requires an integer, got ${num}`);
      }
      if (spec.validRange && (num < spec.validRange[0] || num > spec.validRange[1])) {
        errors.push(
          `Parameter "${spec.canonicalKey}" value ${num} outside registry range [${spec.validRange[0]}..${spec.validRange[1]}]`,
        );
      }
      // Nozzle-proportional physical checks (never hardcode 0.4mm-only rules!)
      const nozzle = input.nozzleDiameterMm;
      if (nozzle && Number.isFinite(nozzle) && nozzle > 0) {
        if (spec.canonicalKey === 'layer_height') {
          const minH = Math.round(nozzle * 0.2 * 1000) / 1000;
          const maxH = Math.round(nozzle * 0.75 * 1000) / 1000;
          if (num < minH - 0.005 || num > maxH + 0.005) {
            errors.push(
              `layer_height=${num}mm violates nozzle ${nozzle}mm physical window [${minH}..${maxH}mm]`,
            );
          }
        }
        if (
          spec.canonicalKey === 'line_width' ||
          spec.canonicalKey === 'outer_wall_line_width' ||
          spec.canonicalKey === 'inner_wall_line_width'
        ) {
          const minW = Math.round(nozzle * 0.85 * 100) / 100;
          const maxW = Math.round(nozzle * 1.6 * 100) / 100;
          if (num < minW - 0.01 || num > maxW + 0.01) {
            errors.push(
              `${spec.canonicalKey}=${num}mm violates nozzle ${nozzle}mm width envelope [${minW}..${maxW}mm]`,
            );
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    spec,
    errors,
    warnings,
  };
}
