import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../database/prisma.service';

export const createSpoolSchema = z.object({
  name: z.string().trim().min(1).max(120),
  brand: z.string().trim().max(80).optional().default(''),
  materialCode: z.string().trim().min(1).max(32).default('PLA'),
  colorHex: z
    .string()
    .trim()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'colorHex must be a #RRGGBB color')
    .default('#1677ff'),
  initialGrams: z.number().min(50).max(25000).optional().default(1000),
  remainingGrams: z.number().min(0).max(25000).optional(),
  costVndPerKg: z.number().int().min(0).max(50_000_000).optional().default(350000),
  assignedPrinterId: z.string().min(1).nullable().optional(),
  assignedSlot: z.number().int().min(0).max(15).nullable().optional(),
  notes: z.string().trim().max(400).nullable().optional(),
});

export const updateSpoolSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  brand: z.string().trim().max(80).optional(),
  materialCode: z.string().trim().min(1).max(32).optional(),
  colorHex: z
    .string()
    .trim()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'colorHex must be a #RRGGBB color')
    .optional(),
  initialGrams: z.number().min(50).max(25000).optional(),
  remainingGrams: z.number().min(0).max(25000).optional(),
  costVndPerKg: z.number().int().min(0).max(50_000_000).optional(),
  assignedPrinterId: z.string().min(1).nullable().optional(),
  assignedSlot: z.number().int().min(0).max(15).nullable().optional(),
  notes: z.string().trim().max(400).nullable().optional(),
});

/**
 * Pure helper (unit-tested): computes clamped remaining grams after a print finishes.
 */
export function computeRemainingSpoolGrams(currentGrams: number, usedGrams: number): number {
  if (!Number.isFinite(usedGrams) || usedGrams <= 0) return Math.max(0, currentGrams);
  return Math.max(0, Math.round((currentGrams - usedGrams) * 10) / 10);
}

@Injectable()
export class SpoolsService {
  private readonly logger = new Logger(SpoolsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list() {
    return this.prisma.filamentSpool.findMany({
      orderBy: [{ assignedPrinterId: 'asc' }, { assignedSlot: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async create(raw: unknown) {
    const parsed = createSpoolSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    if (dto.assignedPrinterId) {
      const printer = await this.prisma.printer.findUnique({
        where: { id: dto.assignedPrinterId },
        select: { id: true },
      });
      if (!printer) {
        throw new NotFoundException(`Printer ${dto.assignedPrinterId} not found`);
      }
    }

    const remaining = dto.remainingGrams ?? dto.initialGrams;
    return this.prisma.filamentSpool.create({
      data: {
        name: dto.name,
        brand: dto.brand,
        materialCode: dto.materialCode.toUpperCase(),
        colorHex: dto.colorHex.toUpperCase(),
        initialGrams: dto.initialGrams,
        remainingGrams: Math.min(remaining, Math.max(dto.initialGrams, remaining)),
        costVndPerKg: dto.costVndPerKg,
        assignedPrinterId: dto.assignedPrinterId ?? null,
        assignedSlot: dto.assignedPrinterId ? (dto.assignedSlot ?? 0) : null,
        notes: dto.notes ?? null,
      },
    });
  }

  async update(id: string, raw: unknown) {
    const parsed = updateSpoolSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const existing = await this.prisma.filamentSpool.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Filament spool ${id} not found`);

    const dto = parsed.data;
    if (dto.assignedPrinterId) {
      const printer = await this.prisma.printer.findUnique({
        where: { id: dto.assignedPrinterId },
        select: { id: true },
      });
      if (!printer) {
        throw new NotFoundException(`Printer ${dto.assignedPrinterId} not found`);
      }
    }

    return this.prisma.filamentSpool.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.brand !== undefined ? { brand: dto.brand } : {}),
        ...(dto.materialCode !== undefined ? { materialCode: dto.materialCode.toUpperCase() } : {}),
        ...(dto.colorHex !== undefined ? { colorHex: dto.colorHex.toUpperCase() } : {}),
        ...(dto.initialGrams !== undefined ? { initialGrams: dto.initialGrams } : {}),
        ...(dto.remainingGrams !== undefined ? { remainingGrams: dto.remainingGrams } : {}),
        ...(dto.costVndPerKg !== undefined ? { costVndPerKg: dto.costVndPerKg } : {}),
        ...(dto.assignedPrinterId !== undefined
          ? {
              assignedPrinterId: dto.assignedPrinterId,
              assignedSlot:
                dto.assignedPrinterId === null ? null : (dto.assignedSlot ?? existing.assignedSlot ?? 0),
            }
          : dto.assignedSlot !== undefined
            ? { assignedSlot: dto.assignedSlot }
            : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
    });
  }

  async remove(id: string) {
    const existing = await this.prisma.filamentSpool.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException(`Filament spool ${id} not found`);
    await this.prisma.filamentSpool.delete({ where: { id } });
    return { deleted: true };
  }

  /**
   * Automatically deducts consumed filament grams from the spool loaded on the given
   * printer (matching slotIndex if provided, otherwise lowest assigned slot).
   */
  async deductFilamentGrams(
    printerId: string,
    grams: number | null | undefined,
    slotIndex?: number,
  ): Promise<{ deducted: boolean; spoolId?: string; remainingGrams?: number }> {
    if (!grams || !Number.isFinite(grams) || grams <= 0) {
      return { deducted: false };
    }

    const candidates = await this.prisma.filamentSpool.findMany({
      where: { assignedPrinterId: printerId },
      orderBy: [{ assignedSlot: 'asc' }, { updatedAt: 'desc' }],
    });
    if (candidates.length === 0) return { deducted: false };

    const target =
      slotIndex !== undefined
        ? (candidates.find((s) => s.assignedSlot === slotIndex) ?? candidates[0])
        : candidates[0];

    const nextGrams = computeRemainingSpoolGrams(target.remainingGrams, grams);
    const updated = await this.prisma.filamentSpool.update({
      where: { id: target.id },
      data: { remainingGrams: nextGrams },
    });

    this.logger.log(
      `Auto-deducted ${grams.toFixed(1)}g from spool "${updated.name}" (${updated.materialCode}) -> ${updated.remainingGrams}g left`,
    );
    return { deducted: true, spoolId: updated.id, remainingGrams: updated.remainingGrams };
  }
}
