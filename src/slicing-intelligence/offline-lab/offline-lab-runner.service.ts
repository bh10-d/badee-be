import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { getBuiltInPresetsBundle } from '../../print-config/data/presets';
import {
  type ConfigurationTargetBundle,
  type ResolveConfigurationInput,
  type ResolvedConfigurationSnapshot,
  resolveConfiguration,
} from '../configuration/config-resolver';
import { buildThreeStagePatchProvenanceDiffs } from '../configuration/effective-config-pipeline';
import { computeSceneHash } from '../configuration/state-isolation';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import { buildPrintContext, type PrintContext } from '../context/print-context';
import { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import type {
  CandidateLifecycleStatus,
  LocalFineZVerificationResult,
} from '../experiments/candidate-evaluation.service';
import {
  computeReproducibilityKey,
  extractReproducibilityFactorsFromSnapshot,
  type VirtualExperimentRecordV2,
} from '../experiments/experiment-contracts';
import type { ImmutableSceneSnapshot, SlicerExecutionAdapter } from '../experiments/headless-slicing.service';
import { CANONICAL_MEASUREMENT_ANALYZER_VERSION } from '../measurement/canonical-gcode-measurement.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import {
  type AdaptiveSearchObservedCandidate,
  buildContextAwareSearchPlan,
  type ContextAwareExperimentPlan,
} from '../optimization/adaptive-search.service';
import type { RetrievalResponse } from '../retrieval/advanced-rag.service';
import { FIRMWARE_CAPABILITY_PROFILES } from '../safety/firmware-capability-registry';
import { CompactResultExporter, type ExportCompactResultsReport } from './compact-result-exporter';
import type { ModelCatalogSummary, ModelDiscoveryResult } from './model-discovery.service';
import {
  type ArtifactRetentionMode,
  type ArtifactRetentionPolicy,
  assertNoSecretsInExport,
  type CompactExperimentRow,
  type CompactFailureRow,
  EXPERIMENT_PACKAGE_SCHEMA_VERSION,
  type ExperimentModelSpec,
  type ExperimentPackageManifest,
  ExperimentPackageManifestSchema,
  type ExperimentPackageProfiles,
  type HostContextManifest,
  type OfflineCalibrationSnapshotPayload,
  type OfflineHardwareConstraintsPayload,
  type OfflineKnowledgeSnapshotPayload,
  type OfflineLabExecutionConfig,
  OfflineLabExecutionConfigSchema,
  type OfflineVirtualExperienceSnapshotPayload,
} from './offline-lab-contracts';
import {
  buildChecksumsManifest,
  type PortableZipEntry,
  readPortableZipFile,
  sanitizePortableZipPath,
  sha256Buffer,
  sha256String,
  verifyChecksumsManifest,
  writePortableZipFile,
} from './portable-zip.util';
import { ArtifactRetentionManager, type RetentionEnforcementSummary } from './retention-manager';
import {
  createStandaloneIntelligenceCore,
  DirectOrcaCliAdapter,
  resolveOfflineSlicerAdapter,
  type StandaloneIntelligenceCore,
} from './shared-core-runtime';
import { verifyRuntimeEngine } from './runtime-identity';
import { type LabBatchStatus, SqliteLabStore, type StoredModelState } from './sqlite-lab-store';

/**
 * Standalone Portable Offline Virtual Slicing Lab Runner (Phase 11 Addendum — Sections 4, 5, 6, 7, 9).
 *
 * Executes the complete autonomous loop with ZERO dependency on Main Backend, Main PostgreSQL,
 * Internet, Gemini, or any external LLM API:
 *   Model -> Geometry Analysis -> Offline Knowledge Retrieval -> Adaptive Candidate Generation ->
 *   Hardware Safety Gate -> OrcaSlicer -> Canonical Measurement -> Time Attribution ->
 *   Independent Evaluation -> Local Pareto Frontier -> SQLite ACID Commit -> Artifact Retention.
 */

export interface OfflineLabWorkspaceOptions {
  workspaceDir: string;
  runnerMachineId?: string;
  slicerAdapter?: SlicerExecutionAdapter;
  slicerWorkerUrl?: string;
  slicerBin?: string;
  preferDirectCli?: boolean;
  maxArtifactQuotaBytes?: number;
}

export interface OfflineLabRunOptions {
  maxParallelModels?: number;
  maxMemoryMb?: number;
  /** Optional deterministic stop hook (e.g. pause cleanly after N newly sliced candidates for testing crash/resume!) */
  stopAfterNewCandidates?: number;
  onProgress?: (event: OfflineLabProgressEvent) => void;
}

export interface OfflineLabProgressEvent {
  timestamp: string;
  batchId: string;
  modelId: string;
  filename: string;
  roundIndex: number;
  candidateId: string;
  strategy: string;
  lifecycleStatus: CandidateLifecycleStatus;
  orcaEstimatedSec: number | null;
  totalMaterialGrams: number | null;
  durationMs: number;
}

export interface OfflineLabStatusReport {
  workspaceDir: string;
  batchId: string | null;
  packageId: string | null;
  status: LabBatchStatus | 'empty';
  retentionPolicy: ArtifactRetentionPolicy | null;
  runnerMachineId: string;
  modelsTotal: number;
  modelsCompleted: number;
  modelsRunning: number;
  experimentsCommitted: number;
  uniqueEffectiveExperiments: number;
  failuresRecorded: number;
  checkpointsCount: number;
  retainedGcodeCount: number;
  prunedGcodeCount: number;
  artifactStoreBytes: number;
  processRssMb: number;
  models: Array<{
    modelId: string;
    filename: string;
    datasetSplit: string;
    status: string;
    currentRound: number;
    completedCount: number;
    totalBudget: number;
    paretoCount: number;
  }>;
}

export interface CandidateReplayVerification {
  experimentId: string;
  reproducibilityKey: string;
  originalNormalizedToolpathHash: string | null;
  replayedNormalizedToolpathHash: string | null;
  normalizedToolpathMatches: boolean;
  originalMaterialGrams: number | null;
  replayedMaterialGrams: number | null;
  originalObjectLayers: number | null;
  replayedObjectLayers: number | null;
  metricsMatch: boolean;
  replayedFromPrunedGcode: boolean;
  durationMs: number;
}

function hashJson(obj: unknown): string {
  return sha256String(JSON.stringify(obj));
}

export class OfflineLabRunner {
  readonly workspaceDir: string;
  readonly dbPath: string;
  readonly artifactsDir: string;
  readonly stlsDir: string;
  readonly controlDir: string;
  readonly runnerMachineId: string;
  readonly core: StandaloneIntelligenceCore;
  readonly store: SqliteLabStore;
  readonly artifactStorage: ExperimentArtifactStorageService;
  readonly retentionManager: ArtifactRetentionManager;
  readonly resultExporter: CompactResultExporter;
  private readonly slicerAdapter: SlicerExecutionAdapter;
  private verifiedEngineVersion: string | null = null;

  constructor(opts: OfflineLabWorkspaceOptions) {
    this.workspaceDir = path.resolve(opts.workspaceDir);
    this.dbPath = path.join(this.workspaceDir, 'lab-state.sqlite');
    this.artifactsDir = path.join(this.workspaceDir, 'artifacts');
    this.stlsDir = path.join(this.workspaceDir, 'stls');
    this.controlDir = path.join(this.workspaceDir, '.control');
    this.runnerMachineId = opts.runnerMachineId ?? `${os.hostname()}_${os.platform()}_${os.arch()}`;

    fs.mkdirSync(this.workspaceDir, { recursive: true });
    fs.mkdirSync(this.artifactsDir, { recursive: true });
    fs.mkdirSync(this.stlsDir, { recursive: true });
    fs.mkdirSync(this.controlDir, { recursive: true });

    this.core = createStandaloneIntelligenceCore();
    this.store = new SqliteLabStore(this.dbPath);
    this.artifactStorage = new ExperimentArtifactStorageService({
      rootDir: this.artifactsDir,
      maxTotalBytes: opts.maxArtifactQuotaBytes ?? 20 * 1024 * 1024 * 1024,
    });
    this.retentionManager = new ArtifactRetentionManager(this.store, this.artifactStorage);
    this.resultExporter = new CompactResultExporter(this.store, this.artifactStorage);
    this.slicerAdapter =
      opts.slicerAdapter ??
      resolveOfflineSlicerAdapter({
        preferDirectCli: opts.preferDirectCli,
        workerUrl: opts.slicerWorkerUrl,
        slicerBin: opts.slicerBin,
      });
  }

  close(): void {
    this.store.close();
  }

  // ---- Control Signals (cross-process CLI `pause` / `cancel` support) ----

  private get pauseFlagPath(): string {
    return path.join(this.controlDir, 'pause');
  }

  private get cancelFlagPath(): string {
    return path.join(this.controlDir, 'cancel');
  }

  requestPause(): void {
    fs.writeFileSync(this.pauseFlagPath, new Date().toISOString(), 'utf8');
    const batch = this.store.getActiveBatch();
    if (batch && batch.status === 'running') {
      this.store.setBatchStatus(batch.batchId, 'paused');
    }
  }

  requestCancel(): void {
    fs.writeFileSync(this.cancelFlagPath, new Date().toISOString(), 'utf8');
    const batch = this.store.getActiveBatch();
    if (batch && (batch.status === 'running' || batch.status === 'paused')) {
      this.store.setBatchStatus(batch.batchId, 'cancelled');
    }
  }

  clearControlSignals(): void {
    this.clearControlFlags();
  }

  private clearControlFlags(): void {
    for (const p of [this.pauseFlagPath, this.cancelFlagPath]) {
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private isPausedOrCancelled(): 'pause' | 'cancel' | null {
    if (fs.existsSync(this.cancelFlagPath)) return 'cancel';
    if (fs.existsSync(this.pauseFlagPath)) return 'pause';
    return null;
  }

  // ---- 1. Import Experiment Package ----

  importPackage(
    packageZipPath: string,
    overrides?: {
      retentionMode?: ArtifactRetentionMode;
      maxRetainedGcodesPerModel?: number;
      maxCandidatesPerModel?: number;
    },
  ): {
    batchId: string;
    packageId: string;
    modelCount: number;
    knowledgeEntryCount: number;
    virtualExperienceCount: number;
    retentionPolicy: ArtifactRetentionPolicy;
  } {
    if (!fs.existsSync(packageZipPath)) {
      throw new Error(`Experiment package not found: ${packageZipPath}`);
    }
    const inputPackageBytes = fs.statSync(packageZipPath).size;
    const entries = readPortableZipFile(packageZipPath);

    // Verify package integrity via SHA-256 checksums BEFORE accepting!
    const chk = verifyChecksumsManifest(entries);
    if (!chk.valid) {
      throw new Error(
        `Experiment package checksum verification failed: missing=${chk.missingFiles.join(',')} mismatched=${chk.mismatchedFiles.map((m) => m.file).join(',')} unexpected=${chk.unexpectedFiles.join(',')}`,
      );
    }

    const byName = new Map<string, Buffer>();
    for (const e of entries) {
      byName.set(sanitizePortableZipPath(e.name), e.data);
    }

    const manifestRaw = byName.get('manifest.json');
    if (!manifestRaw) throw new Error('Experiment package missing manifest.json');
    const manifest = ExperimentPackageManifestSchema.parse(
      JSON.parse(manifestRaw.toString('utf8')),
    ) as ExperimentPackageManifest;

    const models = JSON.parse(
      (byName.get(manifest.files.models) ?? Buffer.from('[]')).toString('utf8'),
    ) as ExperimentModelSpec[];
    const profiles = JSON.parse(
      byName.get(manifest.files.profiles)!.toString('utf8'),
    ) as ExperimentPackageProfiles;
    const calibrations = JSON.parse(
      byName.get(manifest.files.calibrations)!.toString('utf8'),
    ) as OfflineCalibrationSnapshotPayload;
    const hardware = JSON.parse(
      byName.get(manifest.files.hardwareConstraints)!.toString('utf8'),
    ) as OfflineHardwareConstraintsPayload;
    const firmware = JSON.parse(byName.get(manifest.files.firmwareCapabilities)!.toString('utf8'));
    const knowledge = JSON.parse(
      gunzipSync(byName.get(manifest.files.knowledgeSnapshot)!).toString('utf8'),
    ) as OfflineKnowledgeSnapshotPayload;
    const virtualExperiences = JSON.parse(
      gunzipSync(byName.get(manifest.files.virtualExperiences)!).toString('utf8'),
    ) as OfflineVirtualExperienceSnapshotPayload;

    // Extract & SHA-256 verify every STL into workspace/stls/
    for (const m of models) {
      const stlBuf = byName.get(sanitizePortableZipPath(m.packageStlPath));
      if (!stlBuf) {
        throw new Error(`Missing STL "${m.packageStlPath}" in experiment package`);
      }
      const actualSha = sha256Buffer(stlBuf);
      if (actualSha !== m.stlSha256) {
        throw new Error(
          `STL checksum mismatch for "${m.filename}": expected=${m.stlSha256}, actual=${actualSha}`,
        );
      }
      const dst = path.join(this.stlsDir, `${m.stlSha256}.stl`);
      if (!fs.existsSync(dst)) {
        fs.writeFileSync(dst, stlBuf);
      }
    }

    const retentionPolicy: ArtifactRetentionPolicy = {
      ...manifest.retentionPolicy,
      ...(overrides?.retentionMode ? { mode: overrides.retentionMode } : {}),
      ...(overrides?.maxRetainedGcodesPerModel !== undefined
        ? { maxRetainedGcodesPerModel: overrides.maxRetainedGcodesPerModel }
        : {}),
    };
    const effectiveMaxCandidates = overrides?.maxCandidatesPerModel ?? manifest.budgets.maxCandidatesPerModel;
    const effectiveManifest: ExperimentPackageManifest = {
      ...manifest,
      retentionPolicy,
      budgets: {
        ...manifest.budgets,
        maxCandidatesPerModel: effectiveMaxCandidates,
      },
    };

    const now = new Date().toISOString();
    this.store.inTransaction(() => {
      this.store.upsertBatch({
        batchId: effectiveManifest.batchId,
        packageId: effectiveManifest.packageId,
        status: 'imported',
        manifest: effectiveManifest,
        retentionPolicy,
        inputPackageBytes,
        runnerMachineId: this.runnerMachineId,
        createdAt: now,
        updatedAt: now,
      });

      this.store.putSnapshot('pkg_profiles', 'profile', profiles);
      this.store.putSnapshot('pkg_calibrations', 'profile', calibrations);
      this.store.putSnapshot('pkg_hardware', 'profile', hardware);
      this.store.putSnapshot('pkg_firmware', 'profile', firmware);
      this.store.putSnapshot('pkg_knowledge', 'knowledge', knowledge);
      this.store.putSnapshot('pkg_virtual_experiences', 'knowledge', virtualExperiences);

      for (const m of models) {
        this.store.upsertModelState(effectiveManifest.batchId, {
          modelHash: m.stlSha256,
          modelId: m.modelId,
          filename: m.filename,
          modelFamily: m.modelFamily,
          datasetSplit: m.datasetSplit,
          spec: m,
          geometrySnapshotHash: null,
          status: 'pending',
          currentRound: 0,
          completedCount: 0,
          stalledRounds: 0,
          totalBudget: effectiveMaxCandidates,
          updatedAt: now,
        });
      }
    });

    this.clearControlFlags();

    return {
      batchId: effectiveManifest.batchId,
      packageId: effectiveManifest.packageId,
      modelCount: models.length,
      knowledgeEntryCount: knowledge.entryCount,
      virtualExperienceCount: virtualExperiences.records.length,
      retentionPolicy,
    };
  }

  // ---- 2. Start / Resume Autonomous Offline Execution ----

  async start(opts?: OfflineLabRunOptions): Promise<OfflineLabStatusReport> {
    return this.runBatch(opts);
  }

  async resume(opts?: OfflineLabRunOptions): Promise<OfflineLabStatusReport> {
    return this.runBatch(opts);
  }

  private async runBatch(opts?: OfflineLabRunOptions): Promise<OfflineLabStatusReport> {
    const batch = this.store.getActiveBatch();
    if (!batch) {
      throw new Error('No experiment package imported yet. Run importPackage() first.');
    }

    // Always clear stale pause/cancel flags on explicit start/resume and recover any interrupted state
    this.clearControlFlags();
    this.store.recoverInterruptedState();
    this.store.setBatchStatus(batch.batchId, 'running');

    const profiles = this.store.getSnapshot<ExperimentPackageProfiles>('pkg_profiles')!;
    const calibrations = this.store.getSnapshot<OfflineCalibrationSnapshotPayload>('pkg_calibrations')!;
    const hardware = this.store.getSnapshot<OfflineHardwareConstraintsPayload>('pkg_hardware')!;
    const knowledge = this.store.getSnapshot<OfflineKnowledgeSnapshotPayload>('pkg_knowledge')!;
    const virtualExperiences =
      this.store.getSnapshot<OfflineVirtualExperienceSnapshotPayload>('pkg_virtual_experiences')!;

    // Seed offline KnowledgeRelationshipGraph edges & Offline RAG snapshot (0 network / 0 DB!)
    if (knowledge.relationshipEdges.length > 0) {
      this.core.knowledgeGraph.registerEdges(
        knowledge.relationshipEdges.map((e, idx) => ({
          id: `offline_rel_${idx}`,
          defectTag: e.fromKey.replace(/^defect:/, ''),
          possibleCause: e.relation,
          relevantParameter: e.toKey.replace(/^param:/, ''),
          intervention: e.note ?? 'Evaluate in virtual experiment',
          expectedEffect: 'Context-dependent improvement',
          tradeoff: 'May affect time or material',
          evidenceIds: [],
          confidence: e.weight,
        })),
      );
    }
    this.core.rag.clearRegistry();
    this.core.rag.registerKnowledge(knowledge.entries, knowledge.evidences);
    if (virtualExperiences.records.length > 0) {
      this.core.rag.registerVirtualExperiments(virtualExperiences.records);
    }

    const maxParallel = Math.max(
      1,
      Math.min(8, opts?.maxParallelModels ?? batch.manifest.budgets.maxParallelModels),
    );
    const maxMemoryMb = Math.max(512, opts?.maxMemoryMb ?? batch.manifest.budgets.maxMemoryMb);
    const stopAfter = opts?.stopAfterNewCandidates ?? Number.POSITIVE_INFINITY;
    let newCandidatesExecuted = 0;

    const allModels = this.store.listModelStates(batch.batchId);
    const pendingModels = allModels.filter((m) => m.status !== 'completed');

    let nextIdx = 0;
    let pausedBySignal = false;
    let cancelledBySignal = false;

    const workerLoop = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= pendingModels.length) return;

        const sig = this.isPausedOrCancelled();
        if (sig === 'cancel') {
          cancelledBySignal = true;
          return;
        }
        if (sig === 'pause' || newCandidatesExecuted >= stopAfter) {
          pausedBySignal = true;
          return;
        }

        const modelState = pendingModels[idx];

        // Memory pressure soft-guard before starting another parallel model
        const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
        if (rssMb > maxMemoryMb && idx > 0) {
          await new Promise((r) => setTimeout(r, 250));
        }

        const outcome = await this.executeModelLoop({
          batchId: batch.batchId,
          manifest: batch.manifest,
          retentionPolicy: batch.retentionPolicy,
          modelState,
          profiles,
          calibrations,
          hardware,
          knowledge,
          virtualExperiences,
          canExecuteMore: () => {
            const s = this.isPausedOrCancelled();
            if (s === 'cancel') {
              cancelledBySignal = true;
              return false;
            }
            if (s === 'pause' || newCandidatesExecuted >= stopAfter) {
              pausedBySignal = true;
              return false;
            }
            return true;
          },
          onCandidateExecuted: (evt) => {
            newCandidatesExecuted++;
            opts?.onProgress?.(evt);
          },
        });

        if (outcome === 'cancelled') {
          cancelledBySignal = true;
          return;
        }
        if (outcome === 'paused') {
          pausedBySignal = true;
          return;
        }
      }
    };

    const workers = Array.from({ length: Math.min(maxParallel, Math.max(1, pendingModels.length)) }, () =>
      workerLoop(),
    );
    await Promise.all(workers);

    const finalModels = this.store.listModelStates(batch.batchId);
    const allModelsCompleted = finalModels.length > 0 && finalModels.every((m) => m.status === 'completed');
    if (cancelledBySignal) {
      this.store.setBatchStatus(batch.batchId, 'cancelled');
    } else if (allModelsCompleted) {
      this.store.setBatchStatus(batch.batchId, 'completed');
    } else if (pausedBySignal || !allModelsCompleted) {
      this.store.setBatchStatus(batch.batchId, 'paused');
    } else {
      this.store.setBatchStatus(batch.batchId, 'completed');
    }

    return this.getStatus();
  }

  private async executeModelLoop(params: {
    batchId: string;
    manifest: ExperimentPackageManifest;
    retentionPolicy: ArtifactRetentionPolicy;
    modelState: StoredModelState;
    profiles: ExperimentPackageProfiles;
    calibrations: OfflineCalibrationSnapshotPayload;
    hardware: OfflineHardwareConstraintsPayload;
    knowledge: OfflineKnowledgeSnapshotPayload;
    virtualExperiences: OfflineVirtualExperienceSnapshotPayload;
    canExecuteMore: () => boolean;
    onCandidateExecuted: (evt: OfflineLabProgressEvent) => void;
  }): Promise<'completed' | 'paused' | 'cancelled'> {
    const {
      batchId,
      manifest,
      retentionPolicy,
      modelState,
      profiles,
      calibrations,
      hardware,
      virtualExperiences,
    } = params;

    const stlPath = path.join(this.stlsDir, `${modelState.modelHash}.stl`);
    const stlBuf = fs.readFileSync(stlPath);

    // 1. Pre-slicing Geometry Analysis (computed ONCE and cached in SQLite immutable_snapshots)
    let geom: GeometryFeatureVector;
    let geomHash = modelState.geometrySnapshotHash;
    if (geomHash) {
      const cached = this.store.getSnapshot<GeometryFeatureVector>(geomHash);
      if (cached) {
        geom = cached;
      } else {
        geom = this.core.geometry.analyzeStl(modelState.filename, stlBuf, {
          buildVolumeMm: hardware.hardwareSpecs.buildVolumeMm,
        });
        geomHash = hashJson(geom);
        this.store.putSnapshot(geomHash, 'geometry', geom);
      }
    } else {
      geom = this.core.geometry.analyzeStl(modelState.filename, stlBuf, {
        buildVolumeMm: hardware.hardwareSpecs.buildVolumeMm,
      });
      geomHash = hashJson(geom);
      this.store.putSnapshot(geomHash, 'geometry', geom);
    }

    modelState.geometrySnapshotHash = geomHash;
    modelState.status = 'running';
    modelState.updatedAt = new Date().toISOString();
    this.store.upsertModelState(batchId, modelState);

    // 2. Build PrintContext & Immutable Baseline Config Input
    const sceneHash = computeSceneHash({
      modelHash: modelState.modelHash,
      transforms: {},
      layerRanges: [],
      extruders: {},
    });
    const printCtx: PrintContext = buildPrintContext({
      printerBrand: profiles.printerBrand,
      printerModel: profiles.printerModel,
      extruderType: profiles.extruderType,
      nozzleDiameterMm: profiles.nozzleDiameterMm,
      nozzleMaterial: profiles.nozzleMaterial,
      materialCode: profiles.materialVariant || profiles.materialCode,
      filamentDensityGcm3: profiles.filamentDensityGcm3,
      filamentDiameterMm: profiles.filamentDiameterMm,
      calibration: calibrations.calibration,
      purpose: modelState.spec.purpose,
      objective: { ...manifest.objectives, ...(modelState.spec.objectiveOverride ?? {}) },
      requirements: modelState.spec.requirements,
      geometry: geom,
    });
    const printCtxHash = hashJson(printCtx);
    this.store.putSnapshot(printCtxHash, 'config', printCtx);

    const baselineConfigInput: ResolveConfigurationInput = {
      hardwareSpecs: hardware.hardwareSpecs,
      modelHash: modelState.modelHash,
      sceneHash,
      purpose: modelState.spec.purpose,
      factoryPreset: profiles.immutableFactoryPreset,
      filamentCalibration: calibrations.calibration.hasPrinterTunedProfile
        ? {
            filament: {
              ...(calibrations.calibration.calibratedNozzleTempC !== null
                ? { nozzle_temperature: calibrations.calibration.calibratedNozzleTempC }
                : {}),
              ...(calibrations.calibration.calibratedFlowRatio !== null
                ? { filament_flow_ratio: calibrations.calibration.calibratedFlowRatio }
                : {}),
              ...(calibrations.calibration.calibratedPressureAdvanceK !== null
                ? { pressure_advance: calibrations.calibration.calibratedPressureAdvanceK }
                : {}),
            },
          }
        : undefined,
    };
    const baselineResolved = resolveConfiguration(baselineConfigInput);
    const baselineConfigHash = hashJson(baselineResolved.resolved);
    this.store.inTransaction(() => {
      this.store.putSnapshot(baselineConfigHash, 'config', baselineResolved.resolved);
      this.store.putSnapshot(baselineResolved.configHash, 'config', baselineResolved);
    });

    // 3. Offline Structured + Keyword Knowledge Retrieval (ZERO DB, ZERO network, ZERO LLM!)
    const defectHints: string[] = [];
    if (geom.printability.overhangAreaTotalMm2 > 40) defectHints.push('overhang_sag');
    if (geom.printability.floatingIslandsCount > 0) defectHints.push('support_scarring');
    if (geom.printability.stairSteppingSensitivity !== 'low') defectHints.push('stair_stepping');
    if (geom.printability.stabilityIndicators.tippingRisk === 'high') {
      defectHints.push('tall_knockover');
    }

    const retrieval: RetrievalResponse = await this.core.rag.retrieveTechnicalKnowledge(printCtx, {
      defectTags: defectHints,
      queryText: `${profiles.printerBrand} ${profiles.printerModel} ${profiles.materialCode} ${modelState.modelFamily} ${defectHints.join(' ')}`,
      limit: 12,
    });

    // Also evaluate offline virtual experiences (strictly `development` split ONLY, anti-leakage!)
    if (virtualExperiences.records.length > 0 && modelState.datasetSplit === 'development') {
      this.core.rag.retrieveSimilarVirtualExperiments(printCtx, {
        evaluationMode: 'development_eval',
      });
    }

    // Rehydrate already-committed experiments from SQLite (crash/resume safety!)
    const observedMap = new Map<string, AdaptiveSearchObservedCandidate>();
    const localTimeAttrByCand = new Map<string, PrintTimeAttributionReport | null>();
    const localFineZByCand = new Map<string, LocalFineZVerificationResult | null>();
    const existingExps = this.store.listExperimentsByModel(modelState.modelHash);
    const existingParetoSet = new Set(
      this.store
        .listParetoArchive(batchId, modelState.modelHash)
        .filter((p) => p.paretoRank === 1)
        .map((p) => p.candidateId),
    );

    for (const exp of existingExps) {
      const reqCfg = this.store.getSnapshot<ConfigurationTargetBundle>(exp.requestedConfigHash);
      if (!reqCfg) continue;
      const snap: ResolvedConfigurationSnapshot = resolveConfiguration({
        hardwareSpecs: hardware.hardwareSpecs,
        modelHash: modelState.modelHash,
        sceneHash,
        purpose: modelState.spec.purpose,
        factoryPreset: reqCfg,
      });
      localTimeAttrByCand.set(exp.candidateId, exp.timeAttribution ?? null);
      observedMap.set(exp.candidateId, {
        candidateId: exp.candidateId,
        archetype: exp.archetype,
        strategy: exp.strategy,
        roundIndex: exp.roundIndex,
        configHash: exp.resolvedConfigHash,
        isParetoOptimal: existingParetoSet.has(exp.candidateId),
        lifecycleStatus: exp.lifecycleStatus,
        resolvedSnapshot: snap,
        measurement: exp.measurementReport,
        timeAttribution: exp.timeAttribution ?? null,
        evaluation: exp.evaluationReport,
      });
    }

    let round = modelState.currentRound;
    let stalledRounds = modelState.stalledRounds;
    let prevParetoKey = [...existingParetoSet].sort().join(',');

    // 4. Iterative Adaptive Search Loop up to `modelState.totalBudget`
    while (observedMap.size < modelState.totalBudget) {
      if (!params.canExecuteMore()) {
        modelState.status = this.isPausedOrCancelled() === 'cancel' ? 'paused' : 'paused';
        modelState.currentRound = round;
        modelState.completedCount = observedMap.size;
        modelState.stalledRounds = stalledRounds;
        modelState.updatedAt = new Date().toISOString();
        this.store.upsertModelState(batchId, modelState);
        return this.isPausedOrCancelled() === 'cancel' ? 'cancelled' : 'paused';
      }

      const remaining = modelState.totalBudget - observedMap.size;
      const planned = this.core.adaptiveSearch.planNextCandidates({
        modelHash: modelState.modelHash,
        sceneHash,
        context: printCtx,
        baselineConfigInput,
        retrieval,
        observed: [...observedMap.values()],
        roundIndex: round,
        remainingBudget: remaining,
        options: {
          enableAdvisorCandidates: manifest.searchStrategy.enableAdvisorCandidates,
          enableCommunityHypothesisCandidates: manifest.searchStrategy.enableCommunityHypothesisCandidates,
          enableAdaptiveParetoMutation: manifest.searchStrategy.enableAdaptiveParetoMutation,
          enableLocalFineZCandidates: manifest.searchStrategy.enableLocalFineZCandidates,
          maxCommunityHypothesesPerModel: manifest.searchStrategy.maxCommunityHypothesesPerModel,
          randomSeed: manifest.searchStrategy.randomSeed,
        },
      });

      if (planned.length === 0) {
        if (round < 2) {
          round++;
          continue;
        }
        break; // No more novel adaptive candidates within budget
      }

      for (const spec of planned) {
        if (!params.canExecuteMore()) {
          modelState.status = 'paused';
          modelState.currentRound = round;
          modelState.completedCount = observedMap.size;
          modelState.stalledRounds = stalledRounds;
          modelState.updatedAt = new Date().toISOString();
          this.store.upsertModelState(batchId, modelState);
          return this.isPausedOrCancelled() === 'cancel' ? 'cancelled' : 'paused';
        }

        // Compute deterministic reproducibilityKey BEFORE slicing so already-committed candidates
        // are NEVER re-executed after crash / restart / resume!
        const candSceneHash = computeSceneHash({
          modelHash: modelState.modelHash,
          transforms: (spec.sceneSnapshot.transforms ?? {}) as Record<string, unknown>,
          layerRanges: spec.sceneSnapshot.layerRanges ?? [],
          extruders: spec.sceneSnapshot.extruders,
        });
        const reproFactors = extractReproducibilityFactorsFromSnapshot({
          modelHash: modelState.modelHash,
          sceneHash: candSceneHash,
          context: printCtx,
          resolvedConfiguration: spec.resolvedSnapshot,
          engineVersion: manifest.pinnedVersions.engineVersion,
          analyzerVersion: manifest.pinnedVersions.analyzerVersion,
          optimizerVersion: manifest.pinnedVersions.optimizerVersion,
          knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
          retrievalVersion: manifest.pinnedVersions.retrievalVersion,
          aiModelVersion: null,
          randomSeed: manifest.searchStrategy.randomSeed,
        });
        const preReproKey = computeReproducibilityKey(reproFactors);

        if (
          this.store.hasCommittedReproducibilityKey(preReproKey) ||
          this.store.hasCommittedStrategyForModel(modelState.modelHash, spec.strategy)
        ) {
          continue; // Already committed & verified before restart!
        }

        this.store.markCandidateRunning({
          candidateId: spec.candidateId,
          batchId,
          modelHash: modelState.modelHash,
          archetype: spec.archetype,
          strategy: spec.strategy,
          roundIndex: spec.roundIndex,
          configHash: spec.resolvedSnapshot.configHash,
        });

        // Execute REAL Headless Slicing via Shared Core (3-tier Hardware Safety Gate + OrcaSlicer + Measurement + Eval!)
        // In MINIMAL mode, avoid writing heavy redundant STL/measurement/config/G-code files to slow disk
        // (SQLite already stores 100% of canonical snapshots, measurements, evaluations & SHA-256 hashes!).
        const useDiskArtifactStore = retentionPolicy.mode !== 'MINIMAL';
        const t0 = Date.now();
        const { record } = await this.core.headlessSlicing.sliceImmutableSnapshot({
          modelArtifact: {
            modelId: modelState.modelId,
            filename: modelState.filename,
            modelFamily: modelState.modelFamily,
            modelLicense: modelState.spec.modelLicense,
            modelSource: modelState.spec.modelSource,
            stlBuffer: stlBuf,
            stlSha256: modelState.modelHash,
          },
          sceneSnapshot: spec.sceneSnapshot,
          resolvedConfiguration: spec.resolvedSnapshot,
          baselineConfiguration: baselineResolved.resolved,
          printContext: printCtx,
          hardwareSpecs: hardware.hardwareSpecs,
          engineVersion: manifest.pinnedVersions.engineVersion,
          optimizerVersion: manifest.pinnedVersions.optimizerVersion,
          knowledgeSnapshotVersion: manifest.pinnedVersions.knowledgeSnapshotVersion,
          retrievalVersion: manifest.pinnedVersions.retrievalVersion,
          aiModelVersion: null,
          randomSeed: manifest.searchStrategy.randomSeed,
          executionMode: 'experiment',
          batchId,
          candidateProposal: spec.proposal,
          parentCandidateId: spec.parentCandidateId,
          explicitDatasetSplit: modelState.datasetSplit,
          precomputedGeometry: geom,
          slicerAdapter: this.slicerAdapter,
          artifactStorage: useDiskArtifactStore ? this.artifactStorage : null,
        });
        const wallMs = Date.now() - t0;

        // Reuse the authoritative uncompressed PrintTimeAttributionReport computed inside HeadlessSlicingService
        // (eliminates redundant disk read of gzipped `.gcode.gz` that previously yielded `null` / `-s` in logs!).
        const timeAttr: PrintTimeAttributionReport | null = record.timeAttribution ?? null;
        localTimeAttrByCand.set(spec.candidateId, timeAttr);

        const localZVerif =
          (record.effectiveConfig?.localFineZVerification as LocalFineZVerificationResult | undefined) ??
          null;
        localFineZByCand.set(spec.candidateId, localZVerif);

        // Deduplicated config, resolved & scene snapshots stored by content hash (ZERO dangling refs!)
        const reqCfgHash = hashJson(record.requestedConfig);
        const resolvedCfgHash = spec.resolvedSnapshot.configHash;
        const sceneSnapshotHash = hashJson(spec.sceneSnapshot ?? {});
        const effCfgHash = record.effectiveConfig ? hashJson(record.effectiveConfig) : null;

        // Determine initial lifecycle status
        let lifecycleStatus: CandidateLifecycleStatus = 'effective';
        let failureRow: CompactFailureRow | null = null;
        if (record.sliceFailureReason?.startsWith('UNSUPPORTED:')) {
          lifecycleStatus = 'unsupported';
        } else if (
          record.sliceFailureReason?.startsWith('PRE_SLICE_SAFETY_BLOCK:') ||
          !record.validationResult.tier12Passed
        ) {
          lifecycleStatus = 'safety_rejected';
        } else if (record.sliceFailureReason || !record.measurementReport || !record.evaluationReport) {
          lifecycleStatus = 'slice_failure';
        } else if (localZVerif?.requested && !localZVerif.effective) {
          lifecycleStatus = localZVerif.status === 'unsupported' ? 'unsupported' : 'no_op';
        }

        if (lifecycleStatus !== 'effective') {
          failureRow = {
            failureId: `fail_${Date.now()}_${randomBytes(3).toString('hex')}`,
            batchId,
            modelHash: modelState.modelHash,
            candidateId: spec.candidateId,
            lifecycleStatus,
            reason:
              record.sliceFailureReason ??
              localZVerif?.failureReasons.join('; ') ??
              `Candidate classified as ${lifecycleStatus}`,
            debugArtifactHash: record.gcodeArtifactHash,
            createdAt: new Date().toISOString(),
          };
        }

        const patchItems = (spec.proposal?.patches ?? []).map((p) => {
          const wasClamped = spec.resolvedSnapshot.clampedPatches.some(
            (c) => c.parameter === p.parameter && c.target === p.target,
          );
          const wasRejected = spec.resolvedSnapshot.rejectedPatches.some(
            (r) => r.patch.parameter === p.parameter && r.patch.target === p.target,
          );
          const targetMap =
            p.target === 'process'
              ? spec.resolvedSnapshot.resolved.process
              : p.target === 'filament'
                ? spec.resolvedSnapshot.resolved.filament
                : p.target === 'printer'
                  ? spec.resolvedSnapshot.resolved.printer
                  : spec.resolvedSnapshot.resolved.scene;
          const resolvedValue = targetMap?.[p.parameter] ?? null;
          return {
            patchId: p.id,
            parameter: p.parameter,
            target: p.target,
            previousValue: p.previousValue,
            proposedValue: p.proposedValue,
            requestedValue: p.proposedValue,
            resolvedValue,
            source: p.source,
            reason: p.reason,
            evidenceIds: p.evidenceIds,
            status: wasRejected
              ? ('rejected' as const)
              : wasClamped
                ? ('clamped' as const)
                : ('accepted' as const),
          };
        });

        const patchProvenanceDiffs = buildThreeStagePatchProvenanceDiffs({
          patches: patchItems,
          effectiveConfig: (record.effectiveConfig as Record<string, unknown> | null) ?? null,
          executedCommands:
            ((record.effectiveConfig as Record<string, unknown> | null)?.executedCommands as
              | Parameters<typeof buildThreeStagePatchProvenanceDiffs>[0]['executedCommands']
              | null) ?? null,
        });

        const authCtxId =
          typeof spec.resolvedSnapshot.resolved.printer?.authoritative_context_id === 'string'
            ? spec.resolvedSnapshot.resolved.printer.authoritative_context_id
            : null;
        const timeAttribution = record.timeAttribution ?? null;
        const completeness = validateMeasurementCompleteness({
          lifecycleStatus,
          sliceFailureReason: record.sliceFailureReason,
          datasetSplit: modelState.datasetSplit,
          physicalQcStatus: 'UNKNOWN',
          safetyPassed: record.validationResult.tier12Passed && record.validationResult.tier3Passed,
          measurementReport: record.measurementReport,
          timeAttribution,
          evaluationReport: record.evaluationReport,
        });

        const compactRow: CompactExperimentRow = {
          experimentId: record.experimentId,
          batchId,
          modelId: modelState.modelId,
          modelHash: modelState.modelHash,
          modelFamily: modelState.modelFamily,
          modelLicense: modelState.spec.modelLicense,
          modelSource: modelState.spec.modelSource,
          datasetSplit: modelState.datasetSplit,
          candidateId: spec.candidateId,
          archetype: spec.archetype,
          strategy: spec.strategy,
          roundIndex: spec.roundIndex,
          lifecycleStatus,
          countsAsUniqueExperiment: lifecycleStatus === 'effective',
          duplicateOfCandidateId: null,
          parentCandidateId: spec.parentCandidateId,
          candidateHash: record.candidateHash,
          reproducibilityKey: record.reproducibilityKey,
          geometrySnapshotHash: geomHash,
          baselineConfigHash,
          requestedConfigHash: reqCfgHash,
          resolvedConfigHash: spec.resolvedSnapshot.configHash,
          effectiveConfigHash: effCfgHash,
          printContextHash: printCtxHash,
          sceneSnapshotHash,
          localFineZVerification: localZVerif,
          knowledgeReferenceIds: spec.knowledgeIds,
          evidenceIds: spec.evidenceIds,
          parameterChanges: patchItems.map(
            ({ parameter, target, previousValue, proposedValue, source, reason, evidenceIds, status }) => ({
              parameter,
              target,
              previousValue,
              proposedValue,
              source,
              reason,
              evidenceIds,
              status,
            }),
          ),
          patchProvenanceDiffs,
          authoritativeContextId: authCtxId,
          benchmarkMode: record.benchmarkMode ?? (authCtxId ? 'OEM_NATIVE_BENCHMARK' : 'UNSPECIFIED'),
          filamentProfileIdentity: record.filamentProfileIdentity ?? null,
          engineVersion: record.engineVersion,
          analyzerVersion: record.analyzerVersion,
          optimizerVersion: record.optimizerVersion,
          knowledgeSnapshotVersion: record.knowledgeSnapshotVersion,
          retrievalVersion: record.retrievalVersion,
          aiModelVersion: record.aiModelVersion,
          randomSeed: record.randomSeed,
          gcodeArtifactHash: record.gcodeArtifactHash,
          gcodeRetainedInPackage: Boolean(record.gcodeArtifactHash && useDiskArtifactStore),
          gcodePackagePath:
            record.gcodeArtifactHash && useDiskArtifactStore
              ? `selected-gcodes/${record.gcodeArtifactHash}.gcode.gz`
              : null,
          normalizedToolpathHash: record.measurementReport?.normalizedToolpathHash ?? null,
          measurementReport: record.measurementReport,
          timeAttribution,
          evaluationReport: record.evaluationReport,
          measurementCompleteness: completeness,
          ragEligible: completeness.ragEligible,
          validationResult: record.validationResult,
          orcaInvoked:
            record.orcaInvoked ??
            Boolean(
              !record.sliceFailureReason?.startsWith('UNSUPPORTED:') &&
                !record.sliceFailureReason?.startsWith('Blocked by Pre-Slicing Hardware Safety Gate:') &&
                !record.sliceFailureReason?.startsWith('PRE_SLICE_SAFETY_BLOCK:'),
            ),
          sliceFailureReason: record.sliceFailureReason,
          executionDurationMs: wallMs,
          resourceUsage: record.resourceUsage,
          physicalQcStatus: 'UNKNOWN',
          createdAt: record.createdAt,
        };

        // Knowledge provenance rows for this experiment
        const usedHitSet = new Set(spec.knowledgeIds);
        const knowledgeLinks = retrieval.hits
          .filter((h) => usedHitSet.has(h.entry.id))
          .map((h) => ({
            knowledgeId: h.entry.id,
            title: h.entry.title,
            type: h.entry.type,
            verificationStatus: h.entry.verificationStatus,
            evidenceIds: h.entry.evidenceIds,
            sourceIds: h.entry.sourceIds,
            compatibility: h.compatibility,
            score: h.scoreBreakdown.finalScore,
          }));

        // Single ACID SQLite transaction for ALL snapshots + experiment row + artifact ref + Pareto/retention!
        this.store.inTransaction(() => {
          this.store.putSnapshot(reqCfgHash, 'config', record.requestedConfig);
          this.store.putSnapshot(resolvedCfgHash, 'config', spec.resolvedSnapshot);
          this.store.putSnapshot(sceneSnapshotHash, 'config', spec.sceneSnapshot ?? {});
          if (effCfgHash && record.effectiveConfig) {
            this.store.putSnapshot(effCfgHash, 'config', record.effectiveConfig);
          }

          this.store.commitExperimentResult({
            row: compactRow,
            knowledgeLinks,
            failureRecord: failureRow,
          });

          if (record.gcodeArtifactHash) {
            const nowIso = new Date().toISOString();
            if (useDiskArtifactStore && record.gcodeArtifactPath) {
              this.store.upsertArtifactRef({
                artifactHash: record.gcodeArtifactHash,
                kind: 'gcode_gz',
                relativePath: record.gcodeArtifactPath,
                rawBytes: record.resourceUsage.gcodeRawBytes,
                compressedBytes: record.resourceUsage.gcodeCompressedBytes,
                status: 'retained',
                retentionReason: failureRow ? 'failure_debug' : 'committed_pending_retention',
                modelHash: modelState.modelHash,
                candidateId: spec.candidateId,
                createdAt: nowIso,
                prunedAt: null,
              });
            } else {
              this.store.upsertArtifactRef({
                artifactHash: record.gcodeArtifactHash,
                kind: 'gcode_gz',
                relativePath: `gcode/${record.gcodeArtifactHash.slice(0, 2)}/${record.gcodeArtifactHash}.gcode.gz`,
                rawBytes: record.resourceUsage.gcodeRawBytes,
                compressedBytes: record.resourceUsage.gcodeCompressedBytes,
                status: 'pruned',
                retentionReason: 'pruned_by_minimal_policy',
                modelHash: modelState.modelHash,
                candidateId: spec.candidateId,
                createdAt: nowIso,
                prunedAt: nowIso,
              });
            }
          }

          observedMap.set(spec.candidateId, {
            candidateId: spec.candidateId,
            archetype: spec.archetype,
            strategy: spec.strategy,
            roundIndex: spec.roundIndex,
            configHash: spec.resolvedSnapshot.configHash,
            isParetoOptimal: false,
            lifecycleStatus,
            resolvedSnapshot: spec.resolvedSnapshot,
            measurement: record.measurementReport,
            timeAttribution: timeAttr,
            evaluation: record.evaluationReport,
          });

          // Re-evaluate full Candidate Lifecycle (duplicate/no_op filtering) & 7-Axis Pareto Frontier!
          this.refreshModelParetoAndRetention(
            batchId,
            modelState.modelHash,
            retentionPolicy,
            localFineZByCand,
            observedMap,
          );

          modelState.completedCount = observedMap.size;
          modelState.currentRound = round;
          modelState.updatedAt = new Date().toISOString();
          this.store.upsertModelState(batchId, modelState);
        });

        params.onCandidateExecuted({
          timestamp: new Date().toISOString(),
          batchId,
          modelId: modelState.modelId,
          filename: modelState.filename,
          roundIndex: round,
          candidateId: spec.candidateId,
          strategy: spec.strategy,
          lifecycleStatus: observedMap.get(spec.candidateId)?.lifecycleStatus as CandidateLifecycleStatus,
          orcaEstimatedSec:
            timeAttr?.timeEstimates.orcaMetadataEstimatedSec ??
            record.measurementReport?.metadata.estimatedSec ??
            null,
          totalMaterialGrams: record.measurementReport?.material.totalMaterialGrams ?? null,
          durationMs: wallMs,
        });
      }

      // Checkpoint after each round + convergence check
      const currentParetoIds = this.store
        .listParetoArchive(batchId, modelState.modelHash)
        .filter((p) => p.paretoRank === 1)
        .map((p) => p.candidateId)
        .sort()
        .join(',');
      if (round >= 2 && currentParetoIds === prevParetoKey) {
        stalledRounds++;
      } else {
        stalledRounds = 0;
        prevParetoKey = currentParetoIds;
      }

      round++;
      this.store.saveCheckpoint(batchId, modelState.modelHash, round, {
        completedCount: observedMap.size,
        paretoFrontier: currentParetoIds.split(',').filter(Boolean),
        stalledRounds,
      });

      modelState.currentRound = round;
      modelState.stalledRounds = stalledRounds;
      modelState.completedCount = observedMap.size;
      modelState.updatedAt = new Date().toISOString();
      this.store.upsertModelState(batchId, modelState);

      if (round >= 3 && stalledRounds >= manifest.budgets.convergencePatienceRounds) {
        break;
      }
    }

    // Final retention pass & mark model completed
    this.retentionManager.applyPolicyForModel(batchId, modelState.modelHash, retentionPolicy);
    modelState.status = 'completed';
    modelState.updatedAt = new Date().toISOString();
    this.store.upsertModelState(batchId, modelState);
    return 'completed';
  }

  private refreshModelParetoAndRetention(
    batchId: string,
    modelHash: string,
    retentionPolicy: ArtifactRetentionPolicy,
    localFineZByCand: Map<string, LocalFineZVerificationResult | null>,
    observedMap: Map<string, AdaptiveSearchObservedCandidate>,
  ): void {
    const exps = this.store.listExperimentsByModel(modelHash);
    const baselineExp = exps.find((e) => e.archetype === 'baseline_replay');
    const evalSet = this.core.candidateEvaluator.evaluateCandidateSet({
      baselineNormalizedToolpathHash: baselineExp?.normalizedToolpathHash ?? null,
      candidates: exps.map((e) => ({
        candidateId: e.candidateId,
        archetype: e.archetype,
        strategy: e.strategy,
        unsupportedReason: e.sliceFailureReason?.startsWith('UNSUPPORTED:') ? e.sliceFailureReason : null,
        localRefinementVerification: localFineZByCand.get(e.candidateId) ?? null,
        record: {
          reproducibilityKey: e.reproducibilityKey,
          sliceFailureReason: e.sliceFailureReason,
          validationResult: e.validationResult,
          measurementReport: e.measurementReport,
          evaluationReport: e.evaluationReport,
          effectiveConfig: null,
          physicalQcStatus: 'UNKNOWN',
        } as unknown as VirtualExperimentRecordV2,
      })),
    });

    const now = new Date().toISOString();
    const paretoRows = [];
    for (const entry of evalSet.entries) {
      const exp = exps.find((e) => e.candidateId === entry.candidateId);
      if (exp) {
        this.store.updateExperimentRowLifecycle(
          exp.experimentId,
          entry.lifecycleStatus,
          entry.countsAsUniqueExperiment,
          entry.duplicateOfCandidateId,
          exp.gcodeRetainedInPackage,
          exp.gcodePackagePath,
        );
      }
      const obs = observedMap.get(entry.candidateId);
      if (obs) {
        obs.lifecycleStatus = entry.lifecycleStatus;
        obs.isParetoOptimal = entry.paretoRank === 1;
      }
      if (entry.paretoRank !== null) {
        paretoRows.push({
          batchId,
          modelHash,
          candidateId: entry.candidateId,
          paretoRank: entry.paretoRank,
          dominatedByCandidateIds: entry.dominatedByCandidateIds,
          objectives: entry.evaluation
            ? {
                quality: entry.evaluation.predictedQuality.compositeQualityIndex,
                reliability: entry.evaluation.reliabilityRisk.compositeReliabilityIndex,
                timeSec: entry.evaluation.cost.estimatedPrintTimeSec,
                materialGrams: entry.evaluation.cost.totalMaterialGrams,
                supportWasteGrams: entry.evaluation.cost.supportMaterialGrams,
              }
            : {},
          updatedAt: now,
        });
      }
    }

    this.store.replaceParetoArchive(batchId, modelHash, paretoRows);
    this.retentionManager.applyPolicyForModel(batchId, modelHash, retentionPolicy);
  }

  // ---- 3. Retention Mode Switching / Enforcement ----

  applyRetentionPolicy(
    mode: ArtifactRetentionMode,
    maxRetainedGcodesPerModel?: number,
  ): RetentionEnforcementSummary[] {
    const batch = this.store.getActiveBatch();
    if (!batch) throw new Error('No active batch in SQLite workspace');
    const updatedPolicy: ArtifactRetentionPolicy = {
      ...batch.retentionPolicy,
      mode,
      ...(maxRetainedGcodesPerModel !== undefined ? { maxRetainedGcodesPerModel } : {}),
    };
    this.store.updateBatchRetentionPolicy(batch.batchId, updatedPolicy);
    const models = this.store.listModelStates(batch.batchId);
    return models.map((m) =>
      this.retentionManager.applyPolicyForModel(batch.batchId, m.modelHash, updatedPolicy),
    );
  }

  // ---- 4. Compact Result Export (Full OR Partial!) ----

  exportResults(outputZipPath: string, opts?: { allowPartial?: boolean }): ExportCompactResultsReport {
    return this.resultExporter.exportResults({
      outputZipPath,
      allowPartial: opts?.allowPartial ?? false,
      workspaceDir: this.workspaceDir,
    });
  }

  // ---- 5. Candidate Replay Verification from Snapshot (Acceptance Test #13!) ----

  async replayCandidate(experimentId: string): Promise<CandidateReplayVerification> {
    const batch = this.store.getActiveBatch();
    if (!batch) throw new Error('No active batch in workspace');
    const exp = this.store.getExperimentById(experimentId);
    if (!exp) throw new Error(`Experiment "${experimentId}" not found in local SQLite store`);

    const reqCfg = this.store.getSnapshot<ConfigurationTargetBundle>(exp.requestedConfigHash);
    const printCtx = this.store.getSnapshot<PrintContext>(exp.printContextHash);
    const geom = this.store.getSnapshot<GeometryFeatureVector>(exp.geometrySnapshotHash);
    const hardware = this.store.getSnapshot<OfflineHardwareConstraintsPayload>('pkg_hardware');
    const savedScene =
      (exp.sceneSnapshotHash
        ? this.store.getSnapshot<ImmutableSceneSnapshot>(exp.sceneSnapshotHash)
        : null) ??
      this.store.getSnapshot<ImmutableSceneSnapshot>(`scene_${exp.experimentId}`) ??
      {};

    if (!reqCfg || !printCtx || !geom || !hardware) {
      throw new Error(`Incomplete immutable snapshot for experiment "${experimentId}"`);
    }

    const stlPath = path.join(this.stlsDir, `${exp.modelHash}.stl`);
    if (!fs.existsSync(stlPath)) {
      throw new Error(`STL artifact not found for replay: ${stlPath}`);
    }
    const stlBuf = fs.readFileSync(stlPath);

    const resolvedSnap: ResolvedConfigurationSnapshot = resolveConfiguration({
      hardwareSpecs: hardware.hardwareSpecs,
      modelHash: exp.modelHash,
      sceneHash: computeSceneHash({
        modelHash: exp.modelHash,
        transforms: (savedScene.transforms ?? {}) as Record<string, unknown>,
        layerRanges: savedScene.layerRanges ?? [],
        extruders: savedScene.extruders,
      }),
      purpose: printCtx.purpose,
      factoryPreset: reqCfg,
    });

    const t0 = Date.now();
    const { record } = await this.core.headlessSlicing.sliceImmutableSnapshot({
      modelArtifact: {
        modelId: exp.modelId,
        filename: exp.modelSource ?? `${exp.modelId}.stl`,
        modelFamily: exp.modelFamily,
        modelLicense: exp.modelLicense,
        modelSource: exp.modelSource,
        stlBuffer: stlBuf,
        stlSha256: exp.modelHash,
      },
      sceneSnapshot: savedScene,
      resolvedConfiguration: resolvedSnap,
      printContext: printCtx,
      hardwareSpecs: hardware.hardwareSpecs,
      engineVersion: exp.engineVersion,
      optimizerVersion: exp.optimizerVersion,
      knowledgeSnapshotVersion: exp.knowledgeSnapshotVersion,
      retrievalVersion: exp.retrievalVersion,
      aiModelVersion: exp.aiModelVersion,
      randomSeed: exp.randomSeed,
      executionMode: 'validation_pilot',
      batchId: `${exp.batchId}_replay`,
      explicitDatasetSplit: exp.datasetSplit,
      precomputedGeometry: geom,
      slicerAdapter: this.slicerAdapter,
      artifactStorage: null, // replay verifies without polluting main artifact store!
    });
    const durationMs = Date.now() - t0;

    const origNorm = exp.normalizedToolpathHash;
    const replayNorm = record.measurementReport?.normalizedToolpathHash ?? null;
    const origMat = exp.measurementReport?.material.totalMaterialGrams ?? null;
    const replayMat = record.measurementReport?.material.totalMaterialGrams ?? null;
    const origLayers = exp.measurementReport?.layers.objectLayerCount ?? null;
    const replayLayers = record.measurementReport?.layers.objectLayerCount ?? null;

    const metricsMatch =
      origMat !== null &&
      replayMat !== null &&
      Math.abs(origMat - replayMat) <= 0.05 &&
      origLayers === replayLayers;

    return {
      experimentId,
      reproducibilityKey: exp.reproducibilityKey,
      originalNormalizedToolpathHash: origNorm,
      replayedNormalizedToolpathHash: replayNorm,
      normalizedToolpathMatches: Boolean(origNorm && replayNorm && origNorm === replayNorm),
      originalMaterialGrams: origMat,
      replayedMaterialGrams: replayMat,
      originalObjectLayers: origLayers,
      replayedObjectLayers: replayLayers,
      metricsMatch,
      replayedFromPrunedGcode: !exp.gcodeRetainedInPackage,
      durationMs,
    };
  }

  // ---- 7. Direct `models/` Directory Workflow: Auto-Scan, Dry-Run Plan & One-Step Run (Phase 11.1) ----

  private loadOptionalHostContext(hostContextPath?: string): {
    manifest: HostContextManifest | null;
    profiles: ExperimentPackageProfiles | null;
    calibrations: OfflineCalibrationSnapshotPayload | null;
    hardware: OfflineHardwareConstraintsPayload | null;
    firmware: unknown | null;
    knowledge: OfflineKnowledgeSnapshotPayload | null;
    virtualExperiences: OfflineVirtualExperienceSnapshotPayload | null;
  } {
    if (!hostContextPath || !fs.existsSync(hostContextPath)) {
      return {
        manifest: null,
        profiles: null,
        calibrations: null,
        hardware: null,
        firmware: null,
        knowledge: null,
        virtualExperiences: null,
      };
    }
    const entries = readPortableZipFile(hostContextPath);
    const chk = verifyChecksumsManifest(entries);
    if (!chk.valid) {
      throw new Error(
        `Host context snapshot checksum failed (${hostContextPath}): missing=${chk.missingFiles.join(',')} mismatched=${chk.mismatchedFiles.map((m) => m.file).join(',')}`,
      );
    }
    const map = new Map<string, Buffer>();
    for (const e of entries) map.set(sanitizePortableZipPath(e.name), e.data);
    const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as HostContextManifest;
    return {
      manifest,
      profiles: JSON.parse(map.get('profiles.json')!.toString('utf8')) as ExperimentPackageProfiles,
      calibrations: JSON.parse(
        map.get('calibrations.json')!.toString('utf8'),
      ) as OfflineCalibrationSnapshotPayload,
      hardware: JSON.parse(
        map.get('hardware-constraints.json')!.toString('utf8'),
      ) as OfflineHardwareConstraintsPayload,
      firmware: JSON.parse(map.get('firmware-capabilities.json')!.toString('utf8')),
      knowledge: JSON.parse(
        gunzipSync(map.get('knowledge-snapshot.json.gz')!).toString('utf8'),
      ) as OfflineKnowledgeSnapshotPayload,
      virtualExperiences: JSON.parse(
        gunzipSync(map.get('virtual-experiences.json.gz')!).toString('utf8'),
      ) as OfflineVirtualExperienceSnapshotPayload,
    };
  }

  /**
   * Dry-run automatic discovery & context-aware experiment planning directly from an unclassified
   * `models/` folder (Phase 11.1 — Sections 2, 3, 4, 5, 6 & 8). Performs ZERO slicing!
   */
  scanAndPlanFromDirectory(rawConfig: unknown): {
    config: OfflineLabExecutionConfig;
    discovery: ModelDiscoveryResult;
    catalogSummaryPath: string;
    experimentPlanPath: string;
    experimentPlans: Array<{
      modelId: string;
      relativePath: string;
      stlSha256: string;
      geometryFamilyId: string;
      datasetSplit: string;
      fitsBuildVolume: boolean;
      tags: string[];
      plan: ContextAwareExperimentPlan;
    }>;
  } {
    const config = OfflineLabExecutionConfigSchema.parse(rawConfig);
    const hostCtx = this.loadOptionalHostContext(config.hostContextPath);
    const hardwareSpecs =
      hostCtx.hardware?.hardwareSpecs ??
      resolvePrinterHardwareSpecs(config.printerProfile.brand, config.printerProfile.model);

    const discovery = this.core.modelDiscovery.discoverDirectory({
      modelsDirectory: config.modelsDirectory,
      hardwareSpecs,
      nozzleDiameterMm: config.nozzleDiameter,
      defaultPurpose: config.defaultPurpose,
      splitPolicy: config.datasetSplitPolicy,
      continueOnModelFailure: config.continueOnModelFailure,
    });

    const experimentPlans = discovery.models.map((m) => {
      const ctx = buildPrintContext({
        printerBrand: config.printerProfile.brand,
        printerModel: config.printerProfile.model,
        extruderType: config.printerProfile.extruderType,
        nozzleDiameterMm: config.nozzleDiameter,
        nozzleMaterial: config.printerProfile.nozzleMaterial,
        materialCode: config.filamentProfile.materialVariant ?? config.filamentProfile.materialCode,
        filamentDensityGcm3: config.filamentProfile.densityGcm3,
        filamentDiameterMm: config.filamentProfile.diameterMm,
        calibration: hostCtx.calibrations?.calibration,
        purpose: m.purpose,
        geometry: m.geometry,
      });
      return {
        modelId: m.modelId,
        relativePath: m.relativePath,
        stlSha256: m.stlSha256,
        geometryFamilyId: m.geometryFamilyId,
        datasetSplit: m.datasetSplit,
        fitsBuildVolume: m.fitsBuildVolume,
        tags: m.profile.tags,
        plan: buildContextAwareSearchPlan(ctx, m.stlSha256),
      };
    });

    const catalogSummaryPath = path.join(this.workspaceDir, 'model-catalog-summary.json');
    const experimentPlanPath = path.join(this.workspaceDir, 'experiment-plan.json');
    fs.writeFileSync(catalogSummaryPath, JSON.stringify(discovery.catalogSummary, null, 2), 'utf8');
    fs.writeFileSync(
      experimentPlanPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          dryRun: true,
          config: {
            modelsDirectory: path.resolve(config.modelsDirectory),
            printerProfile: config.printerProfile,
            filamentProfile: config.filamentProfile,
            nozzleDiameter: config.nozzleDiameter,
            candidateBudgetPerModel: config.candidateBudgetPerModel,
            retentionPolicy: config.retentionPolicy,
            defaultPurpose: config.defaultPurpose,
            datasetSplitPolicy: config.datasetSplitPolicy,
          },
          hostContextLoaded: Boolean(hostCtx.manifest),
          knowledgeSnapshotVersion: hostCtx.knowledge?.snapshotVersion ?? 'offline_builtin_empty_0',
          totalPlannedModels: experimentPlans.filter((p) => p.fitsBuildVolume).length,
          skippedIncompatibleModels: experimentPlans.filter((p) => !p.fitsBuildVolume).length,
          plans: experimentPlans,
        },
        null,
        2,
      ),
      'utf8',
    );

    return {
      config,
      discovery,
      catalogSummaryPath,
      experimentPlanPath,
      experimentPlans,
    };
  }

  /**
   * Builds a canonical `experiment-package.zip` directly from an unclassified `models/` folder
   * + optional `host-context-snapshot.zip` completely offline (Phase 11.1 — Section 7).
   */
  preparePackageFromDirectory(
    rawConfig: unknown,
    outputPackageZipPath?: string,
  ): {
    packageZipPath: string;
    packageBytes: number;
    packageSha256: string;
    batchId: string;
    catalogSummary: ModelCatalogSummary;
    catalogSummaryPath: string;
    experimentPlanPath: string;
    compatibleModelsIncluded: number;
    incompatibleModelsSkipped: number;
  } {
    const scan = this.scanAndPlanFromDirectory(rawConfig);
    const { config, discovery } = scan;
    const hostCtx = this.loadOptionalHostContext(config.hostContextPath);
    const nowIso = new Date().toISOString();
    const packageId = `pkg_auto_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const batchId = config.batchId ?? `batch_auto_${Date.now()}_${randomBytes(3).toString('hex')}`;

    const compatibleModels = discovery.models.filter((m) => m.fitsBuildVolume);
    const incompatibleCount = discovery.models.length - compatibleModels.length;
    if (compatibleModels.length === 0) {
      throw new Error(
        `No valid printer-compatible STL models found in "${config.modelsDirectory}" (found=${discovery.models.length}, incompatible=${incompatibleCount}, errors=${discovery.importErrors.length}).`,
      );
    }

    const hostMatchesPrinter =
      hostCtx.hardware &&
      hostCtx.hardware.printerBrand.toLowerCase() === config.printerProfile.brand.toLowerCase() &&
      hostCtx.hardware.printerModel.toLowerCase() === config.printerProfile.model.toLowerCase();

    const hardwareSpecs =
      hostMatchesPrinter && hostCtx.hardware?.hardwareSpecs
        ? hostCtx.hardware.hardwareSpecs
        : resolvePrinterHardwareSpecs(config.printerProfile.brand, config.printerProfile.model);

    // Phase 11.2: Use Authoritative Printer Profile Registry as single source of truth for
    // the 4 managed printers (ZERO Kobra X fallback leakage into Bambu/Elegoo/Flashforge!).
    let basePreset: ConfigurationTargetBundle;
    if (
      this.core.profileRegistry.isManagedAuthoritativePrinter(
        config.printerProfile.brand,
        config.printerProfile.model,
      )
    ) {
      const authCtx = this.core.profileRegistry.resolveContextOrThrow(
        config.printerProfile.brand,
        config.printerProfile.model,
        config.nozzleDiameter,
        config.filamentProfile.materialCode,
      );
      basePreset = this.core.profileRegistry.buildFactoryConfigurationBundle(authCtx);
    } else {
      const bundle = getBuiltInPresetsBundle(config.printerProfile.brand);
      const modelLower = config.printerProfile.model.trim().toLowerCase();
      const machPreset =
        bundle.machines.find(
          (m) =>
            m.name.toLowerCase().includes(modelLower) &&
            Math.abs(Number(m.values.nozzle_diameter ?? 0.4) - config.nozzleDiameter) < 0.05,
        ) ?? bundle.machines.find((m) => m.name.toLowerCase().includes(modelLower));
      basePreset = (hostMatchesPrinter ? hostCtx.profiles?.immutableFactoryPreset : undefined) ?? {
        process: {
          layer_height: Math.round(config.nozzleDiameter * 0.5 * 100) / 100,
          initial_layer_print_height: Math.max(0.2, Math.round(config.nozzleDiameter * 0.6 * 100) / 100),
          wall_loops: 2,
          top_shell_layers: 4,
          bottom_shell_layers: 3,
          sparse_infill_density: '15%',
          sparse_infill_pattern: 'grid',
          outer_wall_speed: 140,
          inner_wall_speed: 200,
          sparse_infill_speed: 220,
          internal_solid_infill_speed: 140,
          top_surface_speed: 100,
          travel_speed: 300,
          support_speed: 120,
          default_acceleration: 6000,
          outer_wall_acceleration: 4000,
          inner_wall_acceleration: 5000,
          travel_acceleration: 8000,
          enable_support: false,
          support_type: 'normal(auto)',
          support_style: 'default',
          support_threshold_angle: 30,
          support_top_z_distance: 0.2,
          brim_width: 0,
          seam_position: 'aligned',
          line_width: Math.round(config.nozzleDiameter * 1.05 * 100) / 100,
          outer_wall_line_width: Math.round(config.nozzleDiameter * 1.05 * 100) / 100,
          overhang_3_4_speed: 35,
          overhang_4_4_speed: 20,
          wall_generator: 'classic',
          enable_arc_fitting: false,
          infill_combination: false,
        },
        filament: {
          nozzle_temperature: 210,
          nozzle_temperature_initial_layer: 215,
          textured_plate_temp: 60,
          filament_flow_ratio: 0.98,
          filament_max_volumetric_speed: 15,
          enable_pressure_advance: false,
          slow_down_for_layer_cooling: true,
          slow_down_layer_time: 6,
          slow_down_min_speed: 20,
          filament_density: config.filamentProfile.densityGcm3,
          filament_diameter: config.filamentProfile.diameterMm,
        },
        printer: {
          nozzle_diameter: config.nozzleDiameter,
          gcode_flavor: 'klipper',
          z_hop: 0.4,
          z_hop_types: 'Auto Lift',
          wipe: true,
          retract_when_changing_layer: true,
          ...(machPreset?.values as Record<string, string | number | boolean> | undefined),
        },
        scene: {},
      };
    }

    const toScalarMap = (raw?: Record<string, unknown>): Record<string, string | number | boolean> => {
      const out: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(raw ?? {})) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
        else if (Array.isArray(v)) out[k] = v.map(String).join(',');
      }
      return out;
    };
    const immutableFactoryPreset: ConfigurationTargetBundle = {
      process: { ...basePreset.process, ...toScalarMap(config.presetOverrides?.process) },
      filament: { ...basePreset.filament, ...toScalarMap(config.presetOverrides?.filament) },
      printer: { ...basePreset.printer, ...toScalarMap(config.presetOverrides?.printer) },
      scene: { ...basePreset.scene, ...toScalarMap(config.presetOverrides?.scene) },
    };

    const profilesPayload: ExperimentPackageProfiles = {
      printerBrand: config.printerProfile.brand,
      printerModel: config.printerProfile.model,
      extruderType: config.printerProfile.extruderType,
      nozzleDiameterMm: config.nozzleDiameter,
      nozzleMaterial: config.printerProfile.nozzleMaterial,
      materialCode: config.filamentProfile.materialCode,
      materialVariant: config.filamentProfile.materialVariant ?? config.filamentProfile.materialCode,
      filamentDensityGcm3: config.filamentProfile.densityGcm3,
      filamentDiameterMm: config.filamentProfile.diameterMm,
      immutableFactoryPreset,
    };

    const calibrationsPayload: OfflineCalibrationSnapshotPayload = (hostMatchesPrinter &&
    hostCtx.calibrations &&
    Math.abs((hostCtx.calibrations.calibration.calibratedNozzleDiameterMm ?? 0) - config.nozzleDiameter) <
      0.05 &&
    (hostCtx.calibrations.calibration.calibratedMaterialVariant ?? '').toUpperCase() ===
      config.filamentProfile.materialCode.toUpperCase()
      ? hostCtx.calibrations
      : undefined) ?? {
      exportedAt: nowIso,
      sourceProfileId: null,
      calibration: {
        hasPrinterTunedProfile: false,
        scopeMatch: 'uncalibrated',
        calibratedPrinterId: null,
        calibratedNozzleDiameterMm: config.nozzleDiameter,
        calibratedFilamentId: null,
        calibratedFilamentBrand: null,
        calibratedMaterialVariant: config.filamentProfile.materialCode,
        calibratedNozzleTempC: null,
        calibratedBedTempC: null,
        calibratedFlowRatio: null,
        calibratedTopFlowRatio: null,
        calibratedPressureAdvanceK: null,
        calibratedRetractLengthMm: null,
        calibratedRetractSpeedMmS: null,
        calibratedVolumetricFlowMm3S: null,
        verifiedAt: null,
      },
    };

    const hardwarePayload: OfflineHardwareConstraintsPayload = {
      printerBrand: config.printerProfile.brand,
      printerModel: config.printerProfile.model,
      hardwareSpecs,
    };
    const firmwarePayload = hostCtx.firmware ?? {
      exportedAt: nowIso,
      profiles: FIRMWARE_CAPABILITY_PROFILES,
    };
    const knowledgePayload: OfflineKnowledgeSnapshotPayload = hostCtx.knowledge ?? {
      snapshotVersion: 'kb_offline_empty_0',
      exportedAt: nowIso,
      entryCount: 0,
      evidenceCount: 0,
      entries: [],
      evidences: [],
      relationshipEdges: [],
    };
    const virtualExpPayload: OfflineVirtualExperienceSnapshotPayload = hostCtx.virtualExperiences ?? {
      exportedAt: nowIso,
      allowedSplit: 'development',
      records: [],
    };

    const modelSpecs: ExperimentModelSpec[] = [];
    const stlZipEntries: PortableZipEntry[] = [];
    for (const m of compatibleModels) {
      const stlBuf = fs.readFileSync(m.absolutePath);
      const packageStlPath = `stls/${m.stlSha256}.stl`;
      stlZipEntries.push({ name: packageStlPath, data: stlBuf, compress: true });
      modelSpecs.push({
        modelId: m.modelId,
        filename: m.filename,
        packageStlPath,
        stlSha256: m.stlSha256,
        stlBytes: m.stlBytes,
        modelFamily: config.pinnedFamiliesBySha256?.[m.stlSha256] ?? m.geometryFamilyId,
        modelLicense: 'user_unclassified_models_dir',
        modelSource: m.relativePath,
        datasetSplit: config.pinnedSplitsBySha256?.[m.stlSha256] ?? m.datasetSplit,
        purpose: m.purpose,
      });
    }

    const defaultObjectives = buildPrintContext({
      printerBrand: config.printerProfile.brand,
      printerModel: config.printerProfile.model,
      nozzleDiameterMm: config.nozzleDiameter,
      materialCode: config.filamentProfile.materialCode,
      purpose: config.defaultPurpose,
    }).objective;

    const manifest: ExperimentPackageManifest = {
      schemaVersion: EXPERIMENT_PACKAGE_SCHEMA_VERSION,
      packageId,
      batchId,
      createdAt: nowIso,
      exportedByHost: this.runnerMachineId,
      pinnedVersions: {
        engineVersion: this.verifiedEngineVersion ?? 'OrcaSlicer 2.5.3',
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion: '2.2.0-adaptive',
        knowledgeSnapshotVersion: knowledgePayload.snapshotVersion,
        retrievalVersion: 'offline-structured-keyword-v2',
      },
      modelCount: modelSpecs.length,
      objectives: defaultObjectives,
      budgets: {
        maxCandidatesPerModel: config.candidateBudgetPerModel,
        maxParallelModels: config.concurrency,
        maxMemoryMb: config.maxMemoryMb,
        sliceTimeoutMs: config.sliceTimeoutMs,
        convergencePatienceRounds: 2,
      },
      searchStrategy: config.searchStrategy,
      retentionPolicy: config.retentionPolicy,
      secretsScrubbed: true,
      files: {
        models: 'models.json',
        profiles: 'profiles.json',
        calibrations: 'calibrations.json',
        hardwareConstraints: 'hardware-constraints.json',
        firmwareCapabilities: 'firmware-capabilities.json',
        knowledgeSnapshot: 'knowledge-snapshot.json.gz',
        virtualExperiences: 'virtual-experiences.json.gz',
        checksums: 'checksums.sha256',
      },
    };

    assertNoSecretsInExport(manifest, 'autoPackageManifest');
    assertNoSecretsInExport(profilesPayload, 'autoPackageProfiles');

    const entries: PortableZipEntry[] = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), compress: true },
      { name: 'models.json', data: Buffer.from(JSON.stringify(modelSpecs, null, 2), 'utf8'), compress: true },
      {
        name: 'profiles.json',
        data: Buffer.from(JSON.stringify(profilesPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'calibrations.json',
        data: Buffer.from(JSON.stringify(calibrationsPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'hardware-constraints.json',
        data: Buffer.from(JSON.stringify(hardwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'firmware-capabilities.json',
        data: Buffer.from(JSON.stringify(firmwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'knowledge-snapshot.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(knowledgePayload), 'utf8')),
        compress: false,
      },
      {
        name: 'virtual-experiences.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(virtualExpPayload), 'utf8')),
        compress: false,
      },
      ...stlZipEntries,
    ];
    entries.push({
      name: 'checksums.sha256',
      data: Buffer.from(buildChecksumsManifest(entries), 'utf8'),
      compress: true,
    });

    const outZip = outputPackageZipPath ?? path.join(this.workspaceDir, 'generated-experiment-package.zip');
    const written = writePortableZipFile(outZip, entries);

    return {
      packageZipPath: outZip,
      packageBytes: written.bytesWritten,
      packageSha256: written.sha256,
      batchId,
      catalogSummary: discovery.catalogSummary,
      catalogSummaryPath: scan.catalogSummaryPath,
      experimentPlanPath: scan.experimentPlanPath,
      compatibleModelsIncluded: compatibleModels.length,
      incompatibleModelsSkipped: incompatibleCount,
    };
  }

  /**
   * One-step practical offline workflow: scans `models/`, generates & imports canonical package
   * (or resumes existing active batch), and executes all valid models with Adaptive Search!
   */
  async runFromDirectoryConfig(
    rawConfig: unknown,
    runOpts?: OfflineLabRunOptions,
  ): Promise<{
    catalogSummaryPath: string;
    experimentPlanPath: string;
    packageZipPath: string | null;
    resumedExistingBatch: boolean;
    status: OfflineLabStatusReport;
  }> {
    const config = OfflineLabExecutionConfigSchema.parse(rawConfig);
    if (this.slicerAdapter instanceof DirectOrcaCliAdapter) this.verifiedEngineVersion = (await verifyRuntimeEngine()).engineVersion;
    const active = this.store.getActiveBatch();
    if (active && this.verifiedEngineVersion && active.manifest.pinnedVersions.engineVersion !== this.verifiedEngineVersion) throw new Error('SESSION_ENGINE_MISMATCH: use a new Dashboard session; historical evidence is preserved');
    if (active) {
      // Phase 11.2 Final Gate Section 5: NEVER re-slice an already-completed context on resume!
      if (active.status === 'completed') {
        const currentStatus = this.getStatus();
        if (currentStatus.modelsCompleted >= currentStatus.modelsTotal && currentStatus.modelsTotal > 0) {
          return {
            catalogSummaryPath: path.join(this.workspaceDir, 'model-catalog-summary.json'),
            experimentPlanPath: path.join(this.workspaceDir, 'experiment-plan.json'),
            packageZipPath: path.join(this.workspaceDir, 'generated-experiment-package.zip'),
            resumedExistingBatch: true,
            status: currentStatus,
          };
        }
      }
      const status = await this.resume({
        maxParallelModels: runOpts?.maxParallelModels ?? config.concurrency,
        maxMemoryMb: runOpts?.maxMemoryMb ?? config.maxMemoryMb,
        stopAfterNewCandidates: runOpts?.stopAfterNewCandidates,
        onProgress: runOpts?.onProgress,
      });
      return {
        catalogSummaryPath: path.join(this.workspaceDir, 'model-catalog-summary.json'),
        experimentPlanPath: path.join(this.workspaceDir, 'experiment-plan.json'),
        packageZipPath: path.join(this.workspaceDir, 'generated-experiment-package.zip'),
        resumedExistingBatch: true,
        status,
      };
    }

    const prep = this.preparePackageFromDirectory(config);
    this.importPackage(prep.packageZipPath);
    const status = await this.start({
      maxParallelModels: runOpts?.maxParallelModels ?? config.concurrency,
      maxMemoryMb: runOpts?.maxMemoryMb ?? config.maxMemoryMb,
      stopAfterNewCandidates: runOpts?.stopAfterNewCandidates,
      onProgress: runOpts?.onProgress,
    });
    return {
      catalogSummaryPath: prep.catalogSummaryPath,
      experimentPlanPath: prep.experimentPlanPath,
      packageZipPath: prep.packageZipPath,
      resumedExistingBatch: false,
      status,
    };
  }

  // ---- 6. Status & Progress Reporting ----

  getStatus(): OfflineLabStatusReport {
    const batch = this.store.getActiveBatch();
    if (!batch) {
      return {
        workspaceDir: this.workspaceDir,
        batchId: null,
        packageId: null,
        status: 'empty',
        retentionPolicy: null,
        runnerMachineId: this.runnerMachineId,
        modelsTotal: 0,
        modelsCompleted: 0,
        modelsRunning: 0,
        experimentsCommitted: 0,
        uniqueEffectiveExperiments: 0,
        failuresRecorded: 0,
        checkpointsCount: 0,
        retainedGcodeCount: 0,
        prunedGcodeCount: 0,
        artifactStoreBytes: this.artifactStorage.getStorageUsage().totalBytes,
        processRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        models: [],
      };
    }

    const models = this.store.listModelStates(batch.batchId);
    const exps = this.store.listAllExperiments(batch.batchId);
    const failures = this.store.listFailures(batch.batchId);
    const artRefs = this.store.listArtifactRefs().filter((a) => a.kind === 'gcode_gz');

    return {
      workspaceDir: this.workspaceDir,
      batchId: batch.batchId,
      packageId: batch.packageId,
      status: batch.status,
      retentionPolicy: batch.retentionPolicy,
      runnerMachineId: batch.runnerMachineId,
      modelsTotal: models.length,
      modelsCompleted: models.filter((m) => m.status === 'completed').length,
      modelsRunning: models.filter((m) => m.status === 'running').length,
      experimentsCommitted: exps.length,
      uniqueEffectiveExperiments: exps.filter((e) => e.countsAsUniqueExperiment).length,
      failuresRecorded: failures.length,
      checkpointsCount: this.store.countCheckpoints(batch.batchId),
      retainedGcodeCount: artRefs.filter((a) => a.status === 'retained').length,
      prunedGcodeCount: artRefs.filter((a) => a.status === 'pruned').length,
      artifactStoreBytes: this.artifactStorage.getStorageUsage().totalBytes,
      processRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      models: models.map((m) => ({
        modelId: m.modelId,
        filename: m.filename,
        datasetSplit: m.datasetSplit,
        status: m.status,
        currentRound: m.currentRound,
        completedCount: m.completedCount,
        totalBudget: m.totalBudget,
        paretoCount: this.store
          .listParetoArchive(batch.batchId, m.modelHash)
          .filter((p) => p.paretoRank === 1).length,
      })),
    };
  }
}
