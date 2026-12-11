import { z } from 'zod';

const SAFE_MODEL_FILE_RE = /^[A-Za-z0-9._\-\s()]+\.(stl|3mf|gcode|gco)$/i;

export const createQuoteOrderSchema = z.object({
  customerName: z.string().trim().min(2).max(100),
  customerEmail: z.string().trim().email().max(160),
  customerPhone: z.string().trim().max(32).optional(),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine(
      (f) => !f.includes('..') && !f.includes('/') && !f.includes('\\') && SAFE_MODEL_FILE_RE.test(f),
      'Filename must be a valid .stl, .3mf, or .gcode file without path segments',
    ),
  materialCode: z.string().trim().min(1).max(32),
  estimatedGrams: z.number().min(1).max(5000),
  quantity: z.number().int().min(1).max(500).default(1),
  priority: z.enum(['normal', 'express']).default('normal'),
  presetCode: z.enum(['draft', 'standard', 'fine', 'strong']).default('standard'),
  riskLevel: z.enum(['auto_ready', 'auto_support', 'needs_review']).default('auto_ready'),
  needsSupport: z.boolean().default(false),
  needsBrim: z.boolean().default(false),
  dfmReport: z.record(z.string(), z.unknown()).optional().nullable(),
  stlBase64: z
    .string()
    .min(16)
    .max(70 * 1024 * 1024)
    .optional(),
  notes: z.string().trim().max(500).optional(),
});

const ALLOWED_ORDER_TRANSITIONS: Record<string, Set<string>> = {
  quoted: new Set(['paid', 'queued', 'cancelled']),
  paid: new Set(['queued', 'cancelled']),
  queued: new Set(['printing', 'qc', 'cancelled']),
  printing: new Set(['qc', 'completed', 'cancelled']),
  qc: new Set(['completed', 'queued', 'cancelled']),
  completed: new Set([]),
  cancelled: new Set(['quoted']),
};

export function isValidOrderTransition(from: string, to: string): boolean {
  return ALLOWED_ORDER_TRANSITIONS[from]?.has(to) ?? false;
}

export interface AnalyticsInput {
  printers: Array<{ id: string; name: string; brand: string; model: string }>;
  jobs: Array<{
    printerId: string | null;
    status: string;
    estimatedSec: number | null;
    filamentGrams: number | null;
    startedAt: Date | null;
    finishedAt: Date | null;
  }>;
  orders: Array<{
    quantity: number;
    estimatedGrams: number;
    totalPriceVnd: number;
    material: { code: string };
  }>;
  spools: Array<{ remainingGrams: number; costVndPerKg: number }>;
}

/** Pure farm analytics aggregator (unit-tested). */
export function computeFarmAnalytics(input: AnalyticsInput) {
  let totalPrints = 0;
  let completedPrints = 0;
  let failedPrints = 0;
  let totalPrintSec = 0;
  let totalFilamentGrams = 0;

  const printerMap = new Map<
    string,
    {
      printerId: string;
      name: string;
      brand: string;
      model: string;
      totalPrints: number;
      completedPrints: number;
      failedPrints: number;
      printSec: number;
      filamentGrams: number;
    }
  >();

  for (const p of input.printers) {
    printerMap.set(p.id, {
      printerId: p.id,
      name: p.name,
      brand: p.brand,
      model: p.model,
      totalPrints: 0,
      completedPrints: 0,
      failedPrints: 0,
      printSec: 0,
      filamentGrams: 0,
    });
  }

  for (const j of input.jobs) {
    if (j.status === 'queued' || j.status === 'cancelled') continue;
    totalPrints += 1;
    if (j.status === 'completed') completedPrints += 1;
    if (j.status === 'failed') failedPrints += 1;

    const actualSec =
      j.startedAt && j.finishedAt && j.finishedAt.getTime() > j.startedAt.getTime()
        ? Math.round((j.finishedAt.getTime() - j.startedAt.getTime()) / 1000)
        : (j.estimatedSec ?? 0);
    const grams = j.status === 'completed' || j.status === 'printing' ? (j.filamentGrams ?? 0) : 0;

    totalPrintSec += actualSec;
    totalFilamentGrams += grams;

    if (j.printerId && printerMap.has(j.printerId)) {
      const entry = printerMap.get(j.printerId)!;
      entry.totalPrints += 1;
      if (j.status === 'completed') entry.completedPrints += 1;
      if (j.status === 'failed') entry.failedPrints += 1;
      entry.printSec += actualSec;
      entry.filamentGrams += grams;
    }
  }

  const finishedCount = completedPrints + failedPrints;
  const successRatePct = finishedCount > 0 ? Math.round((completedPrints / finishedCount) * 1000) / 10 : 100;

  const avgCostVndPerKg =
    input.spools.length > 0
      ? input.spools.reduce((acc, s) => acc + s.costVndPerKg, 0) / input.spools.length
      : 350_000;
  const estimatedMaterialCostVnd = Math.round((totalFilamentGrams / 1000) * avgCostVndPerKg);

  let totalOrderRevenueVnd = 0;
  const matMap = new Map<
    string,
    { materialCode: string; ordersCount: number; totalGrams: number; revenueVnd: number }
  >();
  for (const o of input.orders) {
    totalOrderRevenueVnd += o.totalPriceVnd;
    const code = o.material.code;
    const prev = matMap.get(code) ?? {
      materialCode: code,
      ordersCount: 0,
      totalGrams: 0,
      revenueVnd: 0,
    };
    prev.ordersCount += 1;
    prev.totalGrams += o.estimatedGrams * o.quantity;
    prev.revenueVnd += o.totalPriceVnd;
    matMap.set(code, prev);
  }

  const activeSpoolsCount = input.spools.filter((s) => s.remainingGrams > 0).length;
  const lowSpoolsCount = input.spools.filter((s) => s.remainingGrams > 0 && s.remainingGrams < 200).length;

  return {
    summary: {
      totalPrints,
      completedPrints,
      failedPrints,
      successRatePct,
      totalPrintHours: Math.round((totalPrintSec / 3600) * 10) / 10,
      totalFilamentGrams: Math.round(totalFilamentGrams * 10) / 10,
      estimatedMaterialCostVnd,
      totalOrderRevenueVnd,
      totalOrders: input.orders.length,
      activeSpoolsCount,
      lowSpoolsCount,
    },
    byPrinter: Array.from(printerMap.values())
      .map((p) => ({
        printerId: p.printerId,
        name: p.name,
        brand: p.brand,
        model: p.model,
        totalPrints: p.totalPrints,
        completedPrints: p.completedPrints,
        failedPrints: p.failedPrints,
        printHours: Math.round((p.printSec / 3600) * 10) / 10,
        filamentGrams: Math.round(p.filamentGrams * 10) / 10,
      }))
      .sort((a, b) => b.printHours - a.printHours),
    byMaterial: Array.from(matMap.values())
      .map((m) => ({
        ...m,
        totalGrams: Math.round(m.totalGrams * 10) / 10,
      }))
      .sort((a, b) => b.revenueVnd - a.revenueVnd),
  };
}
