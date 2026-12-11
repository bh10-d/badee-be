import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type {
  EvidenceRecordV2,
  KnowledgeApplicability,
  KnowledgeEntryCategory,
  KnowledgeEntryV2,
  KnowledgeEvidenceType,
  KnowledgeIntervention,
} from './knowledge-contracts';
import { KnowledgeGovernanceService } from './knowledge-governance.service';

/**
 * Multi-Slicer Knowledge Ingestion & Parameter Normalization Pipeline (Master Plan V2 — Phase 6.6).
 *
 * Pipeline stages:
 *   Source -> Extraction -> Parameter Normalization (Cura/Prusa/Bambu/Orca -> Canonical)
 *   -> Context Mapping -> Evidence Evaluation -> Deduplication -> Conflict Detection -> Review Queue
 *
 * Strictly enforces:
 *  - Never assumes parameters with the same name across slicers have identical units/semantics!
 *  - Never fabricates missing nozzle, temperature, material variant, or machine model from thin air!
 */

export type SourceSlicerDialect = 'orca' | 'bambu' | 'prusa' | 'cura' | 'unknown';

export interface RawKnowledgeIngestionPayload {
  sourceSlicer: SourceSlicerDialect;
  sourceUrl?: string | null;
  authorCreator: string;
  publicationDate?: string | null;
  timestampOrLocation?: string | null;
  title: string;
  description: string;
  category?: KnowledgeEntryCategory;
  evidenceType?: KnowledgeEvidenceType;
  defectTags?: string[];
  geometryTags?: string[];
  reportedContext?: {
    printerModels?: string[];
    kinematics?: Array<'bed_slinger' | 'corexy' | 'delta'>;
    extruderTypes?: Array<'direct_drive' | 'bowden'>;
    materials?: string[];
    materialVariants?: string[];
    nozzleMm?: number | null;
    slicerVersion?: string | null;
  };
  rawParameters: Record<string, unknown>;
  observedOutcome?: string | null;
}

export interface NormalizedParameterMapping {
  sourceKey: string;
  sourceValue: unknown;
  canonicalKey: string | null;
  target: 'process' | 'filament' | 'printer' | 'scene' | null;
  normalizedValue: unknown;
  unitConversionApplied: string | null;
  semanticCaveat: string | null;
  mapped: boolean;
}

export interface IngestionPipelineResult {
  entry: KnowledgeEntryV2;
  evidence: EvidenceRecordV2;
  parameterMappings: NormalizedParameterMapping[];
  unmappedParameters: string[];
  missingContextFields: string[];
  deduplicationFingerprint: string;
  isDuplicateOfExistingId: string | null;
  conflictsDetected: ReturnType<KnowledgeGovernanceService['detectConflicts']>;
}

interface SlicerKeyRule {
  canonicalKey: string;
  target: 'process' | 'filament' | 'printer' | 'scene';
  transform?: (val: unknown) => { value: unknown; note: string | null };
  semanticCaveat?: string;
}

const CURA_TO_CANONICAL: Record<string, SlicerKeyRule> = {
  wall_line_count: { canonicalKey: 'wall_loops', target: 'process' },
  infill_sparse_density: {
    canonicalKey: 'sparse_infill_density',
    target: 'process',
    transform: (v) => {
      const s = String(v).trim();
      return { value: s.endsWith('%') ? s : `${s}%`, note: 'Converted Cura numeric % to Orca % string' };
    },
  },
  material_flow: {
    canonicalKey: 'filament_flow_ratio',
    target: 'filament',
    transform: (v) => {
      const n = Number(String(v).replace(/%/g, '').trim());
      return Number.isFinite(n) && n > 2
        ? {
            value: Math.round((n / 100) * 1000) / 1000,
            note: 'Converted Cura % flow (e.g. 95) -> ratio (0.95)',
          }
        : { value: v, note: null };
    },
    semanticCaveat: 'Cura material_flow uses 0..150% while Orca filament_flow_ratio uses 0.0..1.5 multiplier',
  },
  material_print_temperature: { canonicalKey: 'nozzle_temperature', target: 'filament' },
  material_bed_temperature: { canonicalKey: 'textured_plate_temp', target: 'filament' },
  speed_wall_0: { canonicalKey: 'outer_wall_speed', target: 'process' },
  speed_wall_x: { canonicalKey: 'inner_wall_speed', target: 'process' },
  retraction_amount: { canonicalKey: 'filament_retraction_length', target: 'filament' },
  retraction_speed: { canonicalKey: 'filament_retraction_speed', target: 'filament' },
  retraction_hop: {
    canonicalKey: 'filament_z_hop',
    target: 'filament',
    semanticCaveat: 'Cura z-hop lift behavior differs from Orca Spiral/Slope Lift kinematics',
  },
  layer_height: { canonicalKey: 'layer_height', target: 'process' },
  support_angle: {
    canonicalKey: 'support_threshold_angle',
    target: 'process',
    semanticCaveat:
      'Verify overhang angle convention (from vertical vs from horizontal) across slicer versions',
  },
};

const PRUSA_TO_CANONICAL: Record<string, SlicerKeyRule> = {
  perimeters: { canonicalKey: 'wall_loops', target: 'process' },
  fill_density: { canonicalKey: 'sparse_infill_density', target: 'process' },
  external_perimeter_speed: { canonicalKey: 'outer_wall_speed', target: 'process' },
  perimeter_speed: { canonicalKey: 'inner_wall_speed', target: 'process' },
  extrusion_multiplier: { canonicalKey: 'filament_flow_ratio', target: 'filament' },
  temperature: { canonicalKey: 'nozzle_temperature', target: 'filament' },
  first_layer_temperature: { canonicalKey: 'nozzle_temperature_initial_layer', target: 'filament' },
  bed_temperature: { canonicalKey: 'textured_plate_temp', target: 'filament' },
  retract_length: { canonicalKey: 'retraction_length', target: 'printer' },
  retract_speed: { canonicalKey: 'retraction_speed', target: 'printer' },
  retract_lift: {
    canonicalKey: 'z_hop',
    target: 'printer',
    semanticCaveat: 'PrusaSlicer retract_lift is vertical lift; Orca supports Normal/Slope/Spiral Lift',
  },
  layer_height: { canonicalKey: 'layer_height', target: 'process' },
};

const ORCA_DIRECT_TARGETS: Record<string, 'process' | 'filament' | 'printer' | 'scene'> = {
  layer_height: 'process',
  initial_layer_print_height: 'process',
  wall_loops: 'process',
  wall_generator: 'process',
  wall_sequence: 'process',
  outer_wall_speed: 'process',
  inner_wall_speed: 'process',
  sparse_infill_density: 'process',
  sparse_infill_pattern: 'process',
  top_surface_pattern: 'process',
  outer_wall_acceleration: 'process',
  default_acceleration: 'process',
  support_type: 'process',
  support_threshold_angle: 'process',
  support_top_z_distance: 'process',
  brim_width: 'process',
  brim_type: 'process',
  seam_position: 'process',
  nozzle_temperature: 'filament',
  nozzle_temperature_initial_layer: 'filament',
  textured_plate_temp: 'filament',
  hot_plate_temp: 'filament',
  filament_flow_ratio: 'filament',
  filament_max_volumetric_speed: 'filament',
  pressure_advance: 'filament',
  filament_retraction_length: 'filament',
  filament_retraction_speed: 'filament',
  filament_z_hop: 'filament',
  slow_down_layer_time: 'filament',
  fan_min_speed: 'filament',
  fan_max_speed: 'filament',
  retraction_length: 'printer',
  retraction_speed: 'printer',
  z_hop: 'printer',
  z_hop_types: 'printer',
};

export function normalizeSlicerParameters(
  dialect: SourceSlicerDialect,
  rawParameters: Record<string, unknown>,
): NormalizedParameterMapping[] {
  const results: NormalizedParameterMapping[] = [];
  for (const [sourceKey, sourceValue] of Object.entries(rawParameters)) {
    const k = sourceKey.trim();
    if (!k) continue;

    if (dialect === 'cura' && CURA_TO_CANONICAL[k]) {
      const rule = CURA_TO_CANONICAL[k];
      const tr = rule.transform ? rule.transform(sourceValue) : { value: sourceValue, note: null };
      results.push({
        sourceKey: k,
        sourceValue,
        canonicalKey: rule.canonicalKey,
        target: rule.target,
        normalizedValue: tr.value,
        unitConversionApplied: tr.note,
        semanticCaveat: rule.semanticCaveat ?? null,
        mapped: true,
      });
      continue;
    }

    if (dialect === 'prusa' && PRUSA_TO_CANONICAL[k]) {
      const rule = PRUSA_TO_CANONICAL[k];
      const tr = rule.transform ? rule.transform(sourceValue) : { value: sourceValue, note: null };
      results.push({
        sourceKey: k,
        sourceValue,
        canonicalKey: rule.canonicalKey,
        target: rule.target,
        normalizedValue: tr.value,
        unitConversionApplied: tr.note,
        semanticCaveat: rule.semanticCaveat ?? null,
        mapped: true,
      });
      continue;
    }

    if ((dialect === 'orca' || dialect === 'bambu' || dialect === 'unknown') && ORCA_DIRECT_TARGETS[k]) {
      results.push({
        sourceKey: k,
        sourceValue,
        canonicalKey: k,
        target: ORCA_DIRECT_TARGETS[k],
        normalizedValue: sourceValue,
        unitConversionApplied: null,
        semanticCaveat:
          dialect === 'unknown'
            ? 'Source slicer unspecified — verify unit/semantic equivalence before production use'
            : null,
        mapped: true,
      });
      continue;
    }

    results.push({
      sourceKey: k,
      sourceValue,
      canonicalKey: null,
      target: null,
      normalizedValue: sourceValue,
      unitConversionApplied: null,
      semanticCaveat: `Unmapped parameter "${k}" from ${dialect} — preserved raw without guessing`,
      mapped: false,
    });
  }
  return results;
}

@Injectable()
export class MultiSlicerIngestionService {
  constructor(private readonly governance: KnowledgeGovernanceService) {}

  ingest(
    payload: RawKnowledgeIngestionPayload,
    existingEntries: KnowledgeEntryV2[] = [],
    existingEvidences: Map<string, EvidenceRecordV2> = new Map(),
  ): IngestionPipelineResult {
    // Stage 1–3: Extract & normalize multi-slicer parameters
    const mappings = normalizeSlicerParameters(payload.sourceSlicer, payload.rawParameters);
    const unmappedParameters = mappings.filter((m) => !m.mapped).map((m) => m.sourceKey);

    // Stage 4: Context mapping — NEVER invent missing nozzle/material/printer! Explicitly list missing fields.
    const rc = payload.reportedContext ?? {};
    const missingContextFields: string[] = [];
    if (!rc.printerModels || rc.printerModels.length === 0) missingContextFields.push('printerModel');
    if (!rc.extruderTypes || rc.extruderTypes.length === 0) missingContextFields.push('extruderType');
    if (!rc.materials || rc.materials.length === 0) missingContextFields.push('materialFamily');
    if (!rc.materialVariants || rc.materialVariants.length === 0) {
      missingContextFields.push('materialVariant');
    }
    if (rc.nozzleMm == null) missingContextFields.push('nozzleDiameterMm');
    if (!rc.slicerVersion) missingContextFields.push('slicerVersion');

    const applicability: KnowledgeApplicability = {
      ...(rc.printerModels?.length ? { printerModels: [...rc.printerModels] } : {}),
      ...(rc.kinematics?.length ? { kinematics: [...rc.kinematics] } : {}),
      ...(rc.extruderTypes?.length ? { extruderTypes: [...rc.extruderTypes] } : {}),
      ...(rc.materials?.length ? { materials: [...rc.materials] } : {}),
      ...(rc.materialVariants?.length ? { materialVariants: [...rc.materialVariants] } : {}),
      ...(rc.nozzleMm != null ? { nozzleRangeMm: [rc.nozzleMm, rc.nozzleMm] } : {}),
      ...(rc.slicerVersion ? { slicerVersions: [rc.slicerVersion] } : {}),
    };

    const interventions: KnowledgeIntervention[] = mappings
      .filter((m) => m.mapped && m.canonicalKey && m.target)
      .map((m) => ({
        parameter: m.canonicalKey!,
        target: m.target!,
        operation: 'set',
        value: m.normalizedValue,
        ...(m.semanticCaveat ? { tradeoffs: [m.semanticCaveat] } : {}),
      }));

    // Stage 5: Build provenance EvidenceRecordV2
    const evidenceType: KnowledgeEvidenceType = payload.evidenceType ?? 'creator_claim';
    const deduplicationFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          url: (payload.sourceUrl ?? '').trim().toLowerCase(),
          author: payload.authorCreator.trim().toLowerCase(),
          params: interventions.map((i) => [i.parameter, i.value]),
        }),
      )
      .digest('hex')
      .slice(0, 20);

    const entryId = `kbv2_${deduplicationFingerprint.slice(0, 12)}`;
    const evidenceId = `ev_${deduplicationFingerprint.slice(0, 12)}`;

    const evidence: EvidenceRecordV2 = {
      id: evidenceId,
      evidenceType,
      sourceUrl: payload.sourceUrl ?? null,
      authorCreator: payload.authorCreator,
      publicationDate: payload.publicationDate ?? null,
      timestampOrLocation: payload.timestampOrLocation ?? null,
      extractedClaim: payload.description,
      originalReportedConfig: { ...payload.rawParameters },
      observedOutcome: payload.observedOutcome ?? null,
      missingInformation: missingContextFields,
      extractionVersion: '2.0.0',
      relatedKnowledgeIds: [entryId],
      isIndependentReplication: evidenceType === 'independent_replication',
    };

    // Never auto-classify creator claims as hardware_constraint or empirical_verified!
    const safeCategory: KnowledgeEntryCategory =
      payload.category === 'hardware_constraint' && evidenceType === 'creator_claim'
        ? 'configuration_strategy'
        : (payload.category ?? 'configuration_strategy');

    const entry: KnowledgeEntryV2 = {
      id: entryId,
      type: safeCategory,
      title: payload.title,
      description: payload.description,
      defectTags: [...(payload.defectTags ?? [])],
      geometryTags: [...(payload.geometryTags ?? [])],
      applicability,
      exclusions: [],
      interventions,
      expectedEffects: {},
      sourceIds: payload.sourceUrl ? [payload.sourceUrl] : [payload.authorCreator],
      evidenceIds: [evidenceId],
      evidenceType,
      // Always enters Review Queue (`pending_review`) rather than auto-publishing to production!
      verificationStatus: 'pending_review',
      confidence: null,
      version: 1,
      updatedAt: new Date().toISOString(),
    };

    // Stage 6 & 7: Deduplication & Conflict Detection against existing store
    const dupMatch = existingEntries.find((ex) => ex.id === entryId);
    const mergedEvMap = new Map(existingEvidences);
    mergedEvMap.set(evidenceId, evidence);
    const conflictsDetected = this.governance.detectConflicts([...existingEntries, entry], mergedEvMap);

    return {
      entry,
      evidence,
      parameterMappings: mappings,
      unmappedParameters,
      missingContextFields,
      deduplicationFingerprint,
      isDuplicateOfExistingId: dupMatch ? dupMatch.id : null,
      conflictsDetected,
    };
  }
}
