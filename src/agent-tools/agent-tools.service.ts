import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import { PrismaService } from '../database/prisma.service';
import { CameraSnapshotService } from '../dataset/camera-snapshot.service';
import { DatasetService } from '../dataset/dataset.service';
import { DatasetStorageService } from '../dataset/dataset-storage.service';
import { parseGcodeConfigMetadata, parseGcodeForAnalysis } from '../print-config/gcode-analyzer.util';
import { PrintConfigService } from '../print-config/print-config.service';
import { AgentKeysService, type AuthenticatedAgentActor } from './agent-keys.service';
import {
  AGENT_TOOL_CATALOG,
  batchToolsRequestSchema,
  DEFERRED_PHASE2_EXECUTE_TOOLS,
} from './agent-tools.catalog';

export interface AgentToolResponse<T = unknown> {
  ok: boolean;
  tool: string;
  schemaVersion: '1.0';
  executionMs: number;
  truncated: boolean;
  totalCount?: number;
  nextCursor?: string | null;
  data: T;
  warnings: string[];
}

@Injectable()
export class AgentToolsService {
  private readonly toolMap = new Map(AGENT_TOOL_CATALOG.map((t) => [t.name, t]));

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly printConfig: PrintConfigService,
    private readonly dataset: DatasetService,
    private readonly storage: DatasetStorageService,
    private readonly cameraSnapshot: CameraSnapshotService,
    private readonly agentKeys: AgentKeysService,
  ) {}

  getCatalog() {
    return {
      schemaVersion: '1.0',
      capabilities: {
        readEnabled: true,
        analyzeEnabled: true,
        annotateEnabled: true,
        proposeEnabled: true,
        executeEnabled: false,
        note: 'Phase 1 intentionally excludes hardware Execute tools. See deferredExecuteTools for Phase 2 roadmap.',
      },
      totalTools: AGENT_TOOL_CATALOG.length,
      tools: AGENT_TOOL_CATALOG,
      deferredExecuteTools: DEFERRED_PHASE2_EXECUTE_TOOLS,
    };
  }

  async invokeBatch(rawBody: unknown, actor: AuthenticatedAgentActor) {
    const parsed = batchToolsRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const results = await Promise.all(
      parsed.data.calls.map(async (call, idx) => {
        const callId = call.id || `call_${idx + 1}`;
        try {
          const res = await this.invokeTool(call.tool, call.args, actor);
          return { id: callId, ...res };
        } catch (err) {
          return {
            id: callId,
            ok: false,
            tool: call.tool,
            schemaVersion: '1.0' as const,
            executionMs: 0,
            truncated: false,
            data: null,
            warnings: [(err as Error).message],
          };
        }
      }),
    );
    return { schemaVersion: '1.0', count: results.length, results };
  }

  async invokeTool(
    toolName: string,
    rawArgs: Record<string, unknown> | undefined,
    actor: AuthenticatedAgentActor,
  ): Promise<AgentToolResponse> {
    const def = this.toolMap.get(toolName);
    if (!def) {
      const deferred = DEFERRED_PHASE2_EXECUTE_TOOLS.find((d) => d.name === toolName);
      if (deferred) {
        throw new BadRequestException(
          `Tool "${toolName}" is intentionally disabled in Phase 1 (${deferred.reason}).`,
        );
      }
      throw new NotFoundException(`Unknown agent tool "${toolName}"`);
    }

    this.agentKeys.assertScope(actor, def.requiredScope);

    const args = rawArgs ?? {};
    const t0 = Date.now();
    try {
      const result = await this.dispatchTool(toolName, args, actor);
      const executionMs = Date.now() - t0;

      // Redact oversized gcodeText before logging audit args
      const safeLogArgs: Record<string, unknown> = { ...args };
      if (typeof safeLogArgs.gcodeText === 'string' && safeLogArgs.gcodeText.length > 256) {
        safeLogArgs.gcodeText = `<omitted ${safeLogArgs.gcodeText.length} chars>`;
      }

      void this.prisma.agentToolAuditLog
        .create({
          data: {
            toolName,
            actorType: actor.actorType,
            actorId: actor.actorId,
            argsJson: safeLogArgs as Prisma.InputJsonValue,
            ok: true,
            executionMs,
            truncated: result.truncated,
          },
        })
        .catch(() => undefined);

      return {
        ok: true,
        tool: toolName,
        schemaVersion: '1.0',
        executionMs,
        truncated: result.truncated,
        totalCount: result.totalCount,
        nextCursor: result.nextCursor,
        data: result.data,
        warnings: result.warnings ?? [],
      };
    } catch (err) {
      const executionMs = Date.now() - t0;
      void this.prisma.agentToolAuditLog
        .create({
          data: {
            toolName,
            actorType: actor.actorType,
            actorId: actor.actorId,
            argsJson: { keys: Object.keys(args) } as Prisma.InputJsonValue,
            ok: false,
            executionMs,
            truncated: false,
            errorMessage: (err as Error).message.slice(0, 480),
          },
        })
        .catch(() => undefined);
      throw err;
    }
  }

  private async dispatchTool(
    toolName: string,
    args: Record<string, unknown>,
    actor: AuthenticatedAgentActor,
  ): Promise<{
    data: unknown;
    truncated: boolean;
    totalCount?: number;
    nextCursor?: string | null;
    warnings?: string[];
  }> {
    switch (toolName) {
      case 'get_farm_snapshot':
        return this.toolGetFarmSnapshot(args);
      case 'get_printer_detail':
        return this.toolGetPrinterDetail(args);
      case 'get_printer_camera_snapshot':
        return this.toolGetPrinterCameraSnapshot(args);
      case 'get_orders_queue_and_spools':
        return this.toolGetOrdersQueueAndSpools(args);
      case 'get_slicer_capabilities_and_presets':
        return this.toolGetSlicerCapabilitiesAndPresets(args);
      case 'parse_gcode_config':
        return this.toolParseGcodeConfig(args);
      case 'analyze_gcode_quality':
        return this.toolAnalyzeGcodeQuality(args);
      case 'propose_safe_param_patch':
        return this.toolProposeSafeParamPatch(args);
      case 'search_dataset_samples':
        return this.toolSearchDatasetSamples(args);
      case 'get_dataset_sample_detail':
        return this.toolGetDatasetSampleDetail(args);
      case 'list_samples_needing_ai_review':
        return this.toolListSamplesNeedingAiReview(args);
      case 'find_similar_reference_prints':
        return this.toolFindSimilarReferencePrints(args);
      case 'record_ai_annotation':
        return this.toolRecordAiAnnotation(args, actor);
      case 'search_knowledge_base':
        return this.toolSearchKnowledgeBase(args);
      case 'get_knowledge_spec':
        return this.toolGetKnowledgeSpec(args);
      case 'propose_knowledge_entry':
        return this.toolProposeKnowledgeEntry(args);
      default:
        throw new NotFoundException(`Tool "${toolName}" not implemented`);
    }
  }

  private async toolGetFarmSnapshot(args: Record<string, unknown>) {
    const detail = String(args.detailLevel ?? 'standard');
    const include = Array.isArray(args.include)
      ? new Set(args.include.map(String))
      : new Set(['printers', 'hms_alerts', 'queue', 'low_spools', 'dataset_stats']);

    const out: Record<string, unknown> = {};
    const liveStates = this.registry.getAllStates();

    if (include.has('printers') || include.has('hms_alerts')) {
      const printers = await this.prisma.printer.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          brand: true,
          model: true,
          mode: true,
          bedStatus: true,
          isEnabled: true,
        },
      });
      if (include.has('printers')) {
        out.printers = printers.map((p) => {
          const live = liveStates.get(p.id);
          const base = {
            id: p.id,
            name: p.name,
            brand: p.brand,
            model: p.model,
            mode: p.mode,
            bedStatus: p.bedStatus,
            isEnabled: p.isEnabled,
            connectionState: live?.connectionState ?? 'disconnected',
            workState: live?.workState ?? 'offline',
            progressPct: live?.print?.progress ?? 0,
            activeFile: live?.print?.filename ?? null,
            nozzleTemp: live?.temperatures.nozzle.actual ?? null,
            bedTemp: live?.temperatures.bed.actual ?? null,
            hmsAlertCount: live?.hmsAlerts?.length ?? 0,
          };
          if (detail === 'summary') return base;
          return {
            ...base,
            temperatures: live?.temperatures ?? null,
            print: live?.print ?? null,
            filamentSlots:
              detail === 'full'
                ? (live?.filamentSlots ?? [])
                : (live?.filamentSlots ?? []).map((s) => ({
                    slot: s.slot,
                    label: s.label,
                    material: s.material,
                    colorHex: s.colorHex,
                    status: s.status,
                  })),
          };
        });
      }
      if (include.has('hms_alerts')) {
        out.hmsAlerts = printers.flatMap((p) => {
          const alerts = liveStates.get(p.id)?.hmsAlerts ?? [];
          return alerts.map((a) => ({
            printerId: p.id,
            printerName: p.name,
            ...a,
          }));
        });
      }
    }

    if (include.has('queue')) {
      const [queuedCount, printingCount, failedCount] = await Promise.all([
        this.prisma.printJob.count({ where: { status: 'queued' } }),
        this.prisma.printJob.count({ where: { status: { in: ['dispatched', 'printing'] } } }),
        this.prisma.printJob.count({ where: { status: 'failed' } }),
      ]);
      out.queueSummary = { queuedCount, printingCount, failedCount };
    }

    if (include.has('low_spools')) {
      const lowSpools = await this.prisma.filamentSpool.findMany({
        where: { remainingGrams: { lte: 250 } },
        orderBy: { remainingGrams: 'asc' },
        take: 15,
        select: {
          id: true,
          name: true,
          materialCode: true,
          colorHex: true,
          remainingGrams: true,
          assignedPrinterId: true,
          assignedSlot: true,
        },
      });
      out.lowSpools = lowSpools;
    }

    if (include.has('dataset_stats')) {
      out.datasetStats = await this.dataset.getStats();
    }

    return { data: out, truncated: false };
  }

  private async toolGetPrinterDetail(args: Record<string, unknown>) {
    const printerId = String(args.printerId ?? '').trim();
    if (!printerId) throw new BadRequestException('printerId is required');
    const eventsLimit = Math.max(0, Math.min(30, Number(args.eventsLimit ?? 10)));

    const printer = await this.prisma.printer.findUnique({
      where: { id: printerId },
      include: {
        tunedProfiles: { orderBy: { verifiedAt: 'desc' } },
        spools: {
          select: {
            id: true,
            name: true,
            materialCode: true,
            colorHex: true,
            remainingGrams: true,
            assignedSlot: true,
          },
        },
        events: { orderBy: { createdAt: 'desc' }, take: eventsLimit },
      },
    });
    if (!printer) throw new NotFoundException(`Printer "${printerId}" not found`);

    const live = this.registry.getState(printerId);
    return {
      data: {
        id: printer.id,
        name: printer.name,
        brand: printer.brand,
        model: printer.model,
        ip: printer.ip,
        serialNumber: printer.serialNumber,
        mode: printer.mode,
        bedStatus: printer.bedStatus,
        isEnabled: printer.isEnabled,
        hardwareSpecs: printer.hardwareSpecs,
        live: live ?? null,
        tunedProfiles: printer.tunedProfiles,
        assignedSpools: printer.spools,
        recentEvents: printer.events.map((e) => ({
          level: e.level,
          type: e.type,
          message: e.message,
          createdAt: e.createdAt.toISOString(),
        })),
      },
      truncated: false,
    };
  }

  private async toolGetPrinterCameraSnapshot(args: Record<string, unknown>) {
    const printerId = String(args.printerId ?? '').trim();
    if (!printerId) throw new BadRequestException('printerId is required');
    const frame = await this.cameraSnapshot.captureSingleFrame(printerId, 5000);
    if (!frame) {
      return {
        data: { available: false, printerId },
        truncated: false,
        warnings: ['Camera snapshot unavailable (printer offline, no camera, or stream timed out).'],
      };
    }
    const saved = await this.storage.saveLiveSnapshot(printerId, frame);
    return {
      data: {
        available: true,
        printerId,
        filename: saved.filename,
        sizeBytes: frame.byteLength,
        mimeType: 'image/jpeg',
        url: `/api/agent/snapshots/${encodeURIComponent(saved.filename)}`,
        localPath: saved.storagePath,
      },
      truncated: false,
    };
  }

  private async toolGetOrdersQueueAndSpools(args: Record<string, unknown>) {
    const limit = Math.max(1, Math.min(40, Number(args.limit ?? 15)));
    const include = Array.isArray(args.include)
      ? new Set(args.include.map(String))
      : new Set(['queue', 'orders', 'spools']);
    const out: Record<string, unknown> = {};
    let truncated = false;

    if (include.has('queue')) {
      const [total, items] = await Promise.all([
        this.prisma.printJob.count({
          where: { status: { in: ['queued', 'dispatched', 'printing', 'paused'] } },
        }),
        this.prisma.printJob.findMany({
          where: { status: { in: ['queued', 'dispatched', 'printing', 'paused'] } },
          orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
          take: limit,
          select: {
            id: true,
            printerId: true,
            filename: true,
            status: true,
            priority: true,
            estimatedSec: true,
            filamentGrams: true,
            createdAt: true,
          },
        }),
      ]);
      if (total > items.length) truncated = true;
      out.queue = { total, items };
    }

    if (include.has('orders')) {
      const [total, items] = await Promise.all([
        this.prisma.printOrder.count({
          where: { status: { in: ['quoted', 'paid', 'queued', 'printing', 'qc'] } },
        }),
        this.prisma.printOrder.findMany({
          where: { status: { in: ['quoted', 'paid', 'queued', 'printing', 'qc'] } },
          orderBy: { createdAt: 'desc' },
          take: limit,
          select: {
            id: true,
            orderCode: true,
            filename: true,
            status: true,
            riskLevel: true,
            needsSupport: true,
            needsBrim: true,
            quantity: true,
            estimatedGrams: true,
            estimatedSec: true,
            material: { select: { code: true, name: true } },
          },
        }),
      ]);
      if (total > items.length) truncated = true;
      out.orders = { total, items };
    }

    if (include.has('spools')) {
      const [total, items] = await Promise.all([
        this.prisma.filamentSpool.count(),
        this.prisma.filamentSpool.findMany({
          orderBy: { remainingGrams: 'asc' },
          take: limit,
          select: {
            id: true,
            name: true,
            brand: true,
            materialCode: true,
            colorHex: true,
            remainingGrams: true,
            initialGrams: true,
            assignedPrinterId: true,
            assignedSlot: true,
          },
        }),
      ]);
      if (total > items.length) truncated = true;
      out.spools = { total, items };
    }

    return { data: out, truncated };
  }

  private async toolGetSlicerCapabilitiesAndPresets(args: Record<string, unknown>) {
    const brand = typeof args.brand === 'string' ? args.brand : undefined;
    const model = typeof args.model === 'string' ? args.model : undefined;
    const detail = String(args.detailLevel ?? 'summary');

    const bundle = await this.printConfig.getPresetsBundle(brand, model);
    if (detail === 'full') {
      return { data: bundle, truncated: false };
    }
    return {
      data: {
        brand: bundle.brand,
        model: bundle.model,
        capability: bundle.capability,
        brandFilter: bundle.brandFilter,
        envelope: bundle.envelope,
        builtInNames: {
          machines: bundle.builtIn.machines.map((m) => m.name),
          filaments: bundle.builtIn.filaments.map((f) => f.name),
          processes: bundle.builtIn.processes.map((p) => p.name),
        },
        customProfiles: bundle.customProfiles.map((c) => ({
          id: c.id,
          scope: c.scope,
          name: c.name,
          brand: c.brand,
          model: c.model,
          materialCode: c.materialCode,
          valueKeysCount: Object.keys(c.values).length,
          ...(detail === 'standard' ? { values: c.values } : {}),
        })),
      },
      truncated: detail === 'summary',
    };
  }

  private async resolveGcodeSource(args: Record<string, unknown>): Promise<{
    gcodeText: string;
    brand?: string;
    model?: string;
    printerId?: string;
  }> {
    if (typeof args.sampleId === 'string' && args.sampleId.trim()) {
      const detail = await this.dataset.getSampleDetail(args.sampleId.trim());
      const { text } = await this.dataset.readSampleGcode(args.sampleId.trim());
      return {
        gcodeText: text,
        brand: detail.printerBrand,
        model: detail.printerModel,
        printerId: detail.printerId ?? undefined,
      };
    }
    if (typeof args.gcodeText === 'string' && args.gcodeText.trim()) {
      return {
        gcodeText: args.gcodeText,
        brand: typeof args.brand === 'string' ? args.brand : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        printerId: typeof args.printerId === 'string' ? args.printerId : undefined,
      };
    }
    throw new BadRequestException('Provide sampleId, sliceRecordId, or gcodeText');
  }

  private async toolParseGcodeConfig(args: Record<string, unknown>) {
    if (typeof args.sliceRecordId === 'string' && args.sliceRecordId.trim()) {
      const res = await this.printConfig.analyzeGcode({ sliceRecordId: args.sliceRecordId.trim() });
      return {
        data: {
          metadata: res.metadata,
          gcodeSummary: res.gcodeSummary,
          featureVector: res.report.features,
        },
        truncated: false,
      };
    }
    const src = await this.resolveGcodeSource(args);
    const metadata = parseGcodeConfigMetadata(src.gcodeText);
    const parsed = parseGcodeForAnalysis(src.gcodeText, 200_000);
    return {
      data: {
        metadata,
        summary: {
          totalLayers: parsed.layers.length,
          totalSegments: parsed.totalSegments,
          sizeMm: parsed.sizeMm,
          speedRangeMmS: parsed.speedRangeMmS,
          metricRanges: parsed.metricRanges,
          filamentUsage: parsed.filamentUsage,
          travelStat: parsed.travelStat,
          featureStats: parsed.featureStats,
        },
      },
      truncated: false,
    };
  }

  private async toolAnalyzeGcodeQuality(args: Record<string, unknown>) {
    const detail = String(args.detailLevel ?? 'standard');
    const goal = String(args.goal ?? 'balanced');
    const lang = args.lang === 'en' ? 'en' : 'vi';

    const input: Record<string, unknown> = { lang };
    if (typeof args.sliceRecordId === 'string' && args.sliceRecordId.trim()) {
      input.sliceRecordId = args.sliceRecordId.trim();
    } else {
      const src = await this.resolveGcodeSource(args);
      input.gcodeText = src.gcodeText;
      if (src.brand) input.brand = src.brand;
      if (src.model) input.model = src.model;
      if (src.printerId) input.printerId = src.printerId;
    }
    if (typeof args.brand === 'string') input.brand = args.brand;
    if (typeof args.model === 'string') input.model = args.model;
    if (typeof args.printerId === 'string') input.printerId = args.printerId;
    if (typeof args.materialCode === 'string') input.materialCode = args.materialCode;
    if (args.process && typeof args.process === 'object') input.process = args.process;
    if (args.filament && typeof args.filament === 'object') input.filament = args.filament;
    if (args.machine && typeof args.machine === 'object') input.machine = args.machine;
    if (args.sceneContext && typeof args.sceneContext === 'object') input.sceneContext = args.sceneContext;

    const res = await this.printConfig.analyzeGcode(input);
    if (detail === 'full') {
      return { data: res, truncated: false };
    }
    const patchPayload =
      detail !== 'standard'
        ? {}
        : goal === 'all'
          ? {
              balancedPatches: res.report.balancedPatches,
              ultraFinePatches: res.report.ultraFinePatches,
              glossyPatches: res.report.glossyPatches,
            }
          : goal === 'ultra_fine'
            ? { ultraFinePatches: res.report.ultraFinePatches }
            : goal === 'glossy'
              ? { glossyPatches: res.report.glossyPatches }
              : { balancedPatches: res.report.balancedPatches };

    return {
      data: {
        agentSnapshot: res.report.agentSnapshot,
        grade: res.report.grade,
        gradeLabel: res.report.gradeLabel,
        machineLimitSummary: res.report.machineLimitSummary,
        slopeOverlapAnalysis: res.report.slopeOverlapAnalysis,
        recommendedHeightRanges: res.report.recommendedHeightRanges,
        refinementStrategies: res.report.refinementStrategies ?? [],
        issues: res.report.issues,
        safetyAlerts: res.report.safetyAlerts,
        knowledgeContext: res.report.knowledgeContext,
        ...(detail === 'standard'
          ? {
              knowledgePatches: res.report.knowledgePatches,
              relatedReferences: res.report.relatedReferences,
              referencePrints: res.report.referencePrints,
              ...patchPayload,
            }
          : {}),
      },
      truncated: detail !== 'full',
    };
  }

  private toolProposeSafeParamPatch(args: Record<string, unknown>) {
    const res = this.printConfig.validatePatches({
      brand: args.brand,
      model: args.model,
      machine: args.nozzleMm ? { nozzle_diameter: Number(args.nozzleMm) } : undefined,
      patches: args.patches,
    });
    return {
      data: res,
      truncated: false,
      warnings: res.clampedWarnings,
    };
  }

  private async toolSearchDatasetSamples(args: Record<string, unknown>) {
    const detail = String(args.detailLevel ?? 'standard');
    const res = await this.dataset.listSamples({
      status: typeof args.status === 'string' ? args.status : undefined,
      outcome: typeof args.outcome === 'string' ? args.outcome : undefined,
      brand: typeof args.brand === 'string' ? args.brand : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
      material: typeof args.material === 'string' ? args.material : undefined,
      defectTag: typeof args.defectTag === 'string' ? args.defectTag : undefined,
      hasMedia: typeof args.hasMedia === 'boolean' ? args.hasMedia : undefined,
      needsAiReview: typeof args.needsAiReview === 'boolean' ? args.needsAiReview : undefined,
      search: typeof args.search === 'string' ? args.search : undefined,
      limit: typeof args.limit === 'number' ? Math.min(40, args.limit) : 12,
      cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
    });

    const items = res.items.map((item) => {
      if (detail === 'full') return item;
      return {
        id: item.id,
        title: item.title,
        status: item.status,
        outcome: item.outcome,
        printerBrand: item.printerBrand,
        printerModel: item.printerModel,
        materialCode: item.materialCode,
        filamentBrand: item.filamentBrand,
        layerHeightMm: item.layerHeightMm,
        nozzleTempC: item.nozzleTempC,
        bedTempC: item.bedTempC,
        outerWallSpeedMmS: item.outerWallSpeedMmS,
        analyzerScore: item.analyzerScore,
        defectTags: item.defectTags,
        photoCount: item.photoCount,
        videoCount: item.videoCount,
        hasAiReview: item.hasAiReview,
        hasHumanReview: item.hasHumanReview,
        ...(detail === 'standard'
          ? {
              latestNotes: item.annotations.slice(0, 2).map((a) => ({
                authorType: a.authorType,
                defectTags: a.defectTags,
                observations: a.observations.slice(0, 240),
                humanVerification: a.humanVerification,
              })),
            }
          : {}),
        createdAt: item.createdAt,
      };
    });

    return {
      data: items,
      truncated: res.truncated,
      totalCount: res.totalCount,
      nextCursor: res.nextCursor,
    };
  }

  private async toolGetDatasetSampleDetail(args: Record<string, unknown>) {
    const sampleId = String(args.sampleId ?? '').trim();
    if (!sampleId) throw new BadRequestException('sampleId is required');
    const detail = await this.dataset.getSampleDetail(sampleId);
    const includeConfig = args.includeConfig !== false;
    const includeFeatureVector = args.includeFeatureVector !== false;
    return {
      data: {
        ...detail,
        effectiveConfig: includeConfig ? detail.effectiveConfig : undefined,
        featureVector: includeFeatureVector ? detail.featureVector : undefined,
      },
      truncated: !includeConfig || !includeFeatureVector,
    };
  }

  private async toolListSamplesNeedingAiReview(args: Record<string, unknown>) {
    const limit = Math.max(1, Math.min(20, Number(args.limit ?? 10)));
    const res = await this.dataset.listSamples({
      needsAiReview: true,
      limit,
    });
    return {
      data: res.items.map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        outcome: item.outcome,
        printerBrand: item.printerBrand,
        printerModel: item.printerModel,
        materialCode: item.materialCode,
        layerHeightMm: item.layerHeightMm,
        nozzleTempC: item.nozzleTempC,
        bedTempC: item.bedTempC,
        outerWallSpeedMmS: item.outerWallSpeedMmS,
        analyzerScore: item.analyzerScore,
        humanDefectTags: item.defectTags,
        media: item.media.map((m) => ({
          id: m.id,
          kind: m.kind,
          angleTag: m.angleTag,
          filename: m.filename,
          mimeType: m.mimeType,
          url: m.url,
          localPath: m.localPath,
        })),
        humanNotes: item.annotations.map((a) => ({
          authorType: a.authorType,
          observations: a.observations,
          defectTags: a.defectTags,
        })),
      })),
      truncated: res.truncated,
      totalCount: res.totalCount,
      nextCursor: res.nextCursor,
    };
  }

  private async toolFindSimilarReferencePrints(args: Record<string, unknown>) {
    const matches = await this.dataset.findSimilarReferencePrints({
      brand: typeof args.brand === 'string' ? args.brand : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
      materialCode: typeof args.materialCode === 'string' ? args.materialCode : undefined,
      layerHeightMm: typeof args.layerHeightMm === 'number' ? args.layerHeightMm : undefined,
      nozzleMm: typeof args.nozzleMm === 'number' ? args.nozzleMm : undefined,
      avoidDefectTags: Array.isArray(args.avoidDefectTags) ? args.avoidDefectTags.map(String) : undefined,
      limit: typeof args.limit === 'number' ? args.limit : 5,
    });
    return { data: matches, truncated: false, totalCount: matches.length };
  }

  private async toolRecordAiAnnotation(args: Record<string, unknown>, actor: AuthenticatedAgentActor) {
    const sampleId = String(args.sampleId ?? '').trim();
    if (!sampleId) throw new BadRequestException('sampleId is required');

    const res = await this.dataset.addAnnotation(
      sampleId,
      {
        authorType: 'ai_vision',
        authorName: typeof args.modelName === 'string' ? args.modelName : actor.actorName,
        defectTags: Array.isArray(args.defectTags) ? args.defectTags.map(String) : [],
        observations: args.observations,
        suspectedCauses: args.suspectedCauses,
        recommendedChanges: args.recommendedChanges,
        suggestedPatches: args.suggestedPatches,
        modelName: typeof args.modelName === 'string' ? args.modelName : 'antigravity-vision',
        promptVersion: typeof args.promptVersion === 'string' ? args.promptVersion : 'v1',
        confidence: typeof args.confidence === 'number' ? args.confidence : undefined,
      },
      actor.actorName,
    );

    return {
      data: res.annotation,
      truncated: false,
      warnings: res.clampedWarnings,
    };
  }

  private async toolSearchKnowledgeBase(args: Record<string, unknown>) {
    const detail = String(args.detailLevel ?? 'standard');
    const res = await this.dataset.listKnowledge({
      entryType: typeof args.entryType === 'string' ? args.entryType : undefined,
      brand: typeof args.brand === 'string' ? args.brand : undefined,
      material: typeof args.material === 'string' ? args.material : undefined,
      defectTag: typeof args.defectTag === 'string' ? args.defectTag : undefined,
      trustLevel: typeof args.trustLevel === 'string' ? args.trustLevel : undefined,
      search: typeof args.search === 'string' ? args.search : undefined,
      limit: typeof args.limit === 'number' ? Math.min(30, args.limit) : 10,
    });

    const items = res.items.map((item) => ({
      id: item.id,
      entryType: item.entryType,
      title: item.title,
      summary: item.summary,
      content: detail === 'summary' ? item.content.slice(0, 320) : item.content,
      sourceUrl: item.sourceUrl,
      authorCredit: item.authorCredit,
      hasMedia: item.hasMedia,
      mediaUrl: item.mediaUrl,
      mediaLocalPath: item.mediaLocalPath,
      appliesToBrands: item.appliesToBrands,
      appliesToModels: item.appliesToModels,
      appliesToMaterials: item.appliesToMaterials,
      defectTags: item.defectTags,
      parameterPatch: detail === 'summary' ? undefined : item.parameterPatch,
      trustLevel: item.trustLevel,
    }));

    return {
      data: items,
      truncated: res.truncated || detail === 'summary',
      totalCount: res.totalCount,
    };
  }

  private async toolGetKnowledgeSpec(args: Record<string, unknown>) {
    const includeExamples = args.includeExamples !== false;
    const spec = this.dataset.getKnowledgeSchema();
    return {
      data: includeExamples ? spec : { ...spec, examples: undefined },
      truncated: false,
    };
  }

  private async toolProposeKnowledgeEntry(args: Record<string, unknown>) {
    const entries = Array.isArray(args.entries)
      ? args.entries
      : args.entry && typeof args.entry === 'object'
        ? [args.entry]
        : undefined;
    const rawText = typeof args.rawText === 'string' ? args.rawText : undefined;
    if (!entries && !rawText) {
      throw new BadRequestException('Provide "entry", "entries[]", or "rawText" (Spec v1 JSON/Markdown)');
    }

    const onDuplicate = args.onDuplicate === 'skip' ? 'skip' : 'update_draft';
    const res = await this.dataset.importKnowledge(
      {
        format: typeof args.format === 'string' ? args.format : 'auto',
        rawText,
        entries,
        dryRun: args.dryRun === true,
        defaultTrustLevel: 'unverified',
        onDuplicate,
      },
      {
        forceUnverified: true,
        aiGenerated: true,
        maxItems: 25,
      },
    );

    const warnings: string[] = [];
    if ('items' in res && Array.isArray(res.items)) {
      for (const it of res.items) {
        for (const w of it.warnings) warnings.push(`[#${it.index + 1}] ${w.message}`);
      }
    } else if ('results' in res && Array.isArray(res.results)) {
      for (const r of res.results) {
        for (const w of r.warnings) warnings.push(`[#${r.index + 1}] ${w.message}`);
      }
    }

    return {
      data: res,
      truncated: false,
      warnings: warnings.slice(0, 30),
    };
  }
}
