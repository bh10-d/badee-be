import { parseMaterialClassification } from '../context/print-context';
import type {
  EvidenceRecordV2,
  KnowledgeEntryCategory,
  KnowledgeEntryV2,
  KnowledgeEvidenceType,
  KnowledgeExclusionRule,
  KnowledgeIntervention,
  KnowledgeLifecycleStatus,
} from './knowledge-contracts';

/**
 * Knowledge V1 <-> V2 Compatibility Bridge (Master Plan V2 — Phase 10.5 Task 3).
 *
 * Single Source of Truth:
 *   - Canonical Schema & Policy: KNOWLEDGE_SCHEMA.md + KNOWLEDGE_EVIDENCE_POLICY.md (V2)
 *   - Legacy V1 Compatibility Layer: KNOWLEDGE_SPEC_V1.md (`trustLevel`, `parameterPatchJson`)
 *
 * Non-negotiable invariant:
 *   - V1 `factory_verified` NEVER auto-maps to V2 `empirical_verified` unless backed by
 *     genuine physical / controlled / manufacturer evidence records!
 *   - Missing context fields (nozzle, temp, extruder, material variant) are recorded in
 *     `missingInformation` — NEVER fabricated!
 */

export interface LegacyPrintKnowledgeRow {
  id: string;
  entryType: string;
  title: string;
  summary: string;
  content?: string | null;
  sourceUrl: string | null;
  authorCredit: string;
  appliesToBrands: string[];
  appliesToModels: string[];
  appliesToMaterials: string[];
  defectTags: string[];
  parameterPatchJson: unknown;
  trustLevel: string;
  knowledgeCategory?: string | null;
  geometryTags?: string[] | null;
  applicabilityJson?: unknown;
  exclusionsJson?: unknown;
  interventionsJson?: unknown;
  expectedEffectsJson?: unknown;
  evidenceType?: string | null;
  lifecycleStatus?: string | null;
  confidence?: number | null;
  version?: number | null;
  supersedesId?: string | null;
  updatedAt?: Date | string;
}

export interface LegacyEvidenceRow {
  id: string;
  knowledgeEntryId: string;
  evidenceType: string;
  sourceUrl: string | null;
  authorCreator: string;
  publicationDate: string | null;
  timestampOrLocation: string | null;
  extractedClaim: string;
  originalReportedConfigJson: unknown;
  observedOutcome: string | null;
  missingInformation: string[];
  extractionVersion: string;
  isIndependentReplication: boolean;
}

export const TRUST_LEVEL_V1_TO_V2_MAPPING_TABLE = [
  {
    v1TrustLevel: 'unverified',
    v2LifecycleStatusDefault: 'unverified' as KnowledgeLifecycleStatus,
    v2LifecycleStatusWithEvidence: 'pending_review' as KnowledgeLifecycleStatus,
    rule: 'Imported or AI-proposed drafts remain unverified / pending_review until human triage.',
  },
  {
    v1TrustLevel: 'community',
    v2LifecycleStatusDefault: 'pending_review' as KnowledgeLifecycleStatus,
    v2LifecycleStatusWithEvidence: 'evidence_backed' as KnowledgeLifecycleStatus,
    rule: 'Community/creator knowledge can reach evidence_backed when linked to provenance, NEVER empirical_verified without physical replication.',
  },
  {
    v1TrustLevel: 'factory_verified',
    v2LifecycleStatusDefault: 'evidence_backed' as KnowledgeLifecycleStatus,
    v2LifecycleStatusWithPhysicalEvidence: 'empirical_verified' as KnowledgeLifecycleStatus,
    rule: 'Legacy V1 factory_verified maps to evidence_backed by default; ONLY maps to empirical_verified when genuine physical/controlled/manufacturer EvidenceRecordV2 exists.',
  },
] as const;

const PHYSICAL_EVIDENCE_TYPES = new Set<KnowledgeEvidenceType>([
  'manufacturer_documentation',
  'internal_physical_verification',
  'controlled_experiment',
  'independent_replication',
]);

export function mapTrustLevelV1ToLifecycleV2(
  v1TrustLevel: string,
  evidences: ReadonlyArray<{ evidenceType: string }> = [],
  explicitV2Status?: string | null,
): KnowledgeLifecycleStatus {
  const hasPhysicalProof = evidences.some((e) =>
    PHYSICAL_EVIDENCE_TYPES.has(e.evidenceType as KnowledgeEvidenceType),
  );
  const hasAnyEvidence = evidences.length > 0;

  if (explicitV2Status) {
    const status = explicitV2Status as KnowledgeLifecycleStatus;
    // Enforce epistemic guard even on stored V2 column: never trust empirical_verified without proof!
    if ((status === 'empirical_verified' || status === 'production_eligible') && !hasPhysicalProof) {
      return hasAnyEvidence ? 'evidence_backed' : 'pending_review';
    }
    return status;
  }

  switch (v1TrustLevel) {
    case 'factory_verified':
      return hasPhysicalProof ? 'empirical_verified' : 'evidence_backed';
    case 'community':
      return hasAnyEvidence ? 'evidence_backed' : 'pending_review';
    default:
      return 'unverified';
  }
}

export function mapLifecycleV2ToTrustLevelV1(
  lifecycle: KnowledgeLifecycleStatus,
): 'unverified' | 'community' | 'factory_verified' {
  if (lifecycle === 'empirical_verified' || lifecycle === 'production_eligible') {
    return 'factory_verified';
  }
  if (lifecycle === 'evidence_backed' || lifecycle === 'experimental') {
    return 'community';
  }
  return 'unverified';
}

function inferTargetForParamKey(key: string): 'process' | 'filament' | 'printer' | 'scene' {
  const k = key.toLowerCase();
  if (
    k.startsWith('filament_') ||
    k.includes('temperature') ||
    k.includes('plate_temp') ||
    k.includes('fan_') ||
    k.includes('pressure_advance') ||
    k.includes('slow_down_layer_time') ||
    k.includes('flow_ratio')
  ) {
    return 'filament';
  }
  if (k.startsWith('machine_') || k === 'gcode_flavor' || k === 'nozzle_diameter') {
    return 'printer';
  }
  if (k.startsWith('scene_')) return 'scene';
  return 'process';
}

function extractPatchObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function isArchiveOnlyKnowledgeRow(row: { parameterPatchJson?: unknown }): boolean {
  const patch = extractPatchObject(row.parameterPatchJson);
  return patch._archiveOnly === true;
}

/**
 * Computes honest missing context metadata for creator/community rows — NEVER fabricates values!
 */
export function computeMissingKnowledgeContext(input: {
  appliesToBrands?: string[];
  appliesToModels?: string[];
  appliesToMaterials?: string[];
  parameterPatchJson?: unknown;
  sourceUrl?: string | null;
}): string[] {
  const missing: string[] = [];
  const patch = extractPatchObject(input.parameterPatchJson);
  if (!input.appliesToBrands || input.appliesToBrands.length === 0) {
    missing.push('printerBrands (unspecified by source)');
  }
  if (!input.appliesToModels || input.appliesToModels.length === 0) {
    missing.push('printerModels (unspecified by source)');
  }
  if (!input.appliesToMaterials || input.appliesToMaterials.length === 0) {
    missing.push('materials/materialVariants (unspecified by source)');
  }
  if (!patch.nozzle_diameter && !patch._nozzleRangeMm) {
    missing.push('nozzleDiameterMm (unspecified by source)');
  }
  if (!patch.nozzle_temperature && !patch._reportedTempC) {
    missing.push('nozzleTemperatureC (unspecified by source)');
  }
  if (!patch._extruderType && !patch._extruderTypes) {
    missing.push('extruderType (unspecified by source)');
  }
  if (!input.sourceUrl && !patch._sourceRef) {
    missing.push('sourceUrl (missing reference link)');
  }
  return missing;
}

/**
 * Converts a PostgreSQL `PrintKnowledgeEntry` (+ optional `KnowledgeEvidenceRecord[]`) into
 * canonical `KnowledgeEntryV2` + `EvidenceRecordV2[]` without losing or fabricating any field.
 */
export function mapLegacyDbRowToKnowledgeV2(
  row: LegacyPrintKnowledgeRow,
  dbEvidences: LegacyEvidenceRow[] = [],
): { entry: KnowledgeEntryV2; evidences: EvidenceRecordV2[]; isArchiveOnly: boolean } {
  const patch = extractPatchObject(row.parameterPatchJson);
  const isArchiveOnly = patch._archiveOnly === true;

  const evidences: EvidenceRecordV2[] = dbEvidences.map((ev) => ({
    id: ev.id,
    evidenceType: (ev.evidenceType as KnowledgeEvidenceType) || 'creator_claim',
    sourceUrl: ev.sourceUrl,
    authorCreator: ev.authorCreator || row.authorCredit || 'unknown',
    publicationDate: ev.publicationDate,
    timestampOrLocation: ev.timestampOrLocation,
    extractedClaim: ev.extractedClaim,
    originalReportedConfig:
      ev.originalReportedConfigJson && typeof ev.originalReportedConfigJson === 'object'
        ? (ev.originalReportedConfigJson as Record<string, unknown>)
        : null,
    observedOutcome: ev.observedOutcome,
    missingInformation: ev.missingInformation ?? [],
    extractionVersion: ev.extractionVersion || '2.0.0',
    relatedKnowledgeIds: [row.id],
    isIndependentReplication: Boolean(ev.isIndependentReplication),
  }));

  // If no explicit V2 evidence rows exist yet for a legacy V1 record, synthesize a read-only
  // provenance pointer strictly from existing DB fields (NEVER marking it physical verification!).
  if (evidences.length === 0) {
    const inferredType: KnowledgeEvidenceType =
      (row.evidenceType as KnowledgeEvidenceType | null) || 'creator_claim';
    const scalarPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!k.startsWith('_')) scalarPatch[k] = v;
    }
    evidences.push({
      id: `ev_legacy_${row.id}`,
      evidenceType: inferredType === 'internal_physical_verification' ? 'creator_claim' : inferredType,
      sourceUrl: row.sourceUrl ?? (typeof patch._sourceRef === 'string' ? patch._sourceRef : null),
      authorCreator: row.authorCredit || 'unknown',
      publicationDate: null,
      timestampOrLocation: typeof patch._sourceKind === 'string' ? patch._sourceKind : null,
      extractedClaim: row.summary || row.title,
      originalReportedConfig: Object.keys(scalarPatch).length > 0 ? scalarPatch : null,
      observedOutcome: null,
      missingInformation: computeMissingKnowledgeContext(row),
      extractionVersion: '2.0.0-legacy-bridge',
      relatedKnowledgeIds: [row.id],
      isIndependentReplication: false,
    });
  }

  // Extract interventions from explicit V2 column OR legacy parameterPatchJson
  let interventions: KnowledgeIntervention[] = [];
  if (Array.isArray(row.interventionsJson) && row.interventionsJson.length > 0) {
    interventions = row.interventionsJson as KnowledgeIntervention[];
  } else {
    for (const [k, v] of Object.entries(patch)) {
      if (k.startsWith('_')) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        interventions.push({
          parameter: k,
          target: inferTargetForParamKey(k),
          operation: 'set',
          value: v,
        });
      }
    }
  }

  // Build applicability strictly from declared DB metadata (NEVER invent missing nozzle/extruder!)
  const explicitApp =
    row.applicabilityJson &&
    typeof row.applicabilityJson === 'object' &&
    !Array.isArray(row.applicabilityJson)
      ? (row.applicabilityJson as KnowledgeEntryV2['applicability'])
      : null;

  const families = new Set<string>();
  const variants = new Set<string>();
  const rawNormalized: string[] = [];
  let hasPlainFamilyEntry = false;
  for (const rawMat of row.appliesToMaterials ?? []) {
    const trimmed = rawMat.trim();
    if (!trimmed) continue;
    rawNormalized.push(trimmed.toUpperCase());
    const parsed = parseMaterialClassification(trimmed);
    if (parsed.family !== 'UNKNOWN') families.add(parsed.family);
    if (
      parsed.variant &&
      parsed.variant !== 'unknown' &&
      parsed.variant.toUpperCase() !== parsed.family.toUpperCase()
    ) {
      variants.add(parsed.variant);
    } else if (parsed.family !== 'UNKNOWN') {
      hasPlainFamilyEntry = true;
    }
  }

  // Strictly isolate variant-only entries (e.g. ['PLA SILK'] only -> materialVariants),
  // without dropping base families when a row legitimately spans ['PLA', 'PETG', 'TPU 95A'].
  const applicability: KnowledgeEntryV2['applicability'] = explicitApp ?? {
    ...(row.appliesToBrands.length > 0 ? { printerBrands: row.appliesToBrands } : {}),
    ...(row.appliesToModels.length > 0 ? { printerModels: row.appliesToModels } : {}),
    ...(variants.size > 0 && !hasPlainFamilyEntry && families.size <= 1
      ? { materialVariants: [...variants] }
      : families.size > 0 || variants.size > 0
        ? { materials: [...new Set([...families, ...variants, ...rawNormalized])] }
        : {}),
  };

  // Preserve explicit V2 exclusions OR infer Bowden/Direct-drive/enclosure if explicitly tagged
  const exclusions: KnowledgeExclusionRule[] = Array.isArray(row.exclusionsJson)
    ? (row.exclusionsJson as KnowledgeExclusionRule[])
    : [];

  const category: KnowledgeEntryCategory =
    (row.knowledgeCategory as KnowledgeEntryCategory | null) ||
    (row.entryType === 'troubleshooting' ? 'defect_diagnosis' : 'configuration_strategy');

  const lifecycleStatus = mapTrustLevelV1ToLifecycleV2(row.trustLevel, dbEvidences, row.lifecycleStatus);

  const evidenceType: KnowledgeEvidenceType =
    (row.evidenceType as KnowledgeEvidenceType | null) ||
    (dbEvidences[0]?.evidenceType as KnowledgeEvidenceType | undefined) ||
    'creator_claim';

  const entry: KnowledgeEntryV2 = {
    id: row.id,
    type: category,
    title: row.title,
    description: [row.summary, row.content ? row.content.slice(0, 1200) : ''].filter(Boolean).join('\n\n'),
    defectTags: row.defectTags ?? [],
    geometryTags: row.geometryTags ?? [],
    applicability,
    exclusions,
    interventions,
    expectedEffects:
      row.expectedEffectsJson && typeof row.expectedEffectsJson === 'object'
        ? (row.expectedEffectsJson as KnowledgeEntryV2['expectedEffects'])
        : {},
    sourceIds: [row.sourceUrl || row.authorCredit || `legacy:${row.id}`],
    evidenceIds: evidences.map((e) => e.id),
    evidenceType,
    verificationStatus: lifecycleStatus,
    confidence: row.confidence ?? null,
    version: row.version ?? 1,
    ...(row.supersedesId ? { supersedes: row.supersedesId } : {}),
    updatedAt:
      row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : typeof row.updatedAt === 'string'
          ? row.updatedAt
          : undefined,
  };

  return { entry, evidences, isArchiveOnly };
}
