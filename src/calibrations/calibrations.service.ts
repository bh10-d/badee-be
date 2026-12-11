import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

export interface CalibrationPhotoMeta {
  filename: string;
  url: string;
  originalName: string;
  uploadedAt: string;
}

export interface TunedProfileValues {
  optimalNozzleTemp?: number | null;
  optimalBedTemp?: number | null;
  optimalFlowRatio?: number | null;
  optimalTopFlowRatio?: number | null;
  optimalPaK?: number | null;
  optimalRetractLen?: number | null;
  optimalRetractSpeed?: number | null;
  optimalOuterSpeed?: number | null;
  optimalOuterAccel?: number | null;
  optimalJerk?: number | null;
  notes?: string | null;
}

const CALIBRATION_UPLOADS_DIR = path.resolve(process.cwd(), 'uploads', 'calibrations');

/**
 * Pure helper to merge validated calibration winning values into a PrinterTunedProfile update payload.
 * Only non-null finite numeric fields present in `winning` overwrite existing tuned values.
 */
export function mergeTunedProfilePatch(
  winning: TunedProfileValues,
  notes?: string | null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const setInt = (k: keyof TunedProfileValues, min: number, max: number) => {
    const v = winning[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      patch[k] = Math.round(Math.min(max, Math.max(min, v)));
    }
  };
  const setFloat = (k: keyof TunedProfileValues, min: number, max: number, digits = 3) => {
    const v = winning[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      const clamped = Math.min(max, Math.max(min, v));
      patch[k] = Number(clamped.toFixed(digits));
    }
  };

  setInt('optimalNozzleTemp', 160, 320);
  setInt('optimalBedTemp', 0, 120);
  setFloat('optimalFlowRatio', 0.7, 1.3, 3);
  setFloat('optimalTopFlowRatio', 0.7, 1.3, 3);
  setFloat('optimalPaK', 0, 0.2, 4);
  setFloat('optimalRetractLen', 0, 6.0, 2);
  setInt('optimalRetractSpeed', 10, 120);
  setInt('optimalOuterSpeed', 20, 400);
  setInt('optimalOuterAccel', 500, 20000);
  setInt('optimalJerk', 2, 25);

  if (typeof notes === 'string' && notes.trim().length > 0) {
    patch.notes = notes.trim().slice(0, 2000);
  }
  return patch;
}

@Injectable()
export class CalibrationsService {
  constructor(private readonly prisma: PrismaService) {}

  getUploadsDir(): string {
    return CALIBRATION_UPLOADS_DIR;
  }

  async listRuns(printerId?: string, materialCode?: string) {
    const where: Prisma.CalibrationRunWhereInput = {};
    if (printerId) where.printerId = printerId;
    if (materialCode) where.materialCode = materialCode.toUpperCase();

    const [runs, profiles] = await Promise.all([
      this.prisma.calibrationRun.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 60,
        include: {
          printer: { select: { id: true, name: true, brand: true, model: true } },
        },
      }),
      this.prisma.printerTunedProfile.findMany({
        where: printerId ? { printerId } : undefined,
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    return { runs, profiles };
  }

  async getProfile(printerId: string, materialCode = 'PLA') {
    return this.prisma.printerTunedProfile.findUnique({
      where: {
        printerId_materialCode: {
          printerId,
          materialCode: materialCode.toUpperCase(),
        },
      },
    });
  }

  async createRun(input: {
    printerId: string;
    materialCode?: string;
    testType: string;
    filename?: string;
    status?: string;
    testParamsJson?: Record<string, unknown>;
  }) {
    const printer = await this.prisma.printer.findUnique({ where: { id: input.printerId } });
    if (!printer) throw new NotFoundException(`Printer ${input.printerId} not found`);

    return this.prisma.calibrationRun.create({
      data: {
        printerId: input.printerId,
        materialCode: (input.materialCode || 'PLA').toUpperCase(),
        testType: input.testType,
        status: input.status || 'printing',
        filename: input.filename ?? null,
        testParamsJson: (input.testParamsJson ?? {}) as Prisma.InputJsonValue,
        evaluationPhotos: [] as Prisma.InputJsonValue,
      },
      include: {
        printer: { select: { id: true, name: true, brand: true, model: true } },
      },
    });
  }

  async addPhotos(runId: string, newPhotos: CalibrationPhotoMeta[]) {
    const run = await this.prisma.calibrationRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException(`Calibration run ${runId} not found`);

    const existing = Array.isArray(run.evaluationPhotos)
      ? (run.evaluationPhotos as unknown as CalibrationPhotoMeta[])
      : [];
    const merged = [...existing, ...newPhotos].slice(0, 16);

    return this.prisma.calibrationRun.update({
      where: { id: runId },
      data: {
        evaluationPhotos: merged as unknown as Prisma.InputJsonValue,
      },
      include: {
        printer: { select: { id: true, name: true, brand: true, model: true } },
      },
    });
  }

  async evaluateRun(
    runId: string,
    input: {
      winningValues?: TunedProfileValues;
      evaluatorNotes?: string;
      applyToProfile?: boolean;
    },
  ) {
    const run = await this.prisma.calibrationRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException(`Calibration run ${runId} not found`);

    const applyToProfile = input.applyToProfile !== false;
    const winning = input.winningValues ?? {};
    const profilePatch = mergeTunedProfilePatch(winning, input.evaluatorNotes);

    let profile = null;
    if (applyToProfile && Object.keys(profilePatch).length > 0) {
      profile = await this.prisma.printerTunedProfile.upsert({
        where: {
          printerId_materialCode: {
            printerId: run.printerId,
            materialCode: run.materialCode,
          },
        },
        create: {
          printerId: run.printerId,
          materialCode: run.materialCode,
          ...profilePatch,
          verifiedAt: new Date(),
        },
        update: {
          ...profilePatch,
          verifiedAt: new Date(),
        },
      });
    }

    const updatedRun = await this.prisma.calibrationRun.update({
      where: { id: runId },
      data: {
        status: 'evaluated',
        winningValuesJson: winning as unknown as Prisma.InputJsonValue,
        evaluatorNotes: input.evaluatorNotes?.trim() || run.evaluatorNotes,
        appliedToProfile: applyToProfile && profile !== null,
      },
      include: {
        printer: { select: { id: true, name: true, brand: true, model: true } },
      },
    });

    return { run: updatedRun, profile };
  }

  async deleteRun(runId: string) {
    const run = await this.prisma.calibrationRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException(`Calibration run ${runId} not found`);

    const photos = Array.isArray(run.evaluationPhotos)
      ? (run.evaluationPhotos as unknown as CalibrationPhotoMeta[])
      : [];
    for (const p of photos) {
      if (p?.filename && /^[a-zA-Z0-9._-]+$/.test(p.filename)) {
        await fs.unlink(path.join(CALIBRATION_UPLOADS_DIR, p.filename)).catch(() => {});
      }
    }

    await this.prisma.calibrationRun.delete({ where: { id: runId } });
    return { deleted: true };
  }
}
