import { z } from 'zod';
import type { PrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import type { ConfigurationTargetBundle } from '../configuration/config-resolver';
import type { ThreeStagePatchProvenanceDiff } from '../configuration/effective-config-pipeline';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import type {
  CalibrationContext,
  NozzleMaterialType,
  PrintContext,
  PrintPurpose,
} from '../context/print-context';

export type PrintObjectiveWeights = PrintContext['objective'];
export type PrintRequirements = PrintContext['requirements'];

import type {
  CandidateArchetype,
  CandidateLifecycleStatus,
  LocalFineZVerificationResult,
} from '../experiments/candidate-evaluation.service';
import type {
  ExperimentBenchmarkMode,
  ExperimentDatasetSplit,
  FilamentProfileIdentity,
  VirtualExperimentRecordV2,
} from '../experiments/experiment-contracts';
import type { EvidenceRecordV2, KnowledgeEntryV2 } from '../knowledge/knowledge-contracts';
import type { MeasurementCompletenessReport } from '../measurement/measurement-completeness.util';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { VirtualExperimentReferenceRecord } from '../retrieval/advanced-rag.service';
import type { FirmwareCapabilityProfile } from '../safety/firmware-capability-registry';

/**
 * Portable Offline Virtual Slicing Lab — Canonical Data Contracts & Security Guards
 * (Phase 11 Addendum — Sections 3, 5, 6, 7, 8).
 */

export const EXPERIMENT_PACKAGE_SCHEMA_VERSION = '1.0.0' as const;
export const RESULT_PACKAGE_SCHEMA_VERSION = '1.0.0' as const;
export const OFFLINE_LAB_RUNNER_VERSION = '11.0.0' as const;

export type ArtifactRetentionMode = 'MINIMAL' | 'SELECTIVE' | 'FULL';

export interface ArtifactRetentionPolicy {
  mode: ArtifactRetentionMode;
  /** Applicable in SELECTIVE mode (default 4: baseline + top Pareto + 1 control/debug) */
  maxRetainedGcodesPerModel: number;
  retainBaseline: boolean;
  retainPareto: boolean;
  retainControlSamples: boolean;
  retainFailureDebug: boolean;
}

export const DEFAULT_RETENTION_POLICY: ArtifactRetentionPolicy = {
  mode: 'SELECTIVE',
  maxRetainedGcodesPerModel: 4,
  retainBaseline: true,
  retainPareto: true,
  retainControlSamples: true,
  retainFailureDebug: true,
};

export interface ExperimentModelSpec {
  modelId: string;
  filename: string;
  /** Relative path inside `experiment-package.zip`, e.g. `stls/<sha256>.stl` */
  packageStlPath: string;
  stlSha256: string;
  stlBytes: number;
  modelFamily: string;
  modelLicense: string;
  modelSource: string;
  datasetSplit: ExperimentDatasetSplit;
  purpose: PrintPurpose;
  requirements?: PrintRequirements;
  objectiveOverride?: Partial<PrintObjectiveWeights>;
}

export interface ExperimentPackageProfiles {
  printerBrand: string;
  printerModel: string;
  extruderType: 'direct_drive' | 'bowden' | 'unknown';
  nozzleDiameterMm: number;
  nozzleMaterial: NozzleMaterialType;
  materialCode: string;
  materialVariant: string;
  filamentDensityGcm3: number;
  filamentDiameterMm: number;
  immutableFactoryPreset: ConfigurationTargetBundle;
}

export interface ExperimentBudgetSettings {
  maxCandidatesPerModel: number;
  maxParallelModels: number;
  maxMemoryMb: number;
  sliceTimeoutMs: number;
  /** Stop adaptive search early if no new Pareto candidate appears for N consecutive rounds */
  convergencePatienceRounds: number;
}

export interface ExperimentSearchStrategySettings {
  deterministicModeOnly: boolean;
  enableAdvisorCandidates: boolean;
  enableCommunityHypothesisCandidates: boolean;
  enableAdaptiveParetoMutation: boolean;
  enableLocalFineZCandidates: boolean;
  maxCommunityHypothesesPerModel: number;
  randomSeed: number;
}

export interface ExperimentPackageManifest {
  runtimeSettings?: import('./runtime-identity').RuntimeSelection;
  schemaVersion: typeof EXPERIMENT_PACKAGE_SCHEMA_VERSION;
  packageId: string;
  batchId: string;
  createdAt: string;
  exportedByHost: string;
  pinnedVersions: {
    engineVersion: string;
    analyzerVersion: string;
    optimizerVersion: string;
    knowledgeSnapshotVersion: string;
    retrievalVersion: string;
  };
  modelCount: number;
  objectives: PrintObjectiveWeights;
  budgets: ExperimentBudgetSettings;
  searchStrategy: ExperimentSearchStrategySettings;
  retentionPolicy: ArtifactRetentionPolicy;
  /** Strictly true; verified by secret scrubber prior to writing */
  secretsScrubbed: true;
  files: {
    models: 'models.json';
    profiles: 'profiles.json';
    calibrations: 'calibrations.json';
    hardwareConstraints: 'hardware-constraints.json';
    firmwareCapabilities: 'firmware-capabilities.json';
    knowledgeSnapshot: 'knowledge-snapshot.json.gz';
    virtualExperiences: 'virtual-experiences.json.gz';
    checksums: 'checksums.sha256';
  };
}

export interface OfflineKnowledgeSnapshotPayload {
  snapshotVersion: string;
  exportedAt: string;
  entryCount: number;
  evidenceCount: number;
  entries: KnowledgeEntryV2[];
  evidences: EvidenceRecordV2[];
  relationshipEdges: Array<{
    fromKey: string;
    toKey: string;
    relation: string;
    weight: number;
    note?: string;
  }>;
}

export interface OfflineCalibrationSnapshotPayload {
  exportedAt: string;
  calibration: CalibrationContext;
  /** Optional raw snapshot fields for provenance tracing (never auto-mutated) */
  sourceProfileId: string | null;
}

export interface OfflineHardwareConstraintsPayload {
  printerBrand: string;
  printerModel: string;
  hardwareSpecs: PrinterHardwareSpecs;
}

export interface OfflineFirmwareCapabilitiesPayload {
  exportedAt: string;
  profiles: Record<string, FirmwareCapabilityProfile>;
}

export interface OfflineVirtualExperienceSnapshotPayload {
  exportedAt: string;
  /** Strictly ONLY `development` split records (never validation or held_out!) */
  allowedSplit: 'development';
  records: VirtualExperimentReferenceRecord[];
}

// ---------------------------------------------------------------------------
// Compact Result Export (`experiment-results.zip`) Contracts (Section 7 & 8)
// ---------------------------------------------------------------------------

export interface CompactExperimentRow {
  vpqeSummary?: unknown;
  v3Evaluation?: unknown;
  experimentId: string;
  batchId: string;
  modelId: string;
  modelHash: string;
  modelFamily: string;
  modelLicense: string | null;
  modelSource: string | null;
  datasetSplit: ExperimentDatasetSplit;
  candidateId: string;
  archetype: CandidateArchetype;
  strategy: string;
  roundIndex: number;
  lifecycleStatus: CandidateLifecycleStatus;
  countsAsUniqueExperiment: boolean;
  duplicateOfCandidateId: string | null;
  parentCandidateId: string | null;
  candidateHash: string;
  reproducibilityKey: string;
  /** Content-hash references (ZERO duplicate full geometry/config/knowledge blobs!) */
  geometrySnapshotHash: string;
  baselineConfigHash: string;
  requestedConfigHash: string;
  resolvedConfigHash: string;
  effectiveConfigHash: string | null;
  printContextHash: string;
  /** Content hash of ImmutableSceneSnapshot (transforms + Local Fine Z layerRanges!) */
  sceneSnapshotHash?: string | null;
  /** Post-slice Local Fine Z effective object-extrusion verification report (if Local Fine Z requested) */
  localFineZVerification?: LocalFineZVerificationResult | null;
  knowledgeReferenceIds: string[];
  evidenceIds: string[];
  parameterChanges: Array<{
    parameter: string;
    target: string;
    previousValue: unknown;
    proposedValue: unknown;
    source: string;
    reason: string;
    evidenceIds?: string[];
    status?: 'accepted' | 'clamped' | 'rejected';
  }>;
  /** Phase 11.2 Priority 2 #6: 3-stage requested -> resolved -> effective provenance diffs */
  patchProvenanceDiffs?: ThreeStagePatchProvenanceDiff[];
  /** Phase 11.2 Priority 3: Authoritative printer×nozzle×material context identifier */
  authoritativeContextId?: string | null;
  /** Phase 11.2 Final Gate Section 3: Explicit benchmark methodology tag */
  benchmarkMode?: ExperimentBenchmarkMode;
  /** Phase 11.2 Final Gate Section 3: Exact OEM/upstream filament profile identity & SHA-256 */
  filamentProfileIdentity?: FilamentProfileIdentity | null;
  engineVersion: string;
  analyzerVersion: string;
  optimizerVersion: string;
  knowledgeSnapshotVersion: string;
  retrievalVersion: string | null;
  aiModelVersion: string | null;
  randomSeed: number | null;
  gcodeArtifactHash: string | null;
  gcodeRetainedInPackage: boolean;
  gcodePackagePath: string | null;
  normalizedToolpathHash: string | null;
  measurementReport: VirtualExperimentRecordV2['measurementReport'];
  /** Phase 11.2 Final Gate Section 1: Persisted Print Time Attribution (14 categories, physicalPrintTimeSec=null) */
  timeAttribution?: PrintTimeAttributionReport | null;
  evaluationReport: VirtualExperimentRecordV2['evaluationReport'];
  /** Phase 11.2 Final Gate Section 1: Blocking 9-metric schema completeness & RAG eligibility gate */
  measurementCompleteness?: MeasurementCompletenessReport | null;
  ragEligible?: boolean;
  /** Phase 11.5 P1: Explicit semantic distinction between effective, RAG-eligible, recovery, Pareto improvement & regressive evidence */
  outcomeClassification?: ExperimentOutcomeClassification | null;
  validationResult: VirtualExperimentRecordV2['validationResult'];
  /** True ONLY when OrcaSlicer was actually executed (false for pre-slice safety blocks or unsupported configs). */
  orcaInvoked?: boolean;
  sliceFailureReason: string | null;
  executionDurationMs: number;
  resourceUsage: VirtualExperimentRecordV2['resourceUsage'];
  physicalQcStatus: 'UNKNOWN';
  createdAt: string;
}

export interface CompactModelResultSummary {
  modelId: string;
  filename: string;
  stlSha256: string;
  stlBytes: number;
  modelFamily: string;
  modelLicense: string;
  modelSource: string;
  datasetSplit: ExperimentDatasetSplit;
  purpose: PrintPurpose;
  geometrySnapshotHash: string;
  /** Additional geometry snapshot hashes when the same STL was profiled across multiple nozzle diameters in a multi-context matrix. */
  geometrySnapshotHashes?: string[];
  geometryFeatureVector: GeometryFeatureVector;
  totalCandidatesExecuted: number;
  uniqueEffectiveCount: number;
  paretoCandidateIds: string[];
  status: string;
}

export interface CompactKnowledgeReferenceSummary {
  knowledgeSnapshotVersion: string;
  referencedEntries: Array<{
    knowledgeId: string;
    title: string;
    type: string;
    verificationStatus: string;
    evidenceIds: string[];
    sourceIds: string[];
    usedByExperimentIds: string[];
  }>;
}

export interface ExperimentOutcomeClassification {
  isEffective: boolean;
  isRagEligible: boolean;
  isBaseline: boolean;
  isBaselineRecovery: boolean;
  isParetoImprovement: boolean;
  isRegressiveCandidate: boolean;
  physicalValidationStatus: 'UNKNOWN';
  ragDoesNotImplySuperiorOrPhysicallyValidated: true;
  outcomeLabel:
    | 'baseline'
    | 'baseline_failed'
    | 'baseline_recovery'
    | 'pareto_improvement'
    | 'tradeoff_candidate'
    | 'regressive_candidate'
    | 'non_effective';
  deltasVsBaseline: {
    timePct: number | null;
    materialPct: number | null;
    qualityPoints: number | null;
    reliabilityPoints: number | null;
  } | null;
}

export interface CompactParetoFrontierEntry {
  /** Phase 11.5 P2: Unambiguous hardware context identity (printer:model:nozzle:material) */
  authoritativeContextId?: string | null;
  printerId?: string | null;
  nozzleDiameterMm?: number | null;
  materialFamily?: string | null;
  /** Unique isolation key `${modelHash}::${authoritativeContextId}` */
  frontierKey?: string;
  modelHash: string;
  modelId: string;
  filename: string;
  datasetSplit: ExperimentDatasetSplit;
  countsByLifecycleStatus: Record<CandidateLifecycleStatus, number>;
  validUniqueEffectiveCount: number;
  paretoFrontierCandidateIds: string[];
  /** Candidate lineage strictly scoped to this (modelHash, authoritativeContextId) cell */
  candidateLineage?: Array<{
    candidateId: string;
    parentCandidateId: string | null;
    strategy: string;
    lifecycleStatus: CandidateLifecycleStatus;
    isParetoOptimal: boolean;
    outcomeLabel?: ExperimentOutcomeClassification['outcomeLabel'];
  }>;
  allPhysicalQcUnknownWarning: boolean;
}

export interface CompactFailureRow {
  failureId: string;
  batchId: string;
  modelHash: string;
  candidateId: string;
  lifecycleStatus: CandidateLifecycleStatus;
  reason: string;
  debugArtifactHash: string | null;
  createdAt: string;
}

export interface CompactArtifactManifestEntry {
  artifactHash: string;
  kind: 'gcode_gz' | 'config_json' | 'stl';
  rawBytes: number;
  compressedBytes: number;
  retainedInPackage: boolean;
  packagePath: string | null;
  retentionReason: string;
  referencedByExperimentIds: string[];
}

export interface CompactResultManifest {
  sessionSummary?: Record<string, unknown>;
  identityInventory?: Array<{ engineVersion: string; observedEngineVersion: string | null; analyzerVersion: string; optimizerVersion: string; records: number }>;
  completionSemantics?: string;
  schemaVersion: typeof RESULT_PACKAGE_SCHEMA_VERSION;
  exportId: string;
  packageId: string;
  batchId: string;
  runnerMachineId: string;
  runnerVersion: typeof OFFLINE_LAB_RUNNER_VERSION;
  exportedAt: string;
  isPartialExport: boolean;
  batchStatus: string;
  /** Phase 11.2 Final Gate: Pinned authoritative registry SHA-256 digest & benchmark mode */
  registryDigest?: string | null;
  benchmarkMode?: ExperimentBenchmarkMode;
  completenessSummary?: {
    effectiveTotal: number;
    effectiveCompleteCount: number;
    effectiveIncompleteCount: number;
    ragEligibleCount: number;
  };
  /** V2 Data Integrity Gate: proves 100% of content-addressed snapshot hashes resolve inside the archive. */
  referentialIntegrity?: {
    verified: boolean;
    checkedReferences: number;
    missingReferences: string[];
  };
  retentionPolicy: ArtifactRetentionPolicy;
  pinnedVersions: ExperimentPackageManifest['pinnedVersions'];
  totals: {
    modelsTotal: number;
    modelsCompleted: number;
    modelsPartial?: number;
    modelsPending?: number;
    cellsPlanned?: number;
    cellsCompleted?: number;
    experimentsTotal: number;
    effectiveUniqueCount: number;
    failuresAndExcludedCount: number;
    retainedGcodeCount: number;
    prunedGcodeCount: number;
    deduplicatedConfigSnapshots: number;
  };
  storageMetrics: {
    inputPackageBytes: number;
    tempWorkspaceBytes: number;
    localArtifactStoreBytes: number;
    retainedGcodeBytes: number;
  };
  files: {
    experiments: 'experiments.jsonl.gz';
    models: 'models.json';
    knowledgeReferences: 'knowledge-references.json';
    paretoFrontiers: 'pareto-frontiers.json';
    failures: 'failures.jsonl';
    artifactManifest: 'artifact-manifest.json';
    checksums: 'checksums.sha256';
  };
}

// ---------------------------------------------------------------------------
// Zod Validation Schemas (Strict Package Verification)
// ---------------------------------------------------------------------------

export const RetentionPolicySchema = z.object({
  mode: z.enum(['MINIMAL', 'SELECTIVE', 'FULL']),
  maxRetainedGcodesPerModel: z.number().int().min(0).max(100),
  retainBaseline: z.boolean(),
  retainPareto: z.boolean(),
  retainControlSamples: z.boolean(),
  retainFailureDebug: z.boolean(),
});

export const ExperimentPackageManifestSchema = z.object({
  schemaVersion: z.literal(EXPERIMENT_PACKAGE_SCHEMA_VERSION),
  packageId: z.string().min(4),
  batchId: z.string().min(4),
  createdAt: z.string().min(10),
  exportedByHost: z.string().min(1),
  pinnedVersions: z.object({
    engineVersion: z.string().min(1),
    analyzerVersion: z.string().min(1),
    optimizerVersion: z.string().min(1),
    knowledgeSnapshotVersion: z.string().min(1),
    retrievalVersion: z.string().min(1),
  }),
  modelCount: z.number().int().min(1),
  objectives: z.object({
    qualityPriority: z.number(),
    speedPriority: z.number(),
    materialPriority: z.number(),
    strengthPriority: z.number(),
    reliabilityPriority: z.number(),
  }),
  budgets: z.object({
    maxCandidatesPerModel: z.number().int().min(1).max(50),
    maxParallelModels: z.number().int().min(1).max(16),
    maxMemoryMb: z.number().int().min(512).max(131072),
    sliceTimeoutMs: z.number().int().min(5000).max(600000),
    convergencePatienceRounds: z.number().int().min(1).max(10),
  }),
  searchStrategy: z.object({
    deterministicModeOnly: z.boolean(),
    enableAdvisorCandidates: z.boolean(),
    enableCommunityHypothesisCandidates: z.boolean(),
    enableAdaptiveParetoMutation: z.boolean(),
    enableLocalFineZCandidates: z.boolean(),
    maxCommunityHypothesesPerModel: z.number().int().min(0).max(20),
    randomSeed: z.number().int(),
  }),
  retentionPolicy: RetentionPolicySchema,
  secretsScrubbed: z.literal(true),
  files: z.object({
    models: z.literal('models.json'),
    profiles: z.literal('profiles.json'),
    calibrations: z.literal('calibrations.json'),
    hardwareConstraints: z.literal('hardware-constraints.json'),
    firmwareCapabilities: z.literal('firmware-capabilities.json'),
    knowledgeSnapshot: z.literal('knowledge-snapshot.json.gz'),
    virtualExperiences: z.literal('virtual-experiences.json.gz'),
    checksums: z.literal('checksums.sha256'),
  }),
});

export const CompactResultManifestSchema = z.object({
  sessionSummary: z.record(z.unknown()).optional(),
  identityInventory: z.array(z.object({ engineVersion: z.string(), observedEngineVersion: z.string().nullable(), analyzerVersion: z.string(), optimizerVersion: z.string(), records: z.number().int().positive() })).optional(),
  completionSemantics: z.string().optional(),
  schemaVersion: z.literal(RESULT_PACKAGE_SCHEMA_VERSION),
  exportId: z.string().min(4),
  packageId: z.string().min(4),
  batchId: z.string().min(4),
  runnerMachineId: z.string().min(1),
  runnerVersion: z.string().min(1),
  exportedAt: z.string().min(10),
  isPartialExport: z.boolean(),
  batchStatus: z.string().min(1),
  retentionPolicy: RetentionPolicySchema,
  pinnedVersions: z.object({
    engineVersion: z.string().min(1),
    analyzerVersion: z.string().min(1),
    optimizerVersion: z.string().min(1),
    knowledgeSnapshotVersion: z.string().min(1),
    retrievalVersion: z.string().min(1),
  }),
  totals: z.object({
    modelsTotal: z.number().int().min(0),
    modelsCompleted: z.number().int().min(0),
    modelsPartial: z.number().int().min(0).optional(),
    modelsPending: z.number().int().min(0).optional(),
    cellsPlanned: z.number().int().min(0).optional(),
    cellsCompleted: z.number().int().min(0).optional(),
    experimentsTotal: z.number().int().min(0),
    effectiveUniqueCount: z.number().int().min(0),
    failuresAndExcludedCount: z.number().int().min(0),
    retainedGcodeCount: z.number().int().min(0),
    prunedGcodeCount: z.number().int().min(0),
    deduplicatedConfigSnapshots: z.number().int().min(0),
  }),
  storageMetrics: z.object({
    inputPackageBytes: z.number().min(0),
    tempWorkspaceBytes: z.number().min(0),
    localArtifactStoreBytes: z.number().min(0),
    retainedGcodeBytes: z.number().min(0),
  }),
  files: z.object({
    experiments: z.literal('experiments.jsonl.gz'),
    models: z.literal('models.json'),
    knowledgeReferences: z.literal('knowledge-references.json'),
    paretoFrontiers: z.literal('pareto-frontiers.json'),
    failures: z.literal('failures.jsonl'),
    artifactManifest: z.literal('artifact-manifest.json'),
    checksums: z.literal('checksums.sha256'),
  }),
});

export const OfflineLabExecutionConfigSchema = z.object({
  batchId: z.string().min(1).optional(),
  modelsDirectory: z.string().min(1),
  /** Optional path to host-exported context ZIP (`host-context-snapshot.zip`) containing knowledge, calibration & hardware snapshot */
  hostContextPath: z.string().optional(),
  printerProfile: z.object({
    brand: z.string().min(1),
    model: z.string().min(1),
    extruderType: z.enum(['direct_drive', 'bowden', 'unknown']).default('direct_drive'),
    nozzleMaterial: z
      .enum(['brass', 'stainless_steel', 'hardened_steel', 'ruby_or_carbide', 'unknown'])
      .default('brass'),
  }),
  filamentProfile: z.object({
    materialCode: z.string().min(1),
    materialVariant: z.string().optional(),
    densityGcm3: z.number().positive().default(1.24),
    diameterMm: z.number().positive().default(1.75),
  }),
  nozzleDiameter: z.number().positive().default(0.4),
  candidateBudgetPerModel: z.number().int().min(1).max(50).default(10),
  concurrency: z.number().int().min(1).max(16).default(2),
  cpuLimit: z.number().positive().max(64).default(2.0),
  maxMemoryMb: z.number().int().min(512).max(131072).default(3584),
  sliceTimeoutMs: z.number().int().min(10000).max(600000).default(180000),
  retentionPolicy: RetentionPolicySchema.default(DEFAULT_RETENTION_POLICY),
  defaultPurpose: z
    .enum(['decorative', 'functional', 'precision_mechanical', 'prototype', 'unknown'])
    .default('unknown'),
  datasetSplitPolicy: z
    .object({
      developmentRatio: z.number().min(0.1).max(1).default(0.7),
      validationRatio: z.number().min(0).max(0.5).default(0.15),
      heldOutRatio: z.number().min(0).max(0.5).default(0.15),
      seed: z.number().int().default(20261211),
    })
    .default({
      developmentRatio: 0.7,
      validationRatio: 0.15,
      heldOutRatio: 0.15,
      seed: 20261211,
    }),
  autoGeometryProfiling: z.boolean().default(true),
  continueOnModelFailure: z.boolean().default(true),
  searchStrategy: z
    .object({
      deterministicModeOnly: z.boolean().default(true),
      enableAdvisorCandidates: z.boolean().default(true),
      enableCommunityHypothesisCandidates: z.boolean().default(true),
      enableAdaptiveParetoMutation: z.boolean().default(true),
      enableLocalFineZCandidates: z.boolean().default(true),
      maxCommunityHypothesesPerModel: z.number().int().min(0).max(20).default(2),
      randomSeed: z.number().int().default(42),
    })
    .default({
      deterministicModeOnly: true,
      enableAdvisorCandidates: true,
      enableCommunityHypothesisCandidates: true,
      enableAdaptiveParetoMutation: true,
      enableLocalFineZCandidates: true,
      maxCommunityHypothesesPerModel: 2,
      randomSeed: 42,
    }),
  presetOverrides: z
    .object({
      process: z.record(z.unknown()).optional(),
      filament: z.record(z.unknown()).optional(),
      printer: z.record(z.unknown()).optional(),
      scene: z.record(z.unknown()).optional(),
    })
    .optional(),
  pinnedSplitsBySha256: z.record(z.enum(['development', 'validation', 'held_out'])).optional(),
  pinnedFamiliesBySha256: z.record(z.string()).optional(),
  multiContextMatrix: z
    .object({
      enabled: z.boolean().default(false),
      printerIds: z.array(z.string()).optional(),
      nozzlesMm: z.array(z.number().positive()).optional(),
      materials: z.array(z.enum(['PLA', 'PETG'])).optional(),
      candidateBudgetPerContext: z.number().int().min(1).max(30).optional(),
      baselineOnly: z.boolean().optional(),
    })
    .optional(),
});

export type OfflineLabExecutionConfig = z.infer<typeof OfflineLabExecutionConfigSchema>;

export const HOST_CONTEXT_SCHEMA_VERSION = '1.0.0' as const;

export interface HostContextManifest {
  schemaVersion: typeof HOST_CONTEXT_SCHEMA_VERSION;
  contextId: string;
  exportedAt: string;
  exportedByHost: string;
  pinnedVersions: ExperimentPackageManifest['pinnedVersions'];
  printerBrand: string;
  printerModel: string;
  materialCode: string;
  nozzleDiameterMm: number;
  secretsScrubbed: true;
  files: {
    profiles: 'profiles.json';
    calibrations: 'calibrations.json';
    hardwareConstraints: 'hardware-constraints.json';
    firmwareCapabilities: 'firmware-capabilities.json';
    knowledgeSnapshot: 'knowledge-snapshot.json.gz';
    virtualExperiences: 'virtual-experiences.json.gz';
    checksums: 'checksums.sha256';
  };
}

// ---------------------------------------------------------------------------
// Secret & Credential Scrubbing Guard (Section 3 Mandatory Rule)
// ---------------------------------------------------------------------------

const FORBIDDEN_SECRET_KEY_RE =
  /^(database_url|jwt_secret|password|passwordhash|api_key|apikey|access_token|refresh_token|private_key|secret_key|client_secret|bearer|mqtt_password|lan_access_code|accesscode)$/i;

const FORBIDDEN_SECRET_VALUE_RE =
  /(postgres(?:ql)?:\/\/[^/\s]+:[^@\s]+@|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)/;

/**
 * Recursively scans an export payload before writing to disk and throws immediately if
 * ANY credential, DB connection URL, API key, JWT secret, or printer access code is present.
 */
export function assertNoSecretsInExport(payload: unknown, pathPrefix = '$'): void {
  if (payload === null || payload === undefined) return;
  if (typeof payload === 'string') {
    if (FORBIDDEN_SECRET_VALUE_RE.test(payload)) {
      throw new Error(
        `SECURITY BLOCK: Forbidden credential/secret pattern detected at "${pathPrefix}" — refusing export!`,
      );
    }
    return;
  }
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      assertNoSecretsInExport(payload[i], `${pathPrefix}[${i}]`);
    }
    return;
  }
  if (typeof payload === 'object') {
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(k) && v !== null && v !== undefined && String(v).trim() !== '') {
        throw new Error(
          `SECURITY BLOCK: Forbidden secret key "${k}" detected at "${pathPrefix}.${k}" — refusing export!`,
        );
      }
      assertNoSecretsInExport(v, `${pathPrefix}.${k}`);
    }
  }
}
