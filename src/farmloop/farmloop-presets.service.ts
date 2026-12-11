import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { createEjectionProfileSchema, updateEjectionProfileSchema } from './farmloop.schemas';
import type { SweepConfig } from './farmloop.types';

interface DefaultPresetSeed {
  name: string;
  brand: 'elegoo' | 'anycubic' | 'bambu' | 'flashforge';
  model: string;
  materialCode: string;
  stage: 'push_only' | 'stage_1' | 'stage_2';
  detachmentMode: 'push' | 'lift';
  cooldownType: 'temperature' | 'time';
  cooldownTargetTempC: number;
  cooldownDurationSec: number;
  naturalCooldownMin: number;
  cooldownFansOff: boolean;
  cooldownPlateLift: boolean;
  pushHeightMm: number;
  sweepConfig: SweepConfig;
  bedTempOverrideC: number | null;
  zOffsetMm: number;
  bottomSurfaceFlow: number;
  triggerCalibrationMm: number;
  notes: string;
}

const BUILTIN_PRESETS: readonly DefaultPresetSeed[] = [
  {
    name: 'Elegoo CC1/CC2 · PLA Push-Only (Safe Cool 30°C)',
    brand: 'elegoo',
    model: 'cc1',
    materialCode: 'PLA',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 30,
    cooldownDurationSec: 300,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 4.0,
    sweepConfig: {
      pushes: [{ xPositions: [128], heightMm: 4.0, speed: 'medium', startY: 235, endY: 10 }],
      clearings: 1,
      pushAccelMmS2: 800,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 60,
    zOffsetMm: 0.02,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    notes: 'An toàn cho Textured PEI: chờ bàn <=30°C rồi đẩy nhẹ từ sau ra cửa trước.',
  },
  {
    name: 'Elegoo CC1/CC2 · PETG Push-Only (Cool 36°C)',
    brand: 'elegoo',
    model: 'cc2',
    materialCode: 'PETG',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 36,
    cooldownDurationSec: 360,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 4.5,
    sweepConfig: {
      pushes: [{ xPositions: [108, 148], heightMm: 4.5, speed: 'slow', startY: 235, endY: 10 }],
      clearings: 1,
      pushAccelMmS2: 700,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 70,
    zOffsetMm: 0.04,
    bottomSurfaceFlow: 0.95,
    triggerCalibrationMm: 0,
    notes: 'PETG bám PEI rất chặt: nâng nhẹ Z-offset +0.04mm và giảm bottom flow xuống 0.95.',
  },
  {
    name: 'Bambu A1 · PLA Push-Only (M190 S30 + Dwell)',
    brand: 'bambu',
    model: 'a1',
    materialCode: 'PLA',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 30,
    cooldownDurationSec: 240,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 4.0,
    sweepConfig: {
      pushes: [{ xPositions: [128], heightMm: 4.0, speed: 'medium', startY: 240, endY: 8 }],
      clearings: 1,
      pushAccelMmS2: 800,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 60,
    zOffsetMm: 0.02,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    notes: 'Dùng M190 S30 + M400 S240 bù firmware Bambu thoát chờ nguội sớm.',
  },
  {
    name: 'Bambu A1 mini · PLA Push-Only (180x180)',
    brand: 'bambu',
    model: 'a1-mini',
    materialCode: 'PLA',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 30,
    cooldownDurationSec: 210,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 3.5,
    sweepConfig: {
      pushes: [{ xPositions: [90], heightMm: 3.5, speed: 'medium', startY: 168, endY: 8 }],
      clearings: 1,
      pushAccelMmS2: 800,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 60,
    zOffsetMm: 0.02,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    notes: 'Tối ưu bàn 180×180mm cho A1 mini.',
  },
  {
    name: 'Bambu P1S/X1C · PLA Push-Only (Keep-Out Cutter Safe)',
    brand: 'bambu',
    model: 'p1s',
    materialCode: 'PLA',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 30,
    cooldownDurationSec: 240,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 4.0,
    sweepConfig: {
      pushes: [{ xPositions: [128], heightMm: 4.0, speed: 'medium', startY: 238, endY: 12 }],
      clearings: 1,
      pushAccelMmS2: 800,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 55,
    zOffsetMm: 0.02,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    notes: 'Tự tránh vùng cần gạt cắt nhựa góc trước trái (X<28, Y<28). Mở cửa khi chạy Stage 1/Push-Only.',
  },
  {
    name: 'Anycubic Kobra X · PLA Push-Only (Cool 30°C)',
    brand: 'anycubic',
    model: 'kobra-x',
    materialCode: 'PLA',
    stage: 'push_only',
    detachmentMode: 'push',
    cooldownType: 'temperature',
    cooldownTargetTempC: 30,
    cooldownDurationSec: 240,
    naturalCooldownMin: 0,
    cooldownFansOff: false,
    cooldownPlateLift: false,
    pushHeightMm: 4.0,
    sweepConfig: {
      pushes: [{ xPositions: [130], heightMm: 4.0, speed: 'medium', startY: 242, endY: 8 }],
      clearings: 1,
      pushAccelMmS2: 750,
      approachClearanceZMm: 25,
    },
    bedTempOverrideC: 60,
    zOffsetMm: 0.02,
    bottomSurfaceFlow: 0.97,
    triggerCalibrationMm: 0,
    notes: 'Khung hở i3: nguội nhanh, dùng M106 S255 (không dùng P2/P3) và tránh máng trái X<18.',
  },
];

@Injectable()
export class FarmLoopPresetsService implements OnModuleInit {
  private readonly logger = new Logger(FarmLoopPresetsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.seedDefaultsIfNeeded();
    } catch (err) {
      // Do not crash startup if DB hasn't been pushed yet
      this.logger.warn(`FarmLoop default presets seed skipped: ${(err as Error).message}`);
    }
  }

  async seedDefaultsIfNeeded(): Promise<void> {
    for (const p of BUILTIN_PRESETS) {
      await this.prisma.ejectionProfile.upsert({
        where: {
          brand_model_name: {
            brand: p.brand,
            model: p.model,
            name: p.name,
          },
        },
        update: {},
        create: {
          name: p.name,
          brand: p.brand,
          model: p.model,
          materialCode: p.materialCode,
          stage: p.stage,
          detachmentMode: p.detachmentMode,
          isSystemDefault: true,
          cooldownType: p.cooldownType,
          cooldownTargetTempC: p.cooldownTargetTempC,
          cooldownDurationSec: p.cooldownDurationSec,
          naturalCooldownMin: p.naturalCooldownMin,
          cooldownFansOff: p.cooldownFansOff,
          cooldownPlateLift: p.cooldownPlateLift,
          pushHeightMm: p.pushHeightMm,
          sweepConfigJson: p.sweepConfig as unknown as Prisma.InputJsonValue,
          bedTempOverrideC: p.bedTempOverrideC,
          zOffsetMm: p.zOffsetMm,
          bottomSurfaceFlow: p.bottomSurfaceFlow,
          triggerCalibrationMm: p.triggerCalibrationMm,
          notes: p.notes,
        },
      });
    }
  }

  async list(filter?: { brand?: string; model?: string }) {
    return this.prisma.ejectionProfile.findMany({
      where: {
        ...(filter?.brand ? { brand: filter.brand.toLowerCase() } : {}),
        ...(filter?.model ? { model: filter.model.toLowerCase() } : {}),
      },
      orderBy: [{ isSystemDefault: 'desc' }, { brand: 'asc' }, { model: 'asc' }, { name: 'asc' }],
    });
  }

  async findOne(id: string) {
    const profile = await this.prisma.ejectionProfile.findUnique({ where: { id } });
    if (!profile) throw new NotFoundException(`Ejection profile ${id} not found`);
    return profile;
  }

  async create(raw: unknown) {
    const parsed = createEjectionProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const dto = parsed.data;
    const brand = dto.brand.toLowerCase();
    const model = dto.model.toLowerCase();

    const dup = await this.prisma.ejectionProfile.findUnique({
      where: { brand_model_name: { brand, model, name: dto.name } },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException(`Preset "${dto.name}" already exists for ${brand}/${model}`);
    }

    return this.prisma.ejectionProfile.create({
      data: {
        name: dto.name,
        brand,
        model,
        materialCode: dto.materialCode.toUpperCase(),
        stage: dto.stage,
        detachmentMode: dto.detachmentMode,
        isSystemDefault: false,
        cooldownType: dto.cooldownType,
        cooldownTargetTempC: dto.cooldownTargetTempC,
        cooldownDurationSec: dto.cooldownDurationSec,
        naturalCooldownMin: dto.naturalCooldownMin,
        cooldownFansOff: dto.cooldownFansOff,
        cooldownPlateLift: dto.cooldownPlateLift,
        pushHeightMm: dto.pushHeightMm,
        sweepConfigJson: dto.sweepConfig as unknown as Prisma.InputJsonValue,
        bedTempOverrideC: dto.bedTempOverrideC ?? null,
        zOffsetMm: dto.zOffsetMm,
        bottomSurfaceFlow: dto.bottomSurfaceFlow,
        triggerCalibrationMm: dto.triggerCalibrationMm,
        notes: dto.notes ?? null,
      },
    });
  }

  async update(id: string, raw: unknown) {
    const parsed = updateEjectionProfileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten().fieldErrors);
    }
    const existing = await this.findOne(id);
    if (existing.isSystemDefault) {
      throw new ConflictException(
        'System default presets cannot be modified; clone into a new preset instead.',
      );
    }
    const dto = parsed.data;
    return this.prisma.ejectionProfile.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.brand !== undefined ? { brand: dto.brand.toLowerCase() } : {}),
        ...(dto.model !== undefined ? { model: dto.model.toLowerCase() } : {}),
        ...(dto.materialCode !== undefined ? { materialCode: dto.materialCode.toUpperCase() } : {}),
        ...(dto.stage !== undefined ? { stage: dto.stage } : {}),
        ...(dto.detachmentMode !== undefined ? { detachmentMode: dto.detachmentMode } : {}),
        ...(dto.cooldownType !== undefined ? { cooldownType: dto.cooldownType } : {}),
        ...(dto.cooldownTargetTempC !== undefined ? { cooldownTargetTempC: dto.cooldownTargetTempC } : {}),
        ...(dto.cooldownDurationSec !== undefined ? { cooldownDurationSec: dto.cooldownDurationSec } : {}),
        ...(dto.naturalCooldownMin !== undefined ? { naturalCooldownMin: dto.naturalCooldownMin } : {}),
        ...(dto.cooldownFansOff !== undefined ? { cooldownFansOff: dto.cooldownFansOff } : {}),
        ...(dto.cooldownPlateLift !== undefined ? { cooldownPlateLift: dto.cooldownPlateLift } : {}),
        ...(dto.pushHeightMm !== undefined ? { pushHeightMm: dto.pushHeightMm } : {}),
        ...(dto.sweepConfig !== undefined
          ? { sweepConfigJson: dto.sweepConfig as unknown as Prisma.InputJsonValue }
          : {}),
        ...(dto.bedTempOverrideC !== undefined ? { bedTempOverrideC: dto.bedTempOverrideC } : {}),
        ...(dto.zOffsetMm !== undefined ? { zOffsetMm: dto.zOffsetMm } : {}),
        ...(dto.bottomSurfaceFlow !== undefined ? { bottomSurfaceFlow: dto.bottomSurfaceFlow } : {}),
        ...(dto.triggerCalibrationMm !== undefined ? { triggerCalibrationMm: dto.triggerCalibrationMm } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
    });
  }

  async remove(id: string) {
    const existing = await this.findOne(id);
    if (existing.isSystemDefault) {
      throw new ConflictException('System default presets cannot be deleted.');
    }
    await this.prisma.ejectionProfile.delete({ where: { id } });
    return { deleted: true };
  }
}
