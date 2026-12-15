import { createHash } from 'crypto';
import type {
  ConfigurationTargetBundle,
  ResolvedConfigurationSnapshot,
} from '../configuration/config-resolver';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import type { PrintContext } from '../context/print-context';
import type {
  IndependentEvaluationReport,
  PhysicalQcStatus,
} from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { MeasurementCompletenessReport } from '../measurement/measurement-completeness.util';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { CandidateProposal } from '../optimization/candidate-proposal.service';
import type { FirmwareCompatibilityAudit } from '../safety/firmware-capability-registry';

/**
 * Canonical Virtual Experiment Record, Reproducibility & Dataset Split Contracts
 * (Master Plan V2 — Phase 9.2, 9.3, 9.4).
 *
 * Aligns 1:1 with Prisma `VirtualExperimentRecord` table while remaining completely
 * standalone and testable when PostgreSQL is offline.
 */

export type ExperimentDatasetSplit = 'development' | 'validation' | 'held_out';

export type ExperimentBenchmarkMode =
  | 'OEM_NATIVE_BENCHMARK'
  | 'CONTROLLED_MATERIAL_PROCESS_COMPARISON'
  | 'UNSPECIFIED';

/**
 * Exact filament preset identity & cryptographic provenance (Phase 11.2 Final Gate — Section 3).
 * Never merges distinct OEM filaments (e.g. HS PLA, Bambu PLA Basic, Elegoo PLA, Anycubic PLA)
 * into a single generic calibrated material!
 */
export interface FilamentProfileIdentity {
  profileName: string;
  vendor: string;
  materialFamily: string;
  materialVariant: string;
  sourceTier: 'oem_verified' | 'upstream_orca_audited' | 'custom_unverified';
  sourceLabel: string;
  pinnedCommitOrVersion: string;
  profileSha256: string | null;
  resolvedPayloadSha256: string;
}

export interface ExperimentResourceUsage {
  cpuUserMs: number;
  cpuSystemMs: number;
  /** Legacy field: Node.js worker daemon RSS (MB) at experiment completion (NOT per-Orca RSS!). */
  peakRssMb: number;
  heapUsedDeltaMb: number;
  gcodeRawBytes: number;
  gcodeCompressedBytes: number;
  artifactDeduplicated: boolean;
  /** Phase 11.5 P1: Explicit scoped memory metrics at completion */
  memoryScope?: 'node_daemon_process';
  daemonRssMb?: number;
  v8HeapUsedMb?: number;
  v8HeapTotalMb?: number;
  v8ExternalMb?: number;
  v8ArrayBuffersMb?: number;
  containerMemoryCurrentMb?: number | null;
}

export interface ExperimentValidationSummary {
  tier12Passed: boolean;
  tier3Passed: boolean;
  effectiveConfigVerified: boolean;
  effectiveConfigDiscrepancies: string[];
  firmwareAudit: FirmwareCompatibilityAudit | null;
  safetyBlockingIssues: string[];
}

export interface VirtualExperimentRecordV2 {
  experimentId: string;
  batchId: string | null;
  modelId: string | null;
  modelHash: string;
  modelFamily: string;
  modelLicense: string | null;
  modelSource: string | null;
  datasetSplit: ExperimentDatasetSplit;
  geometryFeatureVector: GeometryFeatureVector | null;
  printContext: PrintContext;
  baselineConfig: ConfigurationTargetBundle;
  requestedConfig: ConfigurationTargetBundle;
  effectiveConfig: Record<string, unknown> | null;
  candidateProposal: Omit<CandidateProposal, 'resolvedSnapshot'> | null;
  parentCandidateId: string | null;
  candidateHash: string;
  reproducibilityKey: string;
  engineVersion: string;
  analyzerVersion: string;
  optimizerVersion: string;
  knowledgeSnapshotVersion: string;
  retrievalVersion: string | null;
  aiModelVersion: string | null;
  randomSeed: number | null;
  gcodeArtifactPath: string | null;
  gcodeArtifactHash: string | null;
  measurementReportPath: string | null;
  configSnapshotPath: string | null;
  measurementReport: ToolpathFeatureVector | null;
  /** Canonical Print Time Attribution report (14 categories; physicalPrintTimeSec strictly null). */
  timeAttribution?: PrintTimeAttributionReport | null;
  evaluationReport: IndependentEvaluationReport | null;
  /** End-to-end 9-metric critical completeness & Experience-RAG eligibility audit. */
  measurementCompleteness?: MeasurementCompletenessReport | null;
  /** True ONLY when effective + all 9 critical metrics present + safety passed + development split + UNKNOWN physical QC. */
  ragEligible?: boolean;
  /** Explicitly separates OEM-native multi-printer benchmark from controlled material/process A/B tests. */
  benchmarkMode?: ExperimentBenchmarkMode;
  /** Exact OEM/upstream filament profile identity & SHA-256 (never merges HS PLA / PLA Basic / OEM PLA). */
  filamentProfileIdentity?: FilamentProfileIdentity | null;
  validationResult: ExperimentValidationSummary;
  /** True ONLY when OrcaSlicer CLI / worker was actually invoked (false when pre-slice safety or unsupported blocked). */
  orcaInvoked?: boolean;
  sliceFailureReason: string | null;
  executionDurationMs: number;
  resourceUsage: ExperimentResourceUsage;
  /** Strictly 'UNKNOWN' for virtual slicing experiments — NEVER fabricated as PASS! */
  physicalQcStatus: PhysicalQcStatus;
  createdAt: string;
}

export interface ReproducibilityFactors {
  vpqeIdentity?: string;
  modelHash: string;
  sceneHash: string;
  printerBrand: string;
  printerModel: string;
  firmwareProfileId: string;
  nozzleDiameterMm: number;
  materialVariant: string;
  filamentDensityGcm3: number;
  filamentDiameterMm: number;
  resolvedConfigHash: string;
  engineVersion: string;
  analyzerVersion: string;
  optimizerVersion: string;
  knowledgeSnapshotVersion: string;
  retrievalVersion: string | null;
  aiModelVersion: string | null;
  randomSeed: number | null;
}

/**
 * Deterministic SHA-256 Reproducibility & Deduplication Key (Master Plan 9.3).
 *
 * Includes EVERY factor that can change slicing output, measurement, or evaluation —
 * NEVER hashes only the STL or only process settings!
 */
export function computeReproducibilityKey(factors: ReproducibilityFactors): string {
  const canonicalPayload = {
    ...(factors.vpqeIdentity ? { vpqeIdentity: factors.vpqeIdentity } : {}),
    modelHash: factors.modelHash,
    sceneHash: factors.sceneHash,
    printerBrand: factors.printerBrand.trim().toLowerCase(),
    printerModel: factors.printerModel.trim().toLowerCase(),
    firmwareProfileId: factors.firmwareProfileId,
    nozzleDiameterMm: Math.round(factors.nozzleDiameterMm * 1000) / 1000,
    materialVariant: factors.materialVariant.trim().toUpperCase(),
    filamentDensityGcm3: Math.round(factors.filamentDensityGcm3 * 1000) / 1000,
    filamentDiameterMm: Math.round(factors.filamentDiameterMm * 1000) / 1000,
    resolvedConfigHash: factors.resolvedConfigHash,
    engineVersion: factors.engineVersion,
    analyzerVersion: factors.analyzerVersion,
    optimizerVersion: factors.optimizerVersion,
    knowledgeSnapshotVersion: factors.knowledgeSnapshotVersion,
    retrievalVersion: factors.retrievalVersion ?? null,
    aiModelVersion: factors.aiModelVersion ?? null,
    randomSeed: factors.randomSeed ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
}

export interface DatasetSplitRatios {
  development: number;
  validation: number;
  heldOut: number;
}

export const DEFAULT_DATASET_SPLIT_RATIOS: DatasetSplitRatios = {
  development: 0.7,
  validation: 0.15,
  heldOut: 0.15,
};

/**
 * Deterministic Model-Family Dataset Split (Master Plan 9.4).
 *
 * Splits strictly by `modelFamily` (or `modelHash` fallback), NEVER randomly per G-code!
 * Guarantees that ALL candidate G-codes generated from the same STL or geometry family
 * belong exclusively to a single split (`development`, `validation`, or `held_out`).
 */
export function assignDatasetSplitByModelFamily(
  modelFamilyOrHash: string,
  ratios: DatasetSplitRatios = DEFAULT_DATASET_SPLIT_RATIOS,
  explicitOverride?: ExperimentDatasetSplit | null,
): ExperimentDatasetSplit {
  if (explicitOverride) return explicitOverride;
  const key = modelFamilyOrHash.trim().toLowerCase();
  if (!key) return 'development';
  const digest = createHash('sha256').update(`split_v2:${key}`).digest();
  // Map first 4 bytes deterministically into [0, 1)
  const bucket = digest.readUInt32BE(0) / 0x100000000;
  const devCutoff = Math.max(0, Math.min(1, ratios.development));
  const valCutoff = Math.max(devCutoff, Math.min(1, ratios.development + ratios.validation));
  if (bucket < devCutoff) return 'development';
  if (bucket < valCutoff) return 'validation';
  return 'held_out';
}

/**
 * Verifies zero train/test leakage across a collection of experiment records:
 * no single `modelHash` or `modelFamily` may appear in more than one split!
 */
export function verifyNoDatasetSplitLeakage(
  records: ReadonlyArray<{ modelHash: string; modelFamily: string; datasetSplit: ExperimentDatasetSplit }>,
): { valid: boolean; leakageViolations: string[] } {
  const familySplits = new Map<string, Set<ExperimentDatasetSplit>>();
  const hashSplits = new Map<string, Set<ExperimentDatasetSplit>>();
  const leakageViolations: string[] = [];

  for (const r of records) {
    const fam = r.modelFamily.trim().toLowerCase();
    if (fam) {
      const s = familySplits.get(fam) ?? new Set();
      s.add(r.datasetSplit);
      familySplits.set(fam, s);
    }
    const mh = r.modelHash.trim().toLowerCase();
    if (mh) {
      const s = hashSplits.get(mh) ?? new Set();
      s.add(r.datasetSplit);
      hashSplits.set(mh, s);
    }
  }

  for (const [fam, splits] of familySplits.entries()) {
    if (splits.size > 1) {
      leakageViolations.push(
        `Model family "${fam}" spans multiple dataset splits: [${[...splits].join(', ')}]`,
      );
    }
  }
  for (const [mh, splits] of hashSplits.entries()) {
    if (splits.size > 1) {
      leakageViolations.push(`Model hash "${mh}" spans multiple dataset splits: [${[...splits].join(', ')}]`);
    }
  }

  return {
    valid: leakageViolations.length === 0,
    leakageViolations,
  };
}

export function extractReproducibilityFactorsFromSnapshot(input: {
  modelHash: string;
  sceneHash: string;
  context: PrintContext;
  resolvedConfiguration: ResolvedConfigurationSnapshot;
  engineVersion: string;
  analyzerVersion: string;
  optimizerVersion: string;
  knowledgeSnapshotVersion: string;
  retrievalVersion?: string | null;
  aiModelVersion?: string | null;
  randomSeed?: number | null;
}): ReproducibilityFactors {
  return {
    modelHash: input.modelHash,
    sceneHash: input.sceneHash,
    printerBrand: input.context.printer.brand,
    printerModel: input.context.printer.model,
    firmwareProfileId: input.context.printer.firmwareProfileId,
    nozzleDiameterMm: input.context.nozzle.diameterMm,
    materialVariant: input.context.filament.variant,
    filamentDensityGcm3: input.context.filament.densityGcm3,
    filamentDiameterMm: input.context.filament.diameterMm,
    resolvedConfigHash: input.resolvedConfiguration.configHash,
    engineVersion: input.engineVersion,
    analyzerVersion: input.analyzerVersion,
    optimizerVersion: input.optimizerVersion,
    knowledgeSnapshotVersion: input.knowledgeSnapshotVersion,
    retrievalVersion: input.retrievalVersion ?? null,
    aiModelVersion: input.aiModelVersion ?? null,
    randomSeed: input.randomSeed ?? null,
  };
}
