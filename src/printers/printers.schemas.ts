import { z } from 'zod';
import { hardwareSpecsOverrideSchema } from '../adapters/core/printer-specs';

export function computeRuntimeFromJobs(
  jobs: Array<{
    status: string;
    startedAt: Date | null;
    finishedAt: Date | null;
    estimatedSec: number | null;
  }>,
): { totalPrintSeconds: number; totalPrintsCount: number; completedPrintsCount: number } {
  let totalPrintSeconds = 0;
  let totalPrintsCount = 0;
  let completedPrintsCount = 0;
  for (const j of jobs) {
    if (j.status === 'queued' || j.status === 'dispatched') continue;
    totalPrintsCount++;
    if (j.status === 'completed') completedPrintsCount++;
    if (j.startedAt && j.finishedAt) {
      const diff = Math.round((j.finishedAt.getTime() - j.startedAt.getTime()) / 1000);
      if (diff > 0 && diff < 86400 * 7) {
        totalPrintSeconds += diff;
        continue;
      }
    }
    if (j.status === 'completed' && j.estimatedSec && j.estimatedSec > 0) {
      totalPrintSeconds += j.estimatedSec;
    } else if (j.status === 'printing' && j.startedAt) {
      const elapsed = Math.round((Date.now() - j.startedAt.getTime()) / 1000);
      if (elapsed > 0 && elapsed < 86400 * 7) totalPrintSeconds += elapsed;
    }
  }
  return { totalPrintSeconds, totalPrintsCount, completedPrintsCount };
}

export const createPrinterSchema = z.object({
  name: z.string().trim().min(1).max(80),
  brand: z.enum(['elegoo', 'anycubic', 'bambu', 'flashforge']),
  model: z.string().trim().min(1).max(40),
  ip: z.string().trim().min(7).max(45),
  serialNumber: z.string().trim().max(64).optional().nullable(),
  cameraUrl: z.string().trim().max(255).optional().nullable(),
  mode: z.enum(['pool', 'rental', 'maintenance']).optional().default('pool'),
  isEnabled: z.boolean().optional().default(true),
  credentials: z.record(z.string(), z.unknown()).optional().default({}),
});

export const updatePrinterSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  ip: z.string().trim().min(7).max(45).optional(),
  serialNumber: z.string().trim().max(64).optional().nullable(),
  cameraUrl: z.string().trim().max(255).optional().nullable(),
  mode: z.enum(['pool', 'rental', 'maintenance']).optional(),
  bedStatus: z.enum(['clean', 'dirty', 'unknown']).optional(),
  isEnabled: z.boolean().optional(),
  credentials: z.record(z.string(), z.unknown()).optional(),
  hardwareSpecs: hardwareSpecsOverrideSchema.nullable().optional(),
  autoEjectEnabled: z.boolean().optional(),
  ejectionProfileId: z.string().min(1).nullable().optional(),
  bedClearPolicy: z.enum(['manual', 'camera_review', 'auto_after_eject']).optional(),
});

export const printerCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('stop') }),
  z.object({ action: z.literal('emergency_stop') }),
  z.object({ action: z.literal('home'), axes: z.string().max(8).optional() }),
  z.object({ action: z.literal('light'), on: z.boolean() }),
  z.object({
    action: z.literal('temperature'),
    nozzle: z.number().min(0).max(350).optional(),
    bed: z.number().min(0).max(140).optional(),
    chamber: z.number().min(0).max(90).optional(),
  }),
  z.object({
    action: z.literal('move'),
    axis: z.enum(['x', 'y', 'z']),
    deltaMm: z.number().min(-100).max(100),
  }),
  z.object({
    action: z.literal('fan'),
    fan: z.enum(['model', 'aux', 'case']),
    speedPercent: z.number().min(0).max(100),
  }),
  z.object({
    action: z.literal('speed_mode'),
    mode: z.union([z.literal(50), z.literal(100), z.literal(130), z.literal(160)]),
  }),
  z.object({
    action: z.literal('maintenance'),
    task: z.enum(['self_check', 'auto_level', 'vibration', 'pid']),
  }),
  z.object({
    action: z.literal('filament'),
    op: z.enum(['load', 'unload']),
    slot: z.number().int().min(1).max(16).optional(),
  }),
  z.object({
    action: z.literal('filament_slot'),
    slot: z.number().int().min(1).max(16),
    material: z.string().trim().min(1).max(20),
    colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'colorHex must be #RRGGBB'),
  }),
  z.object({
    action: z.literal('skip_objects'),
    objectIds: z.array(z.number().int().min(0).max(99999)).min(1).max(64),
  }),
  z.object({
    action: z.literal('raw_gcode'),
    gcode: z.string().trim().min(1).max(1000),
  }),
]);

export type CreatePrinterDto = z.infer<typeof createPrinterSchema>;
export type UpdatePrinterDto = z.infer<typeof updatePrinterSchema>;
export type PrinterCommandDto = z.infer<typeof printerCommandSchema>;

/** Explicit safe projection — credentialsEncrypted is NEVER selected for list/detail responses. */
export const SAFE_PRINTER_SELECT = {
  id: true,
  name: true,
  brand: true,
  model: true,
  ip: true,
  serialNumber: true,
  cameraUrl: true,
  mode: true,
  bedStatus: true,
  isEnabled: true,
  hardwareSpecs: true,
  autoEjectEnabled: true,
  ejectionProfileId: true,
  bedClearPolicy: true,
  bedVisionCalibrationJson: true,
  createdAt: true,
  updatedAt: true,
} as const;
