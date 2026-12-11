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
import type { CandidateProposal } from '../optimization/candidate-proposal.service';
import { toSafetyValidationSettingsDto } from '../optimization/refinement-strategies.service';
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
  filename: string;
  sceneSnapshot: ImmutableSceneSnapshot;
  resolvedConfig: ConfigurationTargetBundle;
  printContext: PrintContext;
  engineVersion: string;
  executionMode: 'experiment' | 'validation_pilot';
}

export interface SlicerAdapterOutput {
  ok: boolean;
  gcodeText?: string;
  errorMessage?: string;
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
}

function numOpt(map: Record<string, unknown>, key: string): number | undefined {
  const v = map[key];
  if (v === undefined || v === null || typeof v === 'boolean') return undefined;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : undefined;
}

@Injectable()
export class HeadlessSlicingService {
  private readonly recordCacheByReproKey = new Map<string, VirtualExperimentRecordV2>();
  private readonly timeAttributionEngine = new PrintTimeAttributionService();
  private readonly authoritativeRegistry = new AuthoritativeProfileRegistryService();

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

  /**
   * Executes one completely isolated, reproducible headless slicing experiment from
   * an immutable snapshot — zero side effects on Studio, Queue, Printers, or Calibration!
   */
  async sliceImmutableSnapshot(
    req: SliceImmutableSnapshotRequest,
  ): Promise<{ record: VirtualExperimentRecordV2; reproducibilityCacheHit: boolean }> {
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
    const reproducibilityKey = computeReproducibilityKey(reproFactors);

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
      this.recordCacheByReproKey.set(reproducibilityKey, unsupportedRecord);
      return { record: unsupportedRecord, reproducibilityCacheHit: false };
    }

    // 5. Execute headless slicing via injectable adapter
    const sliceRes = await req.slicerAdapter.slice({
      stlBuffer: req.modelArtifact.stlBuffer,
      filename: req.modelArtifact.filename,
      sceneSnapshot: req.sceneSnapshot,
      resolvedConfig: req.resolvedConfiguration.resolved,
      printContext: enrichedContext,
      engineVersion: req.engineVersion,
      executionMode: req.executionMode,
    });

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
        const expectedStartRaw = String(authCtx.resolvedMachineProfile.machine_start_gcode ?? '');
        const resolvedStartRaw = String(prn.machine_start_gcode ?? '');
        const expectedStartTemplateSha256 = createHash('sha256').update(expectedStartRaw).digest('hex');
        const resolvedStartTemplateSha256 = createHash('sha256').update(resolvedStartRaw).digest('hex');
        if (expectedStartRaw.length > 0 && expectedStartTemplateSha256 === resolvedStartTemplateSha256) {
          trustedOemMacroProvenance = {
            authoritativeContextId: authCtx.contextId,
            registryDigest: this.authoritativeRegistry.getRegistryDigest(),
            expectedStartTemplateSha256,
            resolvedStartTemplateSha256,
            templateHashVerified: true,
          };
        }
        const filChain = authCtx.sourceProvenance.filamentChain ?? [];
        const leafFilSha = filChain.length > 0 ? (filChain[filChain.length - 1]?.sha256 ?? null) : null;
        filamentProfileIdentity = {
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
        };
      } catch {
        // Non-registry or blocked context gets zero trusted OEM macro provenance
        trustedOemMacroProvenance = null;
      }
    }

    const tier3Val = this.gcodeValidator.validate(gcodeText, {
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
    });
    const enablePaReq =
      fil.enable_pressure_advance !== undefined
        ? fil.enable_pressure_advance === true ||
          fil.enable_pressure_advance === 1 ||
          fil.enable_pressure_advance === '1' ||
          String(fil.enable_pressure_advance).toLowerCase() === 'true'
        : null;
    const effVerify = verifyEffectiveGcodeConfiguration({
      requested: {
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
      },
      resolved: { ...proc, ...fil, ...prn },
      gcodeText,
      printerBrand: enrichedContext.printer.brand,
      printerModel: enrichedContext.printer.model,
    });

    // 7. Full-resolution Canonical Measurement + Print Time Attribution (100% decoupled from optimization)
    const measurement = this.measurementEngine.measure(gcodeText, {
      filamentDensityGcm3: enrichedContext.filament.densityGcm3,
      filamentDiameterMm: enrichedContext.filament.diameterMm,
    });
    const timeAttribution = this.timeAttributionEngine.analyze(gcodeText);

    // 7b. Post-slicing Local Fine Z Effective Object-Extrusion Verification (Phase 10.6 Task D)
    const reqLayerRanges = req.sceneSnapshot.layerRanges ?? [];
    const localFineZVerification = reqLayerRanges.some((r) => r.overrides?.layer_height !== undefined)
      ? verifyEffectiveLocalFineZFromGcode({
          gcodeText,
          baseLayerHeightMm: numOpt(proc, 'layer_height') ?? enrichedContext.nozzle.diameterMm * 0.5,
          initialLayerHeightMm: numOpt(proc, 'initial_layer_print_height'),
          layerRanges: reqLayerRanges,
          supportEnabled: supEnabledPre,
          supportType: supTypePre,
        })
      : null;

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
      req.artifactStorage.storeStl(req.modelArtifact.stlBuffer);
      const gcReceipt = req.artifactStorage.storeGcode(gcodeText);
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
        ...effVerify.orcaEffectiveSummary,
        ...(localFineZVerification ? { localFineZVerification } : {}),
        executedCommands: effVerify.executedCommands,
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
      measurementReport: measurement,
      timeAttribution,
      evaluationReport: evaluation,
      measurementCompleteness,
      ragEligible: measurementCompleteness.ragEligible,
      benchmarkMode,
      filamentProfileIdentity,
      validationResult: {
        tier12Passed: true,
        tier3Passed: tier3Val.safe,
        effectiveConfigVerified: effVerify.verified,
        effectiveConfigDiscrepancies: effVerify.discrepancies.map((d) => `${d.parameter}: ${d.message}`),
        firmwareAudit: effVerify.firmwareCompatibility,
        safetyBlockingIssues: [...tier3Val.violations],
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
      },
      physicalQcStatus: 'UNKNOWN',
      createdAt: new Date().toISOString(),
    });

    this.recordCacheByReproKey.set(reproducibilityKey, record);
    return { record, reproducibilityCacheHit: false };
  }
}
