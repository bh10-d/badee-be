import { hasCompatibleVpqeEvidence } from '../quality/vpqe-identity';
import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import { validateMeasurementCompleteness } from '../measurement/measurement-completeness.util';
import type { PrintTimeAttributionReport } from '../measurement/print-time-attribution.service';
import type { VirtualExperimentReferenceRecord } from '../retrieval/advanced-rag.service';
import type { ExperimentDatasetSplit, VirtualExperimentRecordV2 } from './experiment-contracts';

/**
 * PostgreSQL Repository for Canonical VirtualExperimentRecord (Master Plan V2 — Phase 9 & 10.5 Task 8).
 *
 * Persists BOTH successful and failed headless experiments, stores both raw `gcodeSha256` and
 * `normalizedToolpathHash` (distinguishing exact artifact hash vs normalized toolpath reproducibility),
 * enforces `physicalQcStatus = 'UNKNOWN'`, and reads back development-split references for RAG.
 */

@Injectable()
export class ExperimentRepositoryService {
  constructor(@Optional() private readonly prisma?: PrismaService) {}

  async saveRecord(record: VirtualExperimentRecordV2): Promise<{
    persisted: boolean;
    id: string;
    deduplicatedByReproKey: boolean;
  }> {
    if (!this.prisma) {
      return { persisted: false, id: record.experimentId, deduplicatedByReproKey: false };
    }
    if (record.physicalQcStatus !== 'UNKNOWN') {
      throw new Error(
        `Refusing to persist virtual experiment "${record.experimentId}" with non-UNKNOWN physicalQcStatus="${record.physicalQcStatus}"`,
      );
    }

    const existing = await this.prisma.virtualExperimentRecord.findUnique({
      where: { reproducibilityKey: record.reproducibilityKey },
      select: { id: true },
    });
    if (existing) {
      return { persisted: true, id: existing.id, deduplicatedByReproKey: true };
    }

    const created = await this.prisma.virtualExperimentRecord.create({
      data: {
        id: record.experimentId,
        batchId: record.batchId,
        modelId: record.modelId,
        modelHash: record.modelHash,
        modelFamily: record.modelFamily,
        modelLicense: record.modelLicense,
        modelSource: record.modelSource,
        datasetSplit: record.datasetSplit,
        geometryFeatureJson: (record.geometryFeatureVector ?? {}) as unknown as Prisma.InputJsonValue,
        printContextJson: record.printContext as unknown as Prisma.InputJsonValue,
        baselineConfigJson: record.baselineConfig as unknown as Prisma.InputJsonValue,
        requestedConfigJson: record.requestedConfig as unknown as Prisma.InputJsonValue,
        effectiveConfigJson: record.effectiveConfig
          ? (record.effectiveConfig as unknown as Prisma.InputJsonValue)
          : undefined,
        candidateProposalJson: record.candidateProposal
          ? (record.candidateProposal as unknown as Prisma.InputJsonValue)
          : undefined,
        parentCandidateId: record.parentCandidateId,
        candidateHash: record.candidateHash,
        reproducibilityKey: record.reproducibilityKey,
        engineVersion: record.engineVersion,
        analyzerVersion: record.analyzerVersion,
        optimizerVersion: record.optimizerVersion,
        knowledgeSnapshotVersion: record.knowledgeSnapshotVersion,
        retrievalVersion: record.retrievalVersion,
        aiModelVersion: record.aiModelVersion,
        randomSeed: record.randomSeed,
        gcodeArtifactPath: record.gcodeArtifactPath,
        gcodeSha256: record.gcodeArtifactHash,
        measurementReportJson: record.measurementReport
          ? (record.measurementReport as unknown as Prisma.InputJsonValue)
          : undefined,
        evaluationReportJson: record.evaluationReport
          ? (record.evaluationReport as unknown as Prisma.InputJsonValue)
          : undefined,
        validationResultJson: record.validationResult as unknown as Prisma.InputJsonValue,
        sliceFailureReason: record.sliceFailureReason,
        executionDurationMs: record.executionDurationMs,
        resourceUsageJson: record.resourceUsage as unknown as Prisma.InputJsonValue,
        physicalQcStatus: 'UNKNOWN',
      },
    });

    // Store normalizedToolpathHash if DB column exists (additive column from V2 migration)
    const normHash = record.measurementReport?.normalizedToolpathHash ?? null;
    if (normHash) {
      await this.prisma
        .$executeRawUnsafe(
          'UPDATE "VirtualExperimentRecord" SET "normalizedToolpathHash" = $1 WHERE id = $2',
          normHash,
          created.id,
        )
        .catch(() => {
          /* column optional if older DB snapshot */
        });
    }

    return { persisted: true, id: created.id, deduplicatedByReproKey: false };
  }

  async findByReproducibilityKey(reproducibilityKey: string) {
    if (!this.prisma) return null;
    return this.prisma.virtualExperimentRecord.findUnique({
      where: { reproducibilityKey },
    });
  }

  async listByBatch(batchId: string) {
    if (!this.prisma) return [];
    return this.prisma.virtualExperimentRecord.findMany({
      where: { batchId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async loadRagReferenceRecords(opts?: {
    allowedSplits?: ExperimentDatasetSplit[];
    limit?: number;
  }): Promise<VirtualExperimentReferenceRecord[]> {
    if (!this.prisma) return [];
    const splits = opts?.allowedSplits ?? ['development'];
    const rows = await this.prisma.virtualExperimentRecord.findMany({
      where: {
        datasetSplit: { in: splits },
        sliceFailureReason: null,
      },
      orderBy: { createdAt: 'desc' },
      take: opts?.limit ?? 100,
    });

    return rows
      .map((r) => {
        const ctx = (r.printContextJson ?? {}) as Record<string, Record<string, unknown>>;
        const measJson = (r.measurementReportJson ?? null) as
          | (ToolpathFeatureVector & { timeAttribution?: PrintTimeAttributionReport | null })
          | null;
        const evalJson = (r.evaluationReportJson ?? null) as IndependentEvaluationReport | null;
        const reqCfg = (r.requestedConfigJson ?? {}) as Record<string, unknown>;
        const propJson = (r.candidateProposalJson ?? {}) as Record<string, unknown>;
        const completeness = validateMeasurementCompleteness({
          lifecycleStatus: String(propJson.lifecycleStatus ?? 'effective'),
          sliceFailureReason: r.sliceFailureReason,
          datasetSplit: r.datasetSplit,
          physicalQcStatus: r.physicalQcStatus,
          safetyPassed: true,
          measurementReport: measJson,
          timeAttribution:
            measJson?.timeAttribution ??
            (propJson.timeAttribution as PrintTimeAttributionReport | null | undefined) ??
            null,
          evaluationReport: evalJson,
        });
        const lifecycleStatus = String(propJson.lifecycleStatus ?? 'unverified');
        const observedEngine = measJson?.metadata?.slicerName?.match(/^OrcaSlicer \d+\.\d+\.\d+/)?.[0];
        const provenanceVerified = Boolean(observedEngine && observedEngine === r.engineVersion);
        const effective = (r.effectiveConfigJson ?? {}) as Record<string, unknown>;
        const ragEligible = completeness.ragEligible && propJson.ragEligible !== false && lifecycleStatus === 'effective' && provenanceVerified && hasCompatibleVpqeEvidence(r.optimizerVersion, effective.vpqeSummary);
        const filId = propJson.filamentProfileIdentity as Record<string, unknown> | undefined;
        return {
          id: r.id,
          modelHash: r.modelHash,
          modelFamily: r.modelFamily,
          datasetSplit: r.datasetSplit as ExperimentDatasetSplit,
          printerBrand: String(ctx.printer?.brand ?? 'unknown'),
          printerModel: String(ctx.printer?.model ?? 'unknown'),
          materialFamily: String(ctx.filament?.family ?? 'UNKNOWN'),
          materialVariant: String(ctx.filament?.variant ?? 'unknown'),
          filamentProfileName: typeof filId?.profileName === 'string' ? filId.profileName : null,
          nozzleMm: Number(ctx.nozzle?.diameterMm ?? 0.4),
          ragEligible,
          lifecycleStatus,
          provenanceVerified,
          measurementComplete: completeness.complete,
          configSummary: reqCfg,
          evaluationSummary: { ...(evalJson ?? {}), v3Evaluation: effective.v3Evaluation ?? null, vpqeSummary: effective.vpqeSummary ?? null, outcomeClassification: propJson.outcomeClassification ?? null, physicalValidation: 'UNKNOWN' },
        };
      })
      .filter((rec) => rec.ragEligible);
  }
}
