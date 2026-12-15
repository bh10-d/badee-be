import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { PrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { GcodeValidatorService, type TrustedOemMacroProvenance } from '../../rentals/gcode-validator.service';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import type {
  ConfigurationTargetBundle,
  ResolvedConfigurationSnapshot,
} from '../configuration/config-resolver';
import { verifyEffectiveGcodeConfiguration } from '../configuration/effective-config-pipeline';
import { computeSceneHash } from '../configuration/state-isolation';
import {
  GeometryAnalysisService,
  type GeometryFeatureVector,
  type GeometryTransformInput,
} from '../context/geometry-analysis.service';
import type { PrintContext } from '../context/print-context';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import {
  CANONICAL_MEASUREMENT_ANALYZER_VERSION,
  CanonicalGcodeMeasurementService,
} from '../measurement/canonical-gcode-measurement.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import { PrintTimeAttributionService } from '../measurement/print-time-attribution.service';
import type { GcodePostProcessPool, VpqeAnalysisMode } from '../offline-lab/gcode-postprocess-pool';
import { detachStringsDeep, readLinuxCgroupMemoryCurrentMb } from '../offline-lab/runtime-health.util';
import type { CandidateProposal } from '../optimization/candidate-proposal.service';
import {
  observeOrca253Capabilities,
  observeZaaCapabilities,
  ZAA_KEYS,
} from '../optimization/orca-capability-registry';
import { toSafetyValidationSettingsDto } from '../optimization/refinement-strategies.service';
import {
  DEPOSITION_SUPPORT_ANALYZER_VERSION,
  DepositionSupportAnalyzerService,
  type DepositionSupportReport,
} from '../quality/deposition-support-analyzer.service';
import {
  FULL_SURFACE_VERSION,
  FullSurfaceQualityService,
  type FullSurfaceReport,
} from '../quality/full-surface-quality.service';
import {
  type AuthoritativeGeometryTransform,
  computeAuthoritativeBedCenterTransform,
} from '../quality/geometry-transform';
import { vpqeCacheIdentity } from '../quality/vpqe-identity';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';
import type { ExperimentArtifactStorageService } from './artifact-storage.service';
import {
  checkLocalFineZEngineSupport,
  verifyEffectiveLocalFineZFromGcode,
} from './candidate-evaluation.service';
import {
  assignDatasetSplitByModelFamily,
  computeReproducibilityKey,
  type ExperimentBenchmarkMode,
  type ExperimentDatasetSplit,
  extractReproducibilityFactorsFromSnapshot,
  type FilamentProfileIdentity,
  type VirtualExperimentRecordV2,
} from './experiment-contracts';

/**
 * Headless Immutable-Snapshot Slicing Interface (Master Plan V2 — Phase 9.1).
 *
 * Architectural isolation guarantees:
 *  - ZERO dependency on Studio UI state, QueueService, PrintJob, PrintersService, or active projects.
 *  - NEVER sends G-code to any printer, NEVER overwrites presets, NEVER mutates calibration.
 *  - Enforces 3-tier Hardware Safety Gate BEFORE and AFTER slicing.
 *  - Reproducible via deterministic ReproducibilityKey covering model + scene + printer +
 *    material + nozzle + resolved config + engine/analyzer/optimizer/knowledge versions.
 */

export interface ImmutableModelArtifact {
  modelId?: string | null;
  filename: string;
  modelFamily: string;
  modelLicense?: string | null;
  modelSource?: string | null;
  stlBuffer: Buffer;
  /** Optional pre-computed SHA-256 (verified if omitted) */
  stlSha256?: string;
}

export interface ImmutableSceneSnapshot {
  transforms?: GeometryTransformInput;
  layerRanges?: Array<{
    minZMm: number;
    maxZMm: number;
    overrides: Record<string, string | number | boolean>;
  }>;
  extruders?: Record<string, number>;
}

export interface SlicerAdapterInput {
  stlBuffer: Buffer;
  stlSha256?: string;
  filename: string;
  sceneSnapshot: ImmutableSceneSnapshot;
  resolvedConfig: ConfigurationTargetBundle;
  printContext: PrintContext;
  engineVersion: string;
  executionMode: 'experiment' | 'validation_pilot';
}

export interface SlicerAdapterTimings {
  orcaPrepMs: number;
  orcaExecMs: number;
  gcodePostMs: number;
  centeredStlCacheHit: boolean;
}

export interface SlicerAdapterOutput {
  ok: boolean;
  gcodeText?: string;
  errorMessage?: string;
  forceStopped?: boolean;
  timings?: SlicerAdapterTimings;
}

export interface SlicerExecutionAdapter {
  readonly adapterName: string;
  slice(input: SlicerAdapterInput): Promise<SlicerAdapterOutput>;
}

export interface SliceImmutableSnapshotRequest {
  modelArtifact: ImmutableModelArtifact;
  sceneSnapshot: ImmutableSceneSnapshot;
  resolvedConfiguration: ResolvedConfigurationSnapshot;
  baselineConfiguration?: ConfigurationTargetBundle;
  printContext: PrintContext;
  hardwareSpecs: PrinterHardwareSpecs;
  engineVersion: string;
  optimizerVersion?: string;
  knowledgeSnapshotVersion: string;
  retrievalVersion?: string | null;
  aiModelVersion?: string | null;
  randomSeed?: number | null;
  executionMode: 'experiment' | 'validation_pilot';
  batchId?: string | null;
  candidateProposal?: CandidateProposal | null;
  parentCandidateId?: string | null;
  explicitDatasetSplit?: ExperimentDatasetSplit | null;
  /** Optional precomputed geometry to avoid re-parsing the same STL across candidates */
  precomputedGeometry?: GeometryFeatureVector | null;
  /** Injectable execution adapter (OrcaSlicer HTTP worker or deterministic test/replay adapter) */
  slicerAdapter: SlicerExecutionAdapter;
  /** Optional deduplicated experiment artifact storage */
  artifactStorage?: ExperimentArtifactStorageService | null;
  /** Phase 11.5 P1: Skip in-memory record cache during large SQLite-backed batch runs to bound RAM. */
  disableRecordCache?: boolean;
  /** Phase 11.5.1: Optional bounded worker_threads pool to offload heavy G-code validation & measurement */
  postProcessPool?: GcodePostProcessPool | null;
  /** Phase 11.5.1: Called immediately after OrcaSlicer exits so its CPU lease can be released before post-processing */
  onOrcaComplete?: () => void;
  /** Phase 12 Gate 5: Optional VPQE geometric quality & deposition support analysis (feature-gated, default off) */
  vpqeOptions?: {
    mode: VpqeAnalysisMode;
    authoritativeTransform?: AuthoritativeGeometryTransform | null;
  } | null;
}

async function* yieldGcodeLines(gcodeText: string): AsyncGenerator<string> {
  let start = 0;
  let nl = gcodeText.indexOf('\n');
  while (nl >= 0) {
    yield gcodeText.slice(start, nl).replace(/\r$/, '');
    start = nl + 1;
    nl = gcodeText.indexOf('\n', start);
  }
  if (start < gcodeText.length) yield gcodeText.slice(start);
}

function numOpt(map: Record<string, unknown>, key: string): number | undefined {
  const v = map[key];
  if (v === undefined || v === null || typeof v === 'boolean') return undefined;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : undefined;
}

@Injectable()
export class HeadlessSlicingService {
  private static readonly MAX_RECORD_CACHE_ENTRIES = 32;
  private readonly recordCacheByReproKey = new Map<string, VirtualExperimentRecordV2>();
  private readonly timeAttributionEngine = new PrintTimeAttributionService();
  private readonly authoritativeRegistry = new AuthoritativeProfileRegistryService();
  private readonly fullSurfaceAnalyzer = new FullSurfaceQualityService();
  private readonly supportAnalyzer = new DepositionSupportAnalyzerService();
  private readonly oemProvenanceCache = new Map<
    string,
    {
      authoritativeContextId: string;
      registryDigest: string;
      expectedStartRaw: string;
      expectedStartTemplateSha256: string;
      filamentProfileIdentity: FilamentProfileIdentity;
    }
  >();

  constructor(
    private readonly geometryAnalyzer: GeometryAnalysisService,
    private readonly safetyGate: HardwareSafetyGateService,
    private readonly gcodeValidator: GcodeValidatorService,
    private readonly measurementEngine: CanonicalGcodeMeasurementService,
    private readonly evaluationEngine: IndependentEvaluationService,
  ) {}

  getCachedRecordByReproducibilityKey(reproKey: string): VirtualExperimentRecordV2 | null {
    return this.recordCacheByReproKey.get(reproKey) ?? null;
  }

  clearCache(): void {
    this.recordCacheByReproKey.clear();
  }

  private putBoundedRecordCache(
    reproKey: string,
    record: VirtualExperimentRecordV2,
    disabled?: boolean,
  ): void {
    if (disabled) return;
    if (this.recordCacheByReproKey.has(reproKey)) {
      this.recordCacheByReproKey.delete(reproKey);
    } else if (this.recordCacheByReproKey.size >= HeadlessSlicingService.MAX_RECORD_CACHE_ENTRIES) {
      const oldest = this.recordCacheByReproKey.keys().next().value;
      if (oldest !== undefined) this.recordCacheByReproKey.delete(oldest);
    }
    this.recordCacheByReproKey.set(reproKey, record);
  }

  /**
   * Executes one completely isolated, reproducible headless slicing experiment from
   * an immutable snapshot — zero side effects on Studio, Queue, Printers, or Calibration!
   */
  async sliceImmutableSnapshot(req: SliceImmutableSnapshotRequest): Promise<{
    record: VirtualExperimentRecordV2;
    reproducibilityCacheHit: boolean;
    vpqeReports?: {
      surfaceReport: FullSurfaceReport | null;
      supportReport: DepositionSupportReport | null;
    } | null;
  }> {
    const t0 = Date.now();
    const cpuStart = process.cpuUsage();
    const heapStart = process.memoryUsage().heapUsed;

    const modelHash =
      req.modelArtifact.stlSha256 ?? createHash('sha256').update(req.modelArtifact.stlBuffer).digest('hex');

    const sceneHash = computeSceneHash({
      modelHash,
      transforms: (req.sceneSnapshot.transforms ?? {}) as Record<string, unknown>,
      layerRanges: req.sceneSnapshot.layerRanges ?? [],
      extruders: req.sceneSnapshot.extruders ?? {},
    });

    const optimizerVersion = req.optimizerVersion ?? '2.0.0';
    const reproFactors = extractReproducibilityFactorsFromSnapshot({
      modelHash,
      sceneHash,
      context: req.printContext,
      resolvedConfiguration: req.resolvedConfiguration,
      engineVersion: req.engineVersion,
      analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
      optimizerVersion,
      knowledgeSnapshotVersion: req.knowledgeSnapshotVersion,
      retrievalVersion: req.retrievalVersion ?? null,
      aiModelVersion: req.aiModelVersion ?? null,
      randomSeed: req.randomSeed ?? null,
    });
    const vpqeMode = req.vpqeOptions?.mode ?? 'off';
    if ((optimizerVersion.startsWith('3.') || optimizerVersion.startsWith('4.')) && vpqeMode === 'off') {
      throw new Error('V3_REQUIRES_VPQE: no silent V2 execution');
    }
    const reproducibilityKey = computeReproducibilityKey({
      ...reproFactors,
      vpqeIdentity: vpqeCacheIdentity(vpqeMode),
    });

    // 1. Reproducibility cache check (exact deterministic replay!)
    const cached = this.recordCacheByReproKey.get(reproducibilityKey);
    if (cached) {
      return { record: cached, reproducibilityCacheHit: true };
    }

    // 2. Deterministic model-family dataset split (zero leakage across same STL/family!)
    const datasetSplit = assignDatasetSplitByModelFamily(
      req.modelArtifact.modelFamily || modelHash,
      undefined,
      req.explicitDatasetSplit ?? null,
    );

    // 3. Pre-slicing geometry analysis on exact transformed STL (if not already provided)
    const geometry: GeometryFeatureVector | null =
      req.precomputedGeometry ??
      req.printContext.geometry ??
      this.geometryAnalyzer.analyzeStl(req.modelArtifact.filename, req.modelArtifact.stlBuffer, {
        transform: req.sceneSnapshot.transforms,
        buildVolumeMm: req.hardwareSpecs.buildVolumeMm,
      });

    const enrichedContext: PrintContext = {
      ...req.printContext,
      geometry,
    };

    const candidateHash = createHash('sha256')
      .update(`${modelHash}|${sceneHash}|${req.resolvedConfiguration.configHash}`)
      .digest('hex');

    const experimentId = `exp_${reproducibilityKey.slice(0, 16)}`;

    // 4. Pre-slicing Hardware Safety Gate (Tier 1 & Tier 2) — blocks unsafe configs BEFORE slicing!
    const safetyDto = toSafetyValidationSettingsDto(req.resolvedConfiguration.resolved, enrichedContext);
    const tier1 = this.safetyGate.validateParameters(safetyDto, req.hardwareSpecs, {
      printerBrand: enrichedContext.printer.brand,
      printerModel: enrichedContext.printer.model,
    });
    const tier2 = this.safetyGate.validateCrossParameters(safetyDto, req.hardwareSpecs, {
      printerBrand: enrichedContext.printer.brand,
      printerModel: enrichedContext.printer.model,
    });
    const preSliceBlocks = [...tier1, ...tier2.findings]
      .filter(
        (f) => f.severity === 'block' || (f.category === 'hardware_absolute_limit' && f.severity === 'clamp'),
      )
      .map((f) => `[${f.code}] ${f.message}`);

    const proposalMeta = req.candidateProposal
      ? (({ resolvedSnapshot: _omit, ...rest }) => rest)(req.candidateProposal)
      : null;

    if (preSliceBlocks.length > 0) {
      const cpuDelta = process.cpuUsage(cpuStart);
      const memNow = process.memoryUsage();
      const blockedRecord: VirtualExperimentRecordV2 = Object.freeze({
        experimentId,
        batchId: req.batchId ?? null,
        modelId: req.modelArtifact.modelId ?? null,
        modelHash,
        modelFamily: req.modelArtifact.modelFamily,
        modelLicense: req.modelArtifact.modelLicense ?? null,
        modelSource: req.modelArtifact.modelSource ?? null,
        datasetSplit,
        geometryFeatureVector: geometry,
        printContext: enrichedContext,
        baselineConfig: req.baselineConfiguration ?? req.resolvedConfiguration.resolved,
        requestedConfig: req.resolvedConfiguration.resolved,
        effectiveConfig: null,
        candidateProposal: proposalMeta,
        parentCandidateId: req.parentCandidateId ?? null,
        candidateHash,
        reproducibilityKey,
        engineVersion: req.engineVersion,
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion,
        knowledgeSnapshotVersion: req.knowledgeSnapshotVersion,
        retrievalVersion: req.retrievalVersion ?? null,
        aiModelVersion: req.aiModelVersion ?? null,
        randomSeed: req.randomSeed ?? null,
        gcodeArtifactPath: null,
        gcodeArtifactHash: null,
        measurementReportPath: null,
        configSnapshotPath: null,
        measurementReport: null,
        evaluationReport: null,
        validationResult: {
          tier12Passed: false,
          tier3Passed: false,
          effectiveConfigVerified: false,
          effectiveConfigDiscrepancies: [],
          firmwareAudit: null,
          safetyBlockingIssues: preSliceBlocks,
        },
        orcaInvoked: false,
        sliceFailureReason: `Blocked by Pre-Slicing Hardware Safety Gate: ${preSliceBlocks.join('; ')}`,
        executionDurationMs: Date.now() - t0,
        resourceUsage: {
          cpuUserMs: Math.round(cpuDelta.user / 1000),
          cpuSystemMs: Math.round(cpuDelta.system / 1000),
          peakRssMb: Math.round((memNow.rss / 1048576) * 10) / 10,
          heapUsedDeltaMb: Math.round(((memNow.heapUsed - heapStart) / 1048576) * 10) / 10,
          gcodeRawBytes: 0,
          gcodeCompressedBytes: 0,
          artifactDeduplicated: false,
        },
        physicalQcStatus: 'UNKNOWN',
        createdAt: new Date().toISOString(),
      });
      return { record: blockedRecord, reproducibilityCacheHit: false };
    }

    // 4b. Pre-slicing Engine Compatibility Gate for Local Fine Z ranges (Phase 10.6 Task D)
    const procForSupport = req.resolvedConfiguration.resolved.process ?? {};
    const supEnabledPre =
      procForSupport.enable_support === true ||
      procForSupport.enable_support === 1 ||
      String(procForSupport.enable_support ?? '').toLowerCase() === 'true' ||
      String(procForSupport.enable_support ?? '') === '1';
    const supTypePre = String(procForSupport.support_type ?? 'tree(auto)');
    const localZCheck = checkLocalFineZEngineSupport({
      layerRanges: req.sceneSnapshot.layerRanges ?? [],
      supportEnabled: supEnabledPre,
      supportType: supTypePre,
    });
    if (!localZCheck.supported) {
      const cpuDelta = process.cpuUsage(cpuStart);
      const memNow = process.memoryUsage();
      const unsupportedRecord: VirtualExperimentRecordV2 = Object.freeze({
        experimentId,
        batchId: req.batchId ?? null,
        modelId: req.modelArtifact.modelId ?? null,
        modelHash,
        modelFamily: req.modelArtifact.modelFamily,
        modelLicense: req.modelArtifact.modelLicense ?? null,
        modelSource: req.modelArtifact.modelSource ?? null,
        datasetSplit,
        geometryFeatureVector: geometry,
        printContext: enrichedContext,
        baselineConfig: req.baselineConfiguration ?? req.resolvedConfiguration.resolved,
        requestedConfig: req.resolvedConfiguration.resolved,
        effectiveConfig: null,
        candidateProposal: proposalMeta,
        parentCandidateId: req.parentCandidateId ?? null,
        candidateHash,
        reproducibilityKey,
        engineVersion: req.engineVersion,
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion,
        knowledgeSnapshotVersion: req.knowledgeSnapshotVersion,
        retrievalVersion: req.retrievalVersion ?? null,
        aiModelVersion: req.aiModelVersion ?? null,
        randomSeed: req.randomSeed ?? null,
        gcodeArtifactPath: null,
        gcodeArtifactHash: null,
        measurementReportPath: null,
        configSnapshotPath: null,
        measurementReport: null,
        evaluationReport: null,
        validationResult: {
          tier12Passed: true,
          tier3Passed: false,
          effectiveConfigVerified: false,
          effectiveConfigDiscrepancies: [localZCheck.reason],
          firmwareAudit: null,
          safetyBlockingIssues: [],
        },
        orcaInvoked: false,
        sliceFailureReason: `UNSUPPORTED: ${localZCheck.reason}`,
        executionDurationMs: Date.now() - t0,
        resourceUsage: {
          cpuUserMs: Math.round(cpuDelta.user / 1000),
          cpuSystemMs: Math.round(cpuDelta.system / 1000),
          peakRssMb: Math.round((memNow.rss / 1048576) * 10) / 10,
          heapUsedDeltaMb: Math.round(((memNow.heapUsed - heapStart) / 1048576) * 10) / 10,
          gcodeRawBytes: 0,
          gcodeCompressedBytes: 0,
          artifactDeduplicated: false,
        },
        physicalQcStatus: 'UNKNOWN',
        createdAt: new Date().toISOString(),
      });
      this.putBoundedRecordCache(reproducibilityKey, unsupportedRecord, req.disableRecordCache);
      return { record: unsupportedRecord, reproducibilityCacheHit: false };
    }

    // 5. Execute headless slicing via injectable adapter
    let sliceRes: SlicerAdapterOutput;
    try {
      sliceRes = await req.slicerAdapter.slice({
        stlBuffer: req.modelArtifact.stlBuffer,
        stlSha256: modelHash,
        filename: req.modelArtifact.filename,
        sceneSnapshot: req.sceneSnapshot,
        resolvedConfig: req.resolvedConfiguration.resolved,
        printContext: enrichedContext,
        engineVersion: req.engineVersion,
        executionMode: req.executionMode,
      });
    } finally {
      // Immediately release Orca CPU affinity lease as soon as Orca subprocess exits!
      req.onOrcaComplete?.();
    }

    if (!sliceRes.ok || !sliceRes.gcodeText) {
      const cpuDelta = process.cpuUsage(cpuStart);
      const memNow = process.memoryUsage();
      const failedRecord: VirtualExperimentRecordV2 = Object.freeze({
        experimentId,
        batchId: req.batchId ?? null,
        modelId: req.modelArtifact.modelId ?? null,
        modelHash,
        modelFamily: req.modelArtifact.modelFamily,
        modelLicense: req.modelArtifact.modelLicense ?? null,
        modelSource: req.modelArtifact.modelSource ?? null,
        datasetSplit,
        geometryFeatureVector: geometry,
        printContext: enrichedContext,
        baselineConfig: req.baselineConfiguration ?? req.resolvedConfiguration.resolved,
        requestedConfig: req.resolvedConfiguration.resolved,
        effectiveConfig: null,
        candidateProposal: proposalMeta,
        parentCandidateId: req.parentCandidateId ?? null,
        candidateHash,
        reproducibilityKey,
        engineVersion: req.engineVersion,
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion,
        knowledgeSnapshotVersion: req.knowledgeSnapshotVersion,
        retrievalVersion: req.retrievalVersion ?? null,
        aiModelVersion: req.aiModelVersion ?? null,
        randomSeed: req.randomSeed ?? null,
        gcodeArtifactPath: null,
        gcodeArtifactHash: null,
        measurementReportPath: null,
        configSnapshotPath: null,
        measurementReport: null,
        evaluationReport: null,
        validationResult: {
          tier12Passed: true,
          tier3Passed: false,
          effectiveConfigVerified: false,
          effectiveConfigDiscrepancies: [],
          firmwareAudit: null,
          safetyBlockingIssues: [],
        },
        orcaInvoked: true,
        sliceFailureReason: sliceRes.errorMessage || 'Slicer adapter returned empty G-code',
        executionDurationMs: Date.now() - t0,
        resourceUsage: {
          cpuUserMs: Math.round(cpuDelta.user / 1000),
          cpuSystemMs: Math.round(cpuDelta.system / 1000),
          peakRssMb: Math.round((memNow.rss / 1048576) * 10) / 10,
          heapUsedDeltaMb: Math.round(((memNow.heapUsed - heapStart) / 1048576) * 10) / 10,
          gcodeRawBytes: 0,
          gcodeCompressedBytes: 0,
          artifactDeduplicated: false,
        },
        physicalQcStatus: 'UNKNOWN',
        createdAt: new Date().toISOString(),
      });
      return { record: failedRecord, reproducibilityCacheHit: false };
    }

    const gcodeText = sliceRes.gcodeText;

    // 6. Tier 3 Final G-code Validation + Effective Config Verification
    const proc = req.resolvedConfiguration.resolved.process;
    const fil = req.resolvedConfiguration.resolved.filament;
    const prn = req.resolvedConfiguration.resolved.printer;

    // Provenance-bound Trusted OEM Macro validation (Phase 11.2 Final Gate — Section 2):
    // Verify exact SHA-256 of resolved machine_start_gcode against pinned AuthoritativeProfileRegistry!
    let trustedOemMacroProvenance: TrustedOemMacroProvenance | null = null;
    let filamentProfileIdentity: FilamentProfileIdentity | null = null;
    let benchmarkMode: ExperimentBenchmarkMode = 'UNSPECIFIED';
    if (
      this.authoritativeRegistry.isManagedAuthoritativePrinter(
        enrichedContext.printer.brand,
        enrichedContext.printer.model,
      )
    ) {
      try {
        const authCtx = this.authoritativeRegistry.resolveContextOrThrow(
          enrichedContext.printer.brand,
          enrichedContext.printer.model,
          enrichedContext.nozzle.diameterMm,
          enrichedContext.filament.family,
        );
        benchmarkMode = 'OEM_NATIVE_BENCHMARK';
        let cachedOem = this.oemProvenanceCache.get(authCtx.contextId);
        if (!cachedOem) {
          const expectedStartRaw = String(authCtx.resolvedMachineProfile.machine_start_gcode ?? '');
          const expectedStartTemplateSha256 = createHash('sha256').update(expectedStartRaw).digest('hex');
          const filChain = authCtx.sourceProvenance.filamentChain ?? [];
          const leafFilSha = filChain.length > 0 ? (filChain[filChain.length - 1]?.sha256 ?? null) : null;
          cachedOem = {
            authoritativeContextId: authCtx.contextId,
            registryDigest: this.authoritativeRegistry.getRegistryDigest(),
            expectedStartRaw,
            expectedStartTemplateSha256,
            filamentProfileIdentity: {
              profileName: authCtx.filamentProfileName ?? `${authCtx.brand}_${authCtx.materialFamily}`,
              vendor: String(authCtx.resolvedFilamentProfile.filament_vendor ?? authCtx.brand),
              materialFamily: authCtx.materialFamily,
              materialVariant: enrichedContext.filament.variant,
              sourceTier: authCtx.sourceProvenance.sourceTier,
              sourceLabel: authCtx.sourceProvenance.sourceLabel,
              pinnedCommitOrVersion: authCtx.sourceProvenance.pinnedCommitOrVersion ?? 'unpinned',
              profileSha256: leafFilSha,
              resolvedPayloadSha256: createHash('sha256')
                .update(JSON.stringify(authCtx.resolvedFilamentProfile))
                .digest('hex'),
            },
          };
          this.oemProvenanceCache.set(authCtx.contextId, cachedOem);
        }
        const resolvedStartRaw = String(prn.machine_start_gcode ?? '');
        const resolvedStartTemplateSha256 =
          resolvedStartRaw === cachedOem.expectedStartRaw
            ? cachedOem.expectedStartTemplateSha256
            : createHash('sha256').update(resolvedStartRaw).digest('hex');
        if (
          cachedOem.expectedStartRaw.length > 0 &&
          cachedOem.expectedStartTemplateSha256 === resolvedStartTemplateSha256
        ) {
          trustedOemMacroProvenance = {
            authoritativeContextId: cachedOem.authoritativeContextId,
            registryDigest: cachedOem.registryDigest,
            expectedStartTemplateSha256: cachedOem.expectedStartTemplateSha256,
            resolvedStartTemplateSha256,
            templateHashVerified: true,
          };
        }
        filamentProfileIdentity =
          cachedOem.filamentProfileIdentity.materialVariant === enrichedContext.filament.variant
            ? cachedOem.filamentProfileIdentity
            : {
                ...cachedOem.filamentProfileIdentity,
                materialVariant: enrichedContext.filament.variant,
              };
      } catch {
        // Non-registry or blocked context gets zero trusted OEM macro provenance
        trustedOemMacroProvenance = null;
      }
    }

    const validatorOpts = {
      maxNozzleTemp: req.hardwareSpecs.thermalLimits.maxNozzleTemp,
      maxBedTemp: req.hardwareSpecs.thermalLimits.maxBedTemp,
      maxChamberTemp: req.hardwareSpecs.thermalLimits.maxChamberTemp,
      buildVolume: req.hardwareSpecs.buildVolumeMm,
      travelLimitsMm: req.hardwareSpecs.travelLimitsMm,
      maxAccelMmS2: req.hardwareSpecs.motionLimits.maxAccelMmS2,
      maxFeedratePct: req.hardwareSpecs.motionLimits.maxFeedratePct,
      maxFlowPct: req.hardwareSpecs.motionLimits.maxFlowPct,
      printerBrand: enrichedContext.printer.brand,
      printerModel: enrichedContext.printer.model,
      remainingRentalSec: null,
      trustedOemMacroProvenance,
    };
    const enablePaReq =
      fil.enable_pressure_advance !== undefined
        ? fil.enable_pressure_advance === true ||
          fil.enable_pressure_advance === 1 ||
          fil.enable_pressure_advance === '1' ||
          String(fil.enable_pressure_advance).toLowerCase() === 'true'
        : null;
    const effVerifyRequested = {
      nozzleTemp: numOpt(fil, 'nozzle_temperature'),
      firstLayerNozzleTemp: numOpt(fil, 'nozzle_temperature_initial_layer'),
      bedTemp: numOpt(fil, 'textured_plate_temp') ?? numOpt(fil, 'hot_plate_temp'),
      layerHeightMm: numOpt(proc, 'layer_height'),
      wallLoops: numOpt(proc, 'wall_loops'),
      outerWallSpeedMmS: numOpt(proc, 'outer_wall_speed'),
      flowRatio: numOpt(fil, 'filament_flow_ratio'),
      pressureAdvance: numOpt(fil, 'pressure_advance'),
      enablePressureAdvance: enablePaReq,
      retractionLengthMm: numOpt(fil, 'filament_retraction_length') ?? numOpt(prn, 'retraction_length'),
      nozzleDiameterMm: enrichedContext.nozzle.diameterMm,
      maxVolumetricSpeedMm3S: numOpt(fil, 'filament_max_volumetric_speed'),
      materialFamily: enrichedContext.filament.family,
    };
    const effVerifyResolved = { ...proc, ...fil, ...prn };
    const measurementOpts = {
      filamentDensityGcm3: enrichedContext.filament.densityGcm3,
      filamentDiameterMm: enrichedContext.filament.diameterMm,
    };
    const reqLayerRanges = req.sceneSnapshot.layerRanges ?? [];
    const localFineZInput = reqLayerRanges.some((r) => r.overrides?.layer_height !== undefined)
      ? {
          baseLayerHeightMm: numOpt(proc, 'layer_height') ?? enrichedContext.nozzle.diameterMm * 0.5,
          initialLayerHeightMm: numOpt(proc, 'initial_layer_print_height'),
          layerRanges: reqLayerRanges,
          supportEnabled: supEnabledPre,
          supportType: supTypePre,
        }
      : null;

    let tier3Val: ReturnType<GcodeValidatorService['validate']>;
    let effVerify: ReturnType<typeof verifyEffectiveGcodeConfiguration>;
    let measurement: ReturnType<CanonicalGcodeMeasurementService['measure']>;
    let timeAttribution: ReturnType<PrintTimeAttributionService['analyze']>;
    let localFineZVerification: ReturnType<typeof verifyEffectiveLocalFineZFromGcode> | null;
    let rawVpqeSummary: {
      mode: string;
      surfaceReport: Awaited<ReturnType<FullSurfaceQualityService['analyze']>> | null;
      supportReport: Awaited<ReturnType<DepositionSupportAnalyzerService['analyze']>> | null;
      vpqeError?: string | null;
    } | null = null;
    let vpqeSkippedReason: string | null = null;

    const requestedVpqeMode = req.vpqeOptions?.mode ?? 'off';
    let resolvedVpqeTransform: AuthoritativeGeometryTransform | null = null;
    if (requestedVpqeMode !== 'off') {
      try {
        resolvedVpqeTransform =
          req.vpqeOptions?.authoritativeTransform ??
          computeAuthoritativeBedCenterTransform(req.modelArtifact.stlBuffer, {
            x: req.hardwareSpecs.buildVolumeMm.x,
            y: req.hardwareSpecs.buildVolumeMm.y,
          });
        if (!resolvedVpqeTransform.verified) {
          vpqeSkippedReason = resolvedVpqeTransform.unverifiedReason ?? 'UNVERIFIED_TRANSFORM';
        }
      } catch (trErr) {
        resolvedVpqeTransform = null;
        vpqeSkippedReason = `transform:${trErr instanceof Error ? trErr.message : String(trErr)}`;
      }
    }

    // Offload heavy G-code parsing/validation/measurement to bounded worker_threads pool when available!
    if (req.postProcessPool?.isAvailable()) {
      const ppRes = await req.postProcessPool.run({
        gcodeText,
        validatorOpts,
        effVerifyRequested,
        effVerifyResolved,
        printerBrand: enrichedContext.printer.brand,
        printerModel: enrichedContext.printer.model,
        measurementOpts,
        localFineZInput,
        vpqeOptions:
          requestedVpqeMode !== 'off' && resolvedVpqeTransform?.verified
            ? {
                mode: requestedVpqeMode,
                stlBuffer: req.modelArtifact.stlBuffer,
                authoritativeTransform: resolvedVpqeTransform,
              }
            : null,
      });
      tier3Val = ppRes.tier3Val;
      effVerify = ppRes.effVerify;
      measurement = ppRes.measurement;
      timeAttribution = ppRes.timeAttribution;
      localFineZVerification = ppRes.localFineZVerification;
      rawVpqeSummary = ppRes.vpqeSummary ?? null;
      if (rawVpqeSummary?.vpqeError && !vpqeSkippedReason) {
        vpqeSkippedReason = rawVpqeSummary.vpqeError;
      }
    } else {
      tier3Val = this.gcodeValidator.validate(gcodeText, validatorOpts);
      effVerify = verifyEffectiveGcodeConfiguration({
        requested: effVerifyRequested,
        resolved: effVerifyResolved,
        gcodeText,
        printerBrand: enrichedContext.printer.brand,
        printerModel: enrichedContext.printer.model,
      });
      // 7. Full-resolution Canonical Measurement + Print Time Attribution (100% decoupled from optimization)
      measurement = this.measurementEngine.measure(gcodeText, measurementOpts);
      timeAttribution = this.timeAttributionEngine.analyze(gcodeText);
      // 7b. Post-slicing Local Fine Z Effective Object-Extrusion Verification (Phase 10.6 Task D)
      localFineZVerification = localFineZInput
        ? verifyEffectiveLocalFineZFromGcode({
            ...localFineZInput,
            gcodeText,
          })
        : null;
      if (requestedVpqeMode !== 'off' && resolvedVpqeTransform?.verified) {
        const spacingMm =
          requestedVpqeMode === 'detailed' ? 0.25 : requestedVpqeMode === 'standard' ? 0.5 : 1.0;
        let surfaceReport: Awaited<ReturnType<FullSurfaceQualityService['analyze']>> | null = null;
        let supportReport: Awaited<ReturnType<DepositionSupportAnalyzerService['analyze']>> | null = null;
        const vpqeErrs: string[] = [];
        try {
          surfaceReport = await this.fullSurfaceAnalyzer.analyze(
            req.modelArtifact.stlBuffer,
            yieldGcodeLines(gcodeText),
            {
              translationMm: resolvedVpqeTransform.translationMm,
              authoritativeTransform: resolvedVpqeTransform,
              spacingMm,
              adaptiveSpacing: true,
              filamentDiameterMm: measurementOpts.filamentDiameterMm,
            },
          );
        } catch (vpqeSurfaceErr) {
          vpqeErrs.push(
            `surface:${vpqeSurfaceErr instanceof Error ? vpqeSurfaceErr.message : String(vpqeSurfaceErr)}`,
          );
        }
        try {
          supportReport = await this.supportAnalyzer.analyze(yieldGcodeLines(gcodeText), {
            filamentDiameterMm: measurementOpts.filamentDiameterMm,
            sampleStepMm: requestedVpqeMode === 'detailed' ? 0.35 : 0.6,
          });
        } catch (vpqeSupportErr) {
          vpqeErrs.push(
            `support:${vpqeSupportErr instanceof Error ? vpqeSupportErr.message : String(vpqeSupportErr)}`,
          );
        }
        const vpqeError = vpqeErrs.length > 0 ? vpqeErrs.join('; ') : null;
        if (vpqeError && !vpqeSkippedReason) vpqeSkippedReason = vpqeError;
        rawVpqeSummary = {
          mode: requestedVpqeMode,
          surfaceReport,
          supportReport,
          vpqeError,
        };
      }
    }

    // 8. Independent Evaluation (physicalQc STRICTLY 'UNKNOWN'!)
    const evaluation = this.evaluationEngine.evaluate({
      measurement,
      context: enrichedContext,
      effectiveConfig: {
        ...proc,
        ...fil,
        ...measurement.metadata.extractedConfig,
      },
      firmwareAudit: effVerify.firmwareCompatibility,
      physicalQc: { status: 'UNKNOWN' },
    });

    // 9. Deduplicated Experiment Artifact Storage (gzip G-code, STL, measurement JSON, config snapshot)
    let gcodeArtifactPath: string | null = null;
    let gcodeArtifactHash: string | null = measurement.gcodeSha256;
    let measurementReportPath: string | null = null;
    let configSnapshotPath: string | null = null;
    let gcodeRawBytes = Buffer.byteLength(gcodeText, 'utf8');
    let gcodeCompressedBytes = 0;
    let artifactDeduplicated = false;

    if (req.artifactStorage) {
      req.artifactStorage.storeStl(req.modelArtifact.stlBuffer, modelHash);
      const gcReceipt = req.artifactStorage.storeGcode(gcodeText, measurement.gcodeSha256);
      const measReceipt = req.artifactStorage.storeMeasurementReport(measurement);
      const cfgReceipt = req.artifactStorage.storeConfigSnapshot({
        reproducibilityKey,
        resolvedConfiguration: req.resolvedConfiguration,
        effectiveOrcaSummary: effVerify.orcaEffectiveSummary,
      });
      gcodeArtifactPath = gcReceipt.relativePath;
      gcodeArtifactHash = gcReceipt.sha256;
      measurementReportPath = measReceipt.relativePath;
      configSnapshotPath = cfgReceipt.relativePath;
      gcodeRawBytes = gcReceipt.rawBytes;
      gcodeCompressedBytes = gcReceipt.storedBytes;
      artifactDeduplicated = gcReceipt.deduplicatedHit;
    }

    const cpuDelta = process.cpuUsage(cpuStart);
    const memNow = process.memoryUsage();

    const measurementCompleteness = validateMeasurementCompleteness({
      lifecycleStatus: tier3Val.safe ? 'effective' : 'safety_rejected',
      sliceFailureReason: null,
      datasetSplit,
      physicalQcStatus: 'UNKNOWN',
      safetyPassed: tier3Val.safe,
      measurementReport: measurement,
      timeAttribution,
      evaluationReport: evaluation,
    });

    // 6-8: Detach V8 SlicedString references extracted from large (up to 142+ MiB) gcodeText
    // so GC immediately reclaims the raw G-code string after measurement & evaluation complete!
    const detachedEffSummary = detachStringsDeep(effVerify.orcaEffectiveSummary);
    const detachedExecCommands = detachStringsDeep(effVerify.executedCommands);
    const detachedDiscrepancies = effVerify.discrepancies.map((d) =>
      detachStringsDeep(`${d.parameter}: ${d.message}`),
    );
    const detachedViolations = tier3Val.violations.map((v) => detachStringsDeep(v));
    const detachedMeasurement = detachStringsDeep(measurement);
    const detachedTimeAttr = detachStringsDeep(timeAttribution);
    const detachedLocalFineZ = localFineZVerification ? detachStringsDeep(localFineZVerification) : null;
    const engineVersionObs = measurement.metadata.slicerName?.match(/^OrcaSlicer \S+/)?.[0] ?? null;
    if (engineVersionObs && engineVersionObs !== req.engineVersion) {
      throw new Error(
        `ENGINE_PROVENANCE_MISMATCH: requested ${req.engineVersion}, G-code reports ${engineVersionObs}`,
      );
    }
    const orcaCapabilities = ZAA_KEYS.some(
      (key) => proc[key] !== undefined || measurement.metadata.extractedConfig[key] !== undefined,
    )
      ? observeZaaCapabilities({
          engineVersion: engineVersionObs,
          sliceSucceeded: true,
          requested: proc,
          effective: measurement.metadata.extractedConfig,
        })
      : null;

    const orca253Capabilities = observeOrca253Capabilities({
      engineVersion: engineVersionObs,
      sliceSucceeded: true,
      requested: proc,
      effective: measurement.metadata.extractedConfig,
      observedToolpathEffects: {
        ...(measurement.layers.variableLayerRanges.length > 0
          ? { adaptive_layer_height: 'observed' as const }
          : {}),
        ...(localFineZVerification && localFineZVerification.failureReasons.length === 0
          ? { local_fine_z: 'observed' as const }
          : {}),
        ...(measurement.support.supportInterfaceMassGrams > 0
          ? { support_interface: 'observed' as const }
          : {}),
      },
    }).filter((o) => proc[o.option] !== undefined || o.effectiveConfigMatches === 'observed');

    const vpqeCompactSummary =
      requestedVpqeMode !== 'off'
        ? {
            mode: requestedVpqeMode,
            surfaceAnalyzerVersion: FULL_SURFACE_VERSION,
            supportAnalyzerVersion: DEPOSITION_SUPPORT_ANALYZER_VERSION,
            productionEligible: false,
            physicalValidation: 'UNKNOWN' as const,
            skippedReason: vpqeSkippedReason,
            transformIdentityHash: resolvedVpqeTransform?.sceneIdentityHash ?? null,
            surface: rawVpqeSummary?.surfaceReport
              ? {
                  status: rawVpqeSummary.surfaceReport.status,
                  targetSamples: rawVpqeSummary.surfaceReport.metrics.targetSamples,
                  coveragePercent: rawVpqeSummary.surfaceReport.metrics.coveragePercent,
                  withinTolerancePercent: rawVpqeSummary.surfaceReport.metrics.withinTolerancePercent,
                  deviationP50Mm: rawVpqeSummary.surfaceReport.metrics.absoluteDeviationP50Mm,
                  deviationP95Mm: rawVpqeSummary.surfaceReport.metrics.absoluteDeviationP95Mm,
                  deviationP99Mm: rawVpqeSummary.surfaceReport.metrics.absoluteDeviationP99Mm,
                  deviationMaxMm: rawVpqeSummary.surfaceReport.metrics.absoluteDeviationMaxMm,
                  meshWatertight: rawVpqeSummary.surfaceReport.topology.watertight,
                  outwardWindingVerified: rawVpqeSummary.surfaceReport.topology.outwardWindingVerified,
                  defectSummary: rawVpqeSummary.surfaceReport.defectSummary,
                  staircaseAnalysis: rawVpqeSummary.surfaceReport.staircaseAnalysis,
                  topFindings: rawVpqeSummary.surfaceReport.findings.slice(0, 5),
                }
              : null,
            support: rawVpqeSummary?.supportReport
              ? {
                  status: rawVpqeSummary.supportReport.status,
                  unsupportedExtrusionLengthMm:
                    rawVpqeSummary.supportReport.metrics.unsupportedExtrusionLengthMm,
                  unsupportedFootprintAreaMm2:
                    rawVpqeSummary.supportReport.metrics.unsupportedFootprintAreaMm2,
                  criticalOverhangCount: rawVpqeSummary.supportReport.metrics.criticalOverhangCount,
                  moderateOverhangCount: rawVpqeSummary.supportReport.metrics.moderateOverhangCount,
                  outerWallLateralAnchorRatio:
                    rawVpqeSummary.supportReport.metrics.outerWallLateralAnchorRatio,
                  bridgeSegmentCount: rawVpqeSummary.supportReport.metrics.bridgeSegmentCount,
                  maxBridgeSpanMm: rawVpqeSummary.supportReport.metrics.maxBridgeSpanMm,
                  unanchoredBridgeCount: rawVpqeSummary.supportReport.metrics.unanchoredBridgeCount,
                  topFindings: rawVpqeSummary.supportReport.findings.slice(0, 5),
                }
              : null,
          }
        : null;

    const record: VirtualExperimentRecordV2 = Object.freeze({
      experimentId,
      batchId: req.batchId ?? null,
      modelId: req.modelArtifact.modelId ?? null,
      modelHash,
      modelFamily: req.modelArtifact.modelFamily,
      modelLicense: req.modelArtifact.modelLicense ?? null,
      modelSource: req.modelArtifact.modelSource ?? null,
      datasetSplit,
      geometryFeatureVector: geometry,
      printContext: enrichedContext,
      baselineConfig: req.baselineConfiguration ?? req.resolvedConfiguration.resolved,
      requestedConfig: req.resolvedConfiguration.resolved,
      effectiveConfig: {
        ...detachedEffSummary,
        ...(detachedLocalFineZ ? { localFineZVerification: detachedLocalFineZ } : {}),
        ...(orcaCapabilities ? { orcaCapabilities } : {}),
        ...(orca253Capabilities.length > 0 ? { orca253Capabilities } : {}),
        ...(vpqeCompactSummary ? { vpqeSummary: vpqeCompactSummary } : {}),
        executedCommands: detachedExecCommands,
      },
      candidateProposal: proposalMeta,
      parentCandidateId: req.parentCandidateId ?? null,
      candidateHash,
      reproducibilityKey,
      engineVersion: req.engineVersion,
      analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
      optimizerVersion,
      knowledgeSnapshotVersion: req.knowledgeSnapshotVersion,
      retrievalVersion: req.retrievalVersion ?? null,
      aiModelVersion: req.aiModelVersion ?? null,
      randomSeed: req.randomSeed ?? null,
      gcodeArtifactPath,
      gcodeArtifactHash,
      measurementReportPath,
      configSnapshotPath,
      measurementReport: detachedMeasurement,
      timeAttribution: detachedTimeAttr,
      evaluationReport: evaluation,
      measurementCompleteness,
      ragEligible: measurementCompleteness.ragEligible,
      benchmarkMode,
      filamentProfileIdentity,
      validationResult: {
        tier12Passed: true,
        tier3Passed: tier3Val.safe,
        effectiveConfigVerified: effVerify.verified,
        effectiveConfigDiscrepancies: detachedDiscrepancies,
        firmwareAudit: detachStringsDeep(effVerify.firmwareCompatibility),
        safetyBlockingIssues: detachedViolations,
      },
      orcaInvoked: true,
      sliceFailureReason: null,
      executionDurationMs: Date.now() - t0,
      resourceUsage: {
        cpuUserMs: Math.round(cpuDelta.user / 1000),
        cpuSystemMs: Math.round(cpuDelta.system / 1000),
        peakRssMb: Math.round((memNow.rss / 1048576) * 10) / 10,
        heapUsedDeltaMb: Math.round(((memNow.heapUsed - heapStart) / 1048576) * 10) / 10,
        gcodeRawBytes,
        gcodeCompressedBytes,
        artifactDeduplicated,
        memoryScope: 'node_daemon_process' as const,
        daemonRssMb: Math.round((memNow.rss / 1048576) * 10) / 10,
        v8HeapUsedMb: Math.round((memNow.heapUsed / 1048576) * 10) / 10,
        v8HeapTotalMb: Math.round((memNow.heapTotal / 1048576) * 10) / 10,
        v8ExternalMb: Math.round((memNow.external / 1048576) * 10) / 10,
        v8ArrayBuffersMb: Math.round((memNow.arrayBuffers / 1048576) * 10) / 10,
        containerMemoryCurrentMb: readLinuxCgroupMemoryCurrentMb(),
      },
      physicalQcStatus: 'UNKNOWN',
      createdAt: new Date().toISOString(),
    });

    this.putBoundedRecordCache(reproducibilityKey, record, req.disableRecordCache);
    return {
      record,
      reproducibilityCacheHit: false,
      vpqeReports: rawVpqeSummary
        ? {
            surfaceReport: rawVpqeSummary.surfaceReport,
            supportReport: rawVpqeSummary.supportReport,
          }
        : null,
    };
  }
}
