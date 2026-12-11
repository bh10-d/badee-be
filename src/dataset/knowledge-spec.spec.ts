import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../database/prisma.service';
import { DatasetService } from './dataset.service';
import type { DatasetStorageService } from './dataset-storage.service';
import {
  buildKnowledgeSpecCatalog,
  normalizeKnowledgeDraft,
  parseKnowledgeImportPayload,
} from './knowledge-spec';

function makeDatasetService(existingRows: Array<{ id: string; title: string; trustLevel: string }> = []) {
  const createdRows: Array<Record<string, unknown>> = [];
  const updatedRows: Array<{ id: string; data: Record<string, unknown> }> = [];
  let seq = 0;

  const prismaMock = {
    printKnowledgeEntry: {
      findMany: vi.fn().mockResolvedValue(existingRows),
      create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `kb-new-${++seq}`,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        createdRows.push(row);
        return row;
      }),
      update: vi
        .fn()
        .mockImplementation(
          async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            updatedRows.push({ id: where.id, data });
            return {
              id: where.id,
              title: existingRows.find((r) => r.id === where.id)?.title ?? 'Updated',
              ...data,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
          },
        ),
    },
  } as unknown as PrismaService;

  const storageMock = {} as unknown as DatasetStorageService;
  const service = new DatasetService(prismaMock, storageMock);
  return { service, createdRows, updatedRows };
}

describe('Knowledge Standard v1 (knowledge-spec.ts)', () => {
  it('normalizes brand/model/material/param aliases, infers brands from models, and flags open-frame ABS conflict', () => {
    const draft = normalizeKnowledgeDraft({
      template: 'filament_spec',
      kicker: 'CAILAB ABS',
      title: 'Thông số ABS công nghiệp',
      summary: '',
      authorCredit: 'CAILAB Datasheet',
      content: 'Nhiệt vòi 240°C, bàn 100°C. Chỉ in trên máy buồng kín.',
      appliesToBrands: ['Bambu Lab'],
      appliesToModels: ['Kobra X', 'Centauri Carbon 1', 'A1 mini'],
      appliesToMaterials: ['abs'],
      defectTags: ['Warping', 'bed detachment'],
      parameterPatchJson: {
        nozzle_temp: 240,
        bed_temp: '100',
        unknown_custom_param: 42,
      },
      hardwareFlags: {
        requiresEnclosure: true,
        warning: 'Không in ABS trên máy khung hở',
      },
    });

    expect(draft.title).toBe('[CAILAB ABS] Thông số ABS công nghiệp');
    expect(draft.entryType).toBe('community_preset');
    expect(draft.appliesToBrands).toEqual(['bambu', 'anycubic', 'elegoo']);
    expect(draft.appliesToModels).toEqual(['kobra-x', 'cc1', 'a1-mini']);
    expect(draft.appliesToMaterials).toEqual(['ABS']);
    expect(draft.defectTags).toEqual(['warping', 'bed_detachment']);
    expect(draft.parameterPatchJson?.nozzle_temperature).toBe(240);
    expect(draft.parameterPatchJson?.hot_plate_temp).toBe(100);
    expect(draft.parameterPatchJson?._requiresEnclosure).toBe(true);
    expect(draft.parameterPatchJson?._specVersion).toBe('1.0');
    expect(draft.warnings.some((w) => w.code === 'unknown_param_key')).toBe(true);
    expect(draft.warnings.some((w) => w.code === 'open_frame_high_temp_conflict')).toBe(true);
  });

  it('parses multi-document Markdown + YAML Frontmatter bundles cleanly', () => {
    const md = `---
template: filament_spec
kicker: RMERME PLA
title: Thông số PLA Matte 0.4mm
brands: [bambu, anycubic]
models: [a1, kobra-x]
materials: [PLA Matte]
tags: [clean_surface]
params:
  nozzle_temperature: 205
  hot_plate_temp: 55
---
## Bảng thông số
- Đầu phun 205°C, bàn 55°C.
===
---
template: quick_note
title: Mẹo sấy PETG nhanh bằng bàn nhiệt
url: https://youtube.com/watch?v=demo123
materials: [PETG]
---
Đặt cuộn nhựa lên bàn 65°C phủ hộp giấy trong 6 tiếng.`;

    const parsed = parseKnowledgeImportPayload({ format: 'auto', rawText: md });
    expect(parsed.detectedFormat).toBe('markdown');
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0].kicker).toBe('RMERME PLA');
    expect((parsed.items[0].parameterPatchJson as Record<string, unknown>).nozzle_temperature).toBe(205);
    expect(parsed.items[1].sourceUrl).toBe('https://youtube.com/watch?v=demo123');
  });

  it('builds complete schema catalog with templates, controlled vocabulary, and examples', () => {
    const spec = buildKnowledgeSpecCatalog(['stringing', 'warping']);
    expect(spec.specVersion).toBe('1.0');
    expect(spec.templates).toHaveLength(4);
    expect(spec.brands.map((b) => b.slug)).toEqual(['bambu', 'elegoo', 'anycubic']);
    expect(spec.parameters.some((p) => p.key === 'filament_max_volumetric_speed' && p.engineActive)).toBe(
      true,
    );
    expect(spec.parameters.some((p) => p.key === 'wall_generator' && p.engineActive)).toBe(true);
    expect(spec.parameters.some((p) => p.key === 'xy_contour_compensation' && p.engineActive)).toBe(true);
    expect(spec.examples.markdown).toContain('template: filament_spec');
  });

  it('normalizes Vietnamese defect tags and expanded Bambu/Orca slicer params with zero warnings', () => {
    const draft = normalizeKnowledgeDraft({
      template: 'troubleshooting',
      title: 'Test expanded slicer params',
      summary: '',
      authorCredit: '',
      content: 'Expanded slicer params verification.',
      appliesToBrands: ['bambu'],
      appliesToModels: ['a1'],
      appliesToMaterials: ['PLA', 'PETG'],
      defectTags: ['keo_to', 'seo_support', 'print_in_place'],
      parameterPatchJson: {
        wall_generator: 'arachne',
        xy_contour_compensation: -0.1,
        xy_hole_compensation: 0.1,
        support_top_z_distance: 0,
        support_style: 'tree_slim',
        support_threshold_angle: 20,
        scarf_seam_type: 'contour',
        ironing_speed: 20,
        ironing_flow: 15,
        print_sequence: 'by object',
      },
    });
    expect(draft.defectTags).toEqual(['stringing', 'support_scarring', 'joint_fit_issue']);
    expect(draft.warnings).toHaveLength(0);
  });

  it('supports dryRun preview and locks AI-proposed entries to unverified while protecting factory_verified records', async () => {
    const { service, createdRows, updatedRows } = makeDatasetService([
      { id: 'kb-verified', title: '[CAILAB PLA] Chuẩn xưởng', trustLevel: 'factory_verified' },
      { id: 'kb-draft', title: '[AI Nháp] Khử kéo tơ PETG', trustLevel: 'unverified' },
    ]);

    const payload = {
      entries: [
        {
          template: 'filament_spec',
          kicker: 'CAILAB PLA',
          title: 'Chuẩn xưởng',
          content: 'Cố ghi đè bài đã xác thực',
          trustLevel: 'factory_verified',
        },
        {
          template: 'troubleshooting',
          kicker: 'AI Nháp',
          title: 'Khử kéo tơ PETG',
          content: 'Cập nhật lại bản nháp AI',
          trustLevel: 'factory_verified',
          parameterPatchJson: { retraction_length: 0.8 },
        },
        {
          template: 'quick_note',
          title: 'Video cân bàn A1',
          content: 'Xem phút 2:10',
          sourceUrl: 'https://youtu.be/abc123',
          trustLevel: 'factory_verified',
        },
      ],
      dryRun: false,
      onDuplicate: 'update_draft',
    };

    const res = await service.importKnowledge(payload, {
      forceUnverified: true,
      aiGenerated: true,
      maxItems: 25,
    });

    expect(res.dryRun).toBe(false);
    if (!res.dryRun) {
      // Verified entry MUST be skipped (protected)
      expect(res.skippedCount).toBe(1);
      // Unverified draft updated cleanly
      expect(res.updatedCount).toBe(1);
      expect(updatedRows[0].id).toBe('kb-draft');
      expect(updatedRows[0].data.trustLevel).toBe('unverified');
      // New entry created and forced to unverified + video_guide detected from YouTube link
      expect(res.createdCount).toBe(1);
      expect(createdRows[0].trustLevel).toBe('unverified');
      expect(createdRows[0].entryType).toBe('video_guide');
      expect((createdRows[0].parameterPatchJson as Record<string, unknown>)._aiGenerated).toBe(true);
    }
  });
});
