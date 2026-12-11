import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { CustomProfileScope, type Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { z } from 'zod';
import { resolvePrinterHardwareSpecs } from '../adapters/core/printer-specs';
import { PrismaService } from '../database/prisma.service';
import { DatasetService } from '../dataset/dataset.service';
import {
  type ConfigLayerMap,
  type ResolveConfigurationInput,
  resolveConfiguration,
} from '../slicing-intelligence/configuration/config-resolver';
import {
  GeometryAnalysisService,
  type GeometryFeatureVector,
} from '../slicing-intelligence/context/geometry-analysis.service';
import { buildPrintContext, type PrintPurpose } from '../slicing-intelligence/context/print-context';
import { IndependentEvaluationService } from '../slicing-intelligence/evaluation/independent-evaluation.service';
import { CanonicalGcodeMeasurementService } from '../slicing-intelligence/measurement/canonical-gcode-measurement.service';
import { CandidateProposalService } from '../slicing-intelligence/optimization/candidate-proposal.service';
import { AdvancedRagService } from '../slicing-intelligence/retrieval/advanced-rag.service';
import { auditGcodeFirmwareCompatibility } from '../slicing-intelligence/safety/firmware-capability-registry';
import { getBuiltInPresetsBundle } from './data/presets';
import { type ParamMap, parseGcodeConfigMetadata, parseGcodeForAnalysis } from './gcode-analyzer.util';
import {
  deriveActiveDefectTags,
  enrichReportWithKnowledgeAndDataset,
  type KnowledgeEntryCandidate,
  type ReferencePrintCandidate,
  resolveDetailedMaterialCode,
} from './knowledge-advisor.util';
import {
  analyzePrintQuality,
  type QualityParamPatch,
  resolveMachineEnvelope,
  validateAndClampPatches,
} from './print-quality-analyzer';
import { getBrandSchemaFilter, getPrinterCapabilityProfile } from './printer-capabilities.util';
import {
  extractKnowledgeAdvisorySignals,
  extractSurfaceAdvisorySignals,
  normalizeSceneOrientationSignals,
  synthesizeRefinementStrategies,
} from './refinement-strategy-advisor';

const paramValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const upsertCustomProfileSchema = z.object({
  scope: z.enum(['machine', 'filament', 'process']),
  name: z.string().trim().min(1).max(120),
  brand: z.string().trim().min(1).max(32).optional().default('elegoo'),
  model: z.string().trim().max(48).optional().default(''),
  materialCode: z.string().trim().max(32).optional().nullable(),
  basePreset: z.string().trim().max(120).optional().nullable(),
  source: z.string().trim().max(32).optional().default('user'),
  values: z.record(z.string(), paramValueSchema),
  notes: z.string().max(2000).optional().nullable(),
});

export const bulkUpsertCustomProfilesSchema = z.object({
  profiles: z.array(upsertCustomProfileSchema).min(1).max(200),
});

export const analyzeStlGeometryRequestSchema = z.object({
  filename: z.string().trim().min(1).max(200).optional().default('model.stl'),
  stlBase64: z
    .string()
    .min(16)
    .max(160 * 1024 * 1024),
  rotationDeg: z
    .object({
      x: z.number().min(-360).max(360).optional(),
      y: z.number().min(-360).max(360).optional(),
      z: z.number().min(-360).max(360).optional(),
    })
    .optional(),
  scalePct: z
    .object({
      x: z.number().min(1).max(2000).optional(),
      y: z.number().min(1).max(2000).optional(),
      z: z.number().min(1).max(2000).optional(),
    })
    .optional(),
  brand: z.string().trim().max(32).optional(),
  model: z.string().trim().max(48).optional(),
});

export const analyzeGcodeRequestSchema = z.object({
  gcodeText: z
    .string()
    .min(1)
    .max(140 * 1024 * 1024)
    .optional(),
  sliceRecordId: z.string().min(1).optional(),
  printerId: z.string().min(1).optional(),
  brand: z.string().trim().max(32).optional(),
  model: z.string().trim().max(48).optional(),
  materialCode: z.string().trim().max(32).optional(),
  purpose: z.enum(['decorative', 'functional', 'precision_mechanical', 'prototype', 'unknown']).optional(),
  geometryFeatureVector: z.unknown().optional(),
  process: z.record(z.string(), paramValueSchema).optional(),
  filament: z.record(z.string(), paramValueSchema).optional(),
  machine: z.record(z.string(), paramValueSchema).optional(),
  sceneContext: z
    .object({
      objectCount: z.number().int().min(1).max(64).optional(),
      maxTiltDeg: z.number().min(0).max(180).optional(),
      buildVolumeMm: z
        .object({
          x: z.number().min(80).max(1000).optional(),
          y: z.number().min(80).max(1000).optional(),
          z: z.number().min(80).max(1000).optional(),
        })
        .optional(),
      activeStrategyIds: z.array(z.string().max(48)).max(8).optional(),
    })
    .optional(),
  lang: z.enum(['vi', 'en']).optional().default('vi'),
});

export const validatePatchesRequestSchema = z.object({
  brand: z.string().trim().min(1).max(32),
  model: z.string().trim().min(1).max(48),
  machine: z.record(z.string(), paramValueSchema).optional(),
  patches: z
    .array(
      z.object({
        scope: z.enum(['process', 'filament', 'machine']),
        key: z.string().trim().min(1).max(80),
        label: z.string().trim().max(120).optional().default(''),
        from: paramValueSchema.optional().default(''),
        to: paramValueSchema,
        unit: z.string().max(24).optional(),
        reason: z.string().max(400).optional(),
      }),
    )
    .min(1)
    .max(60),
});

@Injectable()
export class PrintConfigService {
  private schemaCache: { raw: string; parsed: unknown; etag: string } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly dataset?: DatasetService,
    @Optional() private readonly geometryAnalyzer?: GeometryAnalysisService,
    @Optional() private readonly canonicalMeasurement?: CanonicalGcodeMeasurementService,
    @Optional() private readonly independentEvaluator?: IndependentEvaluationService,
    @Optional() private readonly advancedRag?: AdvancedRagService,
    @Optional() private readonly candidateProposalService?: CandidateProposalService,
  ) {}

  analyzeStlGeometry(raw: unknown): GeometryFeatureVector {
    const parsed = analyzeStlGeometryRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;
    const stlBuffer = Buffer.from(d.stlBase64, 'base64');
    const specs = resolvePrinterHardwareSpecs(d.brand || 'anycubic', d.model || 'kobra-x');
    const analyzer = this.geometryAnalyzer ?? new GeometryAnalysisService();
    return analyzer.analyzeStl(d.filename, stlBuffer, {
      transform: { rotationDeg: d.rotationDeg, scalePct: d.scalePct },
      buildVolumeMm: specs.buildVolumeMm,
    });
  }

  private resolveDataPath(filename: string): string {
    const localPath = path.join(__dirname, 'data', filename);
    if (fs.existsSync(localPath)) return localPath;
    return path.resolve(process.cwd(), 'src', 'print-config', 'data', filename);
  }

  getSchemaBundle(): { parsed: unknown; etag: string } {
    if (!this.schemaCache) {
      const filePath = this.resolveDataPath('slicer-schema.json');
      const raw = fs.readFileSync(filePath, 'utf8');
      const etag = `"${createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
      this.schemaCache = { raw, parsed: JSON.parse(raw) as unknown, etag };
    }
    return { parsed: this.schemaCache.parsed, etag: this.schemaCache.etag };
  }

  async getPresetsBundle(brand?: string, model?: string) {
    const b = (brand ?? '').toLowerCase().trim();
    const m = (model ?? '').toLowerCase().trim();

    const customRows = await this.prisma.customPrintProfile.findMany({
      where: b ? { brand: b } : undefined,
      orderBy: { updatedAt: 'desc' },
    });

    const capability = b ? getPrinterCapabilityProfile(b, m || undefined) : null;
    const brandFilter = capability ? getBrandSchemaFilter(capability) : null;
    const envelope = b ? resolveMachineEnvelope(b, m || '', {}) : null;
    const builtIn = getBuiltInPresetsBundle(b || undefined);

    return {
      brand: b || 'all',
      model: m || null,
      capability,
      brandFilter,
      envelope,
      builtIn,
      customProfiles: customRows.map((r) => ({
        id: r.id,
        scope: r.scope,
        name: r.name,
        brand: r.brand,
        model: r.model,
        materialCode: r.materialCode,
        basePreset: r.basePreset,
        source: r.source,
        values: r.valuesJson as ParamMap,
        notes: r.notes,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }

  async listCustomProfiles(scope?: string, brand?: string) {
    const where: Prisma.CustomPrintProfileWhereInput = {};
    if (scope && (scope === 'machine' || scope === 'filament' || scope === 'process')) {
      where.scope = scope as CustomProfileScope;
    }
    if (brand?.trim()) {
      where.brand = brand.trim().toLowerCase();
    }
    const rows = await this.prisma.customPrintProfile.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      name: r.name,
      brand: r.brand,
      model: r.model,
      materialCode: r.materialCode,
      basePreset: r.basePreset,
      source: r.source,
      values: r.valuesJson as ParamMap,
      notes: r.notes,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async upsertCustomProfile(raw: unknown, userId?: string) {
    const parsed = upsertCustomProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;
    const saved = await this.prisma.customPrintProfile.upsert({
      where: { scope_name: { scope: d.scope as CustomProfileScope, name: d.name } },
      create: {
        scope: d.scope as CustomProfileScope,
        name: d.name,
        brand: d.brand.toLowerCase(),
        model: d.model.toLowerCase(),
        materialCode: d.materialCode ?? null,
        basePreset: d.basePreset ?? null,
        source: d.source,
        valuesJson: d.values as Prisma.InputJsonValue,
        notes: d.notes ?? null,
        createdById: userId ?? null,
      },
      update: {
        brand: d.brand.toLowerCase(),
        model: d.model.toLowerCase(),
        materialCode: d.materialCode ?? null,
        basePreset: d.basePreset ?? null,
        source: d.source,
        valuesJson: d.values as Prisma.InputJsonValue,
        notes: d.notes ?? null,
      },
    });
    return {
      id: saved.id,
      scope: saved.scope,
      name: saved.name,
      brand: saved.brand,
      model: saved.model,
      materialCode: saved.materialCode,
      basePreset: saved.basePreset,
      source: saved.source,
      values: saved.valuesJson as ParamMap,
      notes: saved.notes,
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  async bulkUpsertCustomProfiles(raw: unknown, userId?: string) {
    const parsed = bulkUpsertCustomProfilesSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    let imported = 0;
    for (const item of parsed.data.profiles) {
      await this.upsertCustomProfile(item, userId);
      imported++;
    }
    return { imported };
  }

  async deleteCustomProfile(id: string) {
    const existing = await this.prisma.customPrintProfile.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Custom profile "${id}" not found`);
    await this.prisma.customPrintProfile.delete({ where: { id } });
    return { deleted: true, id };
  }

  async analyzeGcode(raw: unknown) {
    const parsed = analyzeGcodeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;

    let gcodeText = d.gcodeText ?? '';
    let brand = d.brand?.toLowerCase() ?? '';
    let model = d.model?.toLowerCase() ?? '';
    let sliceSettings: Record<string, unknown> | null = null;
    let printerId = d.printerId;

    if (!gcodeText && d.sliceRecordId) {
      const rec = await this.prisma.sliceRecord.findUnique({ where: { id: d.sliceRecordId } });
      if (!rec) throw new NotFoundException(`SliceRecord "${d.sliceRecordId}" not found`);
      if (!brand) brand = rec.printerBrand.toLowerCase();
      if (!model) model = rec.printerModel.toLowerCase();
      if (!printerId && rec.printerId) printerId = rec.printerId;
      sliceSettings = (rec.settingsJson as Record<string, unknown> | null) ?? null;
      const buf = await fsp.readFile(rec.storagePath);
      gcodeText = rec.storagePath.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    }

    if (!gcodeText) {
      throw new BadRequestException('Provide either gcodeText or sliceRecordId');
    }

    if (printerId && (!brand || !model)) {
      const p = await this.prisma.printer.findUnique({
        where: { id: printerId },
        select: { brand: true, model: true },
      });
      if (p) {
        if (!brand) brand = p.brand;
        if (!model) model = p.model;
      }
    }

    const metadata = parseGcodeConfigMetadata(gcodeText);
    const effectiveBrand = brand || metadata.printerBrand || 'elegoo';
    const effectiveModel = model || metadata.printerModel || 'cc1';
    const gcodeParsed = parseGcodeForAnalysis(gcodeText);

    const ep = (sliceSettings?.elegooProfiles as Record<string, unknown> | undefined) ?? undefined;
    const savedProcess = (ep?.process ?? sliceSettings?.process) as ParamMap | undefined;
    const savedFilament = (ep?.filament ?? sliceSettings?.filament) as ParamMap | undefined;
    const savedMachine = (ep?.machine ?? sliceSettings?.machine) as ParamMap | undefined;

    // Verified G-code ;CONFIG_BLOCK (`metadata.extractedConfig`) has higher provenance than
    // caller request maps or stale SliceRecord settings for parameters actually present in G-code!
    const processMap: ParamMap = {
      ...(savedProcess ?? {}),
      ...(d.process ?? {}),
      ...metadata.extractedConfig,
    };
    const filamentMap: ParamMap = {
      ...(savedFilament ?? {}),
      ...(d.filament ?? {}),
      ...metadata.extractedConfig,
    };
    const machineMap: ParamMap = {
      ...(savedMachine ?? {}),
      ...(d.machine ?? {}),
      ...metadata.extractedConfig,
    };

    const detailedMaterial = resolveDetailedMaterialCode({
      explicitMaterialCode: d.materialCode,
      filament: filamentMap,
      metadataMaterialCode: metadata.materialCode,
    });
    const calibratedMaterialCode = detailedMaterial.baseFamily;

    const [tunedProfile, knowledgeRows] = await Promise.all([
      printerId
        ? this.prisma.printerTunedProfile.findUnique({
            where: {
              printerId_materialCode: { printerId, materialCode: calibratedMaterialCode },
            },
          })
        : Promise.resolve(null),
      this.prisma.printKnowledgeEntry?.findMany
        ? this.prisma.printKnowledgeEntry.findMany({
            where: {
              trustLevel: { in: ['factory_verified', 'community'] },
              OR: [{ appliesToBrands: { has: effectiveBrand } }, { appliesToBrands: { isEmpty: true } }],
            },
            orderBy: [{ trustLevel: 'desc' }, { updatedAt: 'desc' }],
            take: 120,
            select: {
              id: true,
              entryType: true,
              title: true,
              summary: true,
              sourceUrl: true,
              authorCredit: true,
              appliesToBrands: true,
              appliesToModels: true,
              appliesToMaterials: true,
              defectTags: true,
              parameterPatchJson: true,
              trustLevel: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const baseReport = analyzePrintQuality(
      gcodeParsed,
      processMap,
      filamentMap,
      machineMap,
      effectiveBrand,
      effectiveModel,
      d.lang,
      tunedProfile,
    );

    const activeDefectTags = deriveActiveDefectTags(baseReport);

    // Tier 3: Pull top 1-2 latest QC-PASS reference prints for exact same machine + material
    const referenceMatches: ReferencePrintCandidate[] = this.dataset?.findSimilarReferencePrints
      ? await this.dataset.findSimilarReferencePrints({
          brand: effectiveBrand,
          model: effectiveModel,
          materialCode: detailedMaterial.detailedCode,
          layerHeightMm: baseReport.features.layerHeightMm,
          nozzleMm: baseReport.envelope.nozzleMm,
          avoidDefectTags: activeDefectTags,
          outcomeOnly: 'pass',
          strictMachineAndMaterial: true,
          limit: 2,
        })
      : [];

    const knowledgeEntries: KnowledgeEntryCandidate[] = knowledgeRows.map((row) => ({
      id: row.id,
      entryType: row.entryType,
      title: row.title,
      summary: row.summary,
      sourceUrl: row.sourceUrl,
      authorCredit: row.authorCredit,
      appliesToBrands: row.appliesToBrands,
      appliesToModels: row.appliesToModels,
      appliesToMaterials: row.appliesToMaterials,
      defectTags: row.defectTags,
      parameterPatchJson: (row.parameterPatchJson as Record<string, unknown> | null) ?? null,
      trustLevel: row.trustLevel,
    }));

    const enrichedReport = enrichReportWithKnowledgeAndDataset({
      report: baseReport,
      gcode: gcodeParsed,
      process: processMap,
      filament: filamentMap,
      machine: machineMap,
      brand: effectiveBrand,
      model: effectiveModel,
      explicitMaterialCode: d.materialCode,
      metadataMaterialCode: metadata.materialCode,
      lang: d.lang,
      tunedProfile,
      knowledgeEntries,
      referenceMatches,
    });

    // Independent Strategy Advisor receives ONLY frozen read-only advisory signals
    // (never raw DB access or raw process/filament/machine parameter maps).
    const capability = getPrinterCapabilityProfile(effectiveBrand, effectiveModel);
    const brandSchemaFilter = getBrandSchemaFilter(capability);
    const refinementStrategies = synthesizeRefinementStrategies({
      surfaceSignals: extractSurfaceAdvisorySignals(enrichedReport),
      knowledgeSignals: extractKnowledgeAdvisorySignals(enrichedReport),
      sceneSignals: normalizeSceneOrientationSignals(d.sceneContext),
      machineEnvelope: enrichedReport.envelope,
      hiddenKeysFilter: {
        process: brandSchemaFilter.process,
        filament: brandSchemaFilter.filament,
        machine: brandSchemaFilter.printer,
      },
      lang: d.lang,
    });

    const report = {
      ...enrichedReport,
      evaluatorRole: 'legacy_ui_diagnostic_only' as const,
      refinementStrategies,
      agentSnapshot: {
        ...enrichedReport.agentSnapshot,
        refinementStrategies,
      },
    };

    // =========================================================================
    // CANONICAL SLICING INTELLIGENCE V2 PIPELINE (shared with Virtual Experiment!)
    // =========================================================================
    const toScalarMap = (m: ParamMap): ConfigLayerMap => {
      const out: ConfigLayerMap = {};
      for (const [k, v] of Object.entries(m)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          out[k] = v;
        }
      }
      return out;
    };

    let intelligenceV2: Record<string, unknown> | null = null;
    if (this.canonicalMeasurement && this.independentEvaluator) {
      const nozzleMm = baseReport.envelope.nozzleMm || metadata.nozzleMm || 0.4;
      const geoVec =
        d.geometryFeatureVector &&
        typeof d.geometryFeatureVector === 'object' &&
        'fundamentals' in d.geometryFeatureVector
          ? (d.geometryFeatureVector as GeometryFeatureVector)
          : null;

      const printContext = buildPrintContext({
        geometry: geoVec,
        printerId: printerId ?? null,
        printerBrand: effectiveBrand,
        printerModel: effectiveModel,
        nozzleDiameterMm: nozzleMm,
        materialCode: detailedMaterial.detailedCode,
        calibration: tunedProfile
          ? {
              calibratedPrinterId: tunedProfile.printerId,
              calibratedNozzleTempC: tunedProfile.optimalNozzleTemp ?? null,
              calibratedBedTempC: tunedProfile.optimalBedTemp ?? null,
              calibratedFlowRatio: tunedProfile.optimalFlowRatio ?? null,
              calibratedTopFlowRatio: tunedProfile.optimalTopFlowRatio ?? null,
              calibratedPressureAdvanceK: tunedProfile.optimalPaK ?? null,
              calibratedRetractLengthMm: tunedProfile.optimalRetractLen ?? null,
              calibratedRetractSpeedMmS: tunedProfile.optimalRetractSpeed ?? null,
              verifiedAt: tunedProfile.verifiedAt?.toISOString() ?? null,
            }
          : null,
        purpose: (d.purpose as PrintPurpose | undefined) ?? 'unknown',
      });

      const measurementV2 = this.canonicalMeasurement.measure(gcodeText, {
        filamentDensityGcm3: printContext.filament.densityGcm3,
        filamentDiameterMm: printContext.filament.diameterMm,
        materialCode: printContext.filament.variant,
      });

      const firmwareAudit = auditGcodeFirmwareCompatibility(gcodeText, effectiveBrand, effectiveModel);

      const ragRetrieval = this.advancedRag
        ? await this.advancedRag.retrieveFromDatabase(printContext, {
            defectTags: activeDefectTags,
            queryText: `${detailedMaterial.detailedCode} ${activeDefectTags.join(' ')}`,
            toolpath: measurementV2,
            limit: 10,
          })
        : null;

      const evaluationV2 = this.independentEvaluator.evaluate({
        measurement: measurementV2,
        context: printContext,
        effectiveConfig: {
          ...processMap,
          ...filamentMap,
          ...machineMap,
          ...metadata.extractedConfig,
        },
        firmwareAudit,
        knowledgeMatchCount: ragRetrieval?.hits.length ?? 0,
        physicalQc: { status: 'UNKNOWN' },
      });

      const hwSpecs = resolvePrinterHardwareSpecs(effectiveBrand, effectiveModel);
      const baseCfgInput: ResolveConfigurationInput = {
        hardwareSpecs: hwSpecs,
        printerId: printerId ?? undefined,
        modelHash: geoVec?.geometryHash ?? measurementV2.gcodeSha256,
        sceneHash: measurementV2.normalizedToolpathHash,
        purpose: printContext.purpose,
        factoryPreset: {
          process: toScalarMap(processMap),
          filament: toScalarMap(filamentMap),
          printer: toScalarMap(machineMap),
          scene: {},
        },
        ...(tunedProfile
          ? {
              filamentCalibration: {
                filament: {
                  ...(tunedProfile.optimalFlowRatio != null
                    ? { filament_flow_ratio: tunedProfile.optimalFlowRatio }
                    : {}),
                  ...(tunedProfile.optimalNozzleTemp != null
                    ? { nozzle_temperature: tunedProfile.optimalNozzleTemp }
                    : {}),
                  ...(tunedProfile.optimalPaK != null ? { pressure_advance: tunedProfile.optimalPaK } : {}),
                },
              },
            }
          : {}),
      };

      const baselineSnapshot = resolveConfiguration(baseCfgInput);
      const candidateProposals = this.candidateProposalService
        ? this.candidateProposalService
            .generateCandidateProposals({
              context: printContext,
              baselineConfigInput: baseCfgInput,
              measurement: measurementV2,
              evaluation: evaluationV2,
              retrieval: ragRetrieval,
              modelHash: geoVec?.geometryHash ?? measurementV2.gcodeSha256,
              sceneHash: measurementV2.normalizedToolpathHash,
            })
            .map((p) => ({
              id: p.id,
              strategy: p.strategy,
              rationale: p.rationale,
              patches: p.patches,
              evidenceIds: p.evidenceIds,
              expectedEffects: p.expectedEffects,
              uncertainty: p.uncertainty,
              requiresPhysicalValidation: p.requiresPhysicalValidation,
              safetyValidationPassed: p.safetyValidationPassed,
              calibrationRecommendations: p.calibrationRecommendations,
              diffFromBaseline: this.candidateProposalService!.compareProposalToBaseline(baselineSnapshot, p),
            }))
        : [];

      intelligenceV2 = {
        canonicalPipelineVersion: '2.0.0',
        printContext,
        measurement: measurementV2,
        evaluation: evaluationV2,
        firmwareAudit,
        ragRetrieval: ragRetrieval
          ? {
              retrievalVersion: ragRetrieval.retrievalVersion,
              latencyMs: ragRetrieval.latencyMs,
              semanticFallbackUsed: ragRetrieval.semanticFallbackUsed,
              runtimeTelemetry: ragRetrieval.runtimeTelemetry ?? null,
              hitsCount: ragRetrieval.hits.length,
              rejectedCount: ragRetrieval.rejected.length,
              conflictsCount: ragRetrieval.conflicts.length,
              topHits: ragRetrieval.hits.slice(0, 5).map((h) => ({
                id: h.entry.id,
                title: h.entry.title,
                compatibility: h.compatibility,
                verificationStatus: h.entry.verificationStatus,
                evidenceIds: h.entry.evidenceIds,
                finalScore: h.scoreBreakdown.finalScore,
              })),
            }
          : null,
        candidateProposals,
      };
    }

    return {
      metadata,
      gcodeSummary: {
        totalLayers: gcodeParsed.layers.length,
        objectLayerCount: gcodeParsed.objectLayerCount ?? gcodeParsed.layers.length,
        supportOnlyLayerCount: gcodeParsed.supportOnlyLayerCount ?? 0,
        totalSegments: gcodeParsed.totalSegments,
        sizeMm: gcodeParsed.sizeMm,
        speedRangeMmS: gcodeParsed.speedRangeMmS,
        metricRanges: gcodeParsed.metricRanges,
        filamentUsage: gcodeParsed.filamentUsage,
        travelStat: gcodeParsed.travelStat,
        featureStats: gcodeParsed.featureStats,
      },
      report,
      intelligenceV2,
    };
  }

  validatePatches(raw: unknown) {
    const parsed = validatePatchesRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const d = parsed.data;
    const patches: QualityParamPatch[] = d.patches.map((p) => ({
      scope: p.scope,
      key: p.key,
      label: p.label || p.key,
      from: p.from,
      to: p.to,
      unit: p.unit,
      reason: p.reason,
    }));
    return validateAndClampPatches({
      brand: d.brand,
      model: d.model,
      machine: d.machine,
      patches,
    });
  }
}
