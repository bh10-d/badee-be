import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import {
  type AiVerificationStatus,
  type AnnotationAuthorType,
  type DatasetMediaAngle,
  type DatasetOutcome,
  type DatasetSampleSource,
  type DatasetSampleStatus,
  type KnowledgeEntryType,
  type KnowledgeTrustLevel,
  type Prisma,
} from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  type ParamMap,
  parseGcodeConfigMetadata,
  parseGcodeForAnalysis,
} from '../print-config/gcode-analyzer.util';
import {
  analyzePrintQuality,
  type QualityParamPatch,
  validateAndClampPatches,
} from '../print-config/print-quality-analyzer';
import { KnowledgeGovernanceService } from '../slicing-intelligence/knowledge/knowledge-governance.service';
import {
  computeMissingKnowledgeContext,
  type LegacyEvidenceRow,
  type LegacyPrintKnowledgeRow,
  mapLegacyDbRowToKnowledgeV2,
  mapTrustLevelV1ToLifecycleV2,
  TRUST_LEVEL_V1_TO_V2_MAPPING_TABLE,
} from '../slicing-intelligence/knowledge/knowledge-v1-v2-bridge';
import {
  addAnnotationSchema,
  createKnowledgeSchema,
  createManualSampleSchema,
  importKnowledgeSchema,
  mediaUploadMetaSchema,
  normalizeTags,
  reviewSampleSchema,
  SUGGESTED_DEFECT_TAGS,
  updateKnowledgeSchema,
  updateKnowledgeTrustSchema,
  verifyAiAnnotationSchema,
} from './dataset.constants';
import { DatasetStorageService } from './dataset-storage.service';
import {
  buildKnowledgeSpecCatalog,
  inferKnowledgeTemplate,
  type KnowledgeSpecWarning,
  knowledgeImportItemSchema,
  normalizeKnowledgeDraft,
  parseKnowledgeImportPayload,
} from './knowledge-spec';

export interface ListSamplesFilter {
  status?: string;
  outcome?: string;
  brand?: string;
  model?: string;
  material?: string;
  defectTag?: string;
  hasMedia?: boolean;
  needsAiReview?: boolean;
  search?: string;
  limit?: number;
  page?: number;
  cursor?: string;
}

export interface ListKnowledgeFilter {
  scope?: string;
  entryType?: string;
  brand?: string;
  model?: string;
  material?: string;
  defectTag?: string;
  trustLevel?: string;
  search?: string;
  limit?: number;
  page?: number;
  summaryOnly?: boolean;
}

@Injectable()
export class DatasetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: DatasetStorageService,
    @Optional() private readonly knowledgeGovernance?: KnowledgeGovernanceService,
  ) {}

  private serializeMedia(m: {
    id: string;
    sampleId: string;
    kind: string;
    angleTag: string;
    filename: string;
    storagePath: string;
    mimeType: string;
    sizeBytes: number;
    caption: string | null;
    createdAt: Date;
  }) {
    return {
      id: m.id,
      sampleId: m.sampleId,
      kind: m.kind,
      angleTag: m.angleTag,
      filename: m.filename,
      mimeType: m.mimeType,
      sizeBytes: m.sizeBytes,
      caption: m.caption,
      url: `/api/dataset/media/${m.id}`,
      localPath: m.storagePath,
      createdAt: m.createdAt.toISOString(),
    };
  }

  private serializeAnnotation(a: {
    id: string;
    sampleId: string;
    authorType: string;
    authorName: string;
    defectTags: string[];
    observations: string;
    suspectedCauses: string | null;
    recommendedChanges: string | null;
    suggestedPatchesJson: Prisma.JsonValue | null;
    modelName: string | null;
    promptVersion: string | null;
    confidence: number | null;
    humanVerification: string;
    verifiedNote: string | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: a.id,
      sampleId: a.sampleId,
      authorType: a.authorType,
      authorName: a.authorName,
      defectTags: a.defectTags,
      observations: a.observations,
      suspectedCauses: a.suspectedCauses,
      recommendedChanges: a.recommendedChanges,
      suggestedPatches: (a.suggestedPatchesJson as QualityParamPatch[] | null) ?? [],
      modelName: a.modelName,
      promptVersion: a.promptVersion,
      confidence: a.confidence,
      humanVerification: a.humanVerification,
      verifiedNote: a.verifiedNote,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    };
  }

  async getStats() {
    const [
      draftCount,
      reviewedCount,
      discardedCount,
      knowledgeCount,
      pendingKnowledgeCount,
      mediaCount,
      needsAi,
    ] = await Promise.all([
      this.prisma.printDatasetSample.count({ where: { status: 'draft' } }),
      this.prisma.printDatasetSample.count({ where: { status: 'reviewed' } }),
      this.prisma.printDatasetSample.count({ where: { status: 'discarded' } }),
      this.prisma.printKnowledgeEntry.count(),
      this.prisma.printKnowledgeEntry.count({ where: { trustLevel: 'unverified' } }),
      this.prisma.datasetMedia.count(),
      this.prisma.printDatasetSample.count({
        where: {
          status: { not: 'discarded' },
          media: { some: { kind: { in: ['photo', 'video'] } } },
          annotations: { none: { authorType: 'ai_vision' } },
        },
      }),
    ]);
    return {
      draftCount,
      reviewedCount,
      discardedCount,
      knowledgeCount,
      pendingKnowledgeCount,
      mediaCount,
      needsAiReviewCount: needsAi,
    };
  }

  async listTags() {
    const [annRows, knowRows] = await Promise.all([
      this.prisma.datasetAnnotation.findMany({ select: { defectTags: true } }),
      this.prisma.printKnowledgeEntry.findMany({ select: { defectTags: true } }),
    ]);
    const counts = new Map<string, number>();
    for (const row of [...annRows, ...knowRows]) {
      for (const tag of row.defectTags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const suggestedSet = new Set<string>(SUGGESTED_DEFECT_TAGS);
    const customUsed = Array.from(counts.entries())
      .filter(([tag]) => !suggestedSet.has(tag))
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => ({ tag, count }));

    return {
      suggested: SUGGESTED_DEFECT_TAGS.map((tag) => ({ tag, count: counts.get(tag) ?? 0 })),
      customUsed,
    };
  }

  async listSamples(filter: ListSamplesFilter) {
    const limit = Math.max(1, Math.min(50, Number(filter.limit) || 20));
    const where: Prisma.PrintDatasetSampleWhereInput = {};

    if (filter.status && ['draft', 'reviewed', 'discarded'].includes(filter.status)) {
      where.status = filter.status as DatasetSampleStatus;
    } else if (!filter.status) {
      where.status = { not: 'discarded' };
    }
    if (filter.outcome && ['unreviewed', 'pass', 'minor_issues', 'fail'].includes(filter.outcome)) {
      where.outcome = filter.outcome as DatasetOutcome;
    }
    if (filter.brand?.trim()) where.printerBrand = filter.brand.trim().toLowerCase();
    if (filter.model?.trim()) {
      where.printerModel = { contains: filter.model.trim().toLowerCase(), mode: 'insensitive' };
    }
    if (filter.material?.trim()) {
      where.materialCode = { equals: filter.material.trim().toUpperCase(), mode: 'insensitive' };
    }
    if (filter.defectTag?.trim()) {
      const normTag = normalizeTags([filter.defectTag])[0];
      if (normTag) {
        where.annotations = { some: { defectTags: { has: normTag } } };
      }
    }
    if (filter.hasMedia) {
      where.media = { some: { kind: { in: ['photo', 'video'] } } };
    }
    if (filter.needsAiReview) {
      where.status = { not: 'discarded' };
      where.media = { some: { kind: { in: ['photo', 'video'] } } };
      where.annotations = { none: { authorType: 'ai_vision' } };
    }
    if (filter.search?.trim()) {
      const q = filter.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { printerName: { contains: q, mode: 'insensitive' } },
        { filamentBrand: { contains: q, mode: 'insensitive' } },
        { gcodeFilename: { contains: q, mode: 'insensitive' } },
        { annotations: { some: { observations: { contains: q, mode: 'insensitive' } } } },
      ];
    }

    const pageNum = Math.max(1, Number(filter.page) || 1);
    const useOffset = !filter.cursor && filter.page !== undefined;

    const [totalCount, rows] = await Promise.all([
      this.prisma.printDatasetSample.count({ where }),
      this.prisma.printDatasetSample.findMany({
        where,
        take: limit + 1,
        ...(filter.cursor
          ? { cursor: { id: filter.cursor }, skip: 1 }
          : useOffset
            ? { skip: (pageNum - 1) * limit }
            : {}),
        orderBy: { createdAt: 'desc' },
        include: {
          media: { orderBy: { createdAt: 'asc' } },
          annotations: { orderBy: { createdAt: 'desc' } },
        },
      }),
    ]);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? (page[page.length - 1]?.id ?? null) : null;

    return {
      totalCount,
      page: pageNum,
      limit,
      totalPages: Math.max(1, Math.ceil(totalCount / limit)),
      nextCursor,
      truncated: hasMore,
      items: page.map((s) => {
        const allTags = Array.from(new Set(s.annotations.flatMap((a) => a.defectTags)));
        const hasAiReview = s.annotations.some((a) => a.authorType === 'ai_vision');
        const hasHumanReview = s.annotations.some((a) => a.authorType !== 'ai_vision');
        return {
          id: s.id,
          title: s.title,
          sourceType: s.sourceType,
          status: s.status,
          outcome: s.outcome,
          printerId: s.printerId,
          printerName: s.printerName,
          printerBrand: s.printerBrand,
          printerModel: s.printerModel,
          nozzleMm: s.nozzleMm,
          materialCode: s.materialCode,
          filamentBrand: s.filamentBrand,
          bedType: s.bedType,
          layerHeightMm: s.layerHeightMm,
          nozzleTempC: s.nozzleTempC,
          bedTempC: s.bedTempC,
          outerWallSpeedMmS: s.outerWallSpeedMmS,
          estimatedSec: s.estimatedSec,
          filamentGrams: s.filamentGrams,
          analyzerScore: s.analyzerScore,
          gcodeFilename: s.gcodeFilename,
          hasGcode: Boolean(s.gcodeStoragePath),
          defectTags: allTags,
          hasAiReview,
          hasHumanReview,
          mediaCount: s.media.length,
          photoCount: s.media.filter((m) => m.kind === 'photo').length,
          videoCount: s.media.filter((m) => m.kind === 'video').length,
          coverMediaUrl: s.media.find((m) => m.kind === 'photo')
            ? `/api/dataset/media/${s.media.find((m) => m.kind === 'photo')!.id}`
            : null,
          media: s.media.map((m) => this.serializeMedia(m)),
          annotations: s.annotations.map((a) => this.serializeAnnotation(a)),
          reviewedAt: s.reviewedAt?.toISOString() ?? null,
          createdAt: s.createdAt.toISOString(),
          updatedAt: s.updatedAt.toISOString(),
        };
      }),
    };
  }

  async getSampleDetail(id: string) {
    const s = await this.prisma.printDatasetSample.findUnique({
      where: { id },
      include: {
        media: { orderBy: { createdAt: 'asc' } },
        annotations: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!s) throw new NotFoundException(`Dataset sample "${id}" not found`);

    return {
      id: s.id,
      title: s.title,
      sourceType: s.sourceType,
      status: s.status,
      outcome: s.outcome,
      printerId: s.printerId,
      printerName: s.printerName,
      printerBrand: s.printerBrand,
      printerModel: s.printerModel,
      nozzleMm: s.nozzleMm,
      materialCode: s.materialCode,
      filamentBrand: s.filamentBrand,
      bedType: s.bedType,
      layerHeightMm: s.layerHeightMm,
      nozzleTempC: s.nozzleTempC,
      bedTempC: s.bedTempC,
      outerWallSpeedMmS: s.outerWallSpeedMmS,
      estimatedSec: s.estimatedSec,
      filamentGrams: s.filamentGrams,
      analyzerScore: s.analyzerScore,
      printJobId: s.printJobId,
      sliceRecordId: s.sliceRecordId,
      orderId: s.orderId,
      gcodeFilename: s.gcodeFilename,
      hasGcode: Boolean(s.gcodeStoragePath),
      gcodeSha256: s.gcodeSha256,
      effectiveConfig: s.effectiveConfigJson,
      featureVector: s.featureVectorJson,
      telemetrySummary: s.telemetrySummaryJson,
      media: s.media.map((m) => this.serializeMedia(m)),
      annotations: s.annotations.map((a) => this.serializeAnnotation(a)),
      humanAnnotations: s.annotations
        .filter((a) => a.authorType !== 'ai_vision')
        .map((a) => this.serializeAnnotation(a)),
      aiAnnotations: s.annotations
        .filter((a) => a.authorType === 'ai_vision')
        .map((a) => this.serializeAnnotation(a)),
      reviewedAt: s.reviewedAt?.toISOString() ?? null,
      discardedAt: s.discardedAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    };
  }

  async createManualSample(raw: unknown, authorName = 'Operator') {
    const parsed = createManualSampleSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;

    let printerBrand = d.printerBrand.toLowerCase();
    let printerModel = d.printerModel.toLowerCase();
    let printerName = d.printerName;

    if (d.printerId) {
      const p = await this.prisma.printer.findUnique({ where: { id: d.printerId } });
      if (p) {
        printerBrand = p.brand;
        printerModel = p.model;
        if (!printerName) printerName = p.name;
      }
    }

    const metadata = d.gcodeText ? parseGcodeConfigMetadata(d.gcodeText) : null;
    if (!d.printerId && metadata?.printerBrand) printerBrand = metadata.printerBrand;
    if (!d.printerId && metadata?.printerModel) printerModel = metadata.printerModel;

    let featureVectorJson: Prisma.InputJsonValue | undefined;
    let analyzerScore: number | null = null;
    if (d.gcodeText) {
      const gcodeParsed = parseGcodeForAnalysis(d.gcodeText, 200_000);
      const mergedMap: ParamMap = {
        ...(metadata?.extractedConfig ?? {}),
        ...((d.effectiveConfigJson as ParamMap | undefined) ?? {}),
      };
      const report = analyzePrintQuality(
        gcodeParsed,
        mergedMap,
        mergedMap,
        mergedMap,
        printerBrand,
        printerModel,
        'vi',
      );
      featureVectorJson = report.features as unknown as Prisma.InputJsonValue;
      analyzerScore = report.score;
    }

    const effectiveConfig: Record<string, unknown> = {
      ...(metadata?.extractedConfig ?? {}),
      ...(d.effectiveConfigJson ?? {}),
    };

    const hasNote = d.observations.trim().length > 0 || d.defectTags.length > 0;
    const sampleStatus: DatasetSampleStatus =
      d.status === 'reviewed' || (d.outcome !== 'unreviewed' && hasNote) ? 'reviewed' : 'draft';

    const sample = await this.prisma.printDatasetSample.create({
      data: {
        title: d.title,
        sourceType: d.sourceType as DatasetSampleSource,
        status: sampleStatus,
        outcome: d.outcome as DatasetOutcome,
        printerId: d.printerId ?? null,
        printerName,
        printerBrand,
        printerModel,
        nozzleMm: d.nozzleMm ?? metadata?.nozzleMm ?? 0.4,
        materialCode: (d.materialCode || metadata?.materialCode || 'PLA').toUpperCase(),
        filamentBrand: d.filamentBrand,
        bedType: d.bedType || metadata?.bedType || '',
        layerHeightMm: d.layerHeightMm ?? metadata?.layerHeightMm ?? null,
        nozzleTempC: d.nozzleTempC ?? metadata?.nozzleTempC ?? null,
        bedTempC: d.bedTempC ?? metadata?.bedTempC ?? null,
        outerWallSpeedMmS: d.outerWallSpeedMmS ?? metadata?.outerWallSpeedMmS ?? null,
        estimatedSec: metadata?.estimatedSec ?? null,
        filamentGrams: metadata?.filamentGrams ?? null,
        analyzerScore,
        gcodeFilename: d.gcodeFilename ?? null,
        effectiveConfigJson:
          Object.keys(effectiveConfig).length > 0 ? (effectiveConfig as Prisma.InputJsonValue) : undefined,
        featureVectorJson,
        reviewedAt: sampleStatus === 'reviewed' ? new Date() : null,
      },
    });

    if (d.gcodeText) {
      const saved = await this.storage.saveGcodeGzipped(sample.id, d.gcodeText);
      await this.prisma.printDatasetSample.update({
        where: { id: sample.id },
        data: { gcodeStoragePath: saved.storagePath, gcodeSha256: saved.sha256 },
      });
    }

    if (hasNote) {
      await this.prisma.datasetAnnotation.create({
        data: {
          sampleId: sample.id,
          authorType: 'qc',
          authorName,
          defectTags: normalizeTags(d.defectTags),
          observations: d.observations.trim() || 'Initial sample entry',
          suspectedCauses: d.suspectedCauses ?? null,
          recommendedChanges: d.recommendedChanges ?? null,
        },
      });
    }

    return this.getSampleDetail(sample.id);
  }

  async reviewSample(id: string, raw: unknown, fallbackAuthorName: string) {
    const parsed = reviewSampleSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const existing = await this.prisma.printDatasetSample.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Dataset sample "${id}" not found`);
    if (existing.status === 'discarded') {
      throw new BadRequestException('Cannot review a discarded sample');
    }

    const d = parsed.data;
    await this.prisma.$transaction(async (tx) => {
      await tx.printDatasetSample.update({
        where: { id },
        data: {
          title: d.title ?? existing.title,
          status: 'reviewed',
          outcome: d.outcome as DatasetOutcome,
          filamentBrand: d.filamentBrand ?? existing.filamentBrand,
          bedType: d.bedType ?? existing.bedType,
          reviewedAt: new Date(),
        },
      });
      await tx.datasetAnnotation.create({
        data: {
          sampleId: id,
          authorType: d.authorType as AnnotationAuthorType,
          authorName: d.authorName?.trim() || fallbackAuthorName,
          defectTags: normalizeTags(d.defectTags),
          observations: d.observations,
          suspectedCauses: d.suspectedCauses ?? null,
          recommendedChanges: d.recommendedChanges ?? null,
        },
      });
    });

    return this.getSampleDetail(id);
  }

  /**
   * Discards an unneeded sample and IMMEDIATELY deletes its `.gcode.gz` and all attached media
   * from local disk to keep storage clean.
   */
  async discardSample(id: string) {
    const existing = await this.prisma.printDatasetSample.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Dataset sample "${id}" not found`);

    await this.storage.deleteSampleDirectory(id);

    await this.prisma.$transaction(async (tx) => {
      await tx.datasetMedia.deleteMany({ where: { sampleId: id } });
      await tx.printDatasetSample.update({
        where: { id },
        data: {
          status: 'discarded',
          gcodeStoragePath: null,
          discardedAt: new Date(),
        },
      });
    });

    return { discarded: true, id, filesPurged: true };
  }

  async deleteSamplePermanently(id: string) {
    const existing = await this.prisma.printDatasetSample.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Dataset sample "${id}" not found`);
    await this.storage.deleteSampleDirectory(id);
    await this.prisma.printDatasetSample.delete({ where: { id } });
    return { deleted: true, id };
  }

  async uploadSampleMedia(
    sampleId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
    rawMeta: unknown,
  ) {
    const sample = await this.prisma.printDatasetSample.findUnique({ where: { id: sampleId } });
    if (!sample) throw new NotFoundException(`Dataset sample "${sampleId}" not found`);
    if (sample.status === 'discarded') {
      throw new BadRequestException('Cannot attach media to a discarded sample');
    }

    const meta = mediaUploadMetaSchema.safeParse(rawMeta ?? {});
    if (!meta.success) {
      throw new BadRequestException(meta.error.flatten().fieldErrors);
    }

    const saved = await this.storage.saveSampleMediaBuffer(
      sampleId,
      file.originalname,
      file.mimetype,
      file.buffer,
    );

    const media = await this.prisma.datasetMedia.create({
      data: {
        sampleId,
        kind: saved.kind,
        angleTag: meta.data.angleTag as DatasetMediaAngle,
        filename: saved.cleanFilename,
        storagePath: saved.storagePath,
        mimeType: saved.mimeType,
        sizeBytes: saved.sizeBytes,
        caption: meta.data.caption ?? null,
      },
    });

    // If user uploaded a `.gcode` file to a sample that didn't have one yet, parse & store it too!
    if (saved.kind === 'gcode' && !sample.gcodeStoragePath) {
      const gcodeText = file.buffer.toString('utf8');
      const gz = await this.storage.saveGcodeGzipped(sampleId, gcodeText);
      const parsedMeta = parseGcodeConfigMetadata(gcodeText);
      const gcodeParsed = parseGcodeForAnalysis(gcodeText, 200_000);
      const report = analyzePrintQuality(
        gcodeParsed,
        parsedMeta.extractedConfig,
        parsedMeta.extractedConfig,
        parsedMeta.extractedConfig,
        sample.printerBrand || parsedMeta.printerBrand || 'elegoo',
        sample.printerModel || parsedMeta.printerModel || 'cc1',
        'vi',
      );
      await this.prisma.printDatasetSample.update({
        where: { id: sampleId },
        data: {
          gcodeFilename: saved.cleanFilename,
          gcodeStoragePath: gz.storagePath,
          gcodeSha256: gz.sha256,
          layerHeightMm: sample.layerHeightMm ?? parsedMeta.layerHeightMm,
          nozzleTempC: sample.nozzleTempC ?? parsedMeta.nozzleTempC,
          bedTempC: sample.bedTempC ?? parsedMeta.bedTempC,
          outerWallSpeedMmS: sample.outerWallSpeedMmS ?? parsedMeta.outerWallSpeedMmS,
          analyzerScore: report.score,
          effectiveConfigJson: parsedMeta.extractedConfig as Prisma.InputJsonValue,
          featureVectorJson: report.features as unknown as Prisma.InputJsonValue,
        },
      });
    }

    return this.serializeMedia(media);
  }

  async deleteSampleMedia(mediaId: string) {
    const media = await this.prisma.datasetMedia.findUnique({ where: { id: mediaId } });
    if (!media) throw new NotFoundException(`Dataset media "${mediaId}" not found`);
    await this.storage.deleteFileSafe(media.storagePath);
    await this.prisma.datasetMedia.delete({ where: { id: mediaId } });
    return { deleted: true, id: mediaId };
  }

  async resolveMediaFile(mediaId: string) {
    const media = await this.prisma.datasetMedia.findUnique({ where: { id: mediaId } });
    if (!media) throw new NotFoundException(`Dataset media "${mediaId}" not found`);
    return {
      filePath: this.storage.resolveSafeFilePath(media.storagePath),
      mimeType: media.mimeType,
      filename: media.filename,
    };
  }

  async readSampleGcode(sampleId: string): Promise<{ filename: string; text: string }> {
    const sample = await this.prisma.printDatasetSample.findUnique({ where: { id: sampleId } });
    if (!sample) throw new NotFoundException(`Dataset sample "${sampleId}" not found`);
    if (!sample.gcodeStoragePath) {
      throw new NotFoundException(`Sample "${sampleId}" has no stored G-code file`);
    }
    const text = await this.storage.readGcodeText(sample.gcodeStoragePath);
    return { filename: sample.gcodeFilename || `${sample.title}.gcode`, text };
  }

  async addAnnotation(sampleId: string, raw: unknown, defaultAuthor = '') {
    const sample = await this.prisma.printDatasetSample.findUnique({ where: { id: sampleId } });
    if (!sample) throw new NotFoundException(`Dataset sample "${sampleId}" not found`);

    const parsed = addAnnotationSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;

    // Pass any AI/human suggested parameter patches through the Hardware Safety Gate automatically!
    let safePatches: QualityParamPatch[] | undefined;
    let clampedWarnings: string[] = [];
    if (d.suggestedPatches && d.suggestedPatches.length > 0) {
      const checked = validateAndClampPatches({
        brand: sample.printerBrand,
        model: sample.printerModel,
        machine: { nozzle_diameter: sample.nozzleMm },
        patches: d.suggestedPatches.map((p) => ({
          scope: p.scope,
          key: p.key,
          label: p.label || p.key,
          from: p.from,
          to: p.to,
          unit: p.unit,
          reason: p.reason,
        })),
      });
      safePatches = checked.safePatches;
      clampedWarnings = checked.clampedWarnings;
    }

    const created = await this.prisma.datasetAnnotation.create({
      data: {
        sampleId,
        authorType: d.authorType as AnnotationAuthorType,
        authorName:
          d.authorName.trim() ||
          defaultAuthor ||
          (d.authorType === 'ai_vision' ? d.modelName || 'antigravity-vision' : 'QC'),
        defectTags: normalizeTags(d.defectTags),
        observations: d.observations,
        suspectedCauses: d.suspectedCauses ?? null,
        recommendedChanges: d.recommendedChanges ?? null,
        suggestedPatchesJson: safePatches ? (safePatches as unknown as Prisma.InputJsonValue) : undefined,
        modelName: d.modelName ?? (d.authorType === 'ai_vision' ? 'antigravity-vision' : null),
        promptVersion: d.promptVersion ?? null,
        confidence: d.confidence ?? null,
        humanVerification: d.authorType === 'ai_vision' ? 'unreviewed' : 'agreed',
      },
    });

    return {
      annotation: this.serializeAnnotation(created),
      clampedWarnings,
    };
  }

  async verifyAiAnnotation(annotationId: string, raw: unknown) {
    const existing = await this.prisma.datasetAnnotation.findUnique({ where: { id: annotationId } });
    if (!existing) throw new NotFoundException(`Annotation "${annotationId}" not found`);

    const parsed = verifyAiAnnotationSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;
    const updated = await this.prisma.datasetAnnotation.update({
      where: { id: annotationId },
      data: {
        humanVerification: d.humanVerification as AiVerificationStatus,
        verifiedNote: d.verifiedNote ?? existing.verifiedNote,
        ...(d.defectTags ? { defectTags: normalizeTags(d.defectTags) } : {}),
      },
    });
    return this.serializeAnnotation(updated);
  }

  /**
   * Deterministic similarity ranker that retrieves Top-K reviewed successful reference prints
   * matching a target printer / material / layer height / speed / defect concern.
   */
  async findSimilarReferencePrints(opts: {
    brand?: string;
    model?: string;
    materialCode?: string;
    layerHeightMm?: number;
    nozzleMm?: number;
    avoidDefectTags?: string[];
    outcomeOnly?: 'pass';
    strictMachineAndMaterial?: boolean;
    limit?: number;
  }) {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 5));
    const avoidSet = new Set(normalizeTags(opts.avoidDefectTags));
    const bTarget = opts.brand?.toLowerCase().trim() ?? '';
    const mTarget = opts.model?.toLowerCase().trim() ?? '';
    const matTarget = opts.materialCode?.toUpperCase().trim() ?? '';

    const where: Prisma.PrintDatasetSampleWhereInput = {
      status: 'reviewed',
      outcome: opts.outcomeOnly === 'pass' ? 'pass' : { in: ['pass', 'minor_issues'] },
    };
    if (opts.strictMachineAndMaterial) {
      if (bTarget) where.printerBrand = bTarget;
      if (mTarget) where.printerModel = { equals: mTarget, mode: 'insensitive' };
      if (matTarget) {
        const matVariants = Array.from(
          new Set([matTarget, ...(matTarget.startsWith('TPU') ? ['TPU', 'TPU 95A'] : [])]),
        );
        where.materialCode =
          matVariants.length === 1
            ? { equals: matTarget, mode: 'insensitive' }
            : { in: matVariants, mode: 'insensitive' };
      }
    }

    const candidates = await this.prisma.printDatasetSample.findMany({
      where,
      orderBy: { reviewedAt: 'desc' },
      take: opts.strictMachineAndMaterial ? 30 : 150,
      include: {
        media: { select: { id: true, kind: true, angleTag: true } },
        annotations: {
          select: {
            authorType: true,
            defectTags: true,
            observations: true,
            recommendedChanges: true,
            humanVerification: true,
          },
        },
      },
    });

    const scored = candidates.map((c) => {
      let score = 0;
      const reasons: string[] = [];

      if (c.outcome === 'pass') {
        score += 30;
        reasons.push('outcome:pass');
      } else {
        score += 12;
      }

      if (bTarget && c.printerBrand.toLowerCase() === bTarget) {
        score += 25;
        reasons.push(`same_brand:${bTarget}`);
      }
      if (mTarget && c.printerModel.toLowerCase() === mTarget) {
        score += 20;
        reasons.push(`same_model:${mTarget}`);
      }
      if (matTarget && c.materialCode.toUpperCase() === matTarget) {
        score += 25;
        reasons.push(`same_material:${matTarget}`);
      }
      if (opts.nozzleMm && Math.abs(c.nozzleMm - opts.nozzleMm) < 0.05) {
        score += 8;
      }
      if (opts.layerHeightMm && c.layerHeightMm) {
        const diff = Math.abs(c.layerHeightMm - opts.layerHeightMm);
        if (diff <= 0.04) {
          score += 12;
          reasons.push(`layer_height~${c.layerHeightMm}mm`);
        } else if (diff <= 0.08) {
          score += 6;
        }
      }

      const tags = Array.from(new Set(c.annotations.flatMap((a) => a.defectTags)));
      const hasAvoidedDefect = tags.some((t) => avoidSet.has(t));
      if (hasAvoidedDefect) {
        score -= 25;
      } else if (avoidSet.size > 0 && c.outcome === 'pass') {
        score += 10;
        reasons.push('free_of_target_defects');
      }

      if (c.media.some((m) => m.kind === 'photo')) score += 5;

      return {
        similarityScore: Math.max(0, score),
        matchReasons: reasons,
        sample: {
          id: c.id,
          title: c.title,
          outcome: c.outcome,
          printerBrand: c.printerBrand,
          printerModel: c.printerModel,
          materialCode: c.materialCode,
          filamentBrand: c.filamentBrand,
          nozzleMm: c.nozzleMm,
          layerHeightMm: c.layerHeightMm,
          nozzleTempC: c.nozzleTempC,
          bedTempC: c.bedTempC,
          outerWallSpeedMmS: c.outerWallSpeedMmS,
          analyzerScore: c.analyzerScore,
          reviewedAt: c.reviewedAt?.toISOString() ?? null,
          defectTags: tags,
          photoCount: c.media.filter((m) => m.kind === 'photo').length,
          keyNotes: c.annotations
            .filter((a) => a.authorType !== 'ai_vision' || a.humanVerification === 'agreed')
            .slice(0, 2)
            .map((a) => ({
              authorType: a.authorType,
              observations: a.observations.slice(0, 280),
              recommendedChanges: a.recommendedChanges?.slice(0, 200) ?? null,
            })),
        },
      };
    });

    scored.sort((a, b) => b.similarityScore - a.similarityScore);
    return scored.slice(0, limit);
  }

  // ==================== KNOWLEDGE BASE ====================

  getKnowledgeSchema() {
    const v1 = buildKnowledgeSpecCatalog(SUGGESTED_DEFECT_TAGS);
    return {
      ...v1,
      canonicalSourceOfTruth: {
        schemaDoc: 'backend/docs/KNOWLEDGE_SCHEMA.md',
        evidencePolicyDoc: 'backend/docs/KNOWLEDGE_EVIDENCE_POLICY.md',
        v1CompatibilityDoc: 'backend/docs/KNOWLEDGE_SPEC_V1.md (V1 compatibility layer)',
        governanceEnforced: true,
      },
      v2Governance: {
        trustLevelV1ToLifecycleV2Mapping: TRUST_LEVEL_V1_TO_V2_MAPPING_TABLE,
        invariant:
          'V1 factory_verified NEVER auto-promotes to V2 empirical_verified without linked physical/controlled/manufacturer KnowledgeEvidenceRecord; missing source fields remain null/unknown.',
      },
    };
  }

  /**
   * Persists a structured KnowledgeEvidenceRecord alongside a knowledge entry without fabricating
   * missing source fields (honestly recording missing context inside `missingInformation`).
   */
  private async recordEvidenceAndSyncV2(entry: {
    id: string;
    entryType: string;
    title: string;
    summary: string;
    sourceUrl: string | null;
    authorCredit: string;
    appliesToBrands: string[];
    appliesToModels: string[];
    appliesToMaterials: string[];
    defectTags: string[];
    parameterPatchJson: unknown;
    trustLevel: string;
  }) {
    const missingInfo = computeMissingKnowledgeContext(entry);
    const patch =
      entry.parameterPatchJson &&
      typeof entry.parameterPatchJson === 'object' &&
      !Array.isArray(entry.parameterPatchJson)
        ? (entry.parameterPatchJson as Record<string, unknown>)
        : {};
    const scalarPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!k.startsWith('_')) scalarPatch[k] = v;
    }

    const mapped = mapLegacyDbRowToKnowledgeV2(entry as LegacyPrintKnowledgeRow, []);
    try {
      await this.prisma.printKnowledgeEntry.update({
        where: { id: entry.id },
        data: {
          knowledgeCategory: mapped.entry.type,
          applicabilityJson: mapped.entry.applicability as unknown as Prisma.InputJsonValue,
          interventionsJson: mapped.entry.interventions as unknown as Prisma.InputJsonValue,
          evidenceType: 'creator_claim',
          lifecycleStatus: mapTrustLevelV1ToLifecycleV2(entry.trustLevel, []),
        },
      });
      await this.prisma.knowledgeEvidenceRecord.create({
        data: {
          knowledgeEntryId: entry.id,
          evidenceType: 'creator_claim',
          sourceUrl: entry.sourceUrl,
          authorCreator: entry.authorCredit || 'unknown',
          extractedClaim: entry.summary || entry.title,
          originalReportedConfigJson:
            Object.keys(scalarPatch).length > 0 ? (scalarPatch as Prisma.InputJsonValue) : undefined,
          missingInformation: missingInfo,
          extractionVersion: '2.0.0',
          isIndependentReplication: false,
        },
      });
    } catch {
      // Safe fallback if V2 tables have not yet been migrated on an older DB instance
    }
  }

  private serializeKnowledgeRow(
    r: {
      id: string;
      entryType: string;
      title: string;
      summary: string;
      content?: string;
      sourceUrl: string | null;
      authorCredit: string;
      mediaStoragePath: string | null;
      mediaFilename: string | null;
      mediaMimeType: string | null;
      mediaSizeBytes: number | null;
      appliesToBrands: string[];
      appliesToModels: string[];
      appliesToMaterials: string[];
      defectTags: string[];
      parameterPatchJson?: Prisma.JsonValue | null;
      trustLevel: string;
      createdAt: Date;
      updatedAt: Date;
    },
    opts?: { includePatchPayload?: boolean },
  ) {
    const patch =
      r.parameterPatchJson && typeof r.parameterPatchJson === 'object' && !Array.isArray(r.parameterPatchJson)
        ? (r.parameterPatchJson as Record<string, unknown>)
        : null;
    const template = inferKnowledgeTemplate({
      entryType: r.entryType,
      parameterPatchJson: patch,
      appliesToMaterials: r.appliesToMaterials,
      appliesToModels: r.appliesToModels,
    });
    const paramCount = patch
      ? Object.keys(patch).filter(
          (k) => !k.startsWith('_') && patch[k] !== null && patch[k] !== undefined && patch[k] !== '',
        ).length
      : 0;
    const hardwareFlags = {
      requiresEnclosure: Boolean(patch?._requiresEnclosure),
      requiresHardenedNozzle: Boolean(patch?._requiresHardenedNozzle),
      forbidAms: Boolean(patch?._forbidAms),
      forbiddenMaterials: Array.isArray(patch?._forbiddenMaterials)
        ? patch._forbiddenMaterials.map((v) => String(v))
        : [],
      warning: typeof patch?._warning === 'string' && patch._warning.trim() ? patch._warning.trim() : null,
      machineScope:
        typeof patch?._machineScope === 'string' && patch._machineScope.trim()
          ? patch._machineScope.trim()
          : null,
    };
    const hasHardwareFlags =
      hardwareFlags.requiresEnclosure ||
      hardwareFlags.requiresHardenedNozzle ||
      hardwareFlags.forbidAms ||
      hardwareFlags.forbiddenMaterials.length > 0 ||
      Boolean(hardwareFlags.warning);

    return {
      id: r.id,
      entryType: r.entryType,
      template,
      title: r.title,
      summary: r.summary,
      content: typeof r.content === 'string' ? r.content : '',
      sourceUrl: r.sourceUrl,
      authorCredit: r.authorCredit,
      sourceKind: typeof patch?._sourceKind === 'string' ? patch._sourceKind : null,
      sourceRef: typeof patch?._sourceRef === 'string' ? patch._sourceRef : null,
      isAiGenerated: Boolean(patch?._aiGenerated),
      isArchive: Boolean(patch?._archiveOnly),
      archiveTopic: typeof patch?._archiveTopic === 'string' ? patch._archiveTopic : null,
      paramCount,
      hasHardwareFlags,
      hardwareFlags,
      hasMedia: Boolean(r.mediaStoragePath),
      mediaUrl: r.mediaStoragePath ? `/api/dataset/knowledge/${r.id}/media` : null,
      mediaLocalPath: r.mediaStoragePath,
      mediaFilename: r.mediaFilename,
      mediaMimeType: r.mediaMimeType,
      mediaSizeBytes: r.mediaSizeBytes,
      appliesToBrands: r.appliesToBrands,
      appliesToModels: r.appliesToModels,
      appliesToMaterials: r.appliesToMaterials,
      defectTags: r.defectTags,
      parameterPatch: opts?.includePatchPayload === false ? null : patch,
      trustLevel: r.trustLevel,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async listKnowledge(filter: ListKnowledgeFilter) {
    const limit = Math.max(1, Math.min(50, Number(filter.limit) || 20));
    const page = Math.max(1, Number(filter.page) || 1);
    const skip = (page - 1) * limit;
    const filterConditions: Prisma.PrintKnowledgeEntryWhereInput[] = [];

    if (filter.brand?.trim()) {
      filterConditions.push({ appliesToBrands: { has: filter.brand.trim().toLowerCase() } });
    }
    if (filter.model?.trim()) {
      filterConditions.push({ appliesToModels: { has: filter.model.trim().toLowerCase() } });
    }
    if (filter.material?.trim()) {
      filterConditions.push({ appliesToMaterials: { has: filter.material.trim().toUpperCase() } });
    }
    if (filter.defectTag?.trim()) {
      const norm = normalizeTags([filter.defectTag])[0];
      if (norm) filterConditions.push({ defectTags: { has: norm } });
    }
    if (filter.search?.trim()) {
      const q = filter.search.trim();
      const qLower = q.toLowerCase();
      filterConditions.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { summary: { contains: q, mode: 'insensitive' } },
          { content: { contains: q, mode: 'insensitive' } },
          { authorCredit: { contains: q, mode: 'insensitive' } },
          { defectTags: { has: normalizeTags([qLower])[0] || qLower } },
          { appliesToModels: { has: qLower } },
        ],
      });
    }

    const filterOnlyWhere: Prisma.PrintKnowledgeEntryWhereInput =
      filterConditions.length > 0 ? { AND: filterConditions } : {};

    // Fetch archive entry IDs first so `farm` exclusion (`id NOT IN (...)`) never trips on
    // PostgreSQL 3-valued JSONB NULL logic when `_archiveOnly` key is absent from `parameterPatchJson`.
    const archiveIdRows = await this.prisma.printKnowledgeEntry.findMany({
      where: { parameterPatchJson: { path: ['_archiveOnly'], equals: true } },
      select: { id: true },
    });
    const archiveIds = archiveIdRows.map((r) => r.id);

    const archiveCondition: Prisma.PrintKnowledgeEntryWhereInput = { id: { in: archiveIds } };
    const farmCondition: Prisma.PrintKnowledgeEntryWhereInput =
      archiveIds.length > 0 ? { id: { notIn: archiveIds } } : {};

    const normalizedScope = filter.scope === 'farm' || filter.scope === 'archive' ? filter.scope : 'all';

    const scopeWhere: Prisma.PrintKnowledgeEntryWhereInput =
      normalizedScope === 'archive'
        ? { AND: [...filterConditions, archiveCondition] }
        : normalizedScope === 'farm'
          ? { AND: [...filterConditions, farmCondition] }
          : filterOnlyWhere;

    const baseWhere: Prisma.PrintKnowledgeEntryWhereInput =
      filter.trustLevel && ['unverified', 'community', 'factory_verified'].includes(filter.trustLevel)
        ? { AND: [scopeWhere, { trustLevel: filter.trustLevel as KnowledgeTrustLevel }] }
        : scopeWhere;

    const where: Prisma.PrintKnowledgeEntryWhereInput =
      filter.entryType &&
      ['community_preset', 'video_guide', 'tip_advice', 'troubleshooting'].includes(filter.entryType)
        ? { AND: [baseWhere, { entryType: filter.entryType as KnowledgeEntryType }] }
        : baseWhere;

    const orderBy: Prisma.PrintKnowledgeEntryOrderByWithRelationInput[] =
      filter.trustLevel === 'unverified'
        ? [{ updatedAt: 'desc' }]
        : [{ trustLevel: 'desc' }, { updatedAt: 'desc' }];

    const [totalCount, allScopeTotal, archiveScopeTotal, facetGroups, trustGroups, rows] = await Promise.all([
      this.prisma.printKnowledgeEntry.count({ where }),
      this.prisma.printKnowledgeEntry.count({ where: filterOnlyWhere }),
      this.prisma.printKnowledgeEntry.count({
        where: { AND: [...filterConditions, archiveCondition] },
      }),
      this.prisma.printKnowledgeEntry.groupBy({
        by: ['entryType'],
        where: baseWhere,
        _count: { _all: true },
      }),
      this.prisma.printKnowledgeEntry.groupBy({
        by: ['trustLevel'],
        where: scopeWhere,
        _count: { _all: true },
      }),
      this.prisma.printKnowledgeEntry.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        ...(filter.summaryOnly
          ? {
              select: {
                id: true,
                entryType: true,
                title: true,
                summary: true,
                sourceUrl: true,
                authorCredit: true,
                mediaStoragePath: true,
                mediaFilename: true,
                mediaMimeType: true,
                mediaSizeBytes: true,
                appliesToBrands: true,
                appliesToModels: true,
                appliesToMaterials: true,
                defectTags: true,
                parameterPatchJson: true,
                trustLevel: true,
                createdAt: true,
                updatedAt: true,
              },
            }
          : {}),
      }),
    ]);

    const scopeCounts = {
      all: allScopeTotal,
      farm: Math.max(0, allScopeTotal - archiveScopeTotal),
      archive: archiveScopeTotal,
    };

    const typeCounts: Record<string, number> = {
      all: 0,
      community_preset: 0,
      troubleshooting: 0,
      tip_advice: 0,
      video_guide: 0,
    };
    for (const g of facetGroups) {
      typeCounts[g.entryType] = g._count._all;
      typeCounts.all += g._count._all;
    }

    const trustCounts: Record<string, number> = {
      all: 0,
      unverified: 0,
      community: 0,
      factory_verified: 0,
    };
    for (const g of trustGroups) {
      trustCounts[g.trustLevel] = g._count._all;
      trustCounts.all += g._count._all;
    }

    return {
      totalCount,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(totalCount / limit)),
      truncated: skip + rows.length < totalCount,
      scopeCounts,
      typeCounts,
      trustCounts,
      items: rows.map((r) => this.serializeKnowledgeRow(r, { includePatchPayload: !filter.summaryOnly })),
    };
  }

  async getKnowledgeDetail(id: string) {
    const r = await this.prisma.printKnowledgeEntry.findUnique({ where: { id } });
    if (!r) throw new NotFoundException(`Knowledge entry "${id}" not found`);
    return this.serializeKnowledgeRow(r, { includePatchPayload: true });
  }

  async createKnowledge(raw: unknown) {
    const parsed = createKnowledgeSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const normalized = normalizeKnowledgeDraft(parsed.data, {
      defaultTrustLevel: parsed.data.trustLevel ?? 'community',
    });
    // Enforce V2 KnowledgeGovernance: raw create API cannot silently elevate to factory_verified without physical evidence
    const safeInitialTrust: KnowledgeTrustLevel =
      normalized.trustLevel === 'factory_verified'
        ? 'community'
        : (normalized.trustLevel as KnowledgeTrustLevel);

    const created = await this.prisma.printKnowledgeEntry.create({
      data: {
        entryType: normalized.entryType as KnowledgeEntryType,
        title: normalized.title,
        summary: normalized.summary,
        content: normalized.content,
        sourceUrl: normalized.sourceUrl,
        authorCredit: normalized.authorCredit,
        appliesToBrands: normalized.appliesToBrands,
        appliesToModels: normalized.appliesToModels,
        appliesToMaterials: normalized.appliesToMaterials,
        defectTags: normalizeTags(normalized.defectTags),
        parameterPatchJson: normalized.parameterPatchJson
          ? (normalized.parameterPatchJson as Prisma.InputJsonValue)
          : undefined,
        trustLevel: safeInitialTrust,
      },
    });
    await this.recordEvidenceAndSyncV2(created);
    return {
      ...this.serializeKnowledgeRow(created, { includePatchPayload: true }),
      v2LifecycleStatus: mapTrustLevelV1ToLifecycleV2(created.trustLevel, []),
      warnings: normalized.warnings,
    };
  }

  async updateKnowledge(id: string, raw: unknown) {
    const existing = await this.prisma.printKnowledgeEntry.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Knowledge entry "${id}" not found`);

    const parsed = updateKnowledgeSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;
    const existingPatch =
      existing.parameterPatchJson &&
      typeof existing.parameterPatchJson === 'object' &&
      !Array.isArray(existing.parameterPatchJson)
        ? (existing.parameterPatchJson as Record<string, unknown>)
        : {};

    // Preserve system spec keys (`_aiGenerated`, `_sourceKind`, `_sourceRef`, `_archiveOnly`, `_archiveTopic`) unless explicitly replaced
    const mergedPatch: Record<string, unknown> =
      d.parameterPatchJson !== undefined
        ? {
            ...(existingPatch._aiGenerated ? { _aiGenerated: existingPatch._aiGenerated } : {}),
            ...(existingPatch._sourceKind ? { _sourceKind: existingPatch._sourceKind } : {}),
            ...(existingPatch._sourceRef ? { _sourceRef: existingPatch._sourceRef } : {}),
            ...(existingPatch._archiveOnly !== undefined ? { _archiveOnly: existingPatch._archiveOnly } : {}),
            ...(existingPatch._archiveTopic ? { _archiveTopic: existingPatch._archiveTopic } : {}),
            ...(d.parameterPatchJson ?? {}),
          }
        : { ...existingPatch };

    const normalized = normalizeKnowledgeDraft(
      {
        template:
          d.template ??
          inferKnowledgeTemplate({
            entryType: d.entryType ?? existing.entryType,
            parameterPatchJson: mergedPatch,
            appliesToMaterials: d.appliesToMaterials ?? existing.appliesToMaterials,
            appliesToModels: d.appliesToModels ?? existing.appliesToModels,
          }),
        entryType: (d.entryType ?? existing.entryType) as KnowledgeEntryType,
        kicker: d.kicker,
        title: d.title ?? existing.title,
        summary: d.summary ?? existing.summary,
        content: d.content ?? existing.content,
        sourceUrl: d.sourceUrl !== undefined ? d.sourceUrl : existing.sourceUrl,
        authorCredit: d.authorCredit ?? existing.authorCredit,
        sourceKind: d.sourceKind,
        sourceRef: d.sourceRef,
        appliesToBrands: d.appliesToBrands ?? existing.appliesToBrands,
        appliesToModels: d.appliesToModels ?? existing.appliesToModels,
        appliesToMaterials: d.appliesToMaterials ?? existing.appliesToMaterials,
        defectTags: d.defectTags ?? existing.defectTags,
        parameterPatchJson: mergedPatch,
        hardwareFlags: d.hardwareFlags,
        trustLevel: (d.trustLevel ?? existing.trustLevel) as KnowledgeTrustLevel,
      },
      {
        defaultTrustLevel: (d.trustLevel ?? existing.trustLevel) as KnowledgeTrustLevel,
      },
    );

    const updated = await this.prisma.printKnowledgeEntry.update({
      where: { id },
      data: {
        entryType: normalized.entryType as KnowledgeEntryType,
        title: normalized.title,
        summary: normalized.summary,
        content: normalized.content,
        sourceUrl: normalized.sourceUrl,
        authorCredit: normalized.authorCredit,
        appliesToBrands: normalized.appliesToBrands,
        appliesToModels: normalized.appliesToModels,
        appliesToMaterials: normalized.appliesToMaterials,
        defectTags: normalizeTags(normalized.defectTags),
        parameterPatchJson: normalized.parameterPatchJson
          ? (normalized.parameterPatchJson as Prisma.InputJsonValue)
          : undefined,
        trustLevel: normalized.trustLevel as KnowledgeTrustLevel,
      },
    });
    return {
      ...this.serializeKnowledgeRow(updated, { includePatchPayload: true }),
      warnings: normalized.warnings,
    };
  }

  async updateKnowledgeTrust(id: string, raw: unknown) {
    const existing = await this.prisma.printKnowledgeEntry.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Knowledge entry "${id}" not found`);

    const parsed = updateKnowledgeTrustSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    // Load linked V2 evidence records if migrated so V2 KnowledgeGovernanceService governs trust transitions!
    let evRows: LegacyEvidenceRow[] = [];
    try {
      if (this.prisma.knowledgeEvidenceRecord?.findMany) {
        evRows = await this.prisma.knowledgeEvidenceRecord.findMany({
          where: { knowledgeEntryId: id },
        });
      }
    } catch {
      evRows = [];
    }

    const mapped = mapLegacyDbRowToKnowledgeV2(existing as unknown as LegacyPrintKnowledgeRow, evRows);
    const requestedExplicitLifecycle =
      raw && typeof raw === 'object' && 'lifecycleStatus' in raw
        ? String((raw as Record<string, unknown>).lifecycleStatus ?? '')
        : '';

    const gov = this.knowledgeGovernance ?? new KnowledgeGovernanceService();
    let nextLifecycle = mapTrustLevelV1ToLifecycleV2(parsed.data.trustLevel, evRows);
    let governanceWarning: string | null = null;

    if (
      requestedExplicitLifecycle === 'empirical_verified' ||
      requestedExplicitLifecycle === 'production_eligible'
    ) {
      const check = gov.evaluateLifecycleTransition({
        entry: mapped.entry,
        targetStatus: requestedExplicitLifecycle,
        evidences: mapped.evidences,
        humanReviewerApproved: true,
      });
      if (!check.allowed) {
        throw new BadRequestException(
          check.rejectionReason ||
            `Governance blocked transition to ${requestedExplicitLifecycle} without physical/manufacturer evidence`,
        );
      }
      nextLifecycle = check.nextStatus;
    } else if (parsed.data.trustLevel === 'factory_verified') {
      // Never auto-promote legacy V1 factory_verified to V2 empirical_verified without physical proof!
      const physCheck = gov.evaluateLifecycleTransition({
        entry: mapped.entry,
        targetStatus: 'empirical_verified',
        evidences: mapped.evidences,
        humanReviewerApproved: true,
      });
      if (physCheck.allowed) {
        nextLifecycle = 'empirical_verified';
      } else {
        nextLifecycle = 'evidence_backed';
        governanceWarning =
          'V1 trustLevel=factory_verified mapped conservatively to V2 lifecycleStatus=evidence_backed (requires physical/controlled/manufacturer EvidenceRecordV2 to reach empirical_verified).';
      }
    }

    const existingPatch =
      existing.parameterPatchJson &&
      typeof existing.parameterPatchJson === 'object' &&
      !Array.isArray(existing.parameterPatchJson)
        ? { ...(existing.parameterPatchJson as Record<string, unknown>) }
        : {};
    if (parsed.data.reviewNote?.trim()) {
      existingPatch._reviewNote = parsed.data.reviewNote.trim();
    }
    existingPatch._reviewedAt = new Date().toISOString();
    existingPatch._v2LifecycleStatus = nextLifecycle;

    const updated = await this.prisma.printKnowledgeEntry.update({
      where: { id },
      data: {
        trustLevel: parsed.data.trustLevel as KnowledgeTrustLevel,
        parameterPatchJson: existingPatch as Prisma.InputJsonValue,
      },
    });
    // Sync V2 column if migrated
    try {
      await this.prisma.printKnowledgeEntry.update({
        where: { id },
        data: { lifecycleStatus: nextLifecycle },
      });
    } catch {
      /* optional on pre-migration DB */
    }

    return {
      ...this.serializeKnowledgeRow(updated, { includePatchPayload: true }),
      v2LifecycleStatus: nextLifecycle,
      governanceWarning,
    };
  }

  /**
   * Standard Spec v1 batch ingestion (JSON bundle or Markdown + YAML Frontmatter).
   * Supports `dryRun: true` for instant UI preview & duplicate/safety linting without writing DB.
   * When called via AI Agent (`forceUnverified: true`), entries are strictly locked to `unverified`
   * and NEVER overwrite already human-approved (`factory_verified` / `community`) entries.
   */
  async importKnowledge(
    raw: unknown,
    opts?: { forceUnverified?: boolean; aiGenerated?: boolean; maxItems?: number },
  ) {
    const parsedReq = importKnowledgeSchema.safeParse(raw);
    if (!parsedReq.success) {
      throw new BadRequestException(parsedReq.error.flatten().fieldErrors);
    }
    const req = parsedReq.data;
    const maxItems = opts?.maxItems ?? 50;

    let detectedFormat: 'json' | 'markdown' = 'json';
    let rawItems: Array<Record<string, unknown>> = [];
    try {
      const extracted = parseKnowledgeImportPayload({
        format: req.format,
        rawText: req.rawText,
        entries: req.entries,
      });
      detectedFormat = extracted.detectedFormat;
      rawItems = extracted.items;
    } catch (err) {
      throw new BadRequestException(
        `Không đọc được định dạng gói tri thức (${(err as Error).message}). Vui lòng kiểm tra cú pháp JSON hoặc YAML Frontmatter.`,
      );
    }

    if (rawItems.length === 0) {
      throw new BadRequestException('Không tìm thấy bài tri thức nào trong dữ liệu đầu vào.');
    }
    if (rawItems.length > maxItems) {
      throw new BadRequestException(`Mỗi lần import tối đa ${maxItems} bài (nhận được ${rawItems.length}).`);
    }

    const evaluated: Array<{
      index: number;
      valid: boolean;
      errors: string[];
      warnings: KnowledgeSpecWarning[];
      normalized: ReturnType<typeof normalizeKnowledgeDraft> | null;
      duplicate: {
        status: 'none' | 'db_match' | 'batch_duplicate';
        existingId?: string;
        existingTrustLevel?: string;
      };
    }> = [];

    const seenTitles = new Set<string>();
    const validTitles: string[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const checked = knowledgeImportItemSchema.safeParse(rawItems[i]);
      if (!checked.success) {
        const flat = checked.error.flatten();
        const msgs = [
          ...flat.formErrors,
          ...Object.entries(flat.fieldErrors).map(([k, v]) => `${k}: ${(v ?? []).join(', ')}`),
        ];
        evaluated.push({
          index: i,
          valid: false,
          errors: msgs.length > 0 ? msgs : ['Dữ liệu bài không hợp lệ'],
          warnings: [],
          normalized: null,
          duplicate: { status: 'none' },
        });
        continue;
      }

      const norm = normalizeKnowledgeDraft(checked.data, {
        forceTrustLevel: opts?.forceUnverified ? 'unverified' : undefined,
        defaultTrustLevel: req.defaultTrustLevel,
        aiGenerated: opts?.aiGenerated,
      });
      // For bulk UI import, never allow auto-setting factory_verified via raw payload
      if (!opts?.forceUnverified && norm.trustLevel === 'factory_verified') {
        norm.trustLevel = req.defaultTrustLevel;
      }

      const titleKey = norm.title.toLowerCase();
      const isBatchDup = seenTitles.has(titleKey);
      seenTitles.add(titleKey);
      if (!isBatchDup) validTitles.push(norm.title);

      evaluated.push({
        index: i,
        valid: true,
        errors: [],
        warnings: [...norm.warnings],
        normalized: norm,
        duplicate: isBatchDup ? { status: 'batch_duplicate' } : { status: 'none' },
      });
    }

    // Single batch duplicate lookup (0 N+1)
    const existingRows =
      validTitles.length > 0
        ? await this.prisma.printKnowledgeEntry.findMany({
            where: { title: { in: validTitles } },
            select: { id: true, title: true, trustLevel: true },
          })
        : [];
    const existingByTitle = new Map(existingRows.map((r) => [r.title.toLowerCase(), r]));

    for (const item of evaluated) {
      if (!item.normalized || item.duplicate.status === 'batch_duplicate') continue;
      const match = existingByTitle.get(item.normalized.title.toLowerCase());
      if (match) {
        item.duplicate = {
          status: 'db_match',
          existingId: match.id,
          existingTrustLevel: match.trustLevel,
        };
        item.warnings.push({
          code: 'duplicate_title',
          severity: 'warning',
          field: 'title',
          message: `Đã tồn tại bài trùng tiêu đề (${match.trustLevel === 'factory_verified' ? 'Chuẩn xưởng' : match.trustLevel === 'community' ? 'Tham khảo' : 'Chờ duyệt'}).`,
        });
      }
    }

    const validCount = evaluated.filter((e) => e.valid).length;
    const invalidCount = evaluated.length - validCount;
    const duplicateCount = evaluated.filter((e) => e.duplicate.status !== 'none').length;

    if (req.dryRun) {
      return {
        dryRun: true,
        detectedFormat,
        totalParsed: evaluated.length,
        validCount,
        invalidCount,
        duplicateCount,
        items: evaluated.map((e) => ({
          index: e.index,
          valid: e.valid,
          errors: e.errors,
          warnings: e.warnings,
          duplicate: e.duplicate,
          entry: e.normalized
            ? {
                template: e.normalized.template,
                entryType: e.normalized.entryType,
                title: e.normalized.title,
                summary: e.normalized.summary,
                authorCredit: e.normalized.authorCredit,
                sourceUrl: e.normalized.sourceUrl,
                appliesToBrands: e.normalized.appliesToBrands,
                appliesToModels: e.normalized.appliesToModels,
                appliesToMaterials: e.normalized.appliesToMaterials,
                defectTags: e.normalized.defectTags,
                paramCount: e.normalized.parameterPatchJson
                  ? Object.keys(e.normalized.parameterPatchJson).filter((k) => !k.startsWith('_')).length
                  : 0,
                parameterPatch: e.normalized.parameterPatchJson,
                trustLevel: e.normalized.trustLevel,
              }
            : null,
        })),
      };
    }

    // Commit valid items cleanly
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let failedCount = invalidCount;

    const results: Array<{
      index: number;
      action: 'created' | 'updated' | 'skipped' | 'failed';
      id?: string;
      title?: string;
      trustLevel?: string;
      reason?: string;
      warnings: KnowledgeSpecWarning[];
    }> = [];

    for (const item of evaluated) {
      if (!item.valid || !item.normalized) {
        results.push({
          index: item.index,
          action: 'failed',
          reason: item.errors.join('; '),
          warnings: item.warnings,
        });
        continue;
      }

      const norm = item.normalized;

      if (item.duplicate.status === 'batch_duplicate') {
        skippedCount++;
        results.push({
          index: item.index,
          action: 'skipped',
          title: norm.title,
          reason: 'Trùng tiêu đề trong cùng gói import',
          warnings: item.warnings,
        });
        continue;
      }

      if (item.duplicate.status === 'db_match' && item.duplicate.existingId) {
        if (req.onDuplicate === 'skip') {
          skippedCount++;
          results.push({
            index: item.index,
            action: 'skipped',
            id: item.duplicate.existingId,
            title: norm.title,
            reason: 'Đã tồn tại trong kho tri thức (bỏ qua theo cấu hình)',
            warnings: item.warnings,
          });
          continue;
        }
        if (req.onDuplicate === 'update_draft') {
          if (item.duplicate.existingTrustLevel !== 'unverified') {
            skippedCount++;
            results.push({
              index: item.index,
              action: 'skipped',
              id: item.duplicate.existingId,
              title: norm.title,
              reason: `Không ghi đè bài đã duyệt (${item.duplicate.existingTrustLevel}) để bảo vệ dữ liệu chuẩn xưởng`,
              warnings: item.warnings,
            });
            continue;
          }
          const updated = await this.prisma.printKnowledgeEntry.update({
            where: { id: item.duplicate.existingId },
            data: {
              entryType: norm.entryType as KnowledgeEntryType,
              summary: norm.summary,
              content: norm.content,
              sourceUrl: norm.sourceUrl,
              authorCredit: norm.authorCredit,
              appliesToBrands: norm.appliesToBrands,
              appliesToModels: norm.appliesToModels,
              appliesToMaterials: norm.appliesToMaterials,
              defectTags: normalizeTags(norm.defectTags),
              parameterPatchJson: norm.parameterPatchJson
                ? (norm.parameterPatchJson as Prisma.InputJsonValue)
                : undefined,
              trustLevel: 'unverified',
            },
          });
          updatedCount++;
          results.push({
            index: item.index,
            action: 'updated',
            id: updated.id,
            title: updated.title,
            trustLevel: updated.trustLevel,
            warnings: item.warnings,
          });
          continue;
        }
      }

      try {
        const created = await this.prisma.printKnowledgeEntry.create({
          data: {
            entryType: norm.entryType as KnowledgeEntryType,
            title: norm.title,
            summary: norm.summary,
            content: norm.content,
            sourceUrl: norm.sourceUrl,
            authorCredit: norm.authorCredit,
            appliesToBrands: norm.appliesToBrands,
            appliesToModels: norm.appliesToModels,
            appliesToMaterials: norm.appliesToMaterials,
            defectTags: normalizeTags(norm.defectTags),
            parameterPatchJson: norm.parameterPatchJson
              ? (norm.parameterPatchJson as Prisma.InputJsonValue)
              : undefined,
            trustLevel: norm.trustLevel as KnowledgeTrustLevel,
          },
        });
        await this.recordEvidenceAndSyncV2(created);
        createdCount++;
        results.push({
          index: item.index,
          action: 'created',
          id: created.id,
          title: created.title,
          trustLevel: created.trustLevel,
          warnings: item.warnings,
        });
      } catch (err) {
        failedCount++;
        results.push({
          index: item.index,
          action: 'failed',
          title: norm.title,
          reason: (err as Error).message,
          warnings: item.warnings,
        });
      }
    }

    return {
      dryRun: false,
      detectedFormat,
      totalParsed: evaluated.length,
      createdCount,
      updatedCount,
      skippedCount,
      failedCount,
      results,
    };
  }

  async attachKnowledgeMedia(
    entryId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    const existing = await this.prisma.printKnowledgeEntry.findUnique({ where: { id: entryId } });
    if (!existing) throw new NotFoundException(`Knowledge entry "${entryId}" not found`);

    if (existing.mediaStoragePath) {
      await this.storage.deleteFileSafe(existing.mediaStoragePath);
    }

    const saved = await this.storage.saveKnowledgeMediaBuffer(
      entryId,
      file.originalname,
      file.mimetype,
      file.buffer,
    );

    const updated = await this.prisma.printKnowledgeEntry.update({
      where: { id: entryId },
      data: {
        mediaStoragePath: saved.storagePath,
        mediaFilename: saved.cleanFilename,
        mediaMimeType: saved.mimeType,
        mediaSizeBytes: saved.sizeBytes,
      },
    });

    return {
      id: updated.id,
      mediaUrl: `/api/dataset/knowledge/${updated.id}/media`,
      mediaFilename: updated.mediaFilename,
      mediaMimeType: updated.mediaMimeType,
      mediaSizeBytes: updated.mediaSizeBytes,
    };
  }

  async resolveKnowledgeMediaFile(entryId: string) {
    const entry = await this.prisma.printKnowledgeEntry.findUnique({ where: { id: entryId } });
    if (!entry?.mediaStoragePath) {
      throw new NotFoundException(`Knowledge media for "${entryId}" not found`);
    }
    return {
      filePath: this.storage.resolveSafeFilePath(entry.mediaStoragePath),
      mimeType: entry.mediaMimeType || 'application/octet-stream',
      filename: entry.mediaFilename || 'attachment',
    };
  }

  async deleteKnowledge(id: string) {
    const existing = await this.prisma.printKnowledgeEntry.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Knowledge entry "${id}" not found`);
    await this.storage.deleteKnowledgeDirectory(id);
    await this.prisma.printKnowledgeEntry.delete({ where: { id } });
    return { deleted: true, id };
  }
}
