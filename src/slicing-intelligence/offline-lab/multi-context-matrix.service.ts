import { summarizeEvidenceIdentity } from './evidence-identity';
import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import { GeometryAnalysisService } from '../context/geometry-analysis.service';
import { buildPrintContext, type PrintPurpose } from '../context/print-context';
import type { ExperimentDatasetSplit } from '../experiments/experiment-contracts';
import type { SlicerExecutionAdapter } from '../experiments/headless-slicing.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import { buildContextAwareSearchPlan } from '../optimization/adaptive-search.service';
import {
  type DatasetSplitPolicy,
  DEFAULT_DATASET_SPLIT_POLICY,
  type DiscoveredModelRecord,
  type ModelCatalogSummary,
  ModelDiscoveryService,
} from './model-discovery.service';
import {
  type ArtifactRetentionPolicy,
  type CompactArtifactManifestEntry,
  type CompactExperimentRow,
  type CompactFailureRow,
  type CompactKnowledgeReferenceSummary,
  type CompactModelResultSummary,
  type CompactParetoFrontierEntry,
  type CompactResultManifest,
  DEFAULT_RETENTION_POLICY,
  OFFLINE_LAB_RUNNER_VERSION,
  RESULT_PACKAGE_SCHEMA_VERSION,
} from './offline-lab-contracts';
import { OfflineLabRunner } from './offline-lab-runner.service';
import {
  buildChecksumsManifest,
  type PortableZipEntry,
  readPortableZipFile,
  writePortableZipFile,
} from './portable-zip.util';
import { SqliteLabStore } from './sqlite-lab-store';

/**
 * Automatic Multi-Context Experiment Matrix Service (Phase 11.2 — Priority 3 & 4).
 *
 * User provides ONLY an unclassified `models/` directory.
 * Automatically generates:
 *   Model × Verified Authoritative Printer Profile × Compatible Nozzle × PLA/PETG × Candidate
 *
 * Guarantees:
 *  - Auto-excludes blocked/unverified/incompatible contexts with explicit reasons (ZERO silent fallback).
 *  - Pins `datasetSplit` strictly by `geometryFamilyId` identically across ALL printer/nozzle/material contexts.
 *  - Executes each context in an isolated sub-workspace (`workspace/contexts/<contextId>/`) so concurrent
 *    multi-context runs have 0% risk of profile or state leakage.
 *  - Exports ONE unified compact `experiment-results.zip` (MINIMAL / SELECTIVE / FULL) directly
 *    importable into Host PostgreSQL via `ResultPackageImporterService`.
 */

export interface GlobalSplitManifestEntry {
  stlSha256: string;
  modelFamilyId: string;
  datasetSplit: ExperimentDatasetSplit;
  canonicalFilename?: string;
}

/**
 * Cross-batch pinned Global Catalog & Split Manifest (Phase 11.2 Final Gate — Section 4).
 * Distribute alongside `models/` to multiple offline machines so every machine assigns
 * identical `modelFamilyId` & `datasetSplit` for shared STLs and scale variants!
 */
export interface GlobalSplitManifest {
  schemaVersion: '1.0.0';
  manifestId: string;
  createdAt: string;
  seed: number;
  splitPolicy: {
    developmentRatio: number;
    validationRatio: number;
    heldOutRatio: number;
  };
  entriesBySha256: Record<string, GlobalSplitManifestEntry>;
  splitByFamilyId: Record<string, ExperimentDatasetSplit>;
}

export interface MassBatchGuardrails {
  /** Hard global cap on total slicing attempts across ALL contexts in the matrix (e.g. 435 for smoke test) */
  globalMaxSlicingAttempts?: number;
  /** Optional disk quota in MB for workspace + local artifact store */
  diskQuotaMb?: number;
  /** Clean temporary linked STLs & intermediate package ZIP per context after commit (default true) */
  cleanupTempAfterContext?: boolean;
}

export interface MultiContextMatrixConfig {
  modelsDirectory: string;
  hostContextPath?: string | null;
  /** Optional path to a pinned `global-split-manifest.json` shared across multiple offline machines */
  globalSplitManifestPath?: string | null;
  /** Optional filter — omit to include ALL 4 authoritative printers */
  printerIds?: string[];
  /** Optional filter — omit to include ALL official nozzles per printer */
  nozzlesMm?: number[];
  /** Defaults to ['PLA', 'PETG'] */
  materials?: Array<'PLA' | 'PETG'>;
  candidateBudgetPerContext?: number;
  concurrency?: number;
  /** Optional OrcaSlicer --threads per job override (AUTO Performance Tuning) */
  threadsPerJob?: number;
  maxMemoryMb?: number;
  retentionPolicy?: ArtifactRetentionPolicy;
  defaultPurpose?: PrintPurpose;
  datasetSplitPolicy?: Partial<DatasetSplitPolicy>;
  continueOnModelFailure?: boolean;
  /** When true, runs only 1 immutable OEM baseline candidate per context cell */
  baselineOnly?: boolean;
  /** Phase 11.2 Final Gate Section 5: Operational guardrails for multi-context & mass batches */
  massBatchGuardrails?: MassBatchGuardrails;
  searchStrategy?: {
    enableAdvisorCandidates?: boolean;
    enableCommunityHypothesisCandidates?: boolean;
    enableAdaptiveParetoMutation?: boolean;
    enableLocalFineZCandidates?: boolean;
    maxCommunityHypothesesPerModel?: number;
    maxRoundsPerModel?: number;
    randomSeed?: number;
  };
}

export interface MatrixEligibleCell {
  cellId: string;
  modelId: string;
  filename: string;
  relativePath: string;
  stlSha256: string;
  geometryFamilyId: string;
  datasetSplit: ExperimentDatasetSplit;
  contextId: string;
  printerId: string;
  exactModel: string;
  nozzleDiameterMm: number;
  materialFamily: 'PLA' | 'PETG';
  candidateBudget: number;
  plannedStrategyOrder: string[];
  paDefaultEnabled: boolean;
  paNominalK: number | null;
  expectedEffectiveRetractionMm: number | null;
  maxVolumetricMm3S: number | null;
}

export interface MatrixExcludedCell {
  cellId: string;
  modelId: string | null;
  filename: string | null;
  contextId: string;
  printerId: string;
  nozzleDiameterMm: number;
  materialFamily: 'PLA' | 'PETG';
  reasonCodes: string[];
  reasons: string[];
}

export interface MultiContextExperimentMatrix {
  schemaVersion: '1.0.0';
  generatedAt: string;
  registryDigest: string;
  modelsDirectory: string;
  defaultPurpose: PrintPurpose;
  totals: {
    modelsDiscoveredValid: number;
    registryContextsConsidered: number;
    registryContextsEligible: number;
    registryContextsBlocked: number;
    eligibleCells: number;
    excludedCells: number;
    plannedMaxSlices: number;
  };
  crossContextSplitIntegrity: {
    seed: number;
    countsBySplitUniqueModels: Record<ExperimentDatasetSplit, number>;
    familyLeakageCheckPassed: boolean;
    crossContextSplitConsistencyPassed: boolean;
    violations: string[];
  };
  byPrinterSummary: Record<
    string,
    {
      exactModel: string;
      sourceTier: string;
      pinnedCommitOrVersion: string | null;
      eligibleContexts: number;
      blockedContexts: number;
      eligibleCells: number;
      excludedCells: number;
      nozzlesEligibleMm: number[];
    }
  >;
  blockedRegistryContexts: Array<{
    contextId: string;
    printerId: string;
    nozzleDiameterMm: number;
    materialFamily: 'PLA' | 'PETG';
    blockReasons: string[];
  }>;
  eligibleCells: MatrixEligibleCell[];
  excludedCells: MatrixExcludedCell[];
  catalogSummary: ModelCatalogSummary;
}

export interface MatrixRunResult {
  matrix: MultiContextExperimentMatrix;
  workspaceDir: string;
  matrixJsonPath: string;
  catalogSummaryPath: string;
  contextsExecuted: number;
  contextsSucceeded: number;
  contextsFailed: number;
  totalExperimentsCommitted: number;
  totalEffectiveExperiments: number;
  globalAttemptsExecuted?: number;
  globalMaxSlicingAttempts?: number | null;
  stoppedByGlobalAttemptBudget?: boolean;
  stoppedByDiskQuota?: boolean;
  tempCleanupReclaimedBytes?: number;
  contextSummaries: Array<{
    contextId: string;
    safeDirName: string;
    modelsCompleted: number;
    experimentsCommitted: number;
    effectiveCount: number;
    resumedFromCheckpoint?: boolean;
    error: string | null;
    durationMs: number;
  }>;
}

function measureDirBytesSafe(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return total;
}

export function sanitizeContextDirName(contextId: string): string {
  return contextId.replace(/[^a-zA-Z0-9._-]/g, '_');
}

@Injectable()
export class MultiContextMatrixService {
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly discovery: ModelDiscoveryService;

  constructor(registry?: AuthoritativeProfileRegistryService, discovery?: ModelDiscoveryService) {
    this.registry = registry ?? new AuthoritativeProfileRegistryService();
    this.discovery = discovery ?? new ModelDiscoveryService(new GeometryAnalysisService());
  }

  /**
   * Dry-run Matrix Discovery & Planning (ZERO slicing!).
   * Discovers unclassified STLs, locks grouped `datasetSplit` by `geometryFamilyId`,
   * and crosses them against all verified Authoritative Printer Profile Registry contexts.
   */
  buildMatrix(
    config: MultiContextMatrixConfig,
    opts?: { workspaceDir?: string },
  ): {
    matrix: MultiContextExperimentMatrix;
    models: DiscoveredModelRecord[];
    matrixJsonPath: string | null;
    catalogSummaryPath: string | null;
  } {
    const defaultPurpose: PrintPurpose = config.defaultPurpose ?? 'unknown';
    const materials: Array<'PLA' | 'PETG'> =
      config.materials && config.materials.length > 0 ? config.materials : ['PLA', 'PETG'];
    const splitPolicy: DatasetSplitPolicy = {
      ...DEFAULT_DATASET_SPLIT_POLICY,
      ...(config.datasetSplitPolicy ?? {}),
    };
    const budget = config.baselineOnly ? 1 : Math.max(1, config.candidateBudgetPerContext ?? 6);

    const consideredContexts = this.registry.listContexts({
      printerIds: config.printerIds,
      nozzlesMm: config.nozzlesMm,
      materials,
    });
    const eligibleRegistryContexts = consideredContexts.filter(
      (c) => c.status === 'eligible_virtual_slicing',
    );
    const blockedRegistryContexts = consideredContexts.filter((c) => c.status !== 'eligible_virtual_slicing');

    // Use max build volume across eligible printers for initial discovery scan; per-printer exact
    // build-volume checks run cell-by-cell below so 258mm parts fit Kobra X (260mm) and fail 256mm printers!
    const maxBuild = eligibleRegistryContexts.reduce(
      (acc, c) => ({
        x: Math.max(acc.x, c.buildVolumeMm.x),
        y: Math.max(acc.y, c.buildVolumeMm.y),
        z: Math.max(acc.z, c.buildVolumeMm.z),
      }),
      { x: 256, y: 256, z: 256 },
    );

    const disc = this.discovery.discoverDirectory({
      modelsDirectory: config.modelsDirectory,
      hardwareSpecs: {
        ...resolvePrinterHardwareSpecs('anycubic', 'kobra-x'),
        buildVolumeMm: maxBuild,
      },
      nozzleDiameterMm: 0.4,
      defaultPurpose,
      splitPolicy,
      continueOnModelFailure: config.continueOnModelFailure !== false,
    });

    // Phase 11.2 Final Gate Section 4: Apply pinned GlobalSplitManifest across offline machines if provided!
    let pinnedManifest: GlobalSplitManifest | null = null;
    if (config.globalSplitManifestPath && fs.existsSync(config.globalSplitManifestPath)) {
      pinnedManifest = JSON.parse(
        fs.readFileSync(config.globalSplitManifestPath, 'utf8'),
      ) as GlobalSplitManifest;
      for (const m of disc.models) {
        const bySha = pinnedManifest.entriesBySha256?.[m.stlSha256];
        if (bySha) {
          m.geometryFamilyId = bySha.modelFamilyId;
          m.datasetSplit = bySha.datasetSplit;
        } else if (pinnedManifest.splitByFamilyId?.[m.geometryFamilyId]) {
          m.datasetSplit = pinnedManifest.splitByFamilyId[m.geometryFamilyId];
        }
      }
    }

    const eligibleCells: MatrixEligibleCell[] = [];
    const excludedCells: MatrixExcludedCell[] = [];
    const familySplitTracker = new Map<string, Set<ExperimentDatasetSplit>>();

    const byPrinterSummary: MultiContextExperimentMatrix['byPrinterSummary'] = {};
    for (const ctx of consideredContexts) {
      if (!byPrinterSummary[ctx.printerId]) {
        byPrinterSummary[ctx.printerId] = {
          exactModel: ctx.exactModel,
          sourceTier: ctx.sourceProvenance.sourceTier,
          pinnedCommitOrVersion: ctx.sourceProvenance.pinnedCommitOrVersion,
          eligibleContexts: 0,
          blockedContexts: 0,
          eligibleCells: 0,
          excludedCells: 0,
          nozzlesEligibleMm: [],
        };
      }
      if (ctx.status === 'eligible_virtual_slicing') {
        byPrinterSummary[ctx.printerId].eligibleContexts++;
        if (!byPrinterSummary[ctx.printerId].nozzlesEligibleMm.includes(ctx.nozzleDiameterMm)) {
          byPrinterSummary[ctx.printerId].nozzlesEligibleMm.push(ctx.nozzleDiameterMm);
        }
      } else {
        byPrinterSummary[ctx.printerId].blockedContexts++;
      }
    }

    // Record blocked registry contexts explicitly (zero silent fallback!)
    for (const blocked of blockedRegistryContexts) {
      if (disc.models.length === 0) {
        excludedCells.push({
          cellId: `none::${blocked.contextId}`,
          modelId: null,
          filename: null,
          contextId: blocked.contextId,
          printerId: blocked.printerId,
          nozzleDiameterMm: blocked.nozzleDiameterMm,
          materialFamily: blocked.materialFamily,
          reasonCodes: ['CONTEXT_BLOCKED'],
          reasons: blocked.blockReasons,
        });
        byPrinterSummary[blocked.printerId].excludedCells++;
      } else {
        for (const m of disc.models) {
          excludedCells.push({
            cellId: `${m.modelId}::${blocked.contextId}`,
            modelId: m.modelId,
            filename: m.filename,
            contextId: blocked.contextId,
            printerId: blocked.printerId,
            nozzleDiameterMm: blocked.nozzleDiameterMm,
            materialFamily: blocked.materialFamily,
            reasonCodes: ['CONTEXT_BLOCKED'],
            reasons: blocked.blockReasons,
          });
          byPrinterSummary[blocked.printerId].excludedCells++;
        }
      }
    }

    // Cross valid unique models × eligible verified contexts
    for (const m of disc.models) {
      const bb = m.geometry.fundamentals.boundingBoxMm;
      for (const ctx of eligibleRegistryContexts) {
        const cellId = `${m.modelId}::${ctx.contextId}`;
        const cellErrors: Array<{ code: string; msg: string }> = [];

        if (bb.x > ctx.buildVolumeMm.x || bb.y > ctx.buildVolumeMm.y || bb.z > ctx.buildVolumeMm.z) {
          cellErrors.push({
            code: 'MODEL_EXCEEDS_PRINTER_BUILD_VOLUME',
            msg: `Model (${bb.x.toFixed(1)}×${bb.y.toFixed(1)}×${bb.z.toFixed(1)}mm) exceeds ${ctx.exactModel} build volume (${ctx.buildVolumeMm.x}×${ctx.buildVolumeMm.y}×${ctx.buildVolumeMm.z}mm).`,
          });
        }

        if (bb.z < Math.max(0.2, ctx.nozzleDiameterMm * 0.5)) {
          cellErrors.push({
            code: 'MODEL_BELOW_NOZZLE_MIN_HEIGHT',
            msg: `Model height (${bb.z.toFixed(2)}mm) is thinner than printable minimum for ${ctx.nozzleDiameterMm}mm nozzle.`,
          });
        }

        if (cellErrors.length > 0) {
          excludedCells.push({
            cellId,
            modelId: m.modelId,
            filename: m.filename,
            contextId: ctx.contextId,
            printerId: ctx.printerId,
            nozzleDiameterMm: ctx.nozzleDiameterMm,
            materialFamily: ctx.materialFamily,
            reasonCodes: cellErrors.map((e) => e.code),
            reasons: cellErrors.map((e) => e.msg),
          });
          byPrinterSummary[ctx.printerId].excludedCells++;
          continue;
        }

        // Track family -> split consistency across every context!
        const splitSet = familySplitTracker.get(m.geometryFamilyId) ?? new Set();
        splitSet.add(m.datasetSplit);
        familySplitTracker.set(m.geometryFamilyId, splitSet);

        const pCtx = buildPrintContext({
          printerBrand: ctx.brand,
          printerModel: ctx.modelSlug,
          materialCode: ctx.materialFamily,
          nozzleDiameterMm: ctx.nozzleDiameterMm,
          purpose: defaultPurpose,
          geometry: m.geometry,
        });
        const plan = buildContextAwareSearchPlan(pCtx, m.stlSha256);

        eligibleCells.push({
          cellId,
          modelId: m.modelId,
          filename: m.filename,
          relativePath: m.relativePath,
          stlSha256: m.stlSha256,
          geometryFamilyId: m.geometryFamilyId,
          datasetSplit: m.datasetSplit,
          contextId: ctx.contextId,
          printerId: ctx.printerId,
          exactModel: ctx.exactModel,
          nozzleDiameterMm: ctx.nozzleDiameterMm,
          materialFamily: ctx.materialFamily,
          candidateBudget: budget,
          plannedStrategyOrder: config.baselineOnly
            ? ['immutable_baseline']
            : plan.plannedStrategyOrder.slice(0, budget),
          paDefaultEnabled: ctx.pressureAdvancePolicy.effectiveDefaultEnabled,
          paNominalK: ctx.pressureAdvancePolicy.oemPressureAdvanceK,
          expectedEffectiveRetractionMm: ctx.effectiveRetractionPolicy.expectedEffectiveRetractionMm,
          maxVolumetricMm3S: ctx.limitsSeparation.oemPresetMaxVolumetricMm3S,
        });
        byPrinterSummary[ctx.printerId].eligibleCells++;
      }
    }

    const crossViolations: string[] = [...disc.catalogSummary.splitManifest.leakageViolations];
    for (const [fam, splits] of familySplitTracker.entries()) {
      if (splits.size > 1) {
        crossViolations.push(`Cross-context split violation for family ${fam}: ${[...splits].join(', ')}`);
      }
    }

    const matrix: MultiContextExperimentMatrix = {
      schemaVersion: '1.0.0',
      generatedAt: new Date().toISOString(),
      registryDigest: this.registry.getRegistryDigest(),
      modelsDirectory: path.resolve(config.modelsDirectory),
      defaultPurpose,
      totals: {
        modelsDiscoveredValid: disc.models.length,
        registryContextsConsidered: consideredContexts.length,
        registryContextsEligible: eligibleRegistryContexts.length,
        registryContextsBlocked: blockedRegistryContexts.length,
        eligibleCells: eligibleCells.length,
        excludedCells: excludedCells.length,
        plannedMaxSlices: eligibleCells.reduce((acc, c) => acc + c.candidateBudget, 0),
      },
      crossContextSplitIntegrity: {
        seed: splitPolicy.seed,
        countsBySplitUniqueModels: disc.catalogSummary.splitManifest.countsBySplit,
        familyLeakageCheckPassed: disc.catalogSummary.splitManifest.leakageCheckPassed,
        crossContextSplitConsistencyPassed: crossViolations.length === 0,
        violations: crossViolations,
      },
      byPrinterSummary,
      blockedRegistryContexts: blockedRegistryContexts.map((c) => ({
        contextId: c.contextId,
        printerId: c.printerId,
        nozzleDiameterMm: c.nozzleDiameterMm,
        materialFamily: c.materialFamily,
        blockReasons: c.blockReasons,
      })),
      eligibleCells,
      excludedCells,
      catalogSummary: disc.catalogSummary,
    };

    let matrixJsonPath: string | null = null;
    let catalogSummaryPath: string | null = null;
    if (opts?.workspaceDir) {
      fs.mkdirSync(opts.workspaceDir, { recursive: true });
      catalogSummaryPath = path.join(opts.workspaceDir, 'model-catalog-summary.json');
      matrixJsonPath = path.join(opts.workspaceDir, 'multi-context-matrix.json');
      fs.writeFileSync(catalogSummaryPath, JSON.stringify(disc.catalogSummary, null, 2), 'utf8');
      fs.writeFileSync(matrixJsonPath, JSON.stringify(matrix, null, 2), 'utf8');

      // Persist reproducible `global-split-manifest.json` so operators can pin splits across multiple offline runners!
      const globalSplitManifest: GlobalSplitManifest = {
        schemaVersion: '1.0.0',
        manifestId: pinnedManifest?.manifestId ?? `gsm_${Date.now()}_${randomBytes(3).toString('hex')}`,
        createdAt: new Date().toISOString(),
        seed: splitPolicy.seed,
        splitPolicy: {
          developmentRatio: splitPolicy.developmentRatio,
          validationRatio: splitPolicy.validationRatio,
          heldOutRatio: splitPolicy.heldOutRatio,
        },
        entriesBySha256: {
          ...(pinnedManifest?.entriesBySha256 ?? {}),
          ...Object.fromEntries(
            disc.models.map((m) => [
              m.stlSha256,
              {
                stlSha256: m.stlSha256,
                modelFamilyId: m.geometryFamilyId,
                datasetSplit: m.datasetSplit,
                canonicalFilename: m.filename,
              },
            ]),
          ),
        },
        splitByFamilyId: {
          ...(pinnedManifest?.splitByFamilyId ?? {}),
          ...Object.fromEntries(disc.models.map((m) => [m.geometryFamilyId, m.datasetSplit])),
        },
      };
      fs.writeFileSync(
        path.join(opts.workspaceDir, 'global-split-manifest.json'),
        JSON.stringify(globalSplitManifest, null, 2),
        'utf8',
      );
    }

    return { matrix, models: disc.models, matrixJsonPath, catalogSummaryPath };
  }

  /**
   * Executes the Multi-Context Experiment Matrix across isolated per-context workspaces
   * (`workspaceDir/contexts/<safeContextId>/`) with optional parallel context concurrency!
   * Guarantees 100% profile isolation across printers/nozzles/materials and consistent
   * model-family dataset splits across every context.
   */
  async runMatrix(
    config: MultiContextMatrixConfig,
    opts: {
      workspaceDir: string;
      slicerAdapterFactory?: () => SlicerExecutionAdapter;
      slicerWorkerUrl?: string;
      preferDirectCli?: boolean;
      onContextProgress?: (msg: string) => void;
      /** Cooperative control checker for live Pause / Cancel from Offline Lab Dashboard */
      controlSignalChecker?: () => 'run' | 'pause' | 'cancel';
      /** Optional hook called whenever a candidate finishes or a context starts/ends */
      onCandidateUpdate?: () => void;
    },
  ): Promise<MatrixRunResult> {
    const prevEnvThreads = process.env.SLICER_THREADS_PER_JOB;
    if (typeof config.threadsPerJob === 'number' && config.threadsPerJob >= 1) {
      process.env.SLICER_THREADS_PER_JOB = String(Math.floor(config.threadsPerJob));
    }
    const built = this.buildMatrix(config, { workspaceDir: opts.workspaceDir });
    const { matrix, models } = built;
    const modelsById = new Map(models.map((m) => [m.modelId, m]));

    // Group eligible cells by contextId
    const cellsByContext = new Map<string, MatrixEligibleCell[]>();
    for (const cell of matrix.eligibleCells) {
      const arr = cellsByContext.get(cell.contextId) ?? [];
      arr.push(cell);
      cellsByContext.set(cell.contextId, arr);
    }

    const contextIds = [...cellsByContext.keys()];
    const maxParallelContexts = Math.max(1, Math.min(config.concurrency ?? 2, contextIds.length || 1));
    const contextsRoot = path.join(opts.workspaceDir, 'contexts');
    fs.mkdirSync(contextsRoot, { recursive: true });
    const activeRunners = new Set<OfflineLabRunner>();
    let signalPollTimer: ReturnType<typeof setInterval> | null = null;
    if (opts.controlSignalChecker) {
      signalPollTimer = setInterval(() => {
        const sig = opts.controlSignalChecker?.() ?? 'run';
        if (sig === 'pause') {
          for (const r of activeRunners) r.requestPause();
        } else if (sig === 'cancel') {
          for (const r of activeRunners) r.requestCancel();
        }
      }, 400);
    }

    const contextSummaries: MatrixRunResult['contextSummaries'] = [];
    const guardrails = config.massBatchGuardrails ?? {};
    const globalMaxAttempts =
      typeof guardrails.globalMaxSlicingAttempts === 'number' && guardrails.globalMaxSlicingAttempts > 0
        ? Math.floor(guardrails.globalMaxSlicingAttempts)
        : null;
    const diskQuotaBytes =
      typeof guardrails.diskQuotaMb === 'number' && guardrails.diskQuotaMb > 0
        ? guardrails.diskQuotaMb * 1024 * 1024
        : null;
    const cleanupTempAfterContext = guardrails.cleanupTempAfterContext !== false;
    let globalAttemptsReserved = 0;
    let globalAttemptsExecuted = 0;
    let stoppedByGlobalAttemptBudget = false;
    let stoppedByDiskQuota = false;
    let tempCleanupReclaimedBytes = 0;
    let nextIdx = 0;

    // Seed cumulative globalAttemptsReserved with already-committed experiments across existing contexts
    // so stop/resume NEVER exceeds `globalMaxSlicingAttempts` across multiple invocations!
    const existingCtxStatus = new Map<
      string,
      { status: string; committed: number; modelsCompleted: number; effectiveCount: number }
    >();
    for (const ctxId of contextIds) {
      const ctxWs = path.join(contextsRoot, sanitizeContextDirName(ctxId));
      const dbFile = path.join(ctxWs, 'lab-state.sqlite');
      if (fs.existsSync(dbFile)) {
        const probe = new SqliteLabStore(dbFile);
        try {
          const active = probe.getActiveBatch();
          const exps = active ? probe.listAllExperiments(active.batchId) : [];
          const modelsState = active ? probe.listModelStates(active.batchId) : [];
          existingCtxStatus.set(ctxId, {
            status: active?.status ?? 'idle',
            committed: exps.length,
            modelsCompleted: modelsState.filter((m) => m.status === 'completed').length,
            effectiveCount: exps.filter(
              (e) => e.lifecycleStatus === 'effective' && e.countsAsUniqueExperiment,
            ).length,
          });
          globalAttemptsReserved += exps.length;
        } finally {
          probe.close();
        }
      }
    }

    const executeOneContext = async (contextId: string): Promise<void> => {
      const t0 = Date.now();
      const safeDir = sanitizeContextDirName(contextId);
      const ctxWs = path.join(contextsRoot, safeDir);
      fs.mkdirSync(ctxWs, { recursive: true });

      const authCtx = this.registry.getByContextId(contextId);
      if (authCtx?.status !== 'eligible_virtual_slicing') {
        contextSummaries.push({
          contextId,
          safeDirName: safeDir,
          modelsCompleted: 0,
          experimentsCommitted: 0,
          effectiveCount: 0,
          error: `Context ${contextId} is blocked or missing in AuthoritativeProfileRegistry`,
          durationMs: Date.now() - t0,
        });
        return;
      }

      // Fast-path resume: already-completed context needs ZERO new slices, ZERO temp files, ZERO budget!
      const prevInfo = existingCtxStatus.get(contextId);
      if (prevInfo && prevInfo.status === 'completed') {
        contextSummaries.push({
          contextId,
          safeDirName: safeDir,
          modelsCompleted: prevInfo.modelsCompleted,
          experimentsCommitted: prevInfo.committed,
          effectiveCount: prevInfo.effectiveCount,
          resumedFromCheckpoint: true,
          error: null,
          durationMs: Date.now() - t0,
        });
        return;
      }

      if (diskQuotaBytes !== null) {
        const usedBytes = measureDirBytesSafe(opts.workspaceDir);
        if (usedBytes >= diskQuotaBytes) {
          stoppedByDiskQuota = true;
          contextSummaries.push({
            contextId,
            safeDirName: safeDir,
            modelsCompleted: 0,
            experimentsCommitted: 0,
            effectiveCount: 0,
            error: `Skipped: workspace disk usage (${(usedBytes / 1048576).toFixed(1)} MB) reached diskQuotaMb (${guardrails.diskQuotaMb} MB)`,
            durationMs: Date.now() - t0,
          });
          return;
        }
      }

      const cells = cellsByContext.get(contextId) ?? [];
      const perCtxPlanned = cells.reduce((acc, c) => acc + c.candidateBudget, 0);
      const perCtxRemainingPlanned = Math.max(0, perCtxPlanned - (prevInfo?.committed ?? 0));

      let allowedNewForThisCtx: number | undefined;
      if (globalMaxAttempts !== null) {
        const remaining = globalMaxAttempts - globalAttemptsReserved;
        if (remaining <= 0) {
          stoppedByGlobalAttemptBudget = true;
          return;
        }
        allowedNewForThisCtx = Math.min(Math.max(1, perCtxRemainingPlanned), remaining);
        globalAttemptsReserved += allowedNewForThisCtx;
      }
      const ctxModelsDir = path.join(ctxWs, 'linked-models');
      fs.mkdirSync(ctxModelsDir, { recursive: true });

      // Materialize ONLY the compatible models for this context (never modifying raw STLs!)
      for (const cell of cells) {
        const rec = modelsById.get(cell.modelId);
        if (!rec) continue;
        const dst = path.join(ctxModelsDir, `${cell.modelId}__${path.basename(rec.filename)}`);
        if (!fs.existsSync(dst)) {
          fs.copyFileSync(rec.absolutePath, dst);
        }
      }

      const factoryBundle = this.registry.buildFactoryConfigurationBundle(authCtx);
      const retention: ArtifactRetentionPolicy = config.retentionPolicy ?? DEFAULT_RETENTION_POLICY;
      const density =
        Number(factoryBundle.filament.filament_density) || (authCtx.materialFamily === 'PETG' ? 1.25 : 1.24);
      const diameter = Number(factoryBundle.filament.filament_diameter) || 1.75;

      const runner = new OfflineLabRunner({
        workspaceDir: ctxWs,
        slicerAdapter: opts.slicerAdapterFactory ? opts.slicerAdapterFactory() : undefined,
        slicerWorkerUrl: opts.slicerWorkerUrl,
        preferDirectCli: opts.preferDirectCli !== false,
      });
      activeRunners.add(runner);
      // Clear any leftover pause/cancel marker inside context dir when resuming cleanly
      if ((opts.controlSignalChecker?.() ?? 'run') === 'run') {
        runner.clearControlSignals();
      }

      try {
        const splitOverridesBySha = Object.fromEntries(cells.map((c) => [c.stlSha256, c.datasetSplit]));
        const familyOverridesBySha = Object.fromEntries(cells.map((c) => [c.stlSha256, c.geometryFamilyId]));

        const singleCtxCfg = {
          schemaVersion: '1.0.0' as const,
          modelsDirectory: ctxModelsDir,
          hostContextPath: config.hostContextPath ?? undefined,
          printerProfile: {
            brand: authCtx.brand,
            model: authCtx.modelSlug,
            extruderType: 'direct_drive' as const,
            nozzleMaterial: authCtx.nozzleType === 'unknown' ? 'brass' : authCtx.nozzleType,
          },
          filamentProfile: {
            materialCode: authCtx.materialFamily,
            densityGcm3: density,
            diameterMm: diameter,
          },
          nozzleDiameter: authCtx.nozzleDiameterMm,
          candidateBudgetPerModel: config.baselineOnly
            ? 1
            : Math.max(1, config.candidateBudgetPerContext ?? 6),
          concurrency: 1, // Parallelism happens cleanly across isolated contexts!
          maxMemoryMb: config.maxMemoryMb,
          retentionPolicy: retention,
          defaultPurpose: config.defaultPurpose ?? 'unknown',
          datasetSplitPolicy: {
            ...DEFAULT_DATASET_SPLIT_POLICY,
            ...(config.datasetSplitPolicy ?? {}),
          },
          autoGeometryProfiling: true,
          continueOnModelFailure: config.continueOnModelFailure !== false,
          presetOverrides: factoryBundle,
          pinnedSplitsBySha256: splitOverridesBySha,
          pinnedFamiliesBySha256: familyOverridesBySha,
          searchStrategy: {
            enableAdvisorCandidates: config.baselineOnly
              ? false
              : (config.searchStrategy?.enableAdvisorCandidates ?? true),
            enableCommunityHypothesisCandidates: config.baselineOnly
              ? false
              : (config.searchStrategy?.enableCommunityHypothesisCandidates ?? true),
            enableAdaptiveParetoMutation: config.baselineOnly
              ? false
              : (config.searchStrategy?.enableAdaptiveParetoMutation ?? true),
            enableLocalFineZCandidates: config.baselineOnly
              ? false
              : (config.searchStrategy?.enableLocalFineZCandidates ?? true),
            maxCommunityHypothesesPerModel: config.searchStrategy?.maxCommunityHypothesesPerModel ?? 2,
            maxRoundsPerModel: config.baselineOnly ? 1 : (config.searchStrategy?.maxRoundsPerModel ?? 4),
            randomSeed: config.searchStrategy?.randomSeed ?? 20261211,
          },
        };

        const prevCommitted = runner.getStatus().experimentsCommitted;
        const runRes = await runner.runFromDirectoryConfig(singleCtxCfg, {
          maxParallelModels: 1,
          maxMemoryMb: config.maxMemoryMb,
          stopAfterNewCandidates: allowedNewForThisCtx,
          onProgress: (evt) => {
            opts.onContextProgress?.(
              `[${contextId}] ${evt.filename} r${evt.roundIndex} ${evt.strategy} -> ${evt.lifecycleStatus} (${evt.orcaEstimatedSec ?? '-'}s, ${evt.totalMaterialGrams ?? '-'}g)`,
            );
            opts.onCandidateUpdate?.();
          },
        });

        const st = runRes.status;
        const newlyExecuted = Math.max(0, st.experimentsCommitted - prevCommitted);
        globalAttemptsExecuted += newlyExecuted;
        if (allowedNewForThisCtx !== undefined && newlyExecuted < allowedNewForThisCtx) {
          globalAttemptsReserved = Math.max(
            0,
            globalAttemptsReserved - (allowedNewForThisCtx - newlyExecuted),
          );
        }

        contextSummaries.push({
          contextId,
          safeDirName: safeDir,
          modelsCompleted: st.modelsCompleted,
          experimentsCommitted: st.experimentsCommitted,
          effectiveCount: st.uniqueEffectiveExperiments,
          resumedFromCheckpoint: runRes.resumedExistingBatch,
          error: null,
          durationMs: Date.now() - t0,
        });
      } catch (err) {
        contextSummaries.push({
          contextId,
          safeDirName: safeDir,
          modelsCompleted: 0,
          experimentsCommitted: 0,
          effectiveCount: 0,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - t0,
        });
      } finally {
        activeRunners.delete(runner);
        runner.close();
        if (cleanupTempAfterContext) {
          for (const tempTarget of [ctxModelsDir, path.join(ctxWs, 'generated-experiment-package.zip')]) {
            if (fs.existsSync(tempTarget)) {
              const before = fs.statSync(tempTarget).isDirectory()
                ? measureDirBytesSafe(tempTarget)
                : fs.statSync(tempTarget).size;
              try {
                fs.rmSync(tempTarget, { recursive: true, force: true });
                tempCleanupReclaimedBytes += before;
              } catch {
                /* ignore */
              }
            }
          }
        }
        opts.onCandidateUpdate?.();
      }
    };

    try {
      const workers = Array.from({ length: maxParallelContexts }, async () => {
        while (nextIdx < contextIds.length) {
          if ((opts.controlSignalChecker?.() ?? 'run') !== 'run') return;
          const myIdx = nextIdx++;
          await executeOneContext(contextIds[myIdx]);
        }
      });
      await Promise.all(workers);
    } finally {
      if (signalPollTimer) clearInterval(signalPollTimer);
      if (prevEnvThreads === undefined) delete process.env.SLICER_THREADS_PER_JOB;
      else process.env.SLICER_THREADS_PER_JOB = prevEnvThreads;
    }

    const lifecycleMetrics = aggregateWorkspaceLifecycleMetrics(opts.workspaceDir);
    const summary: MatrixRunResult = {
      matrix,
      workspaceDir: opts.workspaceDir,
      matrixJsonPath: built.matrixJsonPath!,
      catalogSummaryPath: built.catalogSummaryPath!,
      contextsExecuted: contextSummaries.length,
      contextsSucceeded: contextSummaries.filter((c) => c.error === null).length,
      contextsFailed: contextSummaries.filter((c) => c.error !== null).length,
      totalExperimentsCommitted: contextSummaries.reduce((a, b) => a + b.experimentsCommitted, 0),
      totalEffectiveExperiments: contextSummaries.reduce((a, b) => a + b.effectiveCount, 0),
      globalAttemptsExecuted,
      globalMaxSlicingAttempts: globalMaxAttempts,
      stoppedByGlobalAttemptBudget,
      stoppedByDiskQuota,
      tempCleanupReclaimedBytes,
      contextSummaries,
    };

    fs.writeFileSync(
      path.join(opts.workspaceDir, 'multi-context-run-summary.json'),
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          registryDigest: matrix.registryDigest,
          contextsExecuted: summary.contextsExecuted,
          contextsSucceeded: summary.contextsSucceeded,
          contextsFailed: summary.contextsFailed,
          totalExperimentsCommitted: summary.totalExperimentsCommitted,
          totalEffectiveExperiments: summary.totalEffectiveExperiments,
          lifecycleMetrics: lifecycleMetrics.totals,
          contextSummaries,
        },
        null,
        2,
      ),
      'utf8',
    );

    return summary;
  }

  /**
   * Exports ONE unified compact `experiment-results.zip` merging all isolated context workspaces
   * inside `workspaceDir/contexts/*`, deduplicating `config-snapshots/`, `models.json`, and
   * `knowledge-references.json` cleanly while preserving 100% compatibility with Host Importer!
   */
  exportUnifiedResults(
    workspaceDir: string,
    outputZipPath: string,
    opts?: {
      allowPartial?: boolean;
      retentionModeOverride?: 'MINIMAL' | 'SELECTIVE' | 'FULL';
      onStage?: (
        stage: 'preparing' | 'collecting' | 'validating' | 'compressing' | 'verifying' | 'ready',
        detail: string,
      ) => void;
    },
  ): {
    outputZipPath: string;
    bytesWritten: number;
    sha256: string;
    contextsMerged: number;
    manifest: CompactResultManifest;
  } {
    opts?.onStage?.('preparing', 'Inspecting committed SQLite context stores...');
    const contextsRoot = path.join(workspaceDir, 'contexts');
    if (!fs.existsSync(contextsRoot)) {
      throw new Error(`No multi-context workspaces found at ${contextsRoot}`);
    }
    const ctxDirs = fs
      .readdirSync(contextsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(contextsRoot, d.name))
      .filter((d) => fs.existsSync(path.join(d, 'lab-state.sqlite')))
      .sort();

    if (ctxDirs.length === 0) {
      throw new Error(`No completed SQLite context workspaces found in ${contextsRoot}`);
    }

    opts?.onStage?.(
      'collecting',
      `Collecting committed records from ${ctxDirs.length} context database(s)...`,
    );
    const allExperiments: CompactExperimentRow[] = [];
    const modelsBySha = new Map<string, CompactModelResultSummary>();
    const modelCtxStatuses = new Map<string, Set<string>>();
    const completedModelContexts = new Map<string, Set<string>>();
    const contextBatchStatuses: string[] = [];
    const configSnapshots = new Map<string, Buffer>();
    const knowAgg = new Map<
      string,
      CompactKnowledgeReferenceSummary['referencedEntries'][number] & {
        evSet: Set<string>;
        srcSet: Set<string>;
        expSet: Set<string>;
      }
    >();
    const allPareto: CompactParetoFrontierEntry[] = [];
    const allFailures: CompactFailureRow[] = [];
    const artifactManifestByHash = new Map<string, CompactArtifactManifestEntry>();
    const selectedGcodes = new Map<string, Buffer>();

    let firstManifest: CompactResultManifest | null = null;
    let totalInputPkgBytes = 0;
    let totalTempBytes = 0;
    let totalLocalArtBytes = 0;
    let totalRetainedGcodeBytes = 0;
    let totalPrunedGcodeCount = 0;

    const tmpStage = path.join(workspaceDir, `.merge-stage-${randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmpStage, { recursive: true });

    try {
      for (const ctxDir of ctxDirs) {
        const runner = new OfflineLabRunner({ workspaceDir: ctxDir });
        try {
          if (opts?.retentionModeOverride) {
            runner.applyRetentionPolicy(
              opts.retentionModeOverride,
              opts.retentionModeOverride === 'MINIMAL' ? 0 : undefined,
            );
          }
          const tmpZip = path.join(tmpStage, `${path.basename(ctxDir)}.zip`);
          const exp = runner.exportResults(tmpZip, { allowPartial: opts?.allowPartial !== false });
          if (!firstManifest) firstManifest = exp.manifest;
          contextBatchStatuses.push(exp.manifest.batchStatus);
          totalInputPkgBytes += exp.manifest.storageMetrics.inputPackageBytes;
          totalTempBytes += exp.manifest.storageMetrics.tempWorkspaceBytes;
          totalLocalArtBytes += exp.manifest.storageMetrics.localArtifactStoreBytes;
          totalRetainedGcodeBytes += exp.manifest.storageMetrics.retainedGcodeBytes;
          totalPrunedGcodeCount += exp.manifest.totals.prunedGcodeCount;

          const entries = readPortableZipFile(tmpZip);
          const map = new Map(entries.map((e) => [e.name, e.data]));

          const exps = gunzipSync(map.get('experiments.jsonl.gz')!)
            .toString('utf8')
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l) as CompactExperimentRow);
          allExperiments.push(...exps);

          const models = JSON.parse(map.get('models.json')!.toString('utf8')) as CompactModelResultSummary[];
          for (const m of models) {
            // Preserve every nozzle-context GeometryFeatureVector under content-addressed `config-snapshots/`
            // so unified multi-context imports resolve every row's exact nozzle-specific geometrySnapshotHash!
            if (m.geometrySnapshotHash && m.geometryFeatureVector) {
              const geoSnapName = `config-snapshots/${m.geometrySnapshotHash}.json`;
              if (!configSnapshots.has(geoSnapName)) {
                configSnapshots.set(
                  geoSnapName,
                  Buffer.from(JSON.stringify(m.geometryFeatureVector, null, 2), 'utf8'),
                );
              }
            }
            const stSet = modelCtxStatuses.get(m.stlSha256) ?? new Set<string>();
            stSet.add(m.status);
            modelCtxStatuses.set(m.stlSha256, stSet);
            if (m.status === 'completed') {
              const completed = completedModelContexts.get(m.stlSha256) ?? new Set<string>();
              completed.add(path.basename(ctxDir));
              completedModelContexts.set(m.stlSha256, completed);
            }
            const existing = modelsBySha.get(m.stlSha256);
            if (!existing) {
              modelsBySha.set(m.stlSha256, {
                ...m,
                geometrySnapshotHashes: m.geometrySnapshotHash ? [m.geometrySnapshotHash] : [],
              });
            } else {
              existing.totalCandidatesExecuted += m.totalCandidatesExecuted;
              existing.uniqueEffectiveCount += m.uniqueEffectiveCount;
              existing.paretoCandidateIds = [
                ...new Set([...existing.paretoCandidateIds, ...m.paretoCandidateIds]),
              ];
              const geoHashes = new Set([
                ...(existing.geometrySnapshotHashes ?? [existing.geometrySnapshotHash]),
                m.geometrySnapshotHash,
              ]);
              existing.geometrySnapshotHashes = [...geoHashes].filter(Boolean);
            }
          }

          const kRef = JSON.parse(
            map.get('knowledge-references.json')!.toString('utf8'),
          ) as CompactKnowledgeReferenceSummary;
          for (const k of kRef.referencedEntries) {
            let item = knowAgg.get(k.knowledgeId);
            if (!item) {
              item = {
                ...k,
                evSet: new Set(k.evidenceIds),
                srcSet: new Set(k.sourceIds),
                expSet: new Set(k.usedByExperimentIds),
              };
              knowAgg.set(k.knowledgeId, item);
            } else {
              for (const x of k.evidenceIds) item.evSet.add(x);
              for (const x of k.sourceIds) item.srcSet.add(x);
              for (const x of k.usedByExperimentIds) item.expSet.add(x);
            }
          }

          const pf = JSON.parse(
            map.get('pareto-frontiers.json')!.toString('utf8'),
          ) as CompactParetoFrontierEntry[];
          // Phase 11.5 P2: Enforce unambiguous context identity & frontier isolation per (modelHash, authoritativeContextId)
          for (const entry of pf) {
            if (!entry.authoritativeContextId) {
              const ctxFromDir = path.basename(ctxDir).replace(/_/g, ':');
              const parts = ctxFromDir.split(':');
              entry.authoritativeContextId = ctxFromDir;
              if (parts.length >= 4) {
                entry.printerId = `${parts[0]}:${parts[1]}`;
                const noz = Number(parts[2]);
                entry.nozzleDiameterMm = Number.isFinite(noz) ? noz : null;
                entry.materialFamily = parts[3];
              }
            }
            if (!entry.frontierKey) {
              entry.frontierKey = `${entry.modelHash}::${entry.authoritativeContextId}`;
            }
            allPareto.push(entry);
          }

          const failsText = map.get('failures.jsonl')?.toString('utf8').trim() ?? '';
          if (failsText) {
            for (const line of failsText.split(/\r?\n/).filter(Boolean)) {
              allFailures.push(JSON.parse(line) as CompactFailureRow);
            }
          }

          const arts = JSON.parse(
            map.get('artifact-manifest.json')!.toString('utf8'),
          ) as CompactArtifactManifestEntry[];
          for (const a of arts) {
            const existing = artifactManifestByHash.get(a.artifactHash);
            if (!existing) {
              artifactManifestByHash.set(a.artifactHash, { ...a });
            } else {
              existing.referencedByExperimentIds = [
                ...new Set([...existing.referencedByExperimentIds, ...a.referencedByExperimentIds]),
              ];
              if (a.retainedInPackage) {
                existing.retainedInPackage = true;
                existing.packagePath = a.packagePath;
              }
            }
          }

          for (const e of entries) {
            if (e.name.startsWith('config-snapshots/') && !configSnapshots.has(e.name)) {
              configSnapshots.set(e.name, e.data);
            } else if (e.name.startsWith('selected-gcodes/') && !selectedGcodes.has(e.name)) {
              selectedGcodes.set(e.name, e.data);
            }
          }
        } finally {
          runner.close();
        }
      }
    } finally {
      try {
        fs.rmSync(tmpStage, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }

    if (!firstManifest) throw new Error('No manifest produced while merging context exports');

    // Deduplicate experiments by reproducibilityKey if any overlap
    const dedupExps = new Map<string, CompactExperimentRow>();
    for (const e of allExperiments) {
      if (!dedupExps.has(e.reproducibilityKey)) dedupExps.set(e.reproducibilityKey, e);
    }
    const finalExps = [...dedupExps.values()];

    // Compute accurate per-model completion across all merged contexts (NEVER claim completed unless ALL contexts are completed!)
    let plannedContextCount = ctxDirs.length;
    const plannedCellsByModel = new Map<string, Set<string>>();
    try {
      const planSnapPath = path.join(workspaceDir, 'active-plan-snapshot.json');
      if (fs.existsSync(planSnapPath)) {
        const snap = JSON.parse(fs.readFileSync(planSnapPath, 'utf8')) as {
          selectedContextIds?: string[];
          plannedCells?: Array<{ modelHash: string; contextId: string }>;
        };
        for (const cell of snap.plannedCells ?? []) {
          const expected = plannedCellsByModel.get(cell.modelHash) ?? new Set<string>();
          expected.add(cell.contextId.replace(/[^a-zA-Z0-9._-]/g, '_'));
          plannedCellsByModel.set(cell.modelHash, expected);
        }
        if (Array.isArray(snap.selectedContextIds) && snap.selectedContextIds.length > 0) {
          plannedContextCount = Math.max(plannedContextCount, snap.selectedContextIds.length);
        }
      }
    } catch {
      /* ignore */
    }

    const finalModels = [...modelsBySha.values()].map((m) => {
      const stSet = modelCtxStatuses.get(m.stlSha256) ?? new Set<string>([m.status]);
      const expected = plannedCellsByModel.get(m.stlSha256);
      const completed = completedModelContexts.get(m.stlSha256) ?? new Set<string>();
      const allDone = Boolean(expected?.size && [...expected].every(ctx => completed.has(ctx)));
      const anyProgress =
        m.totalCandidatesExecuted > 0 ||
        stSet.has('completed') ||
        stSet.has('paused') ||
        stSet.has('running');
      return {
        ...m,
        status: allDone ? 'completed' : anyProgress ? 'paused' : 'pending',
        completionVerified: Boolean(expected?.size),
        expectedContextCount: expected?.size ?? null,
        terminalContextCount: completed.size,
      };
    });

    const modelsCompletedCount = finalModels.filter((m) => m.status === 'completed').length;
    const modelsPartialCount = finalModels.filter(
      (m) => m.status === 'paused' || m.status === 'running',
    ).length;
    const modelsPendingCount = finalModels.filter((m) => m.status === 'pending').length;

    // HARD Referential Integrity Gate across the merged unified archive (Part E Section 11!)
    opts?.onStage?.('validating', 'Validating 100% snapshot referential integrity across merged records...');
    const presentSnapHashes = new Set(
      [...configSnapshots.keys()]
        .filter((k) => k.startsWith('config-snapshots/') && k.endsWith('.json'))
        .map((k) => path.basename(k, '.json')),
    );
    const modelGeoHashes = new Set(
      finalModels
        .filter((m) => m.geometryFeatureVector && m.geometrySnapshotHash !== 'pending')
        .map((m) => m.geometrySnapshotHash),
    );
    const missingRefs = new Set<string>();
    let checkedRefs = 0;
    for (const e of finalExps) {
      for (const h of [
        e.baselineConfigHash,
        e.requestedConfigHash,
        e.resolvedConfigHash,
        e.printContextHash,
        e.effectiveConfigHash,
        e.sceneSnapshotHash,
      ]) {
        if (!h) continue;
        checkedRefs++;
        if (!presentSnapHashes.has(h)) missingRefs.add(`config-snapshots/${h}.json`);
      }
      if (e.geometrySnapshotHash) {
        checkedRefs++;
        if (!modelGeoHashes.has(e.geometrySnapshotHash) && !presentSnapHashes.has(e.geometrySnapshotHash)) {
          missingRefs.add(`geometry:${e.geometrySnapshotHash}`);
        }
      }
    }
    if (missingRefs.size > 0) {
      throw new Error(
        `UNIFIED EXPORT REFERENTIAL INTEGRITY GATE FAILED: ${missingRefs.size} dangling snapshot reference(s) detected (${[...missingRefs].slice(0, 8).join(', ')}).`,
      );
    }

    const finalKnow: CompactKnowledgeReferenceSummary = {
      knowledgeSnapshotVersion: firstManifest.pinnedVersions.knowledgeSnapshotVersion,
      referencedEntries: [...knowAgg.values()].map((k) => ({
        knowledgeId: k.knowledgeId,
        title: k.title,
        type: k.type,
        verificationStatus: k.verificationStatus,
        evidenceIds: [...k.evSet],
        sourceIds: [...k.srcSet],
        usedByExperimentIds: [...k.expSet],
      })),
    };
    const finalArtManifest = [...artifactManifestByHash.values()];

    const batchId = `matrix_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const exportId = `mexp_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const retentionMode = opts?.retentionModeOverride ?? firstManifest.retentionPolicy.mode;

    const effectiveFinalExps = finalExps.filter((e) => e.lifecycleStatus === 'effective');
    let effectiveCompleteCount = 0;
    let ragEligibleCount = 0;
    for (const row of effectiveFinalExps) {
      const comp = validateMeasurementCompleteness({
        lifecycleStatus: row.lifecycleStatus,
        sliceFailureReason: row.sliceFailureReason,
        datasetSplit: row.datasetSplit,
        physicalQcStatus: row.physicalQcStatus,
        safetyPassed:
          row.validationResult?.tier12Passed !== false && row.validationResult?.tier3Passed !== false,
        measurementReport: row.measurementReport,
        timeAttribution: row.timeAttribution ?? null,
        evaluationReport: row.evaluationReport,
      });
      if (comp.complete) effectiveCompleteCount++;
      if (row.ragEligible === true) ragEligibleCount++;
    }

    const allContextsCompleted =
      contextBatchStatuses.length >= plannedContextCount &&
      contextBatchStatuses.every((s) => s === 'completed') &&
      modelsCompletedCount === finalModels.length &&
      finalModels.length > 0;
    const derivedBatchStatus = allContextsCompleted
      ? 'completed'
      : contextBatchStatuses.includes('cancelled')
        ? 'cancelled'
        : contextBatchStatuses.includes('running')
          ? 'running'
          : 'paused';
    const isActuallyPartial = !allContextsCompleted;

    let sessionSummary: Record<string, unknown> | undefined;
    try {
      const sessions = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'sessions.json'), 'utf8'));
      const current = sessions.sessions?.find((s: { sessionId: string }) => s.sessionId === sessions.activeSessionId);
      if (current) sessionSummary = { sessionId: current.sessionId, status: current.status, progress: current.progress, runtimeSettings: current.runtimeSettings ?? null };
    } catch { /* Older workspaces may not have session provenance. */ }
    const mergedManifest: CompactResultManifest = {
      sessionSummary,
      schemaVersion: RESULT_PACKAGE_SCHEMA_VERSION,
      exportId,
      packageId: `multi_ctx_${firstManifest.packageId}`,
      batchId,
      runnerMachineId: firstManifest.runnerMachineId,
      runnerVersion: OFFLINE_LAB_RUNNER_VERSION,
      exportedAt: new Date().toISOString(),
      isPartialExport: isActuallyPartial,
      batchStatus: derivedBatchStatus,
      registryDigest: this.registry.getRegistryDigest(),
      benchmarkMode: 'OEM_NATIVE_BENCHMARK',
      completenessSummary: {
        effectiveTotal: effectiveFinalExps.length,
        effectiveCompleteCount,
        effectiveIncompleteCount: effectiveFinalExps.length - effectiveCompleteCount,
        ragEligibleCount,
      },
      referentialIntegrity: {
        verified: true,
        checkedReferences: checkedRefs,
        missingReferences: [],
      },
      retentionPolicy: {
        ...firstManifest.retentionPolicy,
        mode: retentionMode,
        maxRetainedGcodesPerModel:
          retentionMode === 'MINIMAL' ? 0 : firstManifest.retentionPolicy.maxRetainedGcodesPerModel,
      },
      ...summarizeEvidenceIdentity(finalExps, firstManifest.pinnedVersions),
      completionSemantics: 'completed means terminal cells (budget/convergence/failure), not planned attempts equal distinct records; dedup preserves evidence',
      totals: {
        modelsTotal: finalModels.length,
        modelsCompleted: modelsCompletedCount,
        modelsPartial: modelsPartialCount,
        modelsPending: modelsPendingCount,
        experimentsTotal: finalExps.length,
        effectiveUniqueCount: finalExps.filter((e) => e.countsAsUniqueExperiment).length,
        failuresAndExcludedCount: finalExps.filter((e) => !e.countsAsUniqueExperiment).length,
        retainedGcodeCount: selectedGcodes.size,
        prunedGcodeCount: totalPrunedGcodeCount,
        deduplicatedConfigSnapshots: configSnapshots.size,
      },
      storageMetrics: {
        inputPackageBytes: totalInputPkgBytes,
        tempWorkspaceBytes: totalTempBytes,
        localArtifactStoreBytes: totalLocalArtBytes,
        retainedGcodeBytes: totalRetainedGcodeBytes,
      },
      files: {
        experiments: 'experiments.jsonl.gz',
        models: 'models.json',
        knowledgeReferences: 'knowledge-references.json',
        paretoFrontiers: 'pareto-frontiers.json',
        failures: 'failures.jsonl',
        artifactManifest: 'artifact-manifest.json',
        checksums: 'checksums.sha256',
      },
    };

    opts?.onStage?.(
      'compressing',
      `Compressing ${finalExps.length} experiments and ${configSnapshots.size} snapshots...`,
    );
    const expJsonl = finalExps.map((e) => JSON.stringify(e)).join('\n');
    const failuresJsonl = allFailures.map((f) => JSON.stringify(f)).join('\n');

    const entries: PortableZipEntry[] = [
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(mergedManifest, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'experiments.jsonl.gz',
        data: gzipSync(Buffer.from(expJsonl ? `${expJsonl}\n` : '', 'utf8')),
        compress: false,
      },
      {
        name: 'models.json',
        data: Buffer.from(JSON.stringify(finalModels, null, 2), 'utf8'),
        compress: true,
      },
      ...[...configSnapshots.entries()].map(([name, data]) => ({
        name,
        data,
        compress: true,
      })),
      {
        name: 'knowledge-references.json',
        data: Buffer.from(JSON.stringify(finalKnow, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'pareto-frontiers.json',
        data: Buffer.from(JSON.stringify(allPareto, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'failures.jsonl',
        data: Buffer.from(failuresJsonl ? `${failuresJsonl}\n` : '', 'utf8'),
        compress: true,
      },
      {
        name: 'artifact-manifest.json',
        data: Buffer.from(JSON.stringify(finalArtManifest, null, 2), 'utf8'),
        compress: true,
      },
      ...[...selectedGcodes.entries()].map(([name, data]) => ({
        name,
        data,
        compress: false,
      })),
    ];

    opts?.onStage?.('verifying', 'Computing SHA-256 checksums for every file in ZIP...');
    const checksumsText = buildChecksumsManifest(entries);
    entries.push({
      name: 'checksums.sha256',
      data: Buffer.from(checksumsText, 'utf8'),
      compress: true,
    });

    const written = writePortableZipFile(outputZipPath, entries);
    opts?.onStage?.('ready', `Export verified (${(written.bytesWritten / 1024).toFixed(1)} KB).`);
    return {
      outputZipPath,
      bytesWritten: written.bytesWritten,
      sha256: written.sha256,
      contextsMerged: ctxDirs.length,
      manifest: mergedManifest,
    };
  }
}

export interface LifecycleCounterTotals {
  totalAttempts: number;
  actualOrcaInvocations: number;
  preSliceBlocked: number;
  effective: number;
  duplicate: number;
  no_op: number;
  safety_rejected: number;
  slice_failure: number;
  unsupported: number;
  other: number;
  ragEligible?: number;
  bySplit?: { development: number; validation: number; held_out: number };
}

export interface PerContextLiveSummary {
  safeDirName: string;
  contextId: string;
  status: string;
  modelsCompleted: number;
  modelsTotal: number;
  counters: LifecycleCounterTotals;
}

export interface WorkspaceLifecycleMetricsSnapshot {
  totals: LifecycleCounterTotals;
  perContext: PerContextLiveSummary[];
  workspaceDiskBytes: number;
}

function emptyCounters(): LifecycleCounterTotals {
  return {
    totalAttempts: 0,
    actualOrcaInvocations: 0,
    preSliceBlocked: 0,
    effective: 0,
    duplicate: 0,
    no_op: 0,
    safety_rejected: 0,
    slice_failure: 0,
    unsupported: 0,
    other: 0,
    ragEligible: 0,
    bySplit: { development: 0, validation: 0, held_out: 0 },
  };
}

/**
 * Aggregates exact per-lifecycle, split, RAG-eligible & actual OrcaSlicer invocation metrics across
 * all isolated per-context SQLite WAL databases using fast SQL aggregates (ZERO full-JSON parsing
 * and optional skipDiskWalk so 1.5s heartbeats NEVER stall on Windows 9p bind mounts!).
 */
export function aggregateWorkspaceLifecycleMetrics(
  workspaceDir: string,
  opts?: { skipDiskWalk?: boolean; hotContextsRoot?: string | null },
): WorkspaceLifecycleMetricsSnapshot {
  const totals = emptyCounters();
  const perContext: PerContextLiveSummary[] = [];
  const bindContextsRoot = path.join(workspaceDir, 'contexts');
  const hotContextsRoot = opts?.hotContextsRoot ? path.join(opts.hotContextsRoot, 'contexts') : null;

  const dirNames = new Set<string>();
  for (const root of [bindContextsRoot, hotContextsRoot]) {
    if (root && fs.existsSync(root)) {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory()) dirNames.add(d.name);
      }
    }
  }

  if (dirNames.size > 0) {
    for (const safeDirName of [...dirNames].sort()) {
      const hotDb = hotContextsRoot ? path.join(hotContextsRoot, safeDirName, 'lab-state.sqlite') : null;
      const bindDb = path.join(bindContextsRoot, safeDirName, 'lab-state.sqlite');
      // Prefer hot Linux SQLite DB when active (up-to-date live commits + 77x faster reads!)
      const dbFile = hotDb && fs.existsSync(hotDb) ? hotDb : bindDb;
      if (!fs.existsSync(dbFile)) continue;
      const store = new SqliteLabStore(dbFile, { readOnly: true });
      try {
        const active = store.getActiveBatch();
        const fast = store.getFastLifecycleSummary();
        const ctrs: LifecycleCounterTotals = {
          totalAttempts: fast.totalAttempts,
          actualOrcaInvocations: fast.actualOrcaInvocations,
          preSliceBlocked: fast.preSliceBlocked,
          effective: fast.effective,
          duplicate: fast.duplicate,
          no_op: fast.no_op,
          safety_rejected: fast.safety_rejected,
          slice_failure: fast.slice_failure,
          unsupported: fast.unsupported,
          other: fast.other,
          ragEligible: fast.ragEligible,
          bySplit: { ...fast.bySplit },
        };
        totals.totalAttempts += ctrs.totalAttempts;
        totals.actualOrcaInvocations += ctrs.actualOrcaInvocations;
        totals.preSliceBlocked += ctrs.preSliceBlocked;
        totals.effective += ctrs.effective;
        totals.duplicate += ctrs.duplicate;
        totals.no_op += ctrs.no_op;
        totals.safety_rejected += ctrs.safety_rejected;
        totals.slice_failure += ctrs.slice_failure;
        totals.unsupported += ctrs.unsupported;
        totals.other += ctrs.other;
        totals.ragEligible = (totals.ragEligible ?? 0) + fast.ragEligible;
        totals.bySplit!.development += fast.bySplit.development;
        totals.bySplit!.validation += fast.bySplit.validation;
        totals.bySplit!.held_out += fast.bySplit.held_out;

        perContext.push({
          safeDirName,
          contextId: fast.authoritativeContextId ?? safeDirName.replace(/_/g, ':'),
          status: active?.status ?? 'idle',
          modelsCompleted: fast.modelsCompleted,
          modelsTotal: fast.modelsTotal,
          counters: ctrs,
        });
      } catch {
        /* database locked mid-init — skip transiently */
      } finally {
        store.close();
      }
    }
  } else {
    const singleDb = path.join(workspaceDir, 'lab-state.sqlite');
    if (fs.existsSync(singleDb)) {
      const store = new SqliteLabStore(singleDb, { readOnly: true });
      try {
        const active = store.getActiveBatch();
        const fast = store.getFastLifecycleSummary();
        const ctrs: LifecycleCounterTotals = {
          totalAttempts: fast.totalAttempts,
          actualOrcaInvocations: fast.actualOrcaInvocations,
          preSliceBlocked: fast.preSliceBlocked,
          effective: fast.effective,
          duplicate: fast.duplicate,
          no_op: fast.no_op,
          safety_rejected: fast.safety_rejected,
          slice_failure: fast.slice_failure,
          unsupported: fast.unsupported,
          other: fast.other,
          ragEligible: fast.ragEligible,
          bySplit: { ...fast.bySplit },
        };
        Object.assign(totals, ctrs);
        perContext.push({
          safeDirName: 'default',
          contextId: fast.authoritativeContextId ?? 'single-context',
          status: active?.status ?? 'idle',
          modelsCompleted: fast.modelsCompleted,
          modelsTotal: fast.modelsTotal,
          counters: ctrs,
        });
      } finally {
        store.close();
      }
    }
  }

  return {
    totals,
    perContext,
    workspaceDiskBytes: opts?.skipDiskWalk ? -1 : measureDirBytesSafe(workspaceDir),
  };
}
