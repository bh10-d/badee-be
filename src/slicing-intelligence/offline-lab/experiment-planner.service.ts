import type { RuntimeSelection } from './runtime-identity';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import {
  type AuthoritativeProfileContext,
  AuthoritativeProfileRegistryService,
} from '../configuration/authoritative-profile-registry.service';
import { GeometryAnalysisService, type GeometryFeatureVector } from '../context/geometry-analysis.service';
import type { PrintPurpose } from '../context/print-context';
import type { ExperimentDatasetSplit } from '../experiments/experiment-contracts';
import { CANONICAL_MEASUREMENT_ANALYZER_VERSION } from '../measurement/canonical-gcode-measurement.service';
import {
  ALL_GEOMETRY_PROFILE_TAGS,
  type DatasetSplitPolicy,
  DEFAULT_DATASET_SPLIT_POLICY,
  type DiscoveredModelRecord,
  type GeometryProfileTag,
  type ModelCatalogSummary,
  ModelDiscoveryService,
} from './model-discovery.service';
import { type GlobalSplitManifest, sanitizeContextDirName } from './multi-context-matrix.service';
import { OFFLINE_LAB_RUNNER_VERSION } from './offline-lab-contracts';
import { SqliteLabStore } from './sqlite-lab-store';

/**
 * Canonical Backend Experiment Planner & Smart Model Selector (Portable Offline Lab V2 — Part C & D).
 *
 * Single source of truth for:
 *  - Cached STL catalog inspection (zero redundant geometry re-parsing across repeated previews/runs).
 *  - Diversity-first Smart Model Selection (never picks first N alphabetically; prioritizes uncovered
 *    model families, all 12 geometry tags, scale classes, and mesh complexities).
 *  - Strict dataset split isolation (Experience Collection = development only; Validation = validation;
 *    Held-out = held_out; All Splits = all 3 kept isolated). NEVER mutates pinned splits to meet a count.
 *  - Exact per-cell experiment plan preview (builds exact compatible model×context cells, deducts
 *    already-committed reusable experiments, computes realistic runtime & storage ranges, and persists
 *    an immutable plan snapshot before execution starts).
 */

export type ExperimentPurposeMode = 'experience_collection' | 'validation' | 'held_out' | 'all_splits';

export type OptimizationDepthPreset = 'quick' | 'standard' | 'deep' | 'extended' | 'custom';

export type ModelSelectionMode = 'smart' | 'manual' | 'all';

export type SchedulingPolicyMode = 'baseline_first_then_refine' | 'coverage_balanced';

export const OPTIMIZATION_PRESET_BUDGETS: Record<
  Exclude<OptimizationDepthPreset, 'custom'>,
  { ceiling: number; label: string; description: string }
> = {
  quick: {
    ceiling: 3,
    label: 'Kiểm tra nhanh',
    description: 'Tối đa 3 ứng viên/cell (gồm baseline). Phù hợp kiểm tra nhanh độ phủ đa máy.',
  },
  standard: {
    ceiling: 10,
    label: 'Tiêu chuẩn',
    description: 'Tối đa 10 ứng viên/cell. Cân bằng tốt giữa khám phá cấu hình và thời gian chạy.',
  },
  deep: {
    ceiling: 20,
    label: 'Chuyên sâu',
    description: 'Tối đa 20 ứng viên/cell. Tối ưu sâu cho thu thập dữ liệu Experience RAG.',
  },
  extended: {
    ceiling: 50,
    label: 'Nghiên cứu mở rộng',
    description: 'Tối đa 50 ứng viên/cell. Khám phá không gian tham số rộng (dừng sớm khi hội tụ).',
  },
};

export interface ExperimentPlanRequest {
  runtimeSettings?: RuntimeSelection;
  modelsDirectory: string;
  workspaceDir: string;
  globalSplitManifestPath?: string | null;
  purposeMode?: ExperimentPurposeMode;
  selectionMode?: ModelSelectionMode;
  /** Number of STLs requested when selectionMode === 'smart' (null or <=0 means all in split) */
  requestedModelCount?: number | null;
  /** Explicit STL SHA-256 hashes when selectionMode === 'manual' */
  manualModelHashes?: string[];
  selectionSeed?: number;
  printerIds?: string[];
  materials?: Array<'PLA' | 'PETG'>;
  /** Optional explicit list of verified nozzle diameters (mm); omit to include all verified nozzles */
  nozzlesMm?: number[];
  /** Optional explicit excluded contextIds (e.g. user deselected a specific printer+nozzle) */
  excludedContextIds?: string[];
  optimizationPreset?: OptimizationDepthPreset;
  /** Used ONLY when optimizationPreset === 'custom' (1..50) */
  customCandidateBudget?: number;
  /** Advanced Settings optional override; null/undefined means automatic = plannedNewAttempts */
  globalMaxAttemptsOverride?: number | null;
  schedulingPolicy?: SchedulingPolicyMode;
  baselineOnly?: boolean;
  defaultPurpose?: PrintPurpose;
  datasetSplitPolicy?: Partial<DatasetSplitPolicy>;
}

export interface PlannedModelItem {
  modelId: string;
  filename: string;
  relativePath: string;
  stlSha256: string;
  stlBytes: number;
  geometryFamilyId: string;
  datasetSplit: ExperimentDatasetSplit;
  tags: GeometryProfileTag[];
  scaleClass: string;
  triangleCount: number;
  boundingBoxMm: { x: number; y: number; z: number };
  compatibleContextCount: number;
  completedContextCount: number;
  partialContextCount: number;
  committedExperimentsCount: number;
  completionStatus: 'completed' | 'partial' | 'pending';
  selectionReason: string;
}

export interface PlannedCellItem {
  cellId: string;
  modelHash: string;
  modelId: string;
  filename: string;
  relativePath: string;
  absolutePath: string;
  stlBytes: number;
  geometryFamilyId: string;
  datasetSplit: ExperimentDatasetSplit;
  contextId: string;
  printerId: string;
  exactModel: string;
  nozzleDiameterMm: number;
  materialFamily: 'PLA' | 'PETG';
  candidateBudgetCeiling: number;
  committedCount: number;
  remainingNewBudget: number;
  baselineAlreadyCommitted: boolean;
  cellCompleted: boolean;
}

export interface ExperimentPlanPreview {
  schemaVersion: '2.0.0';
  planId: string;
  generatedAt: string;
  registryDigest: string;
  engineVersion: string;
  analyzerVersion: string;
  runnerVersion: string;
  requestSummary: {
    purposeMode: ExperimentPurposeMode;
    allowedSplits: ExperimentDatasetSplit[];
    ragEligiblePolicy: string;
    selectionMode: ModelSelectionMode;
    requestedModelCount: number | null;
    selectionSeed: number;
    optimizationPreset: OptimizationDepthPreset;
    candidateBudgetCeiling: number;
    schedulingPolicy: SchedulingPolicyMode;
    baselineOnly: boolean;
    globalMaxAttemptsOverride: number | null;
  };
  librarySummary: {
    totalStlFilesFound: number;
    validUniqueModels: number;
    exactDuplicatesSkipped: number;
    invalidOrIncompatibleCount: number;
    totalFamilies: number;
    availableBySplit: Record<ExperimentDatasetSplit, number>;
    availableForSelectedPurpose: number;
    completedModelsCount: number;
    partialModelsCount: number;
    pendingModelsCount: number;
  };
  selectionSummary: {
    selectedModelCount: number;
    selectedFamilyCount: number;
    selectedModelHashes: string[];
    selectedGeometryTagsCovered: GeometryProfileTag[];
    selectedModels: PlannedModelItem[];
    allCatalogModels: PlannedModelItem[];
  };
  hardwareMatrixSummary: {
    selectedPrinterIds: string[];
    selectedPrintersCount: number;
    selectedNozzleVariantsCount: number;
    selectedMaterials: Array<'PLA' | 'PETG'>;
    eligibleContexts: Array<{
      contextId: string;
      printerId: string;
      exactModel: string;
      nozzleDiameterMm: number;
      materialFamily: 'PLA' | 'PETG';
      sourceTier: string;
    }>;
    blockedContexts: Array<{
      contextId: string;
      printerId: string;
      exactModel: string;
      nozzleDiameterMm: number;
      materialFamily: 'PLA' | 'PETG';
      blockReasons: string[];
    }>;
    excludedIncompatibilitiesCount: number;
    excludedSamples: Array<{
      filename: string;
      contextId: string;
      reasons: string[];
    }>;
  };
  executionBudget: {
    compatibleCellsCount: number;
    alreadyCompletedCellsCount: number;
    remainingActiveCellsCount: number;
    baselinesNeededCount: number;
    totalCandidateBudget: number;
    reusableCommittedExperiments: number;
    plannedNewAttempts: number;
    effectiveAttemptsLimit: number;
    truncatedByGlobalCap: boolean;
    estimatedUncoveredCellsIfCapped: number;
  };
  estimates: {
    runtimeCalibrated: boolean;
    measuredThroughputExpPerMin: number | null;
    estimatedRuntimeMinSec: number | null;
    estimatedRuntimeMaxSec: number | null;
    runtimeUncertaintyNote: string;
    estimatedMinimalZipMinMb: number;
    estimatedMinimalZipMaxMb: number;
    estimatedSqliteWorkspaceMinMb: number;
    estimatedSqliteWorkspaceMaxMb: number;
  };
  warnings: string[];
  cells: PlannedCellItem[];
}

export interface ImmutablePlanSnapshot {
  plannedCells?: Array<{ modelHash: string; contextId: string }>;
  schemaVersion: '2.0.0';
  planId: string;
  createdAt: string;
  registryDigest: string;
  engineVersion: string;
  analyzerVersion: string;
  runnerVersion: string;
  globalSplitManifestId: string | null;
  purposeMode: ExperimentPurposeMode;
  selectionMode: ModelSelectionMode;
  selectionSeed: number;
  optimizationPreset: OptimizationDepthPreset;
  candidateBudgetCeiling: number;
  schedulingPolicy: SchedulingPolicyMode;
  baselineOnly: boolean;
  globalMaxAttemptsOverride: number | null;
  selectedModelHashes: string[];
  selectedContextIds: string[];
  compatibleCellsCount: number;
  totalCandidateBudget: number;
  plannedNewAttempts: number;
  effectiveAttemptsLimit: number;
}

interface DiskGeometryCacheEntry {
  stlSha256: string;
  analyzerVersion: string;
  buildVolumeKey: string;
  cachedAt: string;
  geometry: GeometryFeatureVector;
}

interface DiskGeometryCacheFile {
  schemaVersion: '1.0.0';
  entries: Record<string, DiskGeometryCacheEntry>;
}

const GEOMETRY_CACHE_VERSION = 'geom-v2.1';

export function allowedSplitsForPurpose(mode: ExperimentPurposeMode): ExperimentDatasetSplit[] {
  switch (mode) {
    case 'experience_collection':
      return ['development'];
    case 'validation':
      return ['validation'];
    case 'held_out':
      return ['held_out'];
    case 'all_splits':
      return ['development', 'validation', 'held_out'];
  }
}

export function resolveCandidateBudgetCeiling(
  preset: OptimizationDepthPreset,
  customBudget?: number,
  baselineOnly?: boolean,
): number {
  if (baselineOnly) return 1;
  if (preset === 'custom') {
    const n = Math.floor(Number(customBudget ?? 10));
    return Math.max(1, Math.min(50, Number.isFinite(n) ? n : 10));
  }
  return OPTIMIZATION_PRESET_BUDGETS[preset].ceiling;
}

function deterministicHashOrder(seed: number, value: string): string {
  return createHash('sha256').update(`smart_sel:${seed}:${value}`).digest('hex');
}

/**
 * Inspects existing per-context SQLite databases quickly to determine committed experiment counts
 * and completion states per `(modelHash, contextId)` without parsing full JSON blobs.
 */
export function probeExistingCellProgress(workspaceDir: string, runtime?: RuntimeSelection): {
  byCell: Map<string, { committed: number; executedAttempts?: number; baselineDone: boolean; modelCompleted: boolean }>;
  totalCommittedByModel: Map<string, number>;
  completedContextsByModel: Map<string, Set<string>>;
  touchedContextsByModel: Map<string, Set<string>>;
} {
  const byCell = new Map<string, { committed: number; executedAttempts?: number; baselineDone: boolean; modelCompleted: boolean }>();
  const totalCommittedByModel = new Map<string, number>();
  const completedContextsByModel = new Map<string, Set<string>>();
  const touchedContextsByModel = new Map<string, Set<string>>();

  const contextsRoot = path.join(workspaceDir, 'contexts');
  if (!fs.existsSync(contextsRoot)) {
    return { byCell, totalCommittedByModel, completedContextsByModel, touchedContextsByModel };
  }

  for (const ent of fs.readdirSync(contextsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dbFile = path.join(contextsRoot, ent.name, 'lab-state.sqlite');
    if (!fs.existsSync(dbFile)) continue;
    const store = new SqliteLabStore(dbFile, { readOnly: true });
    try {
      const active = store.getActiveBatch();
      if (runtime && (!active || active.manifest.pinnedVersions.engineVersion !== (runtime.engineVersion ?? 'OrcaSlicer 2.5.3') || active.manifest.pinnedVersions.optimizerVersion !== runtime.optimizerVersion || active.manifest.pinnedVersions.analyzerVersion !== runtime.analyzerVersion || (active.manifest.runtimeSettings?.vpqeMode ?? 'off') !== runtime.vpqeMode)) continue;
      const summary = store.getFastCellProgressSummary(active?.batchId);
      const resolvedCtxId = summary.resolvedContextId || ent.name.replace(/_/g, ':');

      const modelCompletedSet = new Set(
        summary.models.filter((m) => m.status === 'completed').map((m) => m.modelHash),
      );

      for (const m of summary.models) {
        const key = `${m.modelHash}::${resolvedCtxId}`;
        if (!byCell.has(key)) {
          byCell.set(key, {
            committed: 0,
            executedAttempts: m.completedCount,
            baselineDone: false,
            modelCompleted: m.status === 'completed',
          });
        }
        if (m.status === 'completed') {
          const set = completedContextsByModel.get(m.modelHash) ?? new Set<string>();
          set.add(resolvedCtxId);
          completedContextsByModel.set(m.modelHash, set);
        }
      }

      for (const e of summary.experimentsByModel) {
        const ctxId = e.contextId || resolvedCtxId;
        const key = `${e.modelHash}::${ctxId}`;
        const prev = byCell.get(key) ?? {
          committed: 0,
          baselineDone: false,
          modelCompleted: modelCompletedSet.has(e.modelHash),
        };
        prev.committed += e.committed;
        if (e.baselineDone) {
          prev.baselineDone = true;
        }
        byCell.set(key, prev);

        totalCommittedByModel.set(e.modelHash, (totalCommittedByModel.get(e.modelHash) ?? 0) + e.committed);
        const touched = touchedContextsByModel.get(e.modelHash) ?? new Set<string>();
        touched.add(ctxId);
        touchedContextsByModel.set(e.modelHash, touched);
      }
    } catch {
      /* ignore transient locked db */
    } finally {
      store.close();
    }
  }

  return { byCell, totalCommittedByModel, completedContextsByModel, touchedContextsByModel };
}

/**
 * Diversity-first Smart Model Selection (Part C Section 6).
 * NEVER picks first N models alphabetically!
 * Maximizes:
 *  1. Uncovered / unfinished model families first (avoids clustering 10 variants of 1 family).
 *  2. Breadth across all 12 geometry tags (`thin_wall`, `high_overhang`, `bridge_sensitive`, etc.).
 *  3. Diversity across scale classes (`miniature`, `medium`, `large`) and triangle complexities.
 *  4. Deterministic tie-breaking by `selectionSeed`.
 */
export function selectModelsSmart(params: {
  candidates: DiscoveredModelRecord[];
  requestedCount: number | null;
  seed: number;
  committedByModel?: Map<string, number>;
}): Array<{ model: DiscoveredModelRecord; reason: string }> {
  const { candidates, requestedCount, seed, committedByModel } = params;
  if (candidates.length === 0) return [];
  const target =
    requestedCount && requestedCount > 0 ? Math.min(requestedCount, candidates.length) : candidates.length;

  const remaining = [...candidates];
  const selected: Array<{ model: DiscoveredModelRecord; reason: string }> = [];

  const coveredFamilies = new Map<string, number>();
  const coveredTags = new Map<GeometryProfileTag, number>();
  const coveredScales = new Map<string, number>();
  const coveredComplexity = new Map<string, number>();

  const complexityBucket = (tris: number) =>
    tris < 5_000 ? 'low' : tris < 50_000 ? 'medium' : tris < 200_000 ? 'high' : 'ultra';

  while (selected.length < target && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestTie = '';
    let bestReason = '';

    for (let i = 0; i < remaining.length; i++) {
      const m = remaining[i];
      const famUse = coveredFamilies.get(m.geometryFamilyId) ?? 0;
      const existingCommitted = committedByModel?.get(m.stlSha256) ?? 0;
      const scaleKey = m.geometry.fundamentals.modelScaleClass;
      const compKey = complexityBucket(m.geometry.fundamentals.triangleCount);

      // Score components:
      // 1) Strongly prioritize brand-new model families (+100 for unseen family, penalize repeats heavily)
      const famScore = famUse === 0 ? 100 : -45 * famUse;

      // 2) Prioritize models with zero/low prior experiments so fresh coverage expands first
      const noveltyScore = existingCommitted === 0 ? 22 : Math.max(-10, 8 - existingCommitted * 2);

      // 3) Marginal gain across the 12 canonical geometry tags
      let tagGain = 0;
      const newTags: string[] = [];
      for (const t of m.profile.tags) {
        const cur = coveredTags.get(t) ?? 0;
        if (cur === 0) {
          tagGain += 18;
          newTags.push(t);
        } else {
          tagGain += 4 / (cur + 1);
        }
      }

      // 4) Scale & mesh complexity stratification
      const scaleGain =
        (coveredScales.get(scaleKey) ?? 0) === 0 ? 12 : 2 / ((coveredScales.get(scaleKey) ?? 0) + 1);
      const compGain =
        (coveredComplexity.get(compKey) ?? 0) === 0 ? 10 : 2 / ((coveredComplexity.get(compKey) ?? 0) + 1);

      const total = famScore + noveltyScore + tagGain + scaleGain + compGain;
      const tie = deterministicHashOrder(seed, m.stlSha256);

      if (total > bestScore + 1e-6 || (Math.abs(total - bestScore) <= 1e-6 && tie < bestTie)) {
        bestScore = total;
        bestTie = tie;
        bestIdx = i;
        const reasons: string[] = [];
        if (famUse === 0) reasons.push(`new family ${m.geometryFamilyId.slice(0, 10)}`);
        if (newTags.length > 0) reasons.push(`adds tags: ${newTags.slice(0, 3).join(', ')}`);
        if ((coveredScales.get(scaleKey) ?? 0) === 0) reasons.push(`scale: ${scaleKey.split('_')[0]}`);
        if (existingCommitted === 0) reasons.push('unexplored');
        bestReason = reasons.join(' · ') || 'balanced geometry diversity';
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    selected.push({ model: picked, reason: bestReason });
    coveredFamilies.set(picked.geometryFamilyId, (coveredFamilies.get(picked.geometryFamilyId) ?? 0) + 1);
    for (const t of picked.profile.tags) {
      coveredTags.set(t, (coveredTags.get(t) ?? 0) + 1);
    }
    const sc = picked.geometry.fundamentals.modelScaleClass;
    coveredScales.set(sc, (coveredScales.get(sc) ?? 0) + 1);
    const cb = complexityBucket(picked.geometry.fundamentals.triangleCount);
    coveredComplexity.set(cb, (coveredComplexity.get(cb) ?? 0) + 1);
  }

  return selected;
}

export class ExperimentPlannerService {
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly geometryAnalyzer: GeometryAnalysisService;
  private readonly discovery: ModelDiscoveryService;
  private catalogMemo: {
    key: string;
    scannedAtMs: number;
    models: DiscoveredModelRecord[];
    catalogSummary: ModelCatalogSummary;
    globalSplitManifestId: string | null;
  } | null = null;

  constructor(registry?: AuthoritativeProfileRegistryService, geometryAnalyzer?: GeometryAnalysisService) {
    this.registry = registry ?? new AuthoritativeProfileRegistryService();
    this.geometryAnalyzer = geometryAnalyzer ?? new GeometryAnalysisService();
    this.discovery = new ModelDiscoveryService(this.geometryAnalyzer);
  }

  invalidateCatalogCache(): void {
    this.catalogMemo = null;
  }

  /**
   * Loads or persists content-addressed GeometryFeatureVector cache on disk so repeated scans
   * and multi-context runs never re-parse unchanged STL files!
   */
  loadGeometryCache(workspaceDir: string): Map<string, GeometryFeatureVector> {
    const cachePath = path.join(workspaceDir, 'cache', 'geometry-cache.json');
    const out = new Map<string, GeometryFeatureVector>();
    try {
      if (!fs.existsSync(cachePath)) return out;
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as DiskGeometryCacheFile;
      for (const [k, v] of Object.entries(parsed.entries ?? {})) {
        if (v?.analyzerVersion === GEOMETRY_CACHE_VERSION && v.geometry) {
          out.set(k, v.geometry);
        }
      }
    } catch {
      /* ignore corrupt cache; rebuild cleanly */
    }
    return out;
  }

  saveGeometryCache(
    workspaceDir: string,
    entries: Array<{
      key: string;
      stlSha256: string;
      buildVolumeKey: string;
      geometry: GeometryFeatureVector;
    }>,
  ): void {
    try {
      const cacheDir = path.join(workspaceDir, 'cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      const cachePath = path.join(cacheDir, 'geometry-cache.json');
      let existing: Record<string, DiskGeometryCacheEntry> = {};
      if (fs.existsSync(cachePath)) {
        try {
          existing = (JSON.parse(fs.readFileSync(cachePath, 'utf8')) as DiskGeometryCacheFile).entries ?? {};
        } catch {
          existing = {};
        }
      }
      const now = new Date().toISOString();
      for (const e of entries) {
        existing[e.key] = {
          stlSha256: e.stlSha256,
          analyzerVersion: GEOMETRY_CACHE_VERSION,
          buildVolumeKey: e.buildVolumeKey,
          cachedAt: now,
          geometry: e.geometry,
        };
      }
      const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: '1.0.0', entries: existing }), 'utf8');
      fs.renameSync(tmp, cachePath);
    } catch {
      /* cache write failure is non-fatal */
    }
  }

  /**
   * Discovers STL catalog once, applies pinned `global-split-manifest.json` if present (NEVER altering
   * pinned splits!), and caches result in memory for fast reactive UI plan previews.
   */
  discoverCatalog(params: {
    modelsDirectory: string;
    workspaceDir: string;
    globalSplitManifestPath?: string | null;
    defaultPurpose?: PrintPurpose;
    splitPolicy?: Partial<DatasetSplitPolicy>;
    forceRescan?: boolean;
  }): {
    models: DiscoveredModelRecord[];
    catalogSummary: ModelCatalogSummary;
    globalSplitManifestId: string | null;
    discoveryDurationMs: number;
  } {
    const t0 = Date.now();
    const absModels = path.resolve(params.modelsDirectory);
    const defaultWorkspaceSplit = path.join(params.workspaceDir, 'global-split-manifest.json');
    const resolvedSplitPath =
      params.globalSplitManifestPath && fs.existsSync(params.globalSplitManifestPath)
        ? path.resolve(params.globalSplitManifestPath)
        : fs.existsSync(defaultWorkspaceSplit)
          ? path.resolve(defaultWorkspaceSplit)
          : null;

    // Lightweight directory signature (file count + names + sizes + mtime) for instant cache validation
    const dirSig = this.computeModelsDirSignature(absModels);
    const memoKey = `${absModels}|${resolvedSplitPath ?? 'none'}|${dirSig}`;
    if (!params.forceRescan && this.catalogMemo && this.catalogMemo.key === memoKey) {
      return {
        models: this.catalogMemo.models,
        catalogSummary: this.catalogMemo.catalogSummary,
        globalSplitManifestId: this.catalogMemo.globalSplitManifestId,
        discoveryDurationMs: Date.now() - t0,
      };
    }

    const allEligible = this.registry.listContexts().filter((c) => c.status === 'eligible_virtual_slicing');
    const maxBuild = allEligible.reduce(
      (acc, c) => ({
        x: Math.max(acc.x, c.buildVolumeMm.x),
        y: Math.max(acc.y, c.buildVolumeMm.y),
        z: Math.max(acc.z, c.buildVolumeMm.z),
      }),
      { x: 256, y: 256, z: 256 },
    );

    const disc = this.discovery.discoverDirectory({
      modelsDirectory: absModels,
      hardwareSpecs: {
        ...resolvePrinterHardwareSpecs('anycubic', 'kobra-x'),
        buildVolumeMm: maxBuild,
      },
      nozzleDiameterMm: 0.4,
      defaultPurpose: params.defaultPurpose ?? 'unknown',
      splitPolicy: { ...DEFAULT_DATASET_SPLIT_POLICY, ...(params.splitPolicy ?? {}) },
      continueOnModelFailure: true,
    });

    let globalSplitManifestId: string | null = null;
    if (resolvedSplitPath && fs.existsSync(resolvedSplitPath)) {
      const pinned = JSON.parse(fs.readFileSync(resolvedSplitPath, 'utf8')) as GlobalSplitManifest;
      globalSplitManifestId = pinned.manifestId ?? null;
      for (const m of disc.models) {
        const bySha = pinned.entriesBySha256?.[m.stlSha256];
        if (bySha) {
          m.geometryFamilyId = bySha.modelFamilyId;
          m.datasetSplit = bySha.datasetSplit;
        } else if (pinned.splitByFamilyId?.[m.geometryFamilyId]) {
          m.datasetSplit = pinned.splitByFamilyId[m.geometryFamilyId];
        }
      }
      // Recount split summary truthfully after applying pinned manifest
      const counts: Record<ExperimentDatasetSplit, number> = {
        development: 0,
        validation: 0,
        held_out: 0,
      };
      for (const m of disc.models) counts[m.datasetSplit]++;
      disc.catalogSummary.splitManifest.countsBySplit = counts;
    }

    // Persist geometry cache for shared scheduler reuse
    const bvKey = `${maxBuild.x}x${maxBuild.y}x${maxBuild.z}`;
    this.saveGeometryCache(
      params.workspaceDir,
      disc.models.map((m) => ({
        key: `${m.stlSha256}:${bvKey}`,
        stlSha256: m.stlSha256,
        buildVolumeKey: bvKey,
        geometry: m.geometry,
      })),
    );

    // Ensure global-split-manifest.json is pinned in workspaceDir if not yet present (NEVER overwrites an existing pinned manifest!)
    if (!fs.existsSync(defaultWorkspaceSplit) && disc.models.length > 0) {
      fs.mkdirSync(params.workspaceDir, { recursive: true });
      const sp = { ...DEFAULT_DATASET_SPLIT_POLICY, ...(params.splitPolicy ?? {}) };
      const newManifest: GlobalSplitManifest = {
        schemaVersion: '1.0.0',
        manifestId: `gsm_${Date.now()}_${randomBytes(3).toString('hex')}`,
        createdAt: new Date().toISOString(),
        seed: sp.seed,
        splitPolicy: {
          developmentRatio: sp.developmentRatio,
          validationRatio: sp.validationRatio,
          heldOutRatio: sp.heldOutRatio,
        },
        entriesBySha256: Object.fromEntries(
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
        splitByFamilyId: Object.fromEntries(disc.models.map((m) => [m.geometryFamilyId, m.datasetSplit])),
      };
      globalSplitManifestId = newManifest.manifestId;
      fs.writeFileSync(defaultWorkspaceSplit, JSON.stringify(newManifest, null, 2), 'utf8');
    }

    this.catalogMemo = {
      key: memoKey,
      scannedAtMs: Date.now(),
      models: disc.models,
      catalogSummary: disc.catalogSummary,
      globalSplitManifestId,
    };

    return {
      models: disc.models,
      catalogSummary: disc.catalogSummary,
      globalSplitManifestId,
      discoveryDurationMs: Date.now() - t0,
    };
  }

  private computeModelsDirSignature(dirPath: string): string {
    if (!fs.existsSync(dirPath)) return 'missing';
    const items: string[] = [];
    const walk = (d: string) => {
      for (const ent of fs
        .readdirSync(d, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.toLowerCase().endsWith('.stl')) {
          try {
            const st = fs.statSync(full);
            items.push(`${path.relative(dirPath, full)}:${st.size}:${Math.floor(st.mtimeMs)}`);
          } catch {
            /* ignore */
          }
        }
      }
    };
    walk(dirPath);
    return createHash('sha256').update(items.join('\n')).digest('hex').slice(0, 16);
  }

  /**
   * Builds the canonical, backend-authoritative Experiment Plan Preview (Part C Section 6 — Section 5).
   */
  buildExperimentPlan(
    req: ExperimentPlanRequest,
    opts?: { measuredThroughputExpPerMin?: number | null; forceRescan?: boolean },
  ): {
    plan: ExperimentPlanPreview;
    snapshot: ImmutablePlanSnapshot;
    modelsByHash: Map<string, DiscoveredModelRecord>;
  } {
    const purposeMode: ExperimentPurposeMode = req.purposeMode ?? 'experience_collection';
    const allowedSplits = allowedSplitsForPurpose(purposeMode);
    const selectionMode: ModelSelectionMode = req.selectionMode ?? 'smart';
    const selectionSeed = Number.isFinite(Number(req.selectionSeed))
      ? Math.floor(Number(req.selectionSeed))
      : 20261211;
    const optimizationPreset: OptimizationDepthPreset = req.optimizationPreset ?? 'standard';
    const schedulingPolicy: SchedulingPolicyMode = req.schedulingPolicy ?? 'baseline_first_then_refine';
    const candidateBudgetCeiling = resolveCandidateBudgetCeiling(
      optimizationPreset,
      req.customCandidateBudget,
      req.baselineOnly,
    );
    const materials: Array<'PLA' | 'PETG'> =
      req.materials && req.materials.length > 0 ? req.materials : ['PLA', 'PETG'];

    const cat = this.discoverCatalog({
      modelsDirectory: req.modelsDirectory,
      workspaceDir: req.workspaceDir,
      globalSplitManifestPath: req.globalSplitManifestPath,
      defaultPurpose: req.defaultPurpose ?? 'unknown',
      splitPolicy: req.datasetSplitPolicy,
      forceRescan: opts?.forceRescan,
    });

    const consideredContexts = this.registry.listContexts({
      printerIds: req.printerIds && req.printerIds.length > 0 ? req.printerIds : undefined,
      nozzlesMm: req.nozzlesMm && req.nozzlesMm.length > 0 ? req.nozzlesMm : undefined,
      materials,
    });
    const excludedCtxSet = new Set(req.excludedContextIds ?? []);
    const eligibleContexts: AuthoritativeProfileContext[] = consideredContexts.filter(
      (c) => c.status === 'eligible_virtual_slicing' && !excludedCtxSet.has(c.contextId),
    );
    const blockedContexts = consideredContexts.filter((c) => c.status !== 'eligible_virtual_slicing');

    const progress = probeExistingCellProgress(req.workspaceDir, req.runtimeSettings);
    const modelsByHash = new Map(cat.models.map((m) => [m.stlSha256, m]));

    // Helper to build PlannedModelItem for any discovered model against the currently selected contexts
    const buildModelItem = (m: DiscoveredModelRecord, selectionReason: string): PlannedModelItem => {
      const bb = m.geometry.fundamentals.boundingBoxMm;
      let compatibleContextCount = 0;
      let completedContextCount = 0;
      let partialContextCount = 0;
      let committedForSelectedContexts = 0;
      for (const ctx of eligibleContexts) {
        const fits =
          bb.x <= ctx.buildVolumeMm.x &&
          bb.y <= ctx.buildVolumeMm.y &&
          bb.z <= ctx.buildVolumeMm.z &&
          bb.z >= Math.max(0.2, ctx.nozzleDiameterMm * 0.5);
        if (!fits) continue;
        compatibleContextCount++;
        const cellInfo = progress.byCell.get(`${m.stlSha256}::${ctx.contextId}`);
        if (cellInfo) {
          committedForSelectedContexts += cellInfo.committed;
          if (cellInfo.modelCompleted || cellInfo.committed >= candidateBudgetCeiling) {
            completedContextCount++;
          } else if (cellInfo.committed > 0) {
            partialContextCount++;
          }
        }
      }
      const completionStatus: PlannedModelItem['completionStatus'] =
        compatibleContextCount > 0 && completedContextCount >= compatibleContextCount
          ? 'completed'
          : completedContextCount > 0 || partialContextCount > 0
            ? 'partial'
            : 'pending';

      return {
        modelId: m.modelId,
        filename: m.filename,
        relativePath: m.relativePath,
        stlSha256: m.stlSha256,
        stlBytes: m.stlBytes,
        geometryFamilyId: m.geometryFamilyId,
        datasetSplit: m.datasetSplit,
        tags: m.profile.tags,
        scaleClass: m.geometry.fundamentals.modelScaleClass,
        triangleCount: m.geometry.fundamentals.triangleCount,
        boundingBoxMm: bb,
        compatibleContextCount,
        completedContextCount,
        partialContextCount,
        committedExperimentsCount: committedForSelectedContexts,
        completionStatus,
        selectionReason,
      };
    };

    const availableBySplit: Record<ExperimentDatasetSplit, number> = {
      development: 0,
      validation: 0,
      held_out: 0,
    };
    for (const m of cat.models) availableBySplit[m.datasetSplit]++;

    const allowedSet = new Set(allowedSplits);
    const poolForPurpose = cat.models.filter((m) => allowedSet.has(m.datasetSplit));
    const warnings: string[] = [];

    // Filter to models that fit at least 1 selected eligible context before smart picking
    const fitPool = poolForPurpose.filter((m) => {
      const bb = m.geometry.fundamentals.boundingBoxMm;
      return eligibleContexts.some(
        (ctx) =>
          bb.x <= ctx.buildVolumeMm.x &&
          bb.y <= ctx.buildVolumeMm.y &&
          bb.z <= ctx.buildVolumeMm.z &&
          bb.z >= Math.max(0.2, ctx.nozzleDiameterMm * 0.5),
      );
    });

    if (
      selectionMode === 'smart' &&
      req.requestedModelCount &&
      req.requestedModelCount > fitPool.length &&
      fitPool.length > 0
    ) {
      warnings.push(
        `Đã yêu cầu ${req.requestedModelCount} STL nhưng split "${purposeMode}" hiện chỉ có ${fitPool.length} STL hợp lệ tương thích (hệ thống giữ nguyên dataset split đã pin, không trộn split khác).`,
      );
    }

    let chosenPairs: Array<{ model: DiscoveredModelRecord; reason: string }>;
    if (selectionMode === 'manual') {
      const manualSet = new Set(req.manualModelHashes ?? []);
      chosenPairs = poolForPurpose
        .filter((m) => manualSet.has(m.stlSha256))
        .map((m) => ({ model: m, reason: 'user manual selection' }));
      if ((req.manualModelHashes?.length ?? 0) > chosenPairs.length) {
        warnings.push(
          'Một số STL chọn thủ công thuộc split khác với mục đích thực nghiệm hiện tại nên đã được loại để đảm bảo cô lập split.',
        );
      }
    } else if (selectionMode === 'all') {
      chosenPairs = selectModelsSmart({
        candidates: fitPool,
        requestedCount: null,
        seed: selectionSeed,
        committedByModel: progress.totalCommittedByModel,
      });
    } else {
      chosenPairs = selectModelsSmart({
        candidates: fitPool,
        requestedCount: req.requestedModelCount ?? null,
        seed: selectionSeed,
        committedByModel: progress.totalCommittedByModel,
      });
    }

    const selectedModels = chosenPairs.map(({ model, reason }) => buildModelItem(model, reason));
    const allCatalogModels = cat.models.map((m) => buildModelItem(m, 'catalog'));

    // Build exact compatible model × context cells!
    const cells: PlannedCellItem[] = [];
    const excludedSamples: Array<{ filename: string; contextId: string; reasons: string[] }> = [];
    let excludedIncompatibilitiesCount = 0;

    for (const { model } of chosenPairs) {
      const bb = model.geometry.fundamentals.boundingBoxMm;
      for (const ctx of eligibleContexts) {
        const cellReasons: string[] = [];
        if (bb.x > ctx.buildVolumeMm.x || bb.y > ctx.buildVolumeMm.y || bb.z > ctx.buildVolumeMm.z) {
          cellReasons.push(
            `Model (${bb.x.toFixed(1)}×${bb.y.toFixed(1)}×${bb.z.toFixed(1)}mm) vượt khổ in ${ctx.exactModel} (${ctx.buildVolumeMm.x}×${ctx.buildVolumeMm.y}×${ctx.buildVolumeMm.z}mm).`,
          );
        }
        if (bb.z < Math.max(0.2, ctx.nozzleDiameterMm * 0.5)) {
          cellReasons.push(
            `Chiều cao Z (${bb.z.toFixed(2)}mm) nhỏ hơn ngưỡng tối thiểu cho nozzle ${ctx.nozzleDiameterMm}mm.`,
          );
        }
        if (cellReasons.length > 0) {
          excludedIncompatibilitiesCount++;
          if (excludedSamples.length < 30) {
            excludedSamples.push({
              filename: model.filename,
              contextId: ctx.contextId,
              reasons: cellReasons,
            });
          }
          continue;
        }

        const prev = progress.byCell.get(`${model.stlSha256}::${ctx.contextId}`);
        const committedCount = prev?.committed ?? 0;
        const baselineAlreadyCommitted = prev?.baselineDone ?? false;
        const cellCompleted = Boolean(prev?.modelCompleted || committedCount >= candidateBudgetCeiling);
        const attempted = Math.max(committedCount, prev?.executedAttempts ?? 0);
        const remainingNewBudget = cellCompleted ? 0 : Math.max(0, candidateBudgetCeiling - attempted);

        cells.push({
          cellId: `${model.modelId}::${ctx.contextId}`,
          modelHash: model.stlSha256,
          modelId: model.modelId,
          filename: model.filename,
          relativePath: model.relativePath,
          absolutePath: model.absolutePath,
          stlBytes: model.stlBytes,
          geometryFamilyId: model.geometryFamilyId,
          datasetSplit: model.datasetSplit,
          contextId: ctx.contextId,
          printerId: ctx.printerId,
          exactModel: ctx.exactModel,
          nozzleDiameterMm: ctx.nozzleDiameterMm,
          materialFamily: ctx.materialFamily,
          candidateBudgetCeiling,
          committedCount,
          remainingNewBudget,
          baselineAlreadyCommitted,
          cellCompleted,
        });
      }
    }

    const totalCandidateBudget = cells.reduce((s, c) => s + c.candidateBudgetCeiling, 0);
    const reusableCommittedExperiments = cells.reduce(
      (s, c) => s + Math.min(c.committedCount, c.candidateBudgetCeiling),
      0,
    );
    const plannedNewAttempts = cells.reduce((s, c) => s + c.remainingNewBudget, 0);
    const baselinesNeededCount = cells.filter((c) => !c.baselineAlreadyCommitted && !c.cellCompleted).length;
    const alreadyCompletedCellsCount = cells.filter((c) => c.cellCompleted).length;
    const remainingActiveCellsCount = cells.length - alreadyCompletedCellsCount;

    const globalOverride =
      typeof req.globalMaxAttemptsOverride === 'number' && req.globalMaxAttemptsOverride > 0
        ? Math.floor(req.globalMaxAttemptsOverride)
        : null;
    const remainingAllowedByGlobalCap =
      globalOverride !== null
        ? Math.max(0, globalOverride - reusableCommittedExperiments)
        : plannedNewAttempts;
    const effectiveAttemptsLimit = Math.min(plannedNewAttempts, remainingAllowedByGlobalCap);
    const truncatedByGlobalCap = globalOverride !== null && remainingAllowedByGlobalCap < plannedNewAttempts;
    const estimatedUncoveredCellsIfCapped =
      truncatedByGlobalCap && effectiveAttemptsLimit < baselinesNeededCount
        ? baselinesNeededCount - effectiveAttemptsLimit
        : 0;

    if (truncatedByGlobalCap) {
      warnings.push(
        `Giới hạn tổng thủ công (${globalOverride}) thấp hơn số lượt mới dự kiến (${plannedNewAttempts}). Scheduler sẽ ưu tiên phủ baseline đa dạng trước; khoảng ${estimatedUncoveredCellsIfCapped} cell có thể chưa có baseline.`,
      );
    }
    if (blockedContexts.length > 0) {
      warnings.push(
        `${blockedContexts.length} context bị giữ trạng thái blocked theo Authoritative Profile Registry (không fallback profile máy khác).`,
      );
    }
    if (eligibleContexts.length === 0) {
      warnings.push('Chưa có tổ hợp máy in / nozzle / vật liệu hợp lệ nào được chọn.');
    }
    if (selectedModels.length === 0) {
      warnings.push(
        `Chưa có STL hợp lệ nào khả dụng cho mục đích "${purposeMode}". Hãy copy file .stl vào models/ và bấm Quét thư viện.`,
      );
    }

    // Honest runtime estimation (ZERO fake ETA when uncalibrated!)
    const measuredRate =
      typeof opts?.measuredThroughputExpPerMin === 'number' && opts.measuredThroughputExpPerMin > 0
        ? opts.measuredThroughputExpPerMin
        : null;
    const runtimeCalibrated = measuredRate !== null;
    const estimatedRuntimeMinSec =
      measuredRate && effectiveAttemptsLimit > 0
        ? Math.round((effectiveAttemptsLimit / (measuredRate * 1.25)) * 60)
        : null;
    const estimatedRuntimeMaxSec =
      measuredRate && effectiveAttemptsLimit > 0
        ? Math.round((effectiveAttemptsLimit / (measuredRate * 0.65)) * 60)
        : null;
    const runtimeUncertaintyNote = runtimeCalibrated
      ? `Ước lượng dựa trên tốc độ đo end-to-end gần nhất (~${measuredRate.toFixed(1)} exp/phút) kèm biên dao động theo độ phức tạp STL và cơ chế dừng sớm.`
      : 'Chưa có benchmark khớp engine, optimizer, VPQE và độ phức tạp STL; không dùng tốc độ fixture cũ để dự báo. Khi chạy, theo dõi tốc độ end-to-end của phiên hiện tại.';

    // Realistic MINIMAL storage range (~3.5–8 KB compressed ZIP per experiment, ~25–65 KB SQLite per experiment)
    const totalAfterRun = reusableCommittedExperiments + effectiveAttemptsLimit;
    const estimatedMinimalZipMinMb = Math.round(((totalAfterRun * 3.5) / 1024) * 100) / 100;
    const estimatedMinimalZipMaxMb = Math.round(((totalAfterRun * 8.5) / 1024) * 100) / 100;
    const estimatedSqliteWorkspaceMinMb = Math.round(((totalAfterRun * 25) / 1024) * 100) / 100;
    const estimatedSqliteWorkspaceMaxMb = Math.round(((totalAfterRun * 65) / 1024) * 100) / 100;

    const selectedFamilies = new Set(selectedModels.map((m) => m.geometryFamilyId));
    const selectedTagSet = new Set<GeometryProfileTag>();
    for (const m of selectedModels) for (const t of m.tags) selectedTagSet.add(t);

    const selectedPrinterIds = [...new Set(eligibleContexts.map((c) => c.printerId))];
    const selectedNozzleVariants = new Set(
      eligibleContexts.map((c) => `${c.printerId}:${c.nozzleDiameterMm}`),
    );
    const selectedMaterials = [...new Set(eligibleContexts.map((c) => c.materialFamily))];

    const planId = `plan_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const generatedAt = new Date().toISOString();
    const registryDigest = this.registry.getRegistryDigest();

    const plan: ExperimentPlanPreview = {
      schemaVersion: '2.0.0',
      planId,
      generatedAt,
      registryDigest,
      engineVersion: req.runtimeSettings?.engineVersion ?? 'OrcaSlicer 2.5.3',
      analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
      runnerVersion: OFFLINE_LAB_RUNNER_VERSION,
      requestSummary: {
        purposeMode,
        allowedSplits,
        ragEligiblePolicy:
          purposeMode === 'experience_collection'
            ? 'Chỉ sử dụng split development — kết quả đạt chuẩn đủ điều kiện đưa vào Experience RAG.'
            : purposeMode === 'validation'
              ? 'Chỉ sử dụng split validation — tuyệt đối không đưa vào Experience RAG.'
              : purposeMode === 'held_out'
                ? 'Chỉ sử dụng split held_out — đánh giá độc lập, tuyệt đối không đưa vào Experience RAG.'
                : 'Chạy toàn bộ thư viện (development / validation / held_out) với cơ chế cô lập split nghiêm ngặt.',
        selectionMode,
        requestedModelCount: req.requestedModelCount ?? null,
        selectionSeed,
        optimizationPreset,
        candidateBudgetCeiling,
        schedulingPolicy,
        baselineOnly: Boolean(req.baselineOnly),
        globalMaxAttemptsOverride: globalOverride,
      },
      librarySummary: {
        totalStlFilesFound: cat.catalogSummary.totals.totalStlFilesFound,
        validUniqueModels: cat.catalogSummary.totals.validUniqueModels,
        exactDuplicatesSkipped: cat.catalogSummary.totals.exactDuplicatesSkipped,
        invalidOrIncompatibleCount:
          cat.catalogSummary.totals.invalidModelsFailed + cat.catalogSummary.totals.printerIncompatibleModels,
        totalFamilies: cat.catalogSummary.modelFamilies.length,
        availableBySplit,
        availableForSelectedPurpose: poolForPurpose.length,
        completedModelsCount: allCatalogModels.filter((m) => m.completionStatus === 'completed').length,
        partialModelsCount: allCatalogModels.filter((m) => m.completionStatus === 'partial').length,
        pendingModelsCount: allCatalogModels.filter((m) => m.completionStatus === 'pending').length,
      },
      selectionSummary: {
        selectedModelCount: selectedModels.length,
        selectedFamilyCount: selectedFamilies.size,
        selectedModelHashes: selectedModels.map((m) => m.stlSha256),
        selectedGeometryTagsCovered: ALL_GEOMETRY_PROFILE_TAGS.filter((t) => selectedTagSet.has(t)),
        selectedModels,
        allCatalogModels,
      },
      hardwareMatrixSummary: {
        selectedPrinterIds,
        selectedPrintersCount: selectedPrinterIds.length,
        selectedNozzleVariantsCount: selectedNozzleVariants.size,
        selectedMaterials,
        eligibleContexts: eligibleContexts.map((c) => ({
          contextId: c.contextId,
          printerId: c.printerId,
          exactModel: c.exactModel,
          nozzleDiameterMm: c.nozzleDiameterMm,
          materialFamily: c.materialFamily,
          sourceTier: c.sourceProvenance.sourceTier,
        })),
        blockedContexts: blockedContexts.map((c) => ({
          contextId: c.contextId,
          printerId: c.printerId,
          exactModel: c.exactModel,
          nozzleDiameterMm: c.nozzleDiameterMm,
          materialFamily: c.materialFamily,
          blockReasons: c.blockReasons,
        })),
        excludedIncompatibilitiesCount,
        excludedSamples,
      },
      executionBudget: {
        compatibleCellsCount: cells.length,
        alreadyCompletedCellsCount,
        remainingActiveCellsCount,
        baselinesNeededCount,
        totalCandidateBudget,
        reusableCommittedExperiments,
        plannedNewAttempts,
        effectiveAttemptsLimit,
        truncatedByGlobalCap,
        estimatedUncoveredCellsIfCapped,
      },
      estimates: {
        runtimeCalibrated,
        measuredThroughputExpPerMin: measuredRate,
        estimatedRuntimeMinSec,
        estimatedRuntimeMaxSec,
        runtimeUncertaintyNote,
        estimatedMinimalZipMinMb,
        estimatedMinimalZipMaxMb,
        estimatedSqliteWorkspaceMinMb,
        estimatedSqliteWorkspaceMaxMb,
      },
      warnings,
      cells,
    };

    const snapshot: ImmutablePlanSnapshot = {
      plannedCells: cells.map(c => ({ modelHash: c.modelHash, contextId: c.contextId })),
      schemaVersion: '2.0.0',
      planId,
      createdAt: generatedAt,
      registryDigest,
      engineVersion: plan.engineVersion,
      analyzerVersion: plan.analyzerVersion,
      runnerVersion: plan.runnerVersion,
      globalSplitManifestId: cat.globalSplitManifestId,
      purposeMode,
      selectionMode,
      selectionSeed,
      optimizationPreset,
      candidateBudgetCeiling,
      schedulingPolicy,
      baselineOnly: Boolean(req.baselineOnly),
      globalMaxAttemptsOverride: globalOverride,
      selectedModelHashes: plan.selectionSummary.selectedModelHashes,
      selectedContextIds: eligibleContexts.map((c) => c.contextId),
      compatibleCellsCount: cells.length,
      totalCandidateBudget,
      plannedNewAttempts,
      effectiveAttemptsLimit,
    };

    return { plan, snapshot, modelsByHash };
  }

  persistImmutablePlanSnapshot(workspaceDir: string, snapshot: ImmutablePlanSnapshot): string {
    fs.mkdirSync(workspaceDir, { recursive: true });
    const outPath = path.join(workspaceDir, 'active-plan-snapshot.json');
    const tmp = `${outPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
    fs.renameSync(tmp, outPath);
    return outPath;
  }

  /** Helper returning the context SQLite directory name consistently across V1 and V2. */
  getContextWorkspaceDir(workspaceDir: string, contextId: string): string {
    return path.join(workspaceDir, 'contexts', sanitizeContextDirName(contextId));
  }
}
