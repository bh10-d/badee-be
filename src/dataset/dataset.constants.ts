import { z } from 'zod';

/**
 * Curated defect taxonomy suggestions for 3D printing QC & Vision AI.
 * Users and AI can ALSO attach arbitrary free-form tags alongside these.
 */
export const SUGGESTED_DEFECT_TAGS = [
  'clean_surface',
  'stringing',
  'warping',
  'bed_detachment',
  'layer_shift',
  'z_banding',
  'overhang_sag',
  'seam_pitting',
  'under_extrusion',
  'over_extrusion',
  'elephant_foot',
  'ringing_ghosting',
  'top_pillowing',
  'support_scarring',
  'spaghetti',
  'color_bleed',
  'joint_fit_issue',
  'ams_feed_issue',
] as const;

/** Normalizes any tag (standard or free-form) cleanly while preserving Unicode Vietnamese/English meaning. */
export function normalizeTags(raw: string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.trim().toLowerCase().replace(/\s+/g, '_').slice(0, 64);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const paramValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const createManualSampleSchema = z.object({
  title: z.string().trim().min(1).max(200),
  sourceType: z
    .enum(['system_sliced', 'customer_gcode', 'manual_import'])
    .optional()
    .default('manual_import'),
  status: z.enum(['draft', 'reviewed']).optional().default('draft'),
  outcome: z.enum(['unreviewed', 'pass', 'minor_issues', 'fail']).optional().default('unreviewed'),
  printerId: z.string().min(1).optional().nullable(),
  printerName: z.string().trim().max(80).optional().default(''),
  printerBrand: z.string().trim().max(32).optional().default('elegoo'),
  printerModel: z.string().trim().max(48).optional().default('cc1'),
  nozzleMm: z.number().min(0.1).max(2.0).optional().default(0.4),
  materialCode: z.string().trim().max(32).optional().default('PLA'),
  filamentBrand: z.string().trim().max(80).optional().default(''),
  bedType: z.string().trim().max(48).optional().default(''),
  layerHeightMm: z.number().min(0.02).max(1.5).optional().nullable(),
  nozzleTempC: z.number().int().min(140).max(400).optional().nullable(),
  bedTempC: z.number().int().min(0).max(160).optional().nullable(),
  outerWallSpeedMmS: z.number().int().min(5).max(1000).optional().nullable(),
  gcodeFilename: z.string().trim().max(255).optional().nullable(),
  gcodeText: z
    .string()
    .max(60 * 1024 * 1024)
    .optional(),
  effectiveConfigJson: z.record(z.string(), z.unknown()).optional().nullable(),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional().default([]),
  observations: z.string().max(8000).optional().default(''),
  suspectedCauses: z.string().max(4000).optional().nullable(),
  recommendedChanges: z.string().max(4000).optional().nullable(),
});

export const reviewSampleSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  outcome: z.enum(['pass', 'minor_issues', 'fail']),
  filamentBrand: z.string().trim().max(80).optional(),
  bedType: z.string().trim().max(48).optional(),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional().default([]),
  observations: z.string().trim().min(1).max(8000),
  suspectedCauses: z.string().trim().max(4000).optional().nullable(),
  recommendedChanges: z.string().trim().max(4000).optional().nullable(),
  authorType: z.enum(['qc', 'operator', 'customer', 'community']).optional().default('qc'),
  authorName: z.string().trim().max(100).optional(),
});

export const addAnnotationSchema = z.object({
  authorType: z.enum(['qc', 'operator', 'customer', 'community', 'ai_vision']).default('qc'),
  authorName: z.string().trim().max(100).optional().default(''),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional().default([]),
  observations: z.string().trim().min(1).max(8000),
  suspectedCauses: z.string().trim().max(4000).optional().nullable(),
  recommendedChanges: z.string().trim().max(4000).optional().nullable(),
  suggestedPatches: z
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
    .max(40)
    .optional(),
  modelName: z.string().trim().max(80).optional().nullable(),
  promptVersion: z.string().trim().max(32).optional().nullable(),
  confidence: z.number().min(0).max(1).optional().nullable(),
});

export const verifyAiAnnotationSchema = z.object({
  humanVerification: z.enum(['agreed', 'edited', 'rejected']),
  verifiedNote: z.string().trim().max(2000).optional().nullable(),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional(),
});

export const createKnowledgeSchema = z.object({
  template: z.enum(['filament_spec', 'machine_profile', 'troubleshooting', 'quick_note']).optional(),
  entryType: z.enum(['community_preset', 'video_guide', 'tip_advice', 'troubleshooting']).optional(),
  kicker: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(500).optional().default(''),
  content: z.string().trim().min(1).max(20000),
  sourceUrl: z
    .string()
    .trim()
    .max(512)
    .refine((v) => !v || /^https?:\/\//i.test(v), 'sourceUrl must start with http:// or https://')
    .optional()
    .nullable(),
  authorCredit: z.string().trim().max(120).optional().default(''),
  sourceKind: z
    .enum(['pdf', 'datasheet_image', 'video', 'gcode', 'qc_sample', 'manual', 'ai_agent'])
    .optional(),
  sourceRef: z.string().trim().max(240).optional(),
  appliesToBrands: z.array(z.string().trim().min(1).max(48)).max(16).optional().default([]),
  appliesToModels: z.array(z.string().trim().min(1).max(48)).max(32).optional().default([]),
  appliesToMaterials: z.array(z.string().trim().min(1).max(48)).max(24).optional().default([]),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional().default([]),
  parameterPatchJson: z.record(z.string(), z.unknown()).optional().nullable(),
  hardwareFlags: z
    .object({
      requiresEnclosure: z.boolean().optional(),
      requiresHardenedNozzle: z.boolean().optional(),
      forbidAms: z.boolean().optional(),
      forbiddenMaterials: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
      warning: z.string().trim().max(400).optional(),
      machineScope: z.string().trim().max(200).optional(),
    })
    .optional(),
  trustLevel: z.enum(['unverified', 'community', 'factory_verified']).optional().default('community'),
});

export const updateKnowledgeSchema = createKnowledgeSchema.partial();

export const importKnowledgeSchema = z.object({
  format: z.enum(['auto', 'json', 'markdown']).optional().default('auto'),
  rawText: z.string().max(500_000).optional(),
  entries: z.array(z.unknown()).max(50).optional(),
  dryRun: z.boolean().optional().default(true),
  defaultTrustLevel: z.enum(['unverified', 'community']).optional().default('unverified'),
  onDuplicate: z.enum(['skip', 'update_draft', 'create_new']).optional().default('skip'),
});

export const updateKnowledgeTrustSchema = z.object({
  trustLevel: z.enum(['unverified', 'community', 'factory_verified']),
  reviewNote: z.string().trim().max(400).optional(),
});

export const mediaUploadMetaSchema = z.object({
  angleTag: z
    .enum([
      'overall',
      'top_surface',
      'overhang',
      'seam',
      'first_layer',
      'defect_closeup',
      'timelapse',
      'camera_auto',
      'other',
    ])
    .optional()
    .default('overall'),
  caption: z.string().trim().max(400).optional().nullable(),
});
