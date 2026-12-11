import { z } from 'zod';

const SAFE_UPLOAD_NAME_RE = /^[A-Za-z0-9._\-\s()]+\.(gcode|gco|3mf)$/i;

export const sweepPassSchema = z
  .object({
    xPositions: z.array(z.number().min(-50).max(500)).min(1).max(8),
    heightMm: z.number().min(2.0).max(300),
    speed: z.enum(['slow', 'medium', 'fast']).default('medium'),
    startY: z.number().min(0).max(500).optional(),
    endY: z.number().min(-10).max(500).optional(),
  })
  .strict();

export const sweepConfigSchema = z
  .object({
    pushes: z.array(sweepPassSchema).min(1).max(6),
    clearings: z.number().int().min(0).max(5).default(1),
    pushAccelMmS2: z.number().int().min(300).max(2000).default(800),
    approachClearanceZMm: z.number().min(10).max(80).default(25),
  })
  .strict();

export const farmLoopSettingsSchema = z
  .object({
    stage: z.enum(['push_only', 'stage_1', 'stage_2']).default('push_only'),
    detachmentMode: z.enum(['push', 'lift']).default('push'),
    materialCode: z.string().trim().min(1).max(32).default('PLA'),
    cooldownType: z.enum(['temperature', 'time']).default('temperature'),
    cooldownTargetTempC: z.number().int().min(20).max(65).default(30),
    cooldownDurationSec: z.number().int().min(0).max(86400).default(300),
    naturalCooldownMin: z.number().int().min(0).max(120).default(0),
    cooldownFansOff: z.boolean().default(false),
    cooldownPlateLift: z.boolean().default(false),
    pushHeightMm: z.number().min(2.0).max(300).default(4.0),
    sweepConfig: sweepConfigSchema,
    bedTempOverrideC: z.number().int().min(0).max(120).nullable().default(null),
    zOffsetMm: z.number().min(-0.1).max(0.1).default(0),
    bottomSurfaceFlow: z.number().min(0.88).max(1.02).default(0.97),
    triggerCalibrationMm: z.number().min(0).max(3.0).default(0),
    rehomeXYAfterEject: z.boolean().default(true),
  })
  .strict();

export const safeFilenameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (f) => !f.includes('..') && !f.includes('/') && !f.includes('\\') && SAFE_UPLOAD_NAME_RE.test(f),
    'Filename must be a valid .gcode, .gco, .3mf or .gcode.3mf without path segments',
  );

export const inspectFarmLoopSchema = z
  .object({
    filename: safeFilenameSchema,
    fileBase64: z
      .string()
      .min(1)
      .max(75 * 1024 * 1024),
    printerId: z.string().min(1).optional(),
    brand: z.enum(['elegoo', 'anycubic', 'bambu', 'flashforge']).optional(),
    model: z.string().trim().min(1).max(48).optional(),
    materialCode: z.string().trim().min(1).max(32).optional(),
  })
  .strict();

export const previewFarmLoopSchema = z
  .object({
    printerId: z.string().min(1).optional(),
    brand: z.enum(['elegoo', 'anycubic', 'bambu', 'flashforge']).default('elegoo'),
    model: z.string().trim().min(1).max(48).default('cc1'),
    settings: farmLoopSettingsSchema,
    geometry: z
      .object({
        minX: z.number(),
        maxX: z.number(),
        minY: z.number(),
        maxY: z.number(),
        maxZ: z.number(),
        hasBrimOrRaft: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const processBatchItemSchema = z
  .object({
    filename: safeFilenameSchema,
    fileBase64: z
      .string()
      .min(1)
      .max(75 * 1024 * 1024),
    copies: z.number().int().min(1).max(99).default(1),
    settings: farmLoopSettingsSchema.optional(),
  })
  .strict();

export const processFarmLoopSchema = z
  .object({
    printerId: z.string().min(1).optional(),
    brand: z.enum(['elegoo', 'anycubic', 'bambu', 'flashforge']).default('elegoo'),
    model: z.string().trim().min(1).max(48).default('cc1'),
    items: z.array(processBatchItemSchema).min(1).max(10),
    settings: farmLoopSettingsSchema,
    outputAction: z.enum(['download', 'enqueue', 'upload_and_print']).default('download'),
    loopMode: z.enum(['single_file', 'queue_cycle']).default('single_file'),
    ejectionProfileId: z.string().min(1).optional(),
    slotIndex: z.number().int().min(0).max(15).optional().default(0),
  })
  .strict();

export const createEjectionProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    brand: z.enum(['elegoo', 'anycubic', 'bambu', 'flashforge']),
    model: z.string().trim().min(1).max(48),
    materialCode: z.string().trim().min(1).max(32).default('PLA'),
    stage: z.enum(['push_only', 'stage_1', 'stage_2']).default('push_only'),
    detachmentMode: z.enum(['push', 'lift']).default('push'),
    cooldownType: z.enum(['temperature', 'time']).default('temperature'),
    cooldownTargetTempC: z.number().int().min(20).max(65).default(30),
    cooldownDurationSec: z.number().int().min(0).max(86400).default(300),
    naturalCooldownMin: z.number().int().min(0).max(120).default(0),
    cooldownFansOff: z.boolean().default(false),
    cooldownPlateLift: z.boolean().default(false),
    pushHeightMm: z.number().min(2.0).max(300).default(4.0),
    sweepConfig: sweepConfigSchema,
    bedTempOverrideC: z.number().int().min(0).max(120).nullable().optional().default(null),
    zOffsetMm: z.number().min(-0.1).max(0.1).default(0),
    bottomSurfaceFlow: z.number().min(0.88).max(1.02).default(0.97),
    triggerCalibrationMm: z.number().min(0).max(3.0).default(0),
    notes: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

export const updateEjectionProfileSchema = createEjectionProfileSchema.partial();

const normalizedPointSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  })
  .strict();

export const bedVisionCalibrationSchema = z
  .object({
    bedQuad: z.tuple([
      normalizedPointSchema,
      normalizedPointSchema,
      normalizedPointSchema,
      normalizedPointSchema,
    ]),
    minDebrisAreaMm2: z.number().min(10).max(5000).default(80),
    sensitivity: z.number().min(0.1).max(1.0).default(0.55),
  })
  .strict();

export const visionImageInputSchema = z
  .object({
    imageBase64: z
      .string()
      .min(1)
      .max(15 * 1024 * 1024)
      .optional(),
  })
  .strict();

export const visionScanRequestSchema = z
  .object({
    imageBase64: z
      .string()
      .min(1)
      .max(15 * 1024 * 1024)
      .optional(),
    baselineBase64: z
      .string()
      .min(1)
      .max(15 * 1024 * 1024)
      .optional(),
    pushHeightMm: z.number().min(2.0).max(300).default(4.0),
    pushAccelMmS2: z.number().int().min(300).max(2000).default(800),
    speed: z.enum(['slow', 'medium', 'fast']).default('slow'),
  })
  .strict();

export const executeResweepSchema = z
  .object({
    gcodeText: z
      .string()
      .min(10)
      .max(1024 * 1024),
    attempt: z.number().int().min(1).max(2).default(1),
  })
  .strict();
