import { evidenceEligibility } from './evidence-eligibility';
import { summarizeEvidenceIdentity } from './evidence-identity';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import type { GeometryFeatureVector } from '../context/geometry-analysis.service';
import type { ExperimentArtifactStorageService } from '../experiments/artifact-storage.service';
import type { CandidateLifecycleStatus } from '../experiments/candidate-evaluation.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import {
  assertNoSecretsInExport,
  type CompactArtifactManifestEntry,
  type CompactExperimentRow,
  type CompactKnowledgeReferenceSummary,
  type CompactModelResultSummary,
  type CompactParetoFrontierEntry,
  type CompactResultManifest,
  type ExperimentOutcomeClassification,
  OFFLINE_LAB_RUNNER_VERSION,
  RESULT_PACKAGE_SCHEMA_VERSION,
} from './offline-lab-contracts';
import {
  buildChecksumsManifest,
  type PortableZipEntry,
  readPortableZipFile,
  writePortableZipFile,
} from './portable-zip.util';
import type { SqliteLabStore } from './sqlite-lab-store';

/**
 * Compact Offline Result Exporter (`experiment-results.zip`, Phase 11 Addendum — Section 7).
 *
 * Exports:
 *  - `manifest.json`
 *  - `experiments.jsonl.gz` (content-hash references ONLY — ZERO duplicate geometry/config/knowledge blobs!)
 *  - `models.json` (deduplicated model metadata + GeometryFeatureVector once per model)
 *  - `config-snapshots/<hash>.json` (content-addressed config & PrintContext snapshots)
 *  - `knowledge-references.json` (content-referenced knowledge IDs & evidence IDs)
 *  - `pareto-frontiers.json`
 *  - `failures.jsonl`
 *  - `artifact-manifest.json`
 *  - `selected-gcodes/<hash>.gcode.gz` (ONLY retained G-codes per retention policy; NO STLs repackaged!)
 *  - `checksums.sha256`
 *
 * Supports partial exports while a batch is paused, cancelled, or still running!
 */

export interface ExportCompactResultsOptions {
  outputZipPath: string;
  allowPartial?: boolean;
  workspaceDir: string;
}

export interface ExportCompactResultsReport {
  outputZipPath: string;
  exportId: string;
  bytesWritten: number;
  sha256: string;
  manifest: CompactResultManifest;
}

function measureDirBytesSafe(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* ignore transient tmp */
        }
      }
    }
  }
  return total;
}

/**
 * Explicitly classifies a virtual experiment outcome against its cell baseline (Phase 11.5 P1).
 * Distinguishes: effective, RAG-eligible, baseline recovery, Pareto improvement, tradeoff,
 * regressive candidate (preserved as useful negative evidence), and UNKNOWN physical validation.
 */
export function classifyExperimentOutcome(params: {
  row: CompactExperimentRow;
  baselineRow: CompactExperimentRow | null;
  isParetoRank1: boolean;
}): ExperimentOutcomeClassification {
  const { row, baselineRow, isParetoRank1 } = params;
  const isBaseline = row.archetype === 'baseline_replay' || row.strategy === 'immutable_baseline';
  const isEffective = row.lifecycleStatus === 'effective';
  const isRagEligible = Boolean(row.ragEligible && isEffective);

  if (isBaseline) {
    return {
      isEffective,
      isRagEligible,
      isBaseline: true,
      isBaselineRecovery: false,
      isParetoImprovement: false,
      isRegressiveCandidate: false,
      physicalValidationStatus: 'UNKNOWN',
      ragDoesNotImplySuperiorOrPhysicallyValidated: true,
      outcomeLabel: isEffective ? 'baseline' : 'baseline_failed',
      deltasVsBaseline: null,
    };
  }

  if (!isEffective) {
    return {
      isEffective: false,
      isRagEligible: false,
      isBaseline: false,
      isBaselineRecovery: false,
      isParetoImprovement: false,
      isRegressiveCandidate: false,
      physicalValidationStatus: 'UNKNOWN',
      ragDoesNotImplySuperiorOrPhysicallyValidated: true,
      outcomeLabel: 'non_effective',
      deltasVsBaseline: null,
    };
  }

  // Baseline failed (e.g., slice_failure on Eiffel 0.4/0.6/0.8mm) and this candidate succeeded!
  if (baselineRow && baselineRow.lifecycleStatus !== 'effective') {
    return {
      isEffective: true,
      isRagEligible,
      isBaseline: false,
      isBaselineRecovery: true,
      isParetoImprovement: isParetoRank1,
      isRegressiveCandidate: false,
      physicalValidationStatus: 'UNKNOWN',
      ragDoesNotImplySuperiorOrPhysicallyValidated: true,
      outcomeLabel: 'baseline_recovery',
      deltasVsBaseline: null,
    };
  }

  const bEval = baselineRow?.evaluationReport;
  const cEval = row.evaluationReport;
  if (!bEval || !cEval) {
    return {
      isEffective: true,
      isRagEligible,
      isBaseline: false,
      isBaselineRecovery: false,
      isParetoImprovement: isParetoRank1,
      isRegressiveCandidate: false,
      physicalValidationStatus: 'UNKNOWN',
      ragDoesNotImplySuperiorOrPhysicallyValidated: true,
      outcomeLabel: isParetoRank1 ? 'tradeoff_candidate' : 'regressive_candidate',
      deltasVsBaseline: null,
    };
  }

  const bTime = bEval.cost.estimatedPrintTimeSec;
  const cTime = cEval.cost.estimatedPrintTimeSec;
  const bMat = bEval.cost.totalMaterialGrams;
  const cMat = cEval.cost.totalMaterialGrams;
  const bQual = bEval.predictedQuality.compositeQualityIndex;
  const cQual = cEval.predictedQuality.compositeQualityIndex;
  const bRel = bEval.reliabilityRisk.compositeReliabilityIndex;
  const cRel = cEval.reliabilityRisk.compositeReliabilityIndex;

  const timePct =
    bTime !== null && cTime !== null && bTime > 0
      ? Math.round(((cTime - bTime) / bTime) * 10000) / 100
      : null;
  const materialPct =
    bMat !== null && cMat !== null && bMat > 0
      ? Math.round(((cMat - bMat) / bMat) * 10000) / 100
      : null;
  const qualityPoints = Math.round((cQual - bQual) * 100) / 100;
  const reliabilityPoints = Math.round((cRel - bRel) * 100) / 100;

  const betterTime = timePct !== null && timePct < -0.5;
  const betterMat = materialPct !== null && materialPct < -0.5;
  const betterQual = qualityPoints > 0.5;
  const betterRel = reliabilityPoints > 0.5;

  const worseTime = timePct !== null && timePct > 0.5;
  const worseMat = materialPct !== null && materialPct > 0.5;
  const worseQual = qualityPoints < -0.5;
  const worseRel = reliabilityPoints < -0.5;

  const anyBetter = betterTime || betterMat || betterQual || betterRel;
  const anyWorse = worseTime || worseMat || worseQual || worseRel;

  // Strictly dominates baseline (better on >=1 objective and worse on none)
  const strictlyImprovesBaseline = anyBetter && !anyWorse;
  // Strictly regressive (worse on >=1 objective and better on none, OR non-Pareto dominated)
  const isRegressiveCandidate = (!anyBetter && anyWorse) || !isParetoRank1;
  const isParetoImprovement = strictlyImprovesBaseline;

  const outcomeLabel: ExperimentOutcomeClassification['outcomeLabel'] = strictlyImprovesBaseline
    ? 'pareto_improvement'
    : isRegressiveCandidate
      ? 'regressive_candidate'
      : 'tradeoff_candidate';

  return {
    isEffective: true,
    isRagEligible,
    isBaseline: false,
    isBaselineRecovery: false,
    isParetoImprovement,
    isRegressiveCandidate,
    physicalValidationStatus: 'UNKNOWN',
    ragDoesNotImplySuperiorOrPhysicallyValidated: true,
    outcomeLabel,
    deltasVsBaseline: {
      timePct,
      materialPct,
      qualityPoints,
      reliabilityPoints,
    },
  };
}

function parseContextIdentityParts(
  contextId: string | null | undefined,
  profileSnap?: {
    printerBrand?: string;
    printerModel?: string;
    nozzleDiameterMm?: number;
    materialCode?: string;
  } | null,
): {
  authoritativeContextId: string | null;
  printerId: string | null;
  nozzleDiameterMm: number | null;
  materialFamily: string | null;
} {
  if (contextId && contextId.includes(':')) {
    const parts = contextId.split(':');
    if (parts.length >= 4) {
      const nozzle = Number(parts[2]);
      return {
        authoritativeContextId: contextId,
        printerId: `${parts[0]}:${parts[1]}`,
        nozzleDiameterMm: Number.isFinite(nozzle) ? nozzle : null,
        materialFamily: parts[3] || null,
      };
    }
  }
  if (profileSnap?.printerBrand && profileSnap?.printerModel && profileSnap?.nozzleDiameterMm && profileSnap?.materialCode) {
    const b = String(profileSnap.printerBrand).toLowerCase();
    const m = String(profileSnap.printerModel).toLowerCase();
    const mat = String(profileSnap.materialCode).toUpperCase();
    const ctxId = `${b}:${m}:${profileSnap.nozzleDiameterMm}:${mat}`;
    return {
      authoritativeContextId: ctxId,
      printerId: `${b}:${m}`,
      nozzleDiameterMm: Number(profileSnap.nozzleDiameterMm),
      materialFamily: mat,
    };
  }
  return {
    authoritativeContextId: contextId ?? null,
    printerId: null,
    nozzleDiameterMm: null,
    materialFamily: null,
  };
}

export class CompactResultExporter {
  constructor(
    private readonly store: SqliteLabStore,
    private readonly artifactStorage: ExperimentArtifactStorageService,
  ) {}

  exportResults(opts: ExportCompactResultsOptions): ExportCompactResultsReport {
    const batch = this.store.getActiveBatch();
    if (!batch) {
      throw new Error('No imported experiment batch found in local SQLite workspace');
    }

    const isPartialExport = batch.status !== 'completed';
    if (isPartialExport && !opts.allowPartial) {
      throw new Error(
        `Batch "${batch.batchId}" has status "${batch.status}" (not completed). Pass allowPartial=true (--partial) to export partial results.`,
      );
    }

    const exportId = `expres_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const models = this.store.listModelStates();
    const experiments = this.store.listAllExperiments();
    const failures = this.store.listFailures();
    const knowledgeLinks = this.store.listKnowledgeProvenance();
    const artifactRefs = this.store.listArtifactRefs();

    // 1. Deduplicated Models Summary (`models.json` — GeometryFeatureVector stored ONCE per model!)
    const modelSummaries: CompactModelResultSummary[] = models.map((m) => {
      const geom = m.geometrySnapshotHash
        ? this.store.getSnapshot<GeometryFeatureVector>(m.geometrySnapshotHash)
        : null;
      const modelExps = experiments.filter((e) => e.modelHash === m.modelHash);
      const pareto = this.store
        .listParetoArchive(batch.batchId, m.modelHash)
        .filter((p) => p.paretoRank === 1)
        .map((p) => p.candidateId);

      return {
        modelId: m.modelId,
        filename: m.filename,
        stlSha256: m.modelHash,
        stlBytes: m.spec.stlBytes,
        modelFamily: m.modelFamily,
        modelLicense: m.spec.modelLicense,
        modelSource: m.spec.modelSource,
        datasetSplit: m.datasetSplit,
        purpose: m.spec.purpose,
        geometrySnapshotHash: m.geometrySnapshotHash ?? 'pending',
        geometryFeatureVector: geom as GeometryFeatureVector,
        totalCandidatesExecuted: modelExps.length,
        uniqueEffectiveCount: modelExps.filter((e) => e.countsAsUniqueExperiment).length,
        paretoCandidateIds: pareto,
        status: m.status,
      };
    });

    // 2. Deduplicated `config-snapshots/<hash>.json` + HARD Referential Integrity Gate (Part E Section 11!)
    const referencedConfigHashes = new Set<string>();
    for (const e of experiments) {
      referencedConfigHashes.add(e.baselineConfigHash);
      referencedConfigHashes.add(e.requestedConfigHash);
      referencedConfigHashes.add(e.resolvedConfigHash);
      referencedConfigHashes.add(e.printContextHash);
      if (e.effectiveConfigHash) referencedConfigHashes.add(e.effectiveConfigHash);
      if (e.sceneSnapshotHash) referencedConfigHashes.add(e.sceneSnapshotHash);
    }

    const configZipEntries: PortableZipEntry[] = [];
    const exportedSnapshots = new Map<string, Record<string, unknown>>();
    const presentConfigHashes = new Set<string>();
    const missingReferences: string[] = [];
    for (const hash of [...referencedConfigHashes].sort()) {
      const snap = this.store.getSnapshot(hash);
      if (!snap) {
        missingReferences.push(`config-snapshots/${hash}.json`);
        continue;
      }
      exportedSnapshots.set(hash, snap as Record<string, unknown>);
      presentConfigHashes.add(hash);
      configZipEntries.push({
        name: `config-snapshots/${hash}.json`,
        data: Buffer.from(JSON.stringify(snap), 'utf8'),
        compress: true,
      });
    }

    // Also verify every experiment's geometrySnapshotHash resolves via models.json OR config-snapshots/
    const modelGeoHashes = new Set(
      modelSummaries
        .filter((m) => m.geometryFeatureVector && m.geometrySnapshotHash !== 'pending')
        .map((m) => m.geometrySnapshotHash),
    );
    let checkedRefs = referencedConfigHashes.size;
    for (const e of experiments) {
      if (e.geometrySnapshotHash) {
        checkedRefs++;
        if (!modelGeoHashes.has(e.geometrySnapshotHash) && !presentConfigHashes.has(e.geometrySnapshotHash)) {
          const geoSnap = this.store.getSnapshot(e.geometrySnapshotHash);
          if (geoSnap) {
            presentConfigHashes.add(e.geometrySnapshotHash);
            configZipEntries.push({
              name: `config-snapshots/${e.geometrySnapshotHash}.json`,
              data: Buffer.from(JSON.stringify(geoSnap), 'utf8'),
              compress: true,
            });
          } else {
            missingReferences.push(`geometry:${e.geometrySnapshotHash}`);
          }
        }
      }
    }

    if (missingReferences.length > 0) {
      throw new Error(
        `REFERENTIAL INTEGRITY GATE FAILED: ${missingReferences.length} snapshot reference(s) missing before export — refusing to write incomplete package (${missingReferences.slice(0, 8).join(', ')}).`,
      );
    }

    // 3. Deduplicated Knowledge References (`knowledge-references.json`)
    const knowAgg = new Map<
      string,
      {
        knowledgeId: string;
        title: string;
        type: string;
        verificationStatus: string;
        evidenceIds: Set<string>;
        sourceIds: Set<string>;
        usedByExperimentIds: Set<string>;
      }
    >();
    for (const kl of knowledgeLinks) {
      let item = knowAgg.get(kl.knowledgeId);
      if (!item) {
        item = {
          knowledgeId: kl.knowledgeId,
          title: kl.title,
          type: kl.type,
          verificationStatus: kl.verificationStatus,
          evidenceIds: new Set(),
          sourceIds: new Set(),
          usedByExperimentIds: new Set(),
        };
        knowAgg.set(kl.knowledgeId, item);
      }
      for (const eid of kl.evidenceIds) item.evidenceIds.add(eid);
      for (const sid of kl.sourceIds) item.sourceIds.add(sid);
      item.usedByExperimentIds.add(kl.experimentId);
    }
    const knowledgeSummary: CompactKnowledgeReferenceSummary = {
      knowledgeSnapshotVersion: batch.manifest.pinnedVersions.knowledgeSnapshotVersion,
      referencedEntries: [...knowAgg.values()].map((k) => ({
        knowledgeId: k.knowledgeId,
        title: k.title,
        type: k.type,
        verificationStatus: k.verificationStatus,
        evidenceIds: [...k.evidenceIds],
        sourceIds: [...k.sourceIds],
        usedByExperimentIds: [...k.usedByExperimentIds],
      })),
    };

    // 4. Pareto Frontiers (`pareto-frontiers.json`) with unambiguous context identity (Phase 11.5 P2)
    //    AND explicit outcomeClassification on every experiment row (Phase 11.5 P1)!
    const pkgProfileSnap = this.store.getSnapshot<{
      printerBrand?: string;
      printerModel?: string;
      nozzleDiameterMm?: number;
      materialCode?: string;
    }>('pkg_profiles');

    const classifiedByExpId = new Map<string, ExperimentOutcomeClassification>();
    const paretoFrontiers: CompactParetoFrontierEntry[] = models.map((m) => {
      const modelExps = experiments.filter((e) => e.modelHash === m.modelHash);
      const counts: Record<CandidateLifecycleStatus, number> = {
        requested: 0,
        resolved: 0,
        effective: 0,
        no_op: 0,
        duplicate: 0,
        unsupported: 0,
        safety_rejected: 0,
        slice_failure: 0,
      };
      for (const e of modelExps) {
        counts[e.lifecycleStatus] = (counts[e.lifecycleStatus] ?? 0) + 1;
      }
      const paretoIds = this.store
        .listParetoArchive(batch.batchId, m.modelHash)
        .filter((p) => p.paretoRank === 1)
        .map((p) => p.candidateId);
      const paretoSet = new Set(paretoIds);

      const rawContextId = modelExps.find((e) => e.authoritativeContextId)?.authoritativeContextId ?? null;
      const ctxIdentity = parseContextIdentityParts(rawContextId, pkgProfileSnap);
      const baselineRow =
        modelExps.find((e) => e.archetype === 'baseline_replay' || e.strategy === 'immutable_baseline') ?? null;

      const candidateLineage = modelExps.map((e) => {
        const cls = classifyExperimentOutcome({
          row: e,
          baselineRow,
          isParetoRank1: paretoSet.has(e.candidateId),
        });
        classifiedByExpId.set(e.experimentId, cls);
        return {
          candidateId: e.candidateId,
          parentCandidateId: e.parentCandidateId ?? null,
          strategy: e.strategy,
          lifecycleStatus: e.lifecycleStatus,
          isParetoOptimal: paretoSet.has(e.candidateId),
          outcomeLabel: cls.outcomeLabel,
        };
      });

      return {
        authoritativeContextId: ctxIdentity.authoritativeContextId,
        printerId: ctxIdentity.printerId,
        nozzleDiameterMm: ctxIdentity.nozzleDiameterMm,
        materialFamily: ctxIdentity.materialFamily,
        frontierKey: ctxIdentity.authoritativeContextId
          ? `${m.modelHash}::${ctxIdentity.authoritativeContextId}`
          : m.modelHash,
        modelHash: m.modelHash,
        modelId: m.modelId,
        filename: m.filename,
        datasetSplit: m.datasetSplit,
        countsByLifecycleStatus: counts,
        validUniqueEffectiveCount: modelExps.filter((e) => e.countsAsUniqueExperiment).length,
        paretoFrontierCandidateIds: paretoIds,
        candidateLineage,
        allPhysicalQcUnknownWarning: modelExps.every((e) => e.physicalQcStatus === 'UNKNOWN'),
      };
    });

    // Build map of experimentId -> VPQE completeness so candidates referencing incomplete baselines/parents are never RAG-eligible!
    const expVpqeCompleteById = new Map<string, boolean>();
    const baselineCompleteByModel = new Map<string, boolean>();
    for (const e of experiments) {
      const eff = e.effectiveConfigHash ? exportedSnapshots.get(e.effectiveConfigHash) : null;
      const vpqe = (e.vpqeSummary ?? eff?.vpqeSummary) as Record<string, any> | null | undefined;
      const isComplete =
        (!e.optimizerVersion.startsWith('3.') && !e.optimizerVersion.startsWith('4.')) ||
        Boolean(
          vpqe &&
            !vpqe.skippedReason &&
            vpqe.surface?.status === 'complete_for_scope' &&
            vpqe.support?.status === 'complete_for_scope',
        );
      expVpqeCompleteById.set(e.experimentId, isComplete);
      if (e.archetype === 'baseline_replay' || e.roundIndex === 0) {
        const key = `${e.batchId}:${e.modelHash}`;
        baselineCompleteByModel.set(key, (baselineCompleteByModel.get(key) ?? false) || isComplete);
      }
    }

    // Attach explicit outcomeClassification to exported experiment rows (preserving negative evidence cleanly!)
    const enrichedExperiments: CompactExperimentRow[] = experiments.map((e) => {
      const effective = e.effectiveConfigHash ? exportedSnapshots.get(e.effectiveConfigHash) : null;
      const v3Eval = (e.v3Evaluation ?? effective?.v3Evaluation) as Record<string, any> | null | undefined;
      let referenceComplete = true;
      if ((e.optimizerVersion.startsWith('3.') || e.optimizerVersion.startsWith('4.')) && e.roundIndex > 0) {
        const parentId = v3Eval?.parentExperimentId;
        const baseId = v3Eval?.baselineExperimentId;
        if (parentId && expVpqeCompleteById.has(parentId) && !expVpqeCompleteById.get(parentId)) {
          referenceComplete = false;
        }
        if (baseId && expVpqeCompleteById.has(baseId) && !expVpqeCompleteById.get(baseId)) {
          referenceComplete = false;
        }
        const cellKey = `${e.batchId}:${e.modelHash}`;
        if (baselineCompleteByModel.has(cellKey) && !baselineCompleteByModel.get(cellKey)) {
          referenceComplete = false;
        }
      }
      const measurementCompleteness = evidenceEligibility(
        e,
        e.vpqeSummary ?? effective?.vpqeSummary,
        v3Eval,
        referenceComplete,
      );
      return { ...e, measurementCompleteness, ragEligible: measurementCompleteness.ragEligible,
        outcomeClassification: { ...(e.outcomeClassification ?? classifiedByExpId.get(e.experimentId)!), isRagEligible: measurementCompleteness.ragEligible } };
    });

    // 5. Retained G-code Artifacts (`selected-gcodes/<hash>.gcode.gz`) & `artifact-manifest.json`
    // NOTE: Strictly NEVER repackage STLs — host already has STL hashes!
    const expIdsByGcodeHash = new Map<string, string[]>();
    for (const e of experiments) {
      if (!e.gcodeArtifactHash) continue;
      const list = expIdsByGcodeHash.get(e.gcodeArtifactHash) ?? [];
      list.push(e.experimentId);
      expIdsByGcodeHash.set(e.gcodeArtifactHash, list);
    }

    const selectedGcodeZipEntries: PortableZipEntry[] = [];
    const artifactManifest: CompactArtifactManifestEntry[] = [];
    let retainedGcodeCount = 0;
    let prunedGcodeCount = 0;
    let retainedGcodeBytes = 0;

    for (const ref of artifactRefs) {
      if (ref.kind !== 'gcode_gz') continue;
      const absPath = path.join(this.artifactStorage.getRootDir(), ref.relativePath);
      const canInclude = ref.status === 'retained' && fs.existsSync(absPath);
      const pkgPath = canInclude ? `selected-gcodes/${ref.artifactHash}.gcode.gz` : null;

      if (canInclude && pkgPath) {
        const gzData = fs.readFileSync(absPath);
        selectedGcodeZipEntries.push({
          name: pkgPath,
          data: gzData,
          compress: false, // already gzipped!
        });
        retainedGcodeCount++;
        retainedGcodeBytes += gzData.length;
      } else {
        prunedGcodeCount++;
      }

      artifactManifest.push({
        artifactHash: ref.artifactHash,
        kind: 'gcode_gz',
        rawBytes: ref.rawBytes,
        compressedBytes: ref.compressedBytes,
        retainedInPackage: canInclude,
        packagePath: pkgPath,
        retentionReason: ref.retentionReason,
        referencedByExperimentIds: expIdsByGcodeHash.get(ref.artifactHash) ?? [],
      });
    }

    // 6. Compress `experiments.jsonl.gz` & `failures.jsonl`
    const experimentsJsonl = enrichedExperiments.map((e) => JSON.stringify(e)).join('\n');
    const experimentsGz = gzipSync(Buffer.from(experimentsJsonl ? `${experimentsJsonl}\n` : '', 'utf8'));
    const failuresJsonl = failures.map((f) => JSON.stringify(f)).join('\n');

    const localArtifactStoreBytes = this.artifactStorage.getStorageUsage().totalBytes;
    const tempWorkspaceBytes = measureDirBytesSafe(opts.workspaceDir);

    const effectiveRows = experiments.filter((e) => e.lifecycleStatus === 'effective');
    let effectiveCompleteCount = 0;
    let ragEligibleCount = 0;
    const eligibleExportIds = new Set(enrichedExperiments.filter(r => r.ragEligible).map(r => r.experimentId));
    for (const row of effectiveRows) {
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
      if (eligibleExportIds.has(row.experimentId)) ragEligibleCount++;
    }

    const manifest: CompactResultManifest = {
      schemaVersion: RESULT_PACKAGE_SCHEMA_VERSION,
      exportId,
      packageId: batch.packageId,
      batchId: batch.batchId,
      runnerMachineId: batch.runnerMachineId,
      runnerVersion: OFFLINE_LAB_RUNNER_VERSION,
      exportedAt: new Date().toISOString(),
      isPartialExport,
      batchStatus: batch.status,
      benchmarkMode: experiments.find((e) => e.benchmarkMode)?.benchmarkMode ?? 'UNSPECIFIED',
      completenessSummary: {
        effectiveTotal: effectiveRows.length,
        effectiveCompleteCount,
        effectiveIncompleteCount: effectiveRows.length - effectiveCompleteCount,
        ragEligibleCount,
      },
      referentialIntegrity: {
        verified: true,
        checkedReferences: checkedRefs,
        missingReferences: [],
      },
      retentionPolicy: batch.retentionPolicy,
      ...summarizeEvidenceIdentity(experiments, batch.manifest.pinnedVersions),
      completionSemantics: 'completed means terminal cells (budget/convergence/failure), not planned attempts equal distinct records; dedup preserves evidence',
      totals: {
        modelsTotal: models.length,
        modelsCompleted: models.filter((m) => m.status === 'completed').length,
        modelsPartial: models.filter((m) => m.status === 'paused' || m.status === 'running').length,
        modelsPending: models.filter((m) => m.status === 'pending').length,
        experimentsTotal: experiments.length,
        effectiveUniqueCount: experiments.filter((e) => e.countsAsUniqueExperiment).length,
        failuresAndExcludedCount: experiments.filter((e) => !e.countsAsUniqueExperiment).length,
        retainedGcodeCount,
        prunedGcodeCount,
        deduplicatedConfigSnapshots: configZipEntries.length,
      },
      storageMetrics: {
        inputPackageBytes: batch.inputPackageBytes,
        tempWorkspaceBytes,
        localArtifactStoreBytes,
        retainedGcodeBytes,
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

    assertNoSecretsInExport(manifest, 'resultManifest');

    const entries: PortableZipEntry[] = [
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'experiments.jsonl.gz',
        data: experimentsGz,
        compress: false,
      },
      {
        name: 'models.json',
        data: Buffer.from(JSON.stringify(modelSummaries, null, 2), 'utf8'),
        compress: true,
      },
      ...configZipEntries,
      {
        name: 'knowledge-references.json',
        data: Buffer.from(JSON.stringify(knowledgeSummary, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'pareto-frontiers.json',
        data: Buffer.from(JSON.stringify(paretoFrontiers, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'failures.jsonl',
        data: Buffer.from(failuresJsonl ? `${failuresJsonl}\n` : '', 'utf8'),
        compress: true,
      },
      {
        name: 'artifact-manifest.json',
        data: Buffer.from(JSON.stringify(artifactManifest, null, 2), 'utf8'),
        compress: true,
      },
      ...selectedGcodeZipEntries,
    ];

    const checksumsText = buildChecksumsManifest(entries);
    entries.push({
      name: 'checksums.sha256',
      data: Buffer.from(checksumsText, 'utf8'),
      compress: true,
    });

    const written = writePortableZipFile(opts.outputZipPath, entries);

    return {
      outputZipPath: opts.outputZipPath,
      exportId,
      bytesWritten: written.bytesWritten,
      sha256: written.sha256,
      manifest,
    };
  }
}

export interface MinimalFullEquivalenceReport {
  equivalent: boolean;
  minimalZipBytes: number;
  fullZipBytes: number;
  minimalRetainedGcodes: number;
  fullRetainedGcodes: number;
  experimentCountCompared: number;
  configSnapshotsCompared: number;
  modelsCompared: number;
  checkedDimensions: {
    experimentsCanonicalEqual: boolean;
    configAndSceneSnapshotsEqual: boolean;
    modelsAndGeometryEqual: boolean;
    knowledgeReferencesEqual: boolean;
    paretoFrontiersEqual: boolean;
    failuresEqual: boolean;
  };
  /** Explicit schema completeness audit (MINIMAL/FULL equivalence NEVER substitutes for completeness!) */
  schemaCompleteness: {
    effectiveTotal: number;
    effectiveCompleteCount: number;
    effectiveIncompleteCount: number;
    incompleteExperimentIds: string[];
  };
  divergences: string[];
}

function stripGcodeRetentionFields(row: CompactExperimentRow): Record<string, unknown> {
  const { gcodeRetainedInPackage: _r, gcodePackagePath: _p, ...canonical } = row;
  return canonical;
}

/**
 * Phase 11.2 Priority 2 #4: Proves canonical information equivalence between a `MINIMAL`
 * export ZIP and a `FULL` export ZIP across all configurations, scene snapshots (incl. Local
 * Fine Z), geometry vectors, measurements, evaluations, knowledge evidence, patch provenance
 * diffs, pareto frontiers, and failure records — differing ONLY in retained `.gcode.gz` blobs!
 */
export function verifyMinimalFullCanonicalEquivalence(
  minimalZipPath: string,
  fullZipPath: string,
): MinimalFullEquivalenceReport {
  const minEntries = readPortableZipFile(minimalZipPath);
  const fullEntries = readPortableZipFile(fullZipPath);
  const minMap = new Map(minEntries.map((e) => [e.name, e.data]));
  const fullMap = new Map(fullEntries.map((e) => [e.name, e.data]));
  const divergences: string[] = [];

  const parseExps = (map: Map<string, Buffer>, label: string): CompactExperimentRow[] => {
    const gz = map.get('experiments.jsonl.gz');
    if (!gz) {
      divergences.push(`Missing experiments.jsonl.gz in ${label}`);
      return [];
    }
    return gunzipSync(gz)
      .toString('utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as CompactExperimentRow)
      .sort((a, b) => a.experimentId.localeCompare(b.experimentId));
  };

  const minExps = parseExps(minMap, 'MINIMAL');
  const fullExps = parseExps(fullMap, 'FULL');
  let experimentsCanonicalEqual = minExps.length === fullExps.length;
  if (!experimentsCanonicalEqual) {
    divergences.push(`Experiment count mismatch: MINIMAL=${minExps.length} vs FULL=${fullExps.length}`);
  } else {
    for (let i = 0; i < minExps.length; i++) {
      const a = JSON.stringify(stripGcodeRetentionFields(minExps[i]));
      const b = JSON.stringify(stripGcodeRetentionFields(fullExps[i]));
      if (a !== b) {
        experimentsCanonicalEqual = false;
        divergences.push(`Canonical experiment mismatch for ${minExps[i].experimentId}`);
      }
    }
  }

  // Compare all config-snapshots/*.json (including scene snapshots with Local Fine Z layerRanges!)
  const minSnaps = [...minMap.keys()].filter((k) => k.startsWith('config-snapshots/')).sort();
  const fullSnaps = [...fullMap.keys()].filter((k) => k.startsWith('config-snapshots/')).sort();
  let configAndSceneSnapshotsEqual = JSON.stringify(minSnaps) === JSON.stringify(fullSnaps);
  if (!configAndSceneSnapshotsEqual) {
    divergences.push(
      `config-snapshots keys mismatch: MINIMAL=${minSnaps.length} vs FULL=${fullSnaps.length}`,
    );
  } else {
    for (const k of minSnaps) {
      if (minMap.get(k)?.toString('utf8') !== fullMap.get(k)?.toString('utf8')) {
        configAndSceneSnapshotsEqual = false;
        divergences.push(`Snapshot content mismatch: ${k}`);
      }
    }
  }

  const eqText = (name: string): boolean => {
    const a = minMap.get(name)?.toString('utf8') ?? null;
    const b = fullMap.get(name)?.toString('utf8') ?? null;
    if (a !== b) {
      divergences.push(`Canonical file mismatch: ${name}`);
      return false;
    }
    return true;
  };

  const modelsAndGeometryEqual = eqText('models.json');
  const knowledgeReferencesEqual = eqText('knowledge-references.json');
  const paretoFrontiersEqual = eqText('pareto-frontiers.json');
  const failuresEqual = eqText('failures.jsonl');

  const minGcodes = minEntries.filter((e) => e.name.startsWith('selected-gcodes/')).length;
  const fullGcodes = fullEntries.filter((e) => e.name.startsWith('selected-gcodes/')).length;
  const modelsArr = minMap.get('models.json')
    ? (JSON.parse(minMap.get('models.json')!.toString('utf8')) as unknown[])
    : [];

  const effectiveMinExps = minExps.filter((e) => e.lifecycleStatus === 'effective');
  const incompleteExperimentIds: string[] = [];
  for (const row of effectiveMinExps) {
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
    if (!comp.complete) {
      incompleteExperimentIds.push(`${row.experimentId}(missing:${comp.missingCriticalMetrics.join(',')})`);
    }
  }

  return {
    equivalent: divergences.length === 0,
    minimalZipBytes: fs.statSync(minimalZipPath).size,
    fullZipBytes: fs.statSync(fullZipPath).size,
    minimalRetainedGcodes: minGcodes,
    fullRetainedGcodes: fullGcodes,
    experimentCountCompared: minExps.length,
    configSnapshotsCompared: minSnaps.length,
    modelsCompared: modelsArr.length,
    checkedDimensions: {
      experimentsCanonicalEqual,
      configAndSceneSnapshotsEqual,
      modelsAndGeometryEqual,
      knowledgeReferencesEqual,
      paretoFrontiersEqual,
      failuresEqual,
    },
    schemaCompleteness: {
      effectiveTotal: effectiveMinExps.length,
      effectiveCompleteCount: effectiveMinExps.length - incompleteExperimentIds.length,
      effectiveIncompleteCount: incompleteExperimentIds.length,
      incompleteExperimentIds,
    },
    divergences,
  };
}
