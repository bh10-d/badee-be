import { evidenceEligibility } from './evidence-eligibility';
import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { PrismaService } from '../../database/prisma.service';
import type { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import {
  assignDatasetSplitByModelFamily,
  type ExperimentDatasetSplit,
} from '../experiments/experiment-contracts';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import {
  type CompactArtifactManifestEntry,
  type CompactExperimentRow,
  type CompactKnowledgeReferenceSummary,
  type CompactModelResultSummary,
  type CompactResultManifest,
  CompactResultManifestSchema,
} from './offline-lab-contracts';
import {
  type PortableZipEntry,
  readPortableZipFile,
  sanitizePortableZipPath,
  sha256Buffer,
  verifyChecksumsManifest,
} from './portable-zip.util';

/**
 * Host Result Package Importer (Phase 11 Addendum — Section 8).
 *
 * Imports compact `experiment-results.zip` packages produced by one or more Portable Offline Labs
 * back into Host PostgreSQL (`VirtualExperimentRecord`) & Host Artifact Storage.
 *
 * Strict Non-Negotiable Safety & Integrity Guarantees:
 *  1. Validates manifest schema & EVERY file checksum against `checksums.sha256`.
 *  2. Verifies engine/analyzer version compatibility.
 *  3. Resolves content-addressed model/config/knowledge references (quarantines dangling refs).
 *  4. Deduplicates idempotently via immutable `reproducibilityKey` (skips exact duplicates;
 *     quarantines conflicting payloads with the same key).
 *  5. Enforces `physicalQcStatus === 'UNKNOWN'` and deterministic `datasetSplit` anti-tampering.
 *  6. Transactional DB import (`prisma.$transaction`).
 *  7. NEVER overwrites `PrinterTunedProfile` (calibrations), `PrintKnowledgeEntry`, or production profiles!
 *  8. NEVER upgrades virtual experiments into physical verified knowledge!
 */

export interface ImportResultPackageRequest {
  resultZipPath: string;
  /** Optional quarantine output folder for corrupted/incompatible/conflicted records */
  quarantineDir?: string;
  /** Optional host artifact storage for retained `.gcode.gz` verification & persistence */
  artifactStorage?: ExperimentArtifactStorageService | null;
  /** Optional override for allowed engine/analyzer version prefixes */
  compatibleEnginePrefixes?: string[];
  compatibleAnalyzerPrefixes?: string[];
  /** Enforce deterministic split check against modelFamily (default true unless package used explicit split testing) */
  verifyDeterministicSplit?: boolean;
}

export interface QuarantinedRecordEntry {
  experimentId: string | null;
  reproducibilityKey: string | null;
  category: 'corrupted' | 'incompatible_version' | 'invalid_provenance' | 'conflict' | 'security_violation';
  reason: string;
  rawRecord?: unknown;
}

export interface ImportResultPackageReport {
  ok: boolean;
  importId: string;
  resultZipPath: string;
  packageId: string | null;
  batchId: string | null;
  runnerMachineId: string | null;
  isPartialExport: boolean;
  packageChecksumValid: boolean;
  imported: number;
  skipped: number;
  conflicted: number;
  crossBatchSplitConflicts?: number;
  incompleteEffectiveCount?: number;
  rejected: number;
  quarantined: number;
  retainedGcodesImported: number;
  retainedGcodesSkipped: number;
  /** Model hashes absent from host STL artifact storage (must be archived/imported separately if host replay is desired) */
  missingHostStlHashes: Array<{ modelHash: string; modelId: string; filename: string }>;
  quarantineReportPath: string | null;
  quarantinedRecords: QuarantinedRecordEntry[];
  warnings: string[];
  durationMs: number;
}

/** Optional in-memory store for pure unit tests when PrismaService is omitted */
export interface InMemoryImportedRecordStore {
  byReproKey: Map<
    string,
    {
      id: string;
      normalizedToolpathHash: string | null;
      sliceFailureReason: string | null;
      datasetSplit: ExperimentDatasetSplit;
      row: CompactExperimentRow;
    }
  >;
}

const DEFAULT_COMPATIBLE_ENGINE_PREFIXES = ['OrcaSlicer 2.3', 'OrcaSlicer 2.5.3'];
const DEFAULT_COMPATIBLE_ANALYZER_PREFIXES = ['2.'];

@Injectable()
export class ResultPackageImporterService {
  constructor(@Optional() private readonly prisma?: PrismaService) {}

  async importResultPackage(
    req: ImportResultPackageRequest,
    memoryStore?: InMemoryImportedRecordStore,
  ): Promise<ImportResultPackageReport> {
    const startedAt = Date.now();
    const importId = `imp_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const quarantinedRecords: QuarantinedRecordEntry[] = [];
    const warnings: string[] = [];

    const writeQuarantine = (manifestInfo?: Partial<CompactResultManifest>): string | null => {
      if (!req.quarantineDir || quarantinedRecords.length === 0) return null;
      fs.mkdirSync(req.quarantineDir, { recursive: true });
      const qPath = path.join(req.quarantineDir, `${importId}_quarantine.json`);
      fs.writeFileSync(
        qPath,
        JSON.stringify(
          {
            importId,
            importedAt: new Date().toISOString(),
            resultZipPath: req.resultZipPath,
            packageId: manifestInfo?.packageId ?? null,
            batchId: manifestInfo?.batchId ?? null,
            runnerMachineId: manifestInfo?.runnerMachineId ?? null,
            quarantinedCount: quarantinedRecords.length,
            records: quarantinedRecords,
          },
          null,
          2,
        ),
        'utf8',
      );
      return qPath;
    };

    const failPackage = (
      category: QuarantinedRecordEntry['category'],
      reason: string,
      checksumValid: boolean,
      manifest?: Partial<CompactResultManifest>,
    ): ImportResultPackageReport => {
      quarantinedRecords.push({
        experimentId: null,
        reproducibilityKey: null,
        category,
        reason,
      });
      const qPath = writeQuarantine(manifest);
      return {
        ok: false,
        importId,
        resultZipPath: req.resultZipPath,
        packageId: manifest?.packageId ?? null,
        batchId: manifest?.batchId ?? null,
        runnerMachineId: manifest?.runnerMachineId ?? null,
        isPartialExport: Boolean(manifest?.isPartialExport),
        packageChecksumValid: checksumValid,
        imported: 0,
        skipped: 0,
        conflicted: 0,
        rejected: 1,
        quarantined: quarantinedRecords.length,
        retainedGcodesImported: 0,
        retainedGcodesSkipped: 0,
        missingHostStlHashes: [],
        quarantineReportPath: qPath,
        quarantinedRecords,
        warnings,
        durationMs: Date.now() - startedAt,
      };
    };

    // 1. Read & verify ZIP safely
    if (!fs.existsSync(req.resultZipPath)) {
      return failPackage('corrupted', `Result package file not found: ${req.resultZipPath}`, false);
    }

    let entries: PortableZipEntry[];
    try {
      entries = readPortableZipFile(req.resultZipPath);
    } catch (err) {
      return failPackage('corrupted', `Failed to read ZIP archive: ${(err as Error).message}`, false);
    }

    // 2. Verify SHA-256 checksums for EVERY single file inside archive!
    const checksumRes = verifyChecksumsManifest(entries);
    if (!checksumRes.valid) {
      const detail = [
        checksumRes.missingFiles.length > 0 ? `missing=[${checksumRes.missingFiles.join(',')}]` : '',
        checksumRes.mismatchedFiles.length > 0
          ? `mismatched=[${checksumRes.mismatchedFiles.map((m) => m.file).join(',')}]`
          : '',
        checksumRes.unexpectedFiles.length > 0 ? `unexpected=[${checksumRes.unexpectedFiles.join(',')}]` : '',
      ]
        .filter(Boolean)
        .join('; ');
      return failPackage('corrupted', `Package SHA-256 checksum verification failed: ${detail}`, false);
    }

    const entryMap = new Map<string, Buffer>();
    for (const e of entries) {
      entryMap.set(sanitizePortableZipPath(e.name), e.data);
    }

    // 3. Parse & validate manifest.json schema
    const manifestBuf = entryMap.get('manifest.json');
    if (!manifestBuf) {
      return failPackage('corrupted', 'Missing manifest.json', true);
    }
    let manifest: CompactResultManifest;
    try {
      const parsed = JSON.parse(manifestBuf.toString('utf8'));
      manifest = CompactResultManifestSchema.parse(parsed) as CompactResultManifest;
    } catch (err) {
      return failPackage('corrupted', `Invalid manifest.json schema: ${(err as Error).message}`, true);
    }

    // 4. Verify engine & analyzer version compatibility
    const engPrefixes = req.compatibleEnginePrefixes ?? DEFAULT_COMPATIBLE_ENGINE_PREFIXES;
    const anaPrefixes = req.compatibleAnalyzerPrefixes ?? DEFAULT_COMPATIBLE_ANALYZER_PREFIXES;
    if (manifest.pinnedVersions.engineVersion !== 'MIXED_PER_RECORD' && !engPrefixes.some((p) => manifest.pinnedVersions.engineVersion.startsWith(p))) {
      return failPackage(
        'incompatible_version',
        `Incompatible engineVersion "${manifest.pinnedVersions.engineVersion}" (expected prefixes: ${engPrefixes.join(', ')})`,
        true,
        manifest,
      );
    }
    if (manifest.pinnedVersions.analyzerVersion !== 'MIXED_PER_RECORD' && !anaPrefixes.some((p) => manifest.pinnedVersions.analyzerVersion.startsWith(p))) {
      return failPackage(
        'incompatible_version',
        `Incompatible analyzerVersion "${manifest.pinnedVersions.analyzerVersion}" (expected prefixes: ${anaPrefixes.join(', ')})`,
        true,
        manifest,
      );
    }

    // 5. Load models, config-snapshots, knowledge-references, artifact-manifest & experiments.jsonl.gz
    let modelsList: CompactModelResultSummary[];
    let knowledgeRefs: CompactKnowledgeReferenceSummary;
    let artifactManifest: CompactArtifactManifestEntry[];
    let experimentRows: CompactExperimentRow[];
    const configSnapshotsByHash = new Map<string, unknown>();

    try {
      const modelsBuf = entryMap.get(manifest.files.models);
      const knowBuf = entryMap.get(manifest.files.knowledgeReferences);
      const artBuf = entryMap.get(manifest.files.artifactManifest);
      const expGzBuf = entryMap.get(manifest.files.experiments);
      if (!modelsBuf || !knowBuf || !artBuf || !expGzBuf) {
        return failPackage('corrupted', 'Missing required result archive payload files', true, manifest);
      }
      modelsList = JSON.parse(modelsBuf.toString('utf8')) as CompactModelResultSummary[];
      knowledgeRefs = JSON.parse(knowBuf.toString('utf8')) as CompactKnowledgeReferenceSummary;
      artifactManifest = JSON.parse(artBuf.toString('utf8')) as CompactArtifactManifestEntry[];

      const expJsonl = gunzipSync(expGzBuf).toString('utf8');
      experimentRows = expJsonl
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CompactExperimentRow);

      for (const [entryPath, data] of entryMap.entries()) {
        if (entryPath.startsWith('config-snapshots/') && entryPath.endsWith('.json')) {
          const hashKey = path.basename(entryPath, '.json');
          configSnapshotsByHash.set(hashKey, JSON.parse(data.toString('utf8')));
        }
      }
    } catch (err) {
      return failPackage(
        'corrupted',
        `Failed to parse result package contents: ${(err as Error).message}`,
        true,
        manifest,
      );
    }

    const modelsByHash = new Map<string, CompactModelResultSummary>();
    for (const m of modelsList) {
      modelsByHash.set(m.stlSha256, m);
    }
    const validKnowledgeIds = new Set(knowledgeRefs.referencedEntries.map((k) => k.knowledgeId));

    // 6. Validate each experiment record individually (quarantine bad/tampered records cleanly!)
    const validatedToPersist: Array<{
      row: CompactExperimentRow;
      modelSummary: CompactModelResultSummary;
      geometryFeatureVector: CompactModelResultSummary['geometryFeatureVector'];
      baselineConfig: unknown;
      requestedConfig: unknown;
      effectiveConfig: unknown;
      printContext: unknown;
      sceneSnapshot: unknown;
      storedGcodePath: string | null;
    }> = [];
    let rejected = 0;

    for (const row of experimentRows) {
      // Security & Scientific Integrity Check #1: physicalQcStatus MUST ALWAYS BE UNKNOWN!
      if ((row.physicalQcStatus as string) !== 'UNKNOWN') {
        rejected++;
        quarantinedRecords.push({
          experimentId: row.experimentId ?? null,
          reproducibilityKey: row.reproducibilityKey ?? null,
          category: 'security_violation',
          reason: `Virtual experiment attempted non-UNKNOWN physicalQcStatus="${String(row.physicalQcStatus)}" — virtual results can NEVER be upgraded to physical QC on import!`,
          rawRecord: row,
        });
        continue;
      }

      const observedEngine = row.measurementReport?.metadata?.slicerName?.match(/^OrcaSlicer \d+\.\d+\.\d+/)?.[0];
      if (row.lifecycleStatus === 'effective' && (!observedEngine || observedEngine !== row.engineVersion)) {
        rejected++;
        quarantinedRecords.push({ experimentId: row.experimentId, reproducibilityKey: row.reproducibilityKey, category: 'invalid_provenance', reason: 'Unverified or conflicting G-code engine identity; historical evidence must not be relabeled', rawRecord: row });
        continue;
      }

      // Check #2: Engine/Analyzer version per-record provenance
      if (
        !engPrefixes.some((p) => String(row.engineVersion || '').startsWith(p)) ||
        !anaPrefixes.some((p) => String(row.analyzerVersion || '').startsWith(p))
      ) {
        rejected++;
        quarantinedRecords.push({
          experimentId: row.experimentId,
          reproducibilityKey: row.reproducibilityKey,
          category: 'incompatible_version',
          reason: `Record engine="${row.engineVersion}" / analyzer="${row.analyzerVersion}" incompatible with host policy.`,
          rawRecord: row,
        });
        continue;
      }

      // Check #3: Resolve Model + Geometry Snapshot reference (supports multi-nozzle geometry snapshots in config-snapshots/)
      const modelSummary = modelsByHash.get(row.modelHash);
      const resolvedGeometry =
        modelSummary && modelSummary.geometrySnapshotHash === row.geometrySnapshotHash
          ? modelSummary.geometryFeatureVector
          : (configSnapshotsByHash.get(row.geometrySnapshotHash) as
              | CompactModelResultSummary['geometryFeatureVector']
              | undefined);
      if (!modelSummary || !resolvedGeometry) {
        rejected++;
        quarantinedRecords.push({
          experimentId: row.experimentId,
          reproducibilityKey: row.reproducibilityKey,
          category: 'invalid_provenance',
          reason: `Unresolved model/geometry reference for modelHash="${row.modelHash}" geometrySnapshotHash="${row.geometrySnapshotHash}".`,
          rawRecord: row,
        });
        continue;
      }

      // Check #4: Resolve deduplicated Config, Resolved, Effective, Scene & PrintContext snapshots (Hard Referential Integrity Gate!)
      const baselineConfig = configSnapshotsByHash.get(row.baselineConfigHash);
      const requestedConfig = configSnapshotsByHash.get(row.requestedConfigHash);
      const resolvedConfig = configSnapshotsByHash.get(row.resolvedConfigHash);
      const printContext = configSnapshotsByHash.get(row.printContextHash);
      const effectiveConfig = row.effectiveConfigHash
        ? configSnapshotsByHash.get(row.effectiveConfigHash)
        : null;
      const sceneSnapshot = row.sceneSnapshotHash
        ? (configSnapshotsByHash.get(row.sceneSnapshotHash) ?? null)
        : null;

      const missingEffective = Boolean(row.effectiveConfigHash && !effectiveConfig);
      const missingScene = Boolean(row.sceneSnapshotHash && !sceneSnapshot);

      if (
        !baselineConfig ||
        !requestedConfig ||
        !resolvedConfig ||
        !printContext ||
        missingEffective ||
        missingScene
      ) {
        rejected++;
        quarantinedRecords.push({
          experimentId: row.experimentId,
          reproducibilityKey: row.reproducibilityKey,
          category: 'invalid_provenance',
          reason: `Missing config/context snapshot hash reference (baseline=${Boolean(baselineConfig)}, requested=${Boolean(requestedConfig)}, resolved=${Boolean(resolvedConfig)}, context=${Boolean(printContext)}, effectiveMissing=${missingEffective}, sceneMissing=${missingScene}).`,
          rawRecord: row,
        });
        continue;
      }

      // Check #5: Validate dataset split consistency (prevents held_out / validation spoofing into development!)
      if (!['development', 'validation', 'held_out'].includes(row.datasetSplit)) {
        rejected++;
        quarantinedRecords.push({
          experimentId: row.experimentId,
          reproducibilityKey: row.reproducibilityKey,
          category: 'invalid_provenance',
          reason: `Invalid datasetSplit="${String(row.datasetSplit)}".`,
          rawRecord: row,
        });
        continue;
      }
      if (req.verifyDeterministicSplit !== false) {
        const expectedSplit = assignDatasetSplitByModelFamily(row.modelFamily || row.modelHash);
        if (row.datasetSplit !== expectedSplit && modelSummary.datasetSplit !== row.datasetSplit) {
          rejected++;
          quarantinedRecords.push({
            experimentId: row.experimentId,
            reproducibilityKey: row.reproducibilityKey,
            category: 'security_violation',
            reason: `Dataset split mismatch: row claims "${row.datasetSplit}" vs model "${modelSummary.datasetSplit}" / deterministic "${expectedSplit}".`,
            rawRecord: row,
          });
          continue;
        }
      }

      // Check #6: Knowledge references consistency warning
      for (const kid of row.knowledgeReferenceIds ?? []) {
        if (!validKnowledgeIds.has(kid)) {
          warnings.push(
            `Experiment "${row.experimentId}" referenced knowledgeId "${kid}" absent from knowledge-references.json`,
          );
        }
      }

      // Check #7: Verify retained G-code artifact if declared
      const storedGcodePath: string | null = null;
      if (row.gcodeRetainedInPackage && row.gcodePackagePath) {
        const gzBuf = entryMap.get(sanitizePortableZipPath(row.gcodePackagePath));
        if (!gzBuf) {
          rejected++;
          quarantinedRecords.push({
            experimentId: row.experimentId,
            reproducibilityKey: row.reproducibilityKey,
            category: 'corrupted',
            reason: `Declared retained G-code "${row.gcodePackagePath}" missing from archive.`,
            rawRecord: row,
          });
          continue;
        }
        if (row.gcodeArtifactHash) {
          const rawGcode = gunzipSync(gzBuf);
          const actualSha = sha256Buffer(rawGcode);
          if (actualSha !== row.gcodeArtifactHash) {
            rejected++;
            quarantinedRecords.push({
              experimentId: row.experimentId,
              reproducibilityKey: row.reproducibilityKey,
              category: 'corrupted',
              reason: `G-code SHA-256 mismatch for "${row.gcodePackagePath}": expected=${row.gcodeArtifactHash}, actual=${actualSha}.`,
              rawRecord: row,
            });
            continue;
          }
        }
      }

      const effObj = effectiveConfig as Record<string, any> | null;
      const verifiedCompleteness = evidenceEligibility(
        row,
        effObj?.vpqeSummary ?? row.vpqeSummary,
        effObj?.v3Evaluation ?? row.v3Evaluation,
        true,
      );
      row.measurementCompleteness = verifiedCompleteness;
      row.ragEligible = verifiedCompleteness.ragEligible && row.countsAsUniqueExperiment;
      validatedToPersist.push({
        row,
        modelSummary,
        geometryFeatureVector: resolvedGeometry,
        baselineConfig,
        requestedConfig,
        effectiveConfig,
        printContext,
        sceneSnapshot,
        storedGcodePath,
      });
    }

    // Cross-check referenced baseline/parent VPQE completeness across the imported package
    const importedVpqeComplete = new Map<string, boolean>();
    for (const item of validatedToPersist) {
      const eff = item.effectiveConfig as Record<string, any> | null;
      const vpqe = (eff?.vpqeSummary ?? item.row.vpqeSummary) as Record<string, any> | null | undefined;
      const ok =
        (!item.row.optimizerVersion.startsWith('3.') && !item.row.optimizerVersion.startsWith('4.')) ||
        Boolean(
          vpqe &&
            !vpqe.skippedReason &&
            vpqe.surface?.status === 'complete_for_scope' &&
            vpqe.support?.status === 'complete_for_scope',
        );
      importedVpqeComplete.set(item.row.experimentId, ok);
    }
    for (const item of validatedToPersist) {
      if ((!item.row.optimizerVersion.startsWith('3.') && !item.row.optimizerVersion.startsWith('4.')) || item.row.roundIndex <= 0) continue;
      const eff = item.effectiveConfig as Record<string, any> | null;
      const v3Eval = (eff?.v3Evaluation ?? item.row.v3Evaluation) as Record<string, any> | null | undefined;
      const parentId = v3Eval?.parentExperimentId;
      const baseId = v3Eval?.baselineExperimentId;
      const refMissing =
        (parentId && importedVpqeComplete.has(parentId) && !importedVpqeComplete.get(parentId)) ||
        (baseId && importedVpqeComplete.has(baseId) && !importedVpqeComplete.get(baseId));
      if (refMissing) {
        const recheck = evidenceEligibility(item.row, eff?.vpqeSummary ?? item.row.vpqeSummary, v3Eval, false);
        item.row.measurementCompleteness = recheck;
        item.row.ragEligible = false;
      }
    }

    // 7. Import retained G-codes into Host ExperimentArtifactStorageService (deduplicated & hash-verified)
    let retainedGcodesImported = 0;
    let retainedGcodesSkipped = 0;
    const artifactPathByHash = new Map<string, string>();
    if (req.artifactStorage) {
      for (const art of artifactManifest) {
        if (!art.retainedInPackage || !art.packagePath || art.kind !== 'gcode_gz') continue;
        const gzBuf = entryMap.get(sanitizePortableZipPath(art.packagePath));
        if (!gzBuf) continue;
        const rawGcode = gunzipSync(gzBuf).toString('utf8');
        const stored = req.artifactStorage.storeGcode(rawGcode);
        artifactPathByHash.set(stored.sha256, stored.relativePath);
        if (stored.deduplicatedHit) retainedGcodesSkipped++;
        else retainedGcodesImported++;
      }
    }

    // Check whether Host STL artifact storage has each imported model's STL hash (Section 9)
    const missingHostStlHashes: Array<{ modelHash: string; modelId: string; filename: string }> = [];
    if (req.artifactStorage) {
      for (const m of modelsList) {
        const expectedStlPath = path.join(
          req.artifactStorage.getRootDir(),
          'stl',
          m.stlSha256.slice(0, 2),
          `${m.stlSha256}.stl`,
        );
        if (!fs.existsSync(expectedStlPath)) {
          missingHostStlHashes.push({
            modelHash: m.stlSha256,
            modelId: m.modelId,
            filename: m.filename,
          });
        }
      }
      if (missingHostStlHashes.length > 0) {
        warnings.push(
          `${missingHostStlHashes.length} model STL(s) not yet present in host artifact storage — import or store those STL files separately if future host re-slicing is required.`,
        );
      }
    }

    // 8. Transactional DB Import (idempotent by `reproducibilityKey` + Cross-Batch Family/Split Conflict Guard!)
    let imported = 0;
    let skipped = 0;
    let conflicted = 0;
    let crossBatchSplitConflicts = 0;
    let incompleteEffectiveCount = 0;

    if (this.prisma) {
      await this.prisma.$transaction(
        async (tx) => {
          const allModelHashes = [...new Set(validatedToPersist.map((v) => v.row.modelHash))];
          const allModelFamilies = [...new Set(validatedToPersist.map((v) => v.row.modelFamily))];
          const existingModelAnchors = await tx.virtualExperimentRecord.findMany({
            where: {
              OR: [{ modelHash: { in: allModelHashes } }, { modelFamily: { in: allModelFamilies } }],
            },
            select: {
              modelHash: true,
              modelFamily: true,
              datasetSplit: true,
              batchId: true,
            },
          });
          const anchorByModelHash = new Map<
            string,
            { modelFamily: string; datasetSplit: string; batchId: string | null }
          >();
          const anchorSplitByFamily = new Map<string, { datasetSplit: string; batchId: string | null }>();
          for (const a of existingModelAnchors) {
            if (!anchorByModelHash.has(a.modelHash)) {
              anchorByModelHash.set(a.modelHash, {
                modelFamily: a.modelFamily,
                datasetSplit: a.datasetSplit,
                batchId: a.batchId,
              });
            }
            if (!anchorSplitByFamily.has(a.modelFamily)) {
              anchorSplitByFamily.set(a.modelFamily, {
                datasetSplit: a.datasetSplit,
                batchId: a.batchId,
              });
            }
          }

          const existingReproRows =
            validatedToPersist.length > 0
              ? await tx.virtualExperimentRecord.findMany({
                  where: {
                    reproducibilityKey: {
                      in: [...new Set(validatedToPersist.map((v) => v.row.reproducibilityKey))],
                    },
                  },
                  select: {
                    id: true,
                    reproducibilityKey: true,
                    datasetSplit: true,
                    sliceFailureReason: true,
                    gcodeSha256: true,
                    normalizedToolpathHash: true,
                  },
                })
              : [];
          const existingByReproKey = new Map(existingReproRows.map((r) => [r.reproducibilityKey, r]));
          const rowsToInsert: Prisma.VirtualExperimentRecordCreateManyInput[] = [];
          const queuedReproKeys = new Set<string>();

          for (const item of validatedToPersist) {
            const {
              row,
              geometryFeatureVector,
              baselineConfig,
              requestedConfig,
              effectiveConfig,
              printContext,
              sceneSnapshot,
            } = item;

            const existing = existingByReproKey.get(row.reproducibilityKey);

            if (existing) {
              // Check whether existing record matches cleanly (idempotent skip) or conflicts!
              const normMatch =
                !existing.normalizedToolpathHash ||
                !row.normalizedToolpathHash ||
                existing.normalizedToolpathHash === row.normalizedToolpathHash;
              const splitMatch = existing.datasetSplit === row.datasetSplit;
              const failMatch = Boolean(existing.sliceFailureReason) === Boolean(row.sliceFailureReason);

              if (normMatch && splitMatch && failMatch) {
                skipped++;
                continue;
              }
              conflicted++;
              quarantinedRecords.push({
                experimentId: row.experimentId,
                reproducibilityKey: row.reproducibilityKey,
                category: 'conflict',
                reason: `ReproducibilityKey conflict with existing DB record "${existing.id}" (normMatch=${normMatch}, splitMatch=${splitMatch}, failMatch=${failMatch}). Existing record preserved.`,
                rawRecord: row,
              });
              continue;
            }

            if (queuedReproKeys.has(row.reproducibilityKey)) {
              skipped++;
              continue;
            }

            // Cross-Batch Integrity Check (Phase 11.2 Final Gate — Section 4):
            const hashAnchor = anchorByModelHash.get(row.modelHash);
            if (
              hashAnchor &&
              (hashAnchor.datasetSplit !== row.datasetSplit || hashAnchor.modelFamily !== row.modelFamily)
            ) {
              conflicted++;
              crossBatchSplitConflicts++;
              quarantinedRecords.push({
                experimentId: row.experimentId,
                reproducibilityKey: row.reproducibilityKey,
                category: 'conflict',
                reason: `Cross-batch model conflict for modelHash="${row.modelHash}": incoming (family="${row.modelFamily}", split="${row.datasetSplit}") conflicts with prior batch "${hashAnchor.batchId ?? 'unknown'}" (family="${hashAnchor.modelFamily}", split="${hashAnchor.datasetSplit}").`,
                rawRecord: row,
              });
              continue;
            }
            const famAnchor = anchorSplitByFamily.get(row.modelFamily);
            if (famAnchor && famAnchor.datasetSplit !== row.datasetSplit) {
              conflicted++;
              crossBatchSplitConflicts++;
              quarantinedRecords.push({
                experimentId: row.experimentId,
                reproducibilityKey: row.reproducibilityKey,
                category: 'security_violation',
                reason: `Cross-batch family split leakage for modelFamily="${row.modelFamily}": incoming split="${row.datasetSplit}" conflicts with prior batch "${famAnchor.batchId ?? 'unknown'}" split="${famAnchor.datasetSplit}".`,
                rawRecord: row,
              });
              continue;
            }

            const completeness = validateMeasurementCompleteness({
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
            if (completeness.applicable && !completeness.complete) {
              incompleteEffectiveCount++;
              warnings.push(
                `Experiment "${row.experimentId}" is effective but incomplete (${completeness.missingCriticalMetrics.join(', ')}) — marked ragEligible=false.`,
              );
            }

            const resolvedGcodePath = row.gcodeArtifactHash
              ? (artifactPathByHash.get(row.gcodeArtifactHash) ?? row.gcodePackagePath)
              : null;

            const enrichedMeasurement = row.measurementReport
              ? {
                  ...row.measurementReport,
                  ...(row.timeAttribution ? { timeAttribution: row.timeAttribution } : {}),
                  measurementCompleteness: completeness,
                }
              : undefined;

            rowsToInsert.push({
              id: row.experimentId,
              batchId: row.batchId,
              modelId: row.modelId,
              modelHash: row.modelHash,
              modelFamily: row.modelFamily,
              modelLicense: row.modelLicense,
              modelSource: row.modelSource,
              datasetSplit: row.datasetSplit,
              geometryFeatureJson: geometryFeatureVector as unknown as Prisma.InputJsonValue,
              printContextJson: printContext as Prisma.InputJsonValue,
              baselineConfigJson: baselineConfig as Prisma.InputJsonValue,
              requestedConfigJson: requestedConfig as Prisma.InputJsonValue,
              effectiveConfigJson: effectiveConfig ? (effectiveConfig as Prisma.InputJsonValue) : undefined,
              candidateProposalJson: {
                candidateId: row.candidateId,
                archetype: row.archetype,
                strategy: row.strategy,
                roundIndex: row.roundIndex,
                lifecycleStatus: row.lifecycleStatus,
                countsAsUniqueExperiment: row.countsAsUniqueExperiment,
                outcomeClassification: row.outcomeClassification ?? null,
                knowledgeReferenceIds: row.knowledgeReferenceIds,
                evidenceIds: row.evidenceIds,
                parameterChanges: row.parameterChanges,
                patchProvenanceDiffs: row.patchProvenanceDiffs ?? [],
                authoritativeContextId: row.authoritativeContextId ?? null,
                benchmarkMode: row.benchmarkMode ?? 'UNSPECIFIED',
                filamentProfileIdentity: row.filamentProfileIdentity ?? null,
                measurementCompleteness: row.measurementCompleteness ?? completeness,
                ragEligible: row.ragEligible === true,
                sceneSnapshotHash: row.sceneSnapshotHash ?? null,
                sceneSnapshot: sceneSnapshot ?? null,
                localFineZVerification: row.localFineZVerification ?? null,
                importedFromRunnerMachine: manifest.runnerMachineId,
                importedPackageId: manifest.packageId,
              } as unknown as Prisma.InputJsonValue,
              parentCandidateId: row.parentCandidateId ? row.parentCandidateId.slice(0, 64) : null,
              candidateHash: row.candidateHash,
              reproducibilityKey: row.reproducibilityKey,
              engineVersion: row.engineVersion,
              analyzerVersion: row.analyzerVersion,
              optimizerVersion: row.optimizerVersion,
              knowledgeSnapshotVersion: row.knowledgeSnapshotVersion,
              retrievalVersion: row.retrievalVersion,
              aiModelVersion: row.aiModelVersion,
              randomSeed: row.randomSeed,
              gcodeArtifactPath: resolvedGcodePath,
              gcodeSha256: row.gcodeArtifactHash,
              normalizedToolpathHash: row.normalizedToolpathHash ?? null,
              measurementReportJson: enrichedMeasurement
                ? (enrichedMeasurement as unknown as Prisma.InputJsonValue)
                : undefined,
              evaluationReportJson: row.evaluationReport
                ? (row.evaluationReport as unknown as Prisma.InputJsonValue)
                : undefined,
              validationResultJson: row.validationResult as unknown as Prisma.InputJsonValue,
              sliceFailureReason: row.sliceFailureReason,
              executionDurationMs: row.executionDurationMs,
              resourceUsageJson: row.resourceUsage as unknown as Prisma.InputJsonValue,
              physicalQcStatus: 'UNKNOWN',
            });
            queuedReproKeys.add(row.reproducibilityKey);

            if (!anchorByModelHash.has(row.modelHash)) {
              anchorByModelHash.set(row.modelHash, {
                modelFamily: row.modelFamily,
                datasetSplit: row.datasetSplit,
                batchId: row.batchId,
              });
            }
            if (!anchorSplitByFamily.has(row.modelFamily)) {
              anchorSplitByFamily.set(row.modelFamily, {
                datasetSplit: row.datasetSplit,
                batchId: row.batchId,
              });
            }
            imported++;
          }

          // Batched createMany (chunks of 100) eliminates per-row N+1 round-trips for mass batches (435..10,000+ rows)!
          const CHUNK_SIZE = 100;
          for (let i = 0; i < rowsToInsert.length; i += CHUNK_SIZE) {
            const chunk = rowsToInsert.slice(i, i + CHUNK_SIZE);
            await tx.virtualExperimentRecord.createMany({
              data: chunk,
              skipDuplicates: true,
            });
          }
        },
        { maxWait: 30_000, timeout: 120_000 },
      );
    } else if (memoryStore) {
      const memHashAnchors = new Map<string, { modelFamily: string; datasetSplit: string }>();
      const memFamilyAnchors = new Map<string, string>();
      for (const rec of memoryStore.byReproKey.values()) {
        if (!memHashAnchors.has(rec.row.modelHash)) {
          memHashAnchors.set(rec.row.modelHash, {
            modelFamily: rec.row.modelFamily,
            datasetSplit: rec.datasetSplit,
          });
        }
        if (!memFamilyAnchors.has(rec.row.modelFamily)) {
          memFamilyAnchors.set(rec.row.modelFamily, rec.datasetSplit);
        }
      }
      for (const { row } of validatedToPersist) {
        const existing = memoryStore.byReproKey.get(row.reproducibilityKey);
        if (existing) {
          const normMatch =
            !existing.normalizedToolpathHash ||
            !row.normalizedToolpathHash ||
            existing.normalizedToolpathHash === row.normalizedToolpathHash;
          const splitMatch = existing.datasetSplit === row.datasetSplit;
          if (normMatch && splitMatch) {
            skipped++;
            continue;
          }
          conflicted++;
          quarantinedRecords.push({
            experimentId: row.experimentId,
            reproducibilityKey: row.reproducibilityKey,
            category: 'conflict',
            reason: `ReproducibilityKey conflict with existing in-memory record "${existing.id}".`,
            rawRecord: row,
          });
          continue;
        }
        const hAnc = memHashAnchors.get(row.modelHash);
        if (hAnc && (hAnc.datasetSplit !== row.datasetSplit || hAnc.modelFamily !== row.modelFamily)) {
          conflicted++;
          crossBatchSplitConflicts++;
          quarantinedRecords.push({
            experimentId: row.experimentId,
            reproducibilityKey: row.reproducibilityKey,
            category: 'conflict',
            reason: `Cross-batch model conflict for modelHash="${row.modelHash}": incoming (family="${row.modelFamily}", split="${row.datasetSplit}") conflicts with existing (family="${hAnc.modelFamily}", split="${hAnc.datasetSplit}").`,
            rawRecord: row,
          });
          continue;
        }
        const fAnc = memFamilyAnchors.get(row.modelFamily);
        if (fAnc && fAnc !== row.datasetSplit) {
          conflicted++;
          crossBatchSplitConflicts++;
          quarantinedRecords.push({
            experimentId: row.experimentId,
            reproducibilityKey: row.reproducibilityKey,
            category: 'security_violation',
            reason: `Cross-batch family split leakage for modelFamily="${row.modelFamily}": incoming split="${row.datasetSplit}" conflicts with existing split="${fAnc}".`,
            rawRecord: row,
          });
          continue;
        }
        memoryStore.byReproKey.set(row.reproducibilityKey, {
          id: row.experimentId,
          normalizedToolpathHash: row.normalizedToolpathHash,
          sliceFailureReason: row.sliceFailureReason,
          datasetSplit: row.datasetSplit,
          row,
        });
        if (!memHashAnchors.has(row.modelHash)) {
          memHashAnchors.set(row.modelHash, {
            modelFamily: row.modelFamily,
            datasetSplit: row.datasetSplit,
          });
        }
        if (!memFamilyAnchors.has(row.modelFamily)) {
          memFamilyAnchors.set(row.modelFamily, row.datasetSplit);
        }
        imported++;
      }
    } else {
      warnings.push('No PrismaService or memoryStore attached; ran in dry validation mode.');
      imported = validatedToPersist.length;
    }

    const quarantineReportPath = writeQuarantine(manifest);

    return {
      ok: true,
      importId,
      resultZipPath: req.resultZipPath,
      packageId: manifest.packageId,
      batchId: manifest.batchId,
      runnerMachineId: manifest.runnerMachineId,
      isPartialExport: manifest.isPartialExport,
      packageChecksumValid: true,
      imported,
      skipped,
      conflicted,
      crossBatchSplitConflicts,
      incompleteEffectiveCount,
      rejected,
      quarantined: quarantinedRecords.length,
      retainedGcodesImported,
      retainedGcodesSkipped,
      missingHostStlHashes,
      quarantineReportPath,
      quarantinedRecords,
      warnings,
      durationMs: Date.now() - startedAt,
    };
  }
}
