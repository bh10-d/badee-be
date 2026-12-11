import { Injectable } from '@nestjs/common';
import type { KnowledgeRelationshipEdge } from '../knowledge/knowledge-contracts';

/**
 * Multi-Cause Knowledge Relationship Graph (Master Plan V2 — Phase 7.5).
 *
 * Models Defect -> Possible Cause -> Relevant Parameter -> Intervention -> Expected Effect -> Trade-off -> Evidence.
 * Ensures AI & advisors never collapse multi-factorial physical defects (e.g. stringing)
 * into a single naive knob (e.g. only increasing retraction).
 */

const BASE_CAUSAL_EDGES: KnowledgeRelationshipEdge[] = [
  // Stringing — 6 distinct physical causes
  {
    id: 'rel_str_temp',
    defectTag: 'stringing',
    possibleCause: 'Excessive nozzle temperature lowering melt viscosity',
    relevantParameter: 'nozzle_temperature',
    intervention: 'Decrease nozzle temperature in 5°C increments within calibrated material window',
    expectedEffect: 'Reduces passive oozing during travel moves',
    tradeoff: 'Too low weakens layer adhesion and lowers gloss/max volumetric flow',
    evidenceIds: ['builtin_physics_fdm_viscosity'],
    confidence: 0.9,
  },
  {
    id: 'rel_str_moisture',
    defectTag: 'stringing',
    possibleCause: 'Hydroscopic filament moisture boiling in melt zone (especially PETG, TPU, PA)',
    relevantParameter: 'filament_drying_state',
    intervention: 'Dry filament spool before changing slicer parameters',
    expectedEffect: 'Eliminates steam-driven ooze bubbles and wispy hairs',
    tradeoff: 'Requires hardware drying time; cannot be compensated purely in slicer',
    evidenceIds: ['builtin_physics_hygroscopic'],
    confidence: 0.92,
  },
  {
    id: 'rel_str_retract',
    defectTag: 'stringing',
    possibleCause: 'Insufficient or mis-timed filament retraction pressure relief',
    relevantParameter: 'filament_retraction_length',
    intervention: 'Tune retraction length & speed within extruder architecture envelope (DD vs Bowden)',
    expectedEffect: 'Relieves nozzle chamber pressure prior to travel',
    tradeoff: 'Over-retraction causes heat-creep clogs, air entrapment, and pitting at seam restart',
    evidenceIds: ['builtin_physics_retraction'],
    confidence: 0.85,
  },
  {
    id: 'rel_str_travel',
    defectTag: 'stringing',
    possibleCause: 'Long open-air travel crossings over external perimeters',
    relevantParameter: 'reduce_crossing_wall',
    intervention: 'Enable avoid-crossing-wall and tune travel speed / wipe distance',
    expectedEffect: 'Keeps ooze trapped inside infill rather than bridging external air gaps',
    tradeoff: 'Increases travel path length and print time slightly',
    evidenceIds: ['builtin_physics_travel_routing'],
    confidence: 0.85,
  },
  {
    id: 'rel_str_pa',
    defectTag: 'stringing',
    possibleCause: 'Uncalibrated Pressure Advance leaving residual pressure at end of extrusion',
    relevantParameter: 'pressure_advance',
    intervention: 'Run Pressure Advance calibration pattern for active nozzle & filament',
    expectedEffect: 'Bleeds linear pressure cleanly before corner deceleration and travel',
    tradeoff: 'Excessive PA creates corner gaps and extruder chatter',
    evidenceIds: ['builtin_physics_pa'],
    confidence: 0.88,
  },
  {
    id: 'rel_str_flow',
    defectTag: 'stringing',
    possibleCause: 'Over-extrusion building excess molten plastic on nozzle tip',
    relevantParameter: 'filament_flow_ratio',
    intervention: 'Verify extrusion multiplier / flow calibration',
    expectedEffect: 'Prevents material buildup dragged across openings',
    tradeoff: 'Under-extrusion weakens top surfaces and inter-wall bonding',
    evidenceIds: ['builtin_physics_flow'],
    confidence: 0.82,
  },
  // Stair-stepping / shallow slopes
  {
    id: 'rel_stair_lh',
    defectTag: 'stair_stepping',
    possibleCause: 'Large vertical layer step relative to shallow surface angle',
    relevantParameter: 'layer_height',
    intervention:
      'Apply local variable layer height or smaller global layer height scaled to nozzle diameter',
    expectedEffect: 'Reduces horizontal step-over ΔXY = h / tan(θ)',
    tradeoff: 'Increases print time roughly inversely with layer height',
    evidenceIds: ['builtin_geometry_stepover'],
    confidence: 0.95,
  },
  {
    id: 'rel_stair_orient',
    defectTag: 'stair_stepping',
    possibleCause: 'Aesthetic shallow curve aligned nearly parallel to XY print plane',
    relevantParameter: 'part_orientation',
    intervention: 'Evaluate candidate orientation angles balancing slope steepness vs support footprint',
    expectedEffect: 'Steepens critical surfaces out of shallow-angle stair-step regime',
    tradeoff: 'May increase support mass, print height, or shift support scars',
    evidenceIds: ['builtin_geometry_orientation'],
    confidence: 0.8,
  },
  // Gloss / matte banding
  {
    id: 'rel_gloss_outer_speed',
    defectTag: 'gloss_matte_banding',
    possibleCause: 'Large layer-to-layer outer wall speed swings causing melt-time sheen changes',
    relevantParameter: 'outer_wall_speed',
    intervention: 'Stabilize outer wall speed ceiling so min/max outer speed stays consistent across layers',
    expectedEffect: 'Uniform specular sheen across full model height (especially PLA Silk)',
    tradeoff: 'Longer print duration on tall models',
    evidenceIds: ['builtin_physics_sheen'],
    confidence: 0.88,
  },
  // Overhang sag
  {
    id: 'rel_overhang_speed_cool',
    defectTag: 'overhang_sag',
    possibleCause: 'Insufficient cooling solidification time on cantilevered overhang walls',
    relevantParameter: 'overhang_2_4_speed',
    intervention: 'Slow overhang wall speeds and ensure overhang fan speed / cooling is active',
    expectedEffect: 'Allows extruded overhang beads to solidify before curling upward',
    tradeoff: 'Slowing too much without cooling causes nozzle radiant heat soak',
    evidenceIds: ['builtin_physics_overhang'],
    confidence: 0.88,
  },
  // Warping / bed adhesion
  {
    id: 'rel_warp_brim',
    defectTag: 'warping',
    possibleCause: 'High thermal shrinkage stress relative to base contact footprint',
    relevantParameter: 'brim_width',
    intervention: 'Add outer brim, verify clean bed & bed temperature, and enclose chamber for ABS/ASA',
    expectedEffect: 'Increases bed peel resistance around perimeter corners',
    tradeoff: 'Requires post-print brim removal on bottom edge',
    evidenceIds: ['builtin_physics_adhesion'],
    confidence: 0.9,
  },
];

@Injectable()
export class KnowledgeRelationshipGraphService {
  private readonly customEdges: KnowledgeRelationshipEdge[] = [];

  registerEdges(edges: KnowledgeRelationshipEdge[]): void {
    for (const e of edges) {
      if (!this.customEdges.some((x) => x.id === e.id)) {
        this.customEdges.push(e);
      }
    }
  }

  queryByDefect(defectTag: string): KnowledgeRelationshipEdge[] {
    const norm = defectTag.trim().toLowerCase();
    return [...BASE_CAUSAL_EDGES, ...this.customEdges].filter(
      (e) => e.defectTag.toLowerCase() === norm || e.defectTag.toLowerCase().includes(norm),
    );
  }

  queryByParameter(parameter: string): KnowledgeRelationshipEdge[] {
    const norm = parameter.trim().toLowerCase();
    return [...BASE_CAUSAL_EDGES, ...this.customEdges].filter(
      (e) => e.relevantParameter.toLowerCase() === norm,
    );
  }

  listAll(): KnowledgeRelationshipEdge[] {
    return [...BASE_CAUSAL_EDGES, ...this.customEdges];
  }
}
