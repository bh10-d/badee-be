import type { AgentKeyScope } from '@prisma/client';
import { z } from 'zod';

export type AgentToolAccess = 'read' | 'analyze' | 'annotate' | 'propose';

export interface AgentToolDefinition {
  name: string;
  category: 'farm' | 'print_config' | 'dataset' | 'knowledge';
  accessLevel: AgentToolAccess;
  requiredScope: AgentKeyScope;
  description: string;
  payloadBudget: string;
  parameters: Record<string, unknown>;
}

/**
 * Explicit machine-readable reminder of Execute tools intentionally deferred to Phase 2.
 * Returned in `GET /api/agent/tools` so operators & agents always know execute actions are gated off.
 */
export const DEFERRED_PHASE2_EXECUTE_TOOLS = [
  {
    name: 'send_printer_command',
    status: 'deferred_phase_2',
    reason: 'Direct hardware actuation (temperature, motion, pause/stop) disabled in Phase 1',
  },
  {
    name: 'start_slice_and_print',
    status: 'deferred_phase_2',
    reason: 'Autonomous slicing & print start requires Phase 2 human-in-the-loop confirmation policy',
  },
  {
    name: 'dispatch_queue_job',
    status: 'deferred_phase_2',
    reason: 'Queue dispatch modifies physical bed state; deferred to Phase 2',
  },
  {
    name: 'confirm_bed_clear',
    status: 'deferred_phase_2',
    reason: 'Physical bed inspection cannot be self-certified without Phase 2 vision confirmation gate',
  },
  {
    name: 'apply_tuned_profile',
    status: 'deferred_phase_2',
    reason: 'Mutating verified printer calibration profiles is deferred to Phase 2',
  },
] as const;

export const AGENT_TOOL_CATALOG: AgentToolDefinition[] = [
  {
    name: 'get_farm_snapshot',
    category: 'farm',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Single-call overview of farm printers, live temperatures/progress, active HMS alerts, AMS/ACE slots, queue counts, low-stock spools, and pending QC drafts.',
    payloadBudget:
      'Compact summary by default; select specific sections via include[] to keep context small.',
    parameters: {
      type: 'object',
      properties: {
        detailLevel: { type: 'string', enum: ['summary', 'standard', 'full'], default: 'standard' },
        include: {
          type: 'array',
          items: { type: 'string', enum: ['printers', 'hms_alerts', 'queue', 'low_spools', 'dataset_stats'] },
          description: 'Sections to include (defaults to all 5 in compact form)',
        },
      },
    },
  },
  {
    name: 'get_printer_detail',
    category: 'farm',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Detailed live telemetry, hardware limits, calibrated PrinterTunedProfile records, and recent events for a specific printer.',
    payloadBudget: 'Bounded to latest N events (default 10, max 30).',
    parameters: {
      type: 'object',
      required: ['printerId'],
      properties: {
        printerId: { type: 'string', description: 'Printer ID' },
        eventsLimit: { type: 'integer', minimum: 0, maximum: 30, default: 10 },
      },
    },
  },
  {
    name: 'get_printer_camera_snapshot',
    category: 'farm',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Captures a single live JPEG frame from the printer camera (Bambu TLS:6000 or HTTP MJPEG) and returns its URL & local file path for Vision AI inspection (never embeds base64).',
    payloadBudget: 'Metadata + file URL/path only (<500 bytes JSON).',
    parameters: {
      type: 'object',
      required: ['printerId'],
      properties: {
        printerId: { type: 'string', description: 'Printer ID to snapshot' },
      },
    },
  },
  {
    name: 'get_orders_queue_and_spools',
    category: 'farm',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Single-call operational context combining active print queue, pending orders/DFM status, filament spools inventory, and farm analytics summary.',
    payloadBudget: 'Paginated per section (default limit 15, max 40).',
    parameters: {
      type: 'object',
      properties: {
        include: {
          type: 'array',
          items: { type: 'string', enum: ['queue', 'orders', 'spools', 'analytics'] },
        },
        limit: { type: 'integer', minimum: 1, maximum: 40, default: 15 },
      },
    },
  },
  {
    name: 'get_slicer_capabilities_and_presets',
    category: 'print_config',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Returns hardware capability matrix, mechanical/thermal safety envelope, hidden brand schema keys, built-in presets, and DB custom presets from Backend Single Source of Truth.',
    payloadBudget: 'Summary lists preset names only; use detailLevel="full" to include parameter value maps.',
    parameters: {
      type: 'object',
      properties: {
        brand: { type: 'string', enum: ['elegoo', 'anycubic', 'bambu', 'flashforge'] },
        model: { type: 'string', description: 'Printer model (e.g. a1, cc1, cc2, kobra-x, creator-5-pro)' },
        detailLevel: { type: 'string', enum: ['summary', 'standard', 'full'], default: 'summary' },
      },
    },
  },
  {
    name: 'parse_gcode_config',
    category: 'print_config',
    accessLevel: 'analyze',
    requiredScope: 'read_only',
    description:
      'Reverse-parses slicer settings metadata and toolpath statistics from raw gcodeText, a Dataset sampleId, or a SliceRecord sliceRecordId.',
    payloadBudget: 'Returns structured metadata & summary metrics only (never echoes raw G-code).',
    parameters: {
      type: 'object',
      properties: {
        sampleId: { type: 'string', description: 'PrintDatasetSample ID with stored .gcode.gz' },
        sliceRecordId: { type: 'string', description: 'SliceRecord ID' },
        gcodeText: {
          type: 'string',
          description: 'Optional raw G-code text (prefer sampleId/sliceRecordId)',
        },
      },
    },
  },
  {
    name: 'analyze_gcode_quality',
    category: 'print_config',
    accessLevel: 'analyze',
    requiredScope: 'read_only',
    description:
      'Runs the 6-axis Physics, 3-Tier Knowledge, and Controlled Refinement Strategy Analyzer on a sampleId, sliceRecordId, or gcodeText. Returns AgentDiagnosticSnapshot (including geometryClass, slopeOverlapAnalysis, exposedTopZones, recommendedHeightRanges, refinementStrategies), Tier-1 factory_verified hardware safetyAlerts, Tier-2 safe knowledgePatches + goal-synthesized patches (balanced/ultra_fine/glossy), read-only community relatedReferences, and Tier-3 QC-PASS referencePrints.',
    payloadBudget:
      'Compact AgentDiagnosticSnapshot + Tier 1-3 summary by default; pass goal="balanced"|"ultra_fine"|"glossy"|"all" or detailLevel="full" for all 3 patch plans.',
    parameters: {
      type: 'object',
      properties: {
        sampleId: { type: 'string' },
        sliceRecordId: { type: 'string' },
        gcodeText: { type: 'string' },
        printerId: { type: 'string' },
        brand: { type: 'string' },
        model: { type: 'string' },
        materialCode: {
          type: 'string',
          description: 'Optional explicit material code (e.g. PLA, PLA-CF, PLA-GLOW, ABS, ASA, TPU 95A)',
        },
        process: {
          type: 'object',
          description: 'Optional process parameter overrides to simulate before re-slicing',
        },
        filament: {
          type: 'object',
          description: 'Optional filament parameter overrides to simulate before re-slicing',
        },
        machine: {
          type: 'object',
          description: 'Optional machine parameter overrides (e.g. nozzle_type, nozzle_diameter)',
        },
        sceneContext: {
          type: 'object',
          description:
            'Optional read-only scene orientation snapshot (objectCount, maxTiltDeg, buildVolumeMm, activeStrategyIds) used by the independent Refinement Strategy Advisor',
        },
        goal: {
          type: 'string',
          enum: ['balanced', 'ultra_fine', 'glossy', 'all'],
          default: 'balanced',
          description: 'Which optimization goal patch plan(s) to return in standard detail mode',
        },
        lang: { type: 'string', enum: ['vi', 'en'], default: 'vi' },
        detailLevel: { type: 'string', enum: ['summary', 'standard', 'full'], default: 'standard' },
      },
    },
  },
  {
    name: 'propose_safe_param_patch',
    category: 'print_config',
    accessLevel: 'propose',
    requiredScope: 'advisor',
    description:
      'Validates and clamps AI-proposed slicer parameter patches (temps, speeds, accels, jerk, retraction, volumetric flow, fan, line widths, top-surface flow, support gaps) through the Backend Hardware Safety Gate for a specific printer brand/model/nozzle.',
    payloadBudget: 'Up to 60 patches per call; returns clamped values + explicit clamping warnings.',
    parameters: {
      type: 'object',
      required: ['brand', 'model', 'patches'],
      properties: {
        brand: { type: 'string' },
        model: { type: 'string' },
        nozzleMm: { type: 'number', default: 0.4 },
        patches: {
          type: 'array',
          items: {
            type: 'object',
            required: ['scope', 'key', 'to'],
            properties: {
              scope: { type: 'string', enum: ['process', 'filament', 'machine'] },
              key: { type: 'string' },
              label: { type: 'string' },
              from: { type: ['string', 'number', 'boolean'] },
              to: { type: ['string', 'number', 'boolean'] },
              unit: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'search_dataset_samples',
    category: 'dataset',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Multi-facet search across PrintDatasetSample records by brand, model, material, QC outcome, defectTags (standard or free-form), media presence, or AI review status.',
    payloadBudget:
      'Paginated (default limit 12, max 40). Excludes raw G-code and full config blobs unless detailLevel="full".',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'reviewed', 'discarded'] },
        outcome: { type: 'string', enum: ['unreviewed', 'pass', 'minor_issues', 'fail'] },
        brand: { type: 'string' },
        model: { type: 'string' },
        material: { type: 'string' },
        defectTag: { type: 'string' },
        hasMedia: { type: 'boolean' },
        needsAiReview: { type: 'boolean' },
        search: { type: 'string' },
        detailLevel: { type: 'string', enum: ['summary', 'standard', 'full'], default: 'standard' },
        limit: { type: 'integer', minimum: 1, maximum: 40, default: 12 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    name: 'get_dataset_sample_detail',
    category: 'dataset',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Full structured context for one PrintDatasetSample: effective print config, PrintFeatureVector, telemetry, media list (with URLs & local file paths for Vision AI), and all QC vs AI annotations.',
    payloadBudget:
      'Structured JSON (<15KB typical); set includeConfig=false if only reviewing photos & notes.',
    parameters: {
      type: 'object',
      required: ['sampleId'],
      properties: {
        sampleId: { type: 'string' },
        includeConfig: { type: 'boolean', default: true },
        includeFeatureVector: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'list_samples_needing_ai_review',
    category: 'dataset',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Lists dataset samples that already have uploaded photos/videos but do NOT yet have an ai_vision annotation — includes localPaths so Antigravity Vision can inspect them directly.',
    payloadBudget: 'Bounded to max 20 samples per call.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
      },
    },
  },
  {
    name: 'find_similar_reference_prints',
    category: 'dataset',
    accessLevel: 'analyze',
    requiredScope: 'read_only',
    description:
      'Finds Top-K reviewed successful (pass / minor_issues) dataset samples most similar to a target printer, material, nozzle, layer height, and defect avoidance list.',
    payloadBudget: 'Top-K concise summaries (default 5, max 15).',
    parameters: {
      type: 'object',
      properties: {
        brand: { type: 'string' },
        model: { type: 'string' },
        materialCode: { type: 'string' },
        layerHeightMm: { type: 'number' },
        nozzleMm: { type: 'number' },
        avoidDefectTags: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer', minimum: 1, maximum: 15, default: 5 },
      },
    },
  },
  {
    name: 'record_ai_annotation',
    category: 'dataset',
    accessLevel: 'annotate',
    requiredScope: 'vision_annotator',
    description:
      'Records a non-destructive ai_vision annotation (defectTags, visual observations, suspectedCauses, recommendedChanges, Hardware-Safety-clamped suggestedPatches) on a dataset sample for QC verification.',
    payloadBudget: 'Single sample annotation; never overwrites human QC notes.',
    parameters: {
      type: 'object',
      required: ['sampleId', 'observations'],
      properties: {
        sampleId: { type: 'string' },
        defectTags: { type: 'array', items: { type: 'string' } },
        observations: { type: 'string' },
        suspectedCauses: { type: 'string' },
        recommendedChanges: { type: 'string' },
        suggestedPatches: {
          type: 'array',
          items: {
            type: 'object',
            required: ['scope', 'key', 'to'],
            properties: {
              scope: { type: 'string', enum: ['process', 'filament', 'machine'] },
              key: { type: 'string' },
              label: { type: 'string' },
              from: { type: ['string', 'number', 'boolean'] },
              to: { type: ['string', 'number', 'boolean'] },
              unit: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
        modelName: { type: 'string', default: 'antigravity-vision' },
        promptVersion: { type: 'string', default: 'v1' },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
    },
  },
  {
    name: 'search_knowledge_base',
    category: 'knowledge',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Searches PrintKnowledgeEntry items (videos, community presets, practical tips & troubleshooting advice) by keyword, brand, material, defectTag, or trustLevel.',
    payloadBudget: 'Bounded to limit (default 10, max 30); truncates long content in summary mode.',
    parameters: {
      type: 'object',
      properties: {
        entryType: {
          type: 'string',
          enum: ['community_preset', 'video_guide', 'tip_advice', 'troubleshooting'],
        },
        brand: { type: 'string' },
        material: { type: 'string' },
        defectTag: { type: 'string' },
        trustLevel: { type: 'string', enum: ['unverified', 'community', 'factory_verified'] },
        search: { type: 'string' },
        detailLevel: { type: 'string', enum: ['summary', 'standard', 'full'], default: 'standard' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
      },
    },
  },
  {
    name: 'get_knowledge_spec',
    category: 'knowledge',
    accessLevel: 'read',
    requiredScope: 'read_only',
    description:
      'Returns Knowledge Standard v1 schema & controlled vocabulary (4 templates, canonical brands/models/materials, 30+ engine-active parameter keys with units & bounds, suggested defectTags, and JSON/Markdown examples). Call this before proposing knowledge extracted from PDFs, datasheet photos, or videos.',
    payloadBudget:
      'Compact structured vocabulary (<12KB); pass includeExamples=false for minimal prompt budget.',
    parameters: {
      type: 'object',
      properties: {
        includeExamples: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'propose_knowledge_entry',
    category: 'knowledge',
    accessLevel: 'propose',
    requiredScope: 'vision_annotator',
    description:
      'Submits 1 or more Spec v1 structured knowledge drafts extracted from PDFs, filament datasheet images, videos, or shop notes into the human Pending Review queue. Strictly enforces trustLevel="unverified" (AI can never self-verify to factory_verified) and never overwrites already approved entries.',
    payloadBudget:
      'Up to 25 entries per call (JSON objects or Spec v1 Markdown Frontmatter); supports dryRun=true validation.',
    parameters: {
      type: 'object',
      properties: {
        entry: {
          type: 'object',
          description:
            'Single Spec v1 knowledge item (template, kicker, title, summary, content, appliesToBrands, appliesToModels, appliesToMaterials, defectTags, parameterPatchJson, hardwareFlags, sourceUrl, authorCredit, sourceKind, sourceRef)',
        },
        entries: {
          type: 'array',
          items: { type: 'object' },
          description: 'Batch of up to 25 Spec v1 knowledge items',
        },
        rawText: {
          type: 'string',
          description: 'Optional Spec v1 JSON or Markdown+YAML Frontmatter text bundle',
        },
        format: { type: 'string', enum: ['auto', 'json', 'markdown'], default: 'auto' },
        dryRun: { type: 'boolean', default: false },
        onDuplicate: {
          type: 'string',
          enum: ['skip', 'update_draft'],
          default: 'update_draft',
          description:
            'Duplicate title handling: update_draft only updates existing unverified drafts and protects approved entries',
        },
      },
    },
  },
];

export const batchToolsRequestSchema = z.object({
  calls: z
    .array(
      z.object({
        id: z.string().max(64).optional(),
        tool: z.string().trim().min(1).max(80),
        args: z.record(z.string(), z.unknown()).optional().default({}),
      }),
    )
    .min(1)
    .max(8),
});

export const createAgentKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  scope: z.enum(['read_only', 'vision_annotator', 'advisor']).default('read_only'),
});

const SCOPE_RANK: Record<AgentKeyScope, number> = {
  read_only: 1,
  vision_annotator: 2,
  advisor: 3,
};

export function hasRequiredAgentScope(actual: AgentKeyScope, required: AgentKeyScope): boolean {
  return SCOPE_RANK[actual] >= SCOPE_RANK[required];
}
