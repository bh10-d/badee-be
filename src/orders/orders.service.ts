import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { type OrderPriority, type PrintRiskLevel, Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import type { AuthTokenPayload } from '../auth/token.util';
import { PrismaService } from '../database/prisma.service';
import { SlicerService } from '../slicer/slicer.service';
import {
  type AnalyticsInput,
  computeFarmAnalytics,
  createQuoteOrderSchema,
  isValidOrderTransition,
} from './orders-analytics.util';
import { PlateBatcherService } from './plate-batcher.service';
import { getPrintPreset, PRINT_PRESETS } from './print-presets';
import { SlicerQuoteService } from './slicer-quote.service';
import { StlAnalyzerService } from './stl-analyzer.service';

export { type AnalyticsInput, computeFarmAnalytics, createQuoteOrderSchema, isValidOrderTransition };

const ORDER_STL_DIR = path.resolve(process.cwd(), 'uploads', 'orders');

const DEFAULT_MATERIALS = [
  { code: 'PLA', name: 'PLA+ Standard', pricePerGramVnd: 1200, densityGcm3: 1.24, colorHex: '#2f81f7' },
  { code: 'PETG', name: 'PETG Mechanical', pricePerGramVnd: 1500, densityGcm3: 1.27, colorHex: '#2ea043' },
  { code: 'ABS', name: 'ABS+ Engineering', pricePerGramVnd: 1700, densityGcm3: 1.04, colorHex: '#d29922' },
  { code: 'TPU', name: 'TPU 95A Flexible', pricePerGramVnd: 2200, densityGcm3: 1.21, colorHex: '#f85149' },
] as const;

@Injectable()
export class OrdersService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PrinterRegistryService,
    private readonly quoteEngine: SlicerQuoteService,
    private readonly plateBatcher: PlateBatcherService,
    private readonly stlAnalyzer: StlAnalyzerService,
    private readonly slicer: SlicerService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Idempotent seed of baseline materials on fresh PostgreSQL DB (single batch check)
    const count = await this.prisma.filamentMaterial.count();
    if (count === 0) {
      await this.prisma.filamentMaterial.createMany({
        data: DEFAULT_MATERIALS.map((m) => ({ ...m })),
        skipDuplicates: true,
      });
    }
  }

  /**
   * Public real-time farm capacity summary for the Next.js `/farm` page.
   * Deliberately exposes zero internal IPs, serial numbers, or customer PII.
   */
  async getPublicFarmSummary() {
    const [printersTotal, queuedJobs, activeMaterials] = await Promise.all([
      this.prisma.printer.count({ where: { isEnabled: true } }),
      this.prisma.printJob.count({ where: { status: { in: ['queued', 'dispatched', 'printing'] } } }),
      this.prisma.filamentMaterial.count({ where: { isActive: true } }),
    ]);

    const states = Array.from(this.registry.getAllStates().values());
    const online = states.filter((s) => s.connectionState === 'connected').length;
    const printing = states.filter((s) => s.workState === 'printing').length;
    const idle = states.filter((s) => s.workState === 'idle').length;

    const leadTimeDays = queuedJobs > printersTotal * 4 ? '3–5 business days' : '1–2 business days';

    return {
      printersTotal,
      printersOnline: online,
      printersPrinting: printing,
      printersIdle: idle,
      queuedJobs,
      activeMaterials,
      leadTimeNormal: leadTimeDays,
      leadTimeExpress: '24–48 hours',
      updatedAt: new Date().toISOString(),
    };
  }

  async listPublicMaterials() {
    return this.prisma.filamentMaterial.findMany({
      where: { isActive: true },
      select: {
        id: true,
        code: true,
        name: true,
        pricePerGramVnd: true,
        densityGcm3: true,
        colorHex: true,
      },
      orderBy: { pricePerGramVnd: 'asc' },
    });
  }

  listPublicPresets() {
    return PRINT_PRESETS;
  }

  /**
   * Analyzes an uploaded `.stl` (base64) for printability: overhangs > 45°, bed stability,
   * recommended orientation, automatic Tree Support / Brim rules, and preset-adjusted pricing.
   */
  async analyzeStlUpload(raw: unknown) {
    const schema = z.object({
      filename: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine((f) => /\.stl$/i.test(f), 'Only .stl files can be analyzed by the DFM engine'),
      stlBase64: z
        .string()
        .min(16)
        .max(70 * 1024 * 1024, 'STL payload exceeds 50MB analysis limit'),
      materialCode: z.string().trim().min(1).max(32).default('PLA'),
      presetCode: z.enum(['draft', 'standard', 'fine', 'strong']).default('standard'),
      quantity: z.number().int().min(1).max(500).default(1),
      priority: z.enum(['normal', 'express']).default('normal'),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    const material = await this.prisma.filamentMaterial.findUnique({
      where: { code: dto.materialCode.toUpperCase() },
    });
    if (!material?.isActive) {
      throw new BadRequestException(`Material "${dto.materialCode}" is unavailable`);
    }

    const buf = Buffer.from(dto.stlBase64, 'base64');
    const analysis = this.stlAnalyzer.analyze(dto.filename, buf, {
      densityGcm3: material.densityGcm3,
      presetCode: dto.presetCode,
    });

    const quote = this.quoteEngine.calculateQuote({
      estimatedGrams: analysis.estimatedTotalGrams,
      pricePerGramVnd: material.pricePerGramVnd,
      quantity: dto.quantity,
      priority: dto.priority,
    });

    return {
      analysis,
      preset: getPrintPreset(dto.presetCode),
      material: {
        code: material.code,
        name: material.name,
        pricePerGramVnd: material.pricePerGramVnd,
      },
      quote: {
        ...quote,
        estimatedSec: analysis.estimatedSec,
      },
    };
  }

  async approveDfmReview(orderId: string) {
    const existing = await this.prisma.printOrder.findUnique({
      where: { id: orderId },
      select: { id: true, riskLevel: true },
    });
    if (!existing) throw new NotFoundException(`Order ${orderId} not found`);
    return this.prisma.printOrder.update({
      where: { id: orderId },
      data: { riskLevel: 'auto_support', needsSupport: true },
    });
  }

  async createQuoteOrder(raw: unknown) {
    const parsed = createQuoteOrderSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;

    const material = await this.prisma.filamentMaterial.findUnique({
      where: { code: dto.materialCode.toUpperCase() },
    });
    if (!material?.isActive) {
      throw new BadRequestException(`Material "${dto.materialCode}" is unavailable`);
    }

    const quote = this.quoteEngine.calculateQuote({
      estimatedGrams: dto.estimatedGrams,
      pricePerGramVnd: material.pricePerGramVnd,
      quantity: dto.quantity,
      priority: dto.priority,
    });

    const orderCode = `PF-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${randomBytes(2).toString('hex').toUpperCase()}`;

    let stlStoragePath: string | null = null;
    let bboxXMm: number | null = null;
    let bboxYMm: number | null = null;
    let bboxZMm: number | null = null;

    const rawSize =
      dto.dfmReport && typeof dto.dfmReport === 'object'
        ? (dto.dfmReport as Record<string, unknown>).sizeMm
        : undefined;
    if (rawSize && typeof rawSize === 'object') {
      const s = rawSize as Record<string, unknown>;
      if (typeof s.x === 'number' && s.x > 0) bboxXMm = Math.round(s.x * 10) / 10;
      if (typeof s.y === 'number' && s.y > 0) bboxYMm = Math.round(s.y * 10) / 10;
      if (typeof s.z === 'number' && s.z > 0) bboxZMm = Math.round(s.z * 10) / 10;
    }

    if (dto.stlBase64) {
      const buf = Buffer.from(dto.stlBase64, 'base64');
      await fs.mkdir(ORDER_STL_DIR, { recursive: true });
      const safeName = dto.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
      const targetPath = path.resolve(
        ORDER_STL_DIR,
        `ord_${Date.now()}_${randomBytes(4).toString('hex')}_${safeName}`,
      );
      if (targetPath.startsWith(ORDER_STL_DIR)) {
        await fs.writeFile(targetPath, buf);
        stlStoragePath = targetPath;
      }
      if ((bboxXMm === null || bboxYMm === null) && /\.stl$/i.test(dto.filename)) {
        try {
          const analyzed = this.stlAnalyzer.analyze(dto.filename, buf, {
            densityGcm3: material.densityGcm3,
            presetCode: dto.presetCode,
          });
          bboxXMm = Math.round(analyzed.sizeMm.x * 10) / 10;
          bboxYMm = Math.round(analyzed.sizeMm.y * 10) / 10;
          bboxZMm = Math.round(analyzed.sizeMm.z * 10) / 10;
        } catch {
          // Non-fatal: fallback to gram-based estimation in batch planner
        }
      }
    }

    const order = await this.prisma.printOrder.create({
      data: {
        orderCode,
        customerName: dto.customerName,
        customerEmail: dto.customerEmail,
        customerPhone: dto.customerPhone ?? null,
        filename: dto.filename,
        stlStoragePath,
        bboxXMm,
        bboxYMm,
        bboxZMm,
        materialId: material.id,
        quantity: dto.quantity,
        priority: dto.priority as OrderPriority,
        presetCode: dto.presetCode,
        riskLevel: dto.riskLevel as PrintRiskLevel,
        needsSupport: dto.needsSupport,
        needsBrim: dto.needsBrim,
        dfmReport: dto.dfmReport ? (dto.dfmReport as Prisma.InputJsonValue) : Prisma.DbNull,
        estimatedGrams: quote.estimatedGrams,
        estimatedSec: quote.estimatedSec,
        unitPriceVnd: quote.unitPriceVnd,
        totalPriceVnd: quote.totalPriceVnd,
        notes: dto.notes ?? null,
      },
      include: {
        material: {
          select: { code: true, name: true, pricePerGramVnd: true },
        },
      },
    });

    return { order, breakdown: quote };
  }

  async listOrders() {
    // Single JOIN query — zero N+1.
    return this.prisma.printOrder.findMany({
      include: {
        material: {
          select: { code: true, name: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  /**
   * Atomically approves an On-Demand order and enqueues its PrintJobs into the Farm Pool.
   */
  async approveAndEnqueue(orderId: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.printOrder.findUnique({ where: { id: orderId } });
      if (!order) throw new NotFoundException(`Order ${orderId} not found`);
      if (order.status !== 'quoted' && order.status !== 'paid') {
        throw new ConflictException(`Order ${order.orderCode} cannot be approved from "${order.status}"`);
      }

      const updated = await tx.printOrder.update({
        where: { id: orderId },
        data: { status: 'queued' },
      });

      // Batch insert jobs for the requested quantity (single SQL INSERT, zero N+1)
      const jobCount = Math.min(order.quantity, 50);
      await tx.printJob.createMany({
        data: Array.from({ length: jobCount }, () => ({
          printerId: null,
          filename: order.filename,
          status: 'queued',
          priority: order.priority === 'express' ? 10 : 0,
          estimatedSec: order.estimatedSec,
          filamentGrams: order.estimatedGrams,
        })),
      });

      return { order: updated, jobsCreated: jobCount };
    });
  }

  async cancelOrder(orderId: string) {
    const existing = await this.prisma.printOrder.findUnique({
      where: { id: orderId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException(`Order ${orderId} not found`);

    return this.prisma.printOrder.update({
      where: { id: orderId },
      data: { status: 'cancelled' },
    });
  }

  /**
   * Computes an automatic 2D bin-packed batch plan across all `quoted` & `paid` orders
   * in 1 single JOIN query (zero N+1). Operators can review, exclude items manually, or approve.
   */
  async getBatchPlan(plateWidthMm = 256, plateDepthMm = 256) {
    const safeW = Math.max(120, Math.min(500, Number(plateWidthMm) || 256));
    const safeD = Math.max(120, Math.min(500, Number(plateDepthMm) || 256));

    const [eligible, reviewRequiredCount] = await Promise.all([
      this.prisma.printOrder.findMany({
        where: {
          status: { in: ['quoted', 'paid'] },
          // Risk Gate: orders flagged `needs_review` are held back for operator DFM approval
          riskLevel: { not: 'needs_review' },
        },
        include: {
          material: { select: { code: true, name: true } },
        },
        orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
        take: 100,
      }),
      this.prisma.printOrder.count({
        where: {
          status: { in: ['quoted', 'paid'] },
          riskLevel: 'needs_review',
        },
      }),
    ]);

    const plates = this.plateBatcher.planBatches(
      eligible.map((o) => ({
        orderId: o.id,
        orderCode: o.orderCode,
        filename: o.filename,
        materialCode: o.material.code,
        materialName: o.material.name,
        quantity: o.quantity,
        priority: o.priority,
        estimatedGrams: o.estimatedGrams,
        widthMm: o.bboxXMm ?? undefined,
        depthMm: o.bboxYMm ?? undefined,
      })),
      { plateWidthMm: safeW, plateDepthMm: safeD },
    );

    return {
      plateWidthMm: safeW,
      plateDepthMm: safeD,
      orderCount: eligible.length,
      reviewRequiredCount,
      plates,
    };
  }

  /**
   * Atomically approves a selected set of orders (supporting manual operator override)
   * and enqueues them into the Farm Queue in 1 transaction + 1 batch INSERT.
   */
  async approveBatch(raw: unknown) {
    const schema = z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(50),
      printerId: z.string().min(1).optional().nullable(),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const { orderIds, printerId } = parsed.data;
    const uniqueIds = [...new Set(orderIds)];

    return this.prisma.$transaction(async (tx) => {
      if (printerId) {
        const printer = await tx.printer.findUnique({
          where: { id: printerId },
          select: { id: true, mode: true },
        });
        if (!printer) {
          throw new NotFoundException(`Target printer ${printerId} not found`);
        }
        if (printer.mode === 'maintenance') {
          throw new ConflictException(`Target printer ${printerId} is currently in maintenance mode`);
        }
      }

      const found = await tx.printOrder.findMany({
        where: { id: { in: uniqueIds }, status: { in: ['quoted', 'paid'] } },
      });
      if (found.length === 0) {
        throw new ConflictException('No eligible quoted/paid orders found for batch approval');
      }

      await tx.printOrder.updateMany({
        where: { id: { in: found.map((o) => o.id) } },
        data: { status: 'queued' },
      });

      const jobsToCreate = found.flatMap((order) =>
        Array.from({ length: Math.min(order.quantity, 20) }, () => ({
          printerId: printerId ?? null,
          filename: order.filename,
          status: 'queued' as const,
          priority: order.priority === 'express' ? 10 : 0,
          estimatedSec: order.estimatedSec,
          filamentGrams: order.estimatedGrams,
        })),
      );

      await tx.printJob.createMany({ data: jobsToCreate });
      return { ordersApproved: found.length, jobsCreated: jobsToCreate.length };
    });
  }

  /**
   * Standardized Order Lifecycle State Machine:
   * quoted -> paid -> queued -> printing -> qc -> completed (plus qc -> queued reprint & cancelled).
   */
  async updateOrderStatus(id: string, raw: unknown) {
    const schema = z.object({
      status: z.enum(['quoted', 'paid', 'queued', 'printing', 'qc', 'completed', 'cancelled']),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const nextStatus = parsed.data.status;

    const order = await this.prisma.printOrder.findUnique({
      where: { id },
      include: { material: { select: { code: true, name: true } } },
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);

    if (order.status === nextStatus) return order;
    if (!isValidOrderTransition(order.status, nextStatus)) {
      throw new ConflictException(`Invalid order transition: "${order.status}" -> "${nextStatus}"`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.printOrder.update({
        where: { id },
        data: { status: nextStatus },
        include: { material: { select: { code: true, name: true } } },
      });

      // Automatically create PrintJob(s) when entering queued from quoted/paid/qc
      if (
        nextStatus === 'queued' &&
        (order.status === 'quoted' || order.status === 'paid' || order.status === 'qc')
      ) {
        const count = order.status === 'qc' ? 1 : Math.min(order.quantity, 20);
        const jobsToCreate = Array.from({ length: count }, () => ({
          printerId: null,
          filename: order.filename,
          status: 'queued' as const,
          priority: order.priority === 'express' ? 10 : 0,
          estimatedSec: order.estimatedSec,
          filamentGrams: order.estimatedGrams,
        }));
        await tx.printJob.createMany({ data: jobsToCreate });
      }

      return updated;
    });
  }

  /**
   * Farm Analytics KPIs: utilization, print success/fail rates, filament consumption,
   * estimated material cost, order revenue, and per-printer / per-material breakdown.
   */
  async getFarmAnalytics() {
    const [printers, jobs, orders, spools] = await Promise.all([
      this.prisma.printer.findMany({
        select: { id: true, name: true, brand: true, model: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.printJob.findMany({
        select: {
          printerId: true,
          status: true,
          estimatedSec: true,
          filamentGrams: true,
          startedAt: true,
          finishedAt: true,
        },
        take: 2000,
      }),
      this.prisma.printOrder.findMany({
        where: { status: { not: 'cancelled' } },
        select: {
          quantity: true,
          estimatedGrams: true,
          totalPriceVnd: true,
          material: { select: { code: true } },
        },
        take: 2000,
      }),
      this.prisma.filamentSpool.findMany({
        select: { remainingGrams: true, costVndPerKg: true },
      }),
    ]);

    return computeFarmAnalytics({ printers, jobs, orders, spools });
  }

  /**
   * Combines persisted `.stl` files from multiple On-Demand orders onto a single
   * Slicer plate and kicks off an OrcaSlicer multi-object batch slice job.
   */
  async sliceBatchOrders(raw: unknown, user?: AuthTokenPayload) {
    const schema = z.object({
      orderIds: z.array(z.string().min(1)).min(1).max(32),
      printerId: z.string().min(1),
    });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }

    const { orderIds, printerId } = parsed.data;
    const uniqueIds = [...new Set(orderIds)];
    const orders = await this.prisma.printOrder.findMany({
      where: { id: { in: uniqueIds } },
      include: { material: { select: { code: true } } },
    });
    if (orders.length === 0) {
      throw new NotFoundException('No matching orders found for batch slicing');
    }

    const files: Array<{ filename: string; stlBase64: string }> = [];
    const missingStlOrderCodes: string[] = [];

    for (const order of orders) {
      if (!order.stlStoragePath) {
        missingStlOrderCodes.push(order.orderCode);
        continue;
      }
      try {
        const buf = await fs.readFile(order.stlStoragePath);
        const b64 = buf.toString('base64');
        const copies = Math.max(1, Math.min(order.quantity, 32 - files.length));
        const baseName = /\.stl$/i.test(order.filename) ? order.filename : `${order.filename}.stl`;
        for (let idx = 0; idx < copies && files.length < 32; idx++) {
          const partName =
            copies > 1 ? `${order.orderCode}_${idx + 1}_${baseName}` : `${order.orderCode}_${baseName}`;
          files.push({ filename: partName, stlBase64: b64 });
        }
      } catch {
        missingStlOrderCodes.push(order.orderCode);
      }
    }

    if (files.length === 0) {
      throw new ConflictException(
        `Không tìm thấy file .stl gốc trên đĩa cho các đơn: ${missingStlOrderCodes.join(', ')}. Chỉ các đơn tạo kèm file STL mới hỗ trợ cắt lớp gộp tự động.`,
      );
    }

    const materialCode = orders[0].material.code || 'PLA';
    const anySupport = orders.some((o) => o.needsSupport);
    const anyBrim = orders.some((o) => o.needsBrim);

    const sliceJob = await this.slicer.createSliceJob(
      {
        printerId,
        files,
        settings: {
          materialCode,
          layerHeight: 0.2,
          infillPercent: 15,
          supports: anySupport,
          brim: anyBrim,
        },
      },
      user,
    );

    return { sliceJob, missingStlOrderCodes };
  }
}
