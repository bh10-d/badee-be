/**
 * Standardized Knowledge, Evidence, Lifecycle & Relationship Contracts (Master Plan V2 — Phase 6).
 *
 * Strictly separates 3 distinct stores & evidence tiers:
 *  1. Knowledge Dataset (structured technical/creator/empirical claims with applicability + exclusions)
 *  2. Virtual Experiment Dataset (slicing/toolpath evidence — NEVER promoted to physical evidence!)
 *  3. Physical Print Dataset (real print QC, measurements, photos, telemetry)
 */

export type KnowledgeEntryCategory =
  | 'hardware_constraint'
  | 'material_property'
  | 'parameter_semantics'
  | 'defect_diagnosis'
  | 'parameter_relationship'
  | 'configuration_strategy'
  | 'experimental_observation';

export type KnowledgeLifecycleStatus =
  | 'imported'
  | 'extracted'
  | 'pending_review'
  | 'unverified'
  | 'evidence_backed'
  | 'experimental'
  | 'empirical_verified'
  | 'production_eligible'
  | 'disputed'
  | 'deprecated';

export type KnowledgeEvidenceType =
  | 'manufacturer_documentation'
  | 'creator_claim'
  | 'physical_print_observation'
  | 'before_after_comparison'
  | 'controlled_experiment'
  | 'independent_replication'
  | 'virtual_slicing_evidence'
  | 'internal_physical_verification';

export interface KnowledgeApplicability {
  printerBrands?: string[];
  printerModels?: string[];
  kinematics?: Array<'bed_slinger' | 'corexy' | 'delta'>;
  extruderTypes?: Array<'direct_drive' | 'bowden'>;
  materials?: string[];
  materialVariants?: string[];
  nozzleRangeMm?: [number, number];
  layerHeightRangeMm?: [number, number];
  modelHeightRangeMm?: [number, number];
  purposes?: string[];
  slicerVersions?: string[];
}

export interface KnowledgeExclusionRule {
  field:
    | 'printerModel'
    | 'kinematics'
    | 'extruderType'
    | 'material'
    | 'materialVariant'
    | 'nozzleMaterial'
    | 'enclosure';
  values: string[];
  reason: string;
}

export interface KnowledgeIntervention {
  parameter: string;
  target: 'process' | 'filament' | 'printer' | 'scene';
  operation: 'set' | 'increase' | 'decrease' | 'range' | 'advisory';
  value?: unknown;
  range?: [number, number];
  unit?: string;
  dependencies?: string[];
  tradeoffs?: string[];
}

export interface KnowledgeExpectedEffects {
  quality?: string;
  time?: string;
  material?: string;
  reliability?: string;
  strength?: string;
}

export interface KnowledgeEntryV2 {
  id: string;
  type: KnowledgeEntryCategory;
  title: string;
  description: string;
  defectTags: string[];
  geometryTags: string[];
  applicability: KnowledgeApplicability;
  exclusions: KnowledgeExclusionRule[];
  interventions: KnowledgeIntervention[];
  expectedEffects: KnowledgeExpectedEffects;
  sourceIds: string[];
  evidenceIds: string[];
  evidenceType: KnowledgeEvidenceType;
  verificationStatus: KnowledgeLifecycleStatus;
  confidence: number | null;
  version: number;
  supersedes?: string;
  updatedAt?: string;
}

export interface EvidenceRecordV2 {
  id: string;
  evidenceType: KnowledgeEvidenceType;
  sourceUrl: string | null;
  authorCreator: string;
  publicationDate: string | null;
  timestampOrLocation: string | null;
  extractedClaim: string;
  originalReportedConfig: Record<string, unknown> | null;
  observedOutcome: string | null;
  missingInformation: string[];
  extractionVersion: string;
  relatedKnowledgeIds: string[];
  isIndependentReplication: boolean;
}

export interface KnowledgeRelationshipEdge {
  id: string;
  defectTag: string;
  possibleCause: string;
  relevantParameter: string;
  intervention: string;
  expectedEffect: string;
  tradeoff: string | null;
  evidenceIds: string[];
  confidence: number | null;
}

export interface KnowledgeConflictRecord {
  id: string;
  parameter: string;
  entryAId: string;
  entryBId: string;
  valueA: unknown;
  valueB: unknown;
  conflictKind: 'direct_contradiction' | 'different_applicability_context' | 'duplicate_or_copied_source';
  differingConditions: string[];
  supportingEvidenceA: string[];
  supportingEvidenceB: string[];
  resolutionPolicy: 'coexist_hypotheses' | 'context_scoped' | 'deduplicate_source';
  explanation: string;
}
