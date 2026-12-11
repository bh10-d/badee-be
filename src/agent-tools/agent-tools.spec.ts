import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PrinterRegistryService } from '../adapters/core/printer-registry.service';
import type { PrismaService } from '../database/prisma.service';
import type { CameraSnapshotService } from '../dataset/camera-snapshot.service';
import type { DatasetService } from '../dataset/dataset.service';
import type { DatasetStorageService } from '../dataset/dataset-storage.service';
import { PrintConfigService } from '../print-config/print-config.service';
import { AgentKeysService, type AuthenticatedAgentActor } from './agent-keys.service';
import { AgentToolsService } from './agent-tools.service';

function makeService() {
  const prismaMock = {
    agentToolAuditLog: { create: vi.fn().mockResolvedValue({}) },
    customPrintProfile: { findMany: vi.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  const registryMock = {
    getAllStates: vi.fn().mockReturnValue(new Map()),
    getState: vi.fn().mockReturnValue(undefined),
  } as unknown as PrinterRegistryService;
  const printConfig = new PrintConfigService(prismaMock);
  const datasetMock = {
    addAnnotation: vi.fn().mockResolvedValue({
      annotation: { id: 'ann1', authorType: 'ai_vision', humanVerification: 'unreviewed' },
      clampedWarnings: [],
    }),
    getKnowledgeSchema: vi.fn().mockReturnValue({
      specVersion: '1.0',
      templates: [{ id: 'filament_spec' }],
      brands: [{ slug: 'bambu', label: 'Bambu Lab' }],
      examples: { markdown: '---' },
    }),
    importKnowledge: vi.fn().mockResolvedValue({
      dryRun: false,
      detectedFormat: 'json',
      totalParsed: 1,
      createdCount: 1,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: [
        {
          index: 0,
          action: 'created',
          id: 'kb-ai-1',
          title: '[CAILAB PETG] Demo',
          trustLevel: 'unverified',
          warnings: [],
        },
      ],
    }),
  } as unknown as DatasetService;
  const storageMock = {} as unknown as DatasetStorageService;
  const cameraMock = {} as unknown as CameraSnapshotService;
  const agentKeys = new AgentKeysService(prismaMock);

  const service = new AgentToolsService(
    prismaMock,
    registryMock,
    printConfig,
    datasetMock,
    storageMock,
    cameraMock,
    agentKeys,
  );
  return { service, datasetMock };
}

describe('AgentToolsService (/api/agent/tools)', () => {
  it('exposes 16 Phase 1 tools and explicitly documents executeEnabled=false with deferred Phase 2 tools', () => {
    const { service } = makeService();
    const cat = service.getCatalog();
    expect(cat.totalTools).toBe(16);
    expect(cat.capabilities.executeEnabled).toBe(false);
    expect(cat.deferredExecuteTools.map((t) => t.name)).toContain('send_printer_command');
    expect(cat.deferredExecuteTools.map((t) => t.name)).toContain('start_slice_and_print');
  });

  it('rejects deferred Phase 2 execute tools with an explicit safety error', async () => {
    const { service } = makeService();
    const advisor: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k1',
      actorName: 'Advisor',
      scope: 'advisor',
    };
    await expect(service.invokeTool('send_printer_command', {}, advisor)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('enforces API key scope hierarchy (read_only < vision_annotator < advisor)', async () => {
    const { service } = makeService();
    const readOnly: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-ro',
      actorName: 'Reader',
      scope: 'read_only',
    };
    const visionActor: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-vis',
      actorName: 'Antigravity Vision',
      scope: 'vision_annotator',
    };
    const advisor: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-adv',
      actorName: 'Advisor',
      scope: 'advisor',
    };

    // read_only cannot record AI annotations
    await expect(
      service.invokeTool('record_ai_annotation', { sampleId: 's1', observations: 'clean' }, readOnly),
    ).rejects.toThrow(ForbiddenException);

    // vision_annotator CAN record AI annotations, CANNOT invoke advisor-only propose_safe_param_patch
    const annRes = await service.invokeTool(
      'record_ai_annotation',
      { sampleId: 's1', observations: 'Minor stringing near bridge', defectTags: ['stringing'] },
      visionActor,
    );
    expect(annRes.ok).toBe(true);

    await expect(
      service.invokeTool(
        'propose_safe_param_patch',
        { brand: 'bambu', model: 'a1', patches: [{ scope: 'filament', key: 'nozzle_temperature', to: 420 }] },
        visionActor,
      ),
    ).rejects.toThrow(ForbiddenException);

    // advisor CAN propose patches and receives Hardware Safety Gate clamping warnings
    const patchRes = await service.invokeTool(
      'propose_safe_param_patch',
      { brand: 'bambu', model: 'a1', patches: [{ scope: 'filament', key: 'nozzle_temperature', to: 420 }] },
      advisor,
    );
    expect(patchRes.ok).toBe(true);
    expect(patchRes.warnings.length).toBe(1);
  });

  it('executes parallel batch tool calls cleanly in 1 request', async () => {
    const { service } = makeService();
    const advisor: AuthenticatedAgentActor = {
      actorType: 'user',
      actorId: 'u1',
      actorName: 'Admin',
      scope: 'advisor',
    };
    const batch = await service.invokeBatch(
      {
        calls: [
          { id: 'c1', tool: 'get_slicer_capabilities_and_presets', args: { brand: 'bambu', model: 'a1' } },
          {
            id: 'c2',
            tool: 'propose_safe_param_patch',
            args: {
              brand: 'elegoo',
              model: 'cc1',
              patches: [{ scope: 'process', key: 'outer_wall_speed', to: 180 }],
            },
          },
        ],
      },
      advisor,
    );
    expect(batch.count).toBe(2);
    expect(batch.results[0].ok).toBe(true);
    expect(batch.results[1].ok).toBe(true);
  });

  it('exposes physics slopeOverlapAnalysis, exposedTopZones, and recommendedHeightRanges via analyze_gcode_quality', async () => {
    const { service } = makeService();
    const readOnly: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-ro',
      actorName: 'Reader',
      scope: 'read_only',
    };
    const gcodeLines = ['M83', 'M104 S205'];
    for (let layer = 1; layer <= 20; layer++) {
      const z = (layer * 0.2).toFixed(2);
      gcodeLines.push(
        ';TYPE:Outer wall',
        `G0 X100 Y100 Z${z} F9000`,
        'G1 X120 Y100 E1.0 F6000',
        'G1 X120 Y120 E1.0 F6000',
      );
      if (layer >= 8 && layer <= 12) {
        gcodeLines.push(';TYPE:Top surface');
        for (let s = 0; s < 8; s++) {
          gcodeLines.push(`G0 X${102 + s * 1.2} Y105 F9000`, `G1 X${103.0 + s * 1.2} Y106.0 E0.04 F3600`);
        }
      }
    }

    const res = await service.invokeTool(
      'analyze_gcode_quality',
      {
        gcodeText: gcodeLines.join('\n'),
        brand: 'anycubic',
        model: 'kobra-x',
        goal: 'all',
        process: {
          layer_height: 0.2,
          only_one_wall_top: true,
          top_surface_pattern: 'monotonicline',
          enable_support: true,
          support_type: 'tree(auto)',
        },
        sceneContext: {
          objectCount: 1,
          maxTiltDeg: 0,
          buildVolumeMm: { x: 260, y: 260, z: 260 },
        },
      },
      readOnly,
    );
    expect(res.ok).toBe(true);
    const payload = res.data as Record<string, unknown>;
    expect(payload.slopeOverlapAnalysis).toBeDefined();
    expect(Array.isArray(payload.recommendedHeightRanges)).toBe(true);
    expect(Array.isArray(payload.refinementStrategies)).toBe(true);
    expect(
      (payload.refinementStrategies as Array<{ id: string }>).some((s) => s.id === 'local_fine_z_bands'),
    ).toBe(true);
    expect(Array.isArray(payload.balancedPatches)).toBe(true);
    expect(Array.isArray(payload.ultraFinePatches)).toBe(true);
    expect(Array.isArray(payload.glossyPatches)).toBe(true);
  });

  it('exposes get_knowledge_spec for read_only and gates propose_knowledge_entry to vision_annotator with forced unverified drafts', async () => {
    const { service, datasetMock } = makeService();
    const readOnly: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-ro',
      actorName: 'Reader',
      scope: 'read_only',
    };
    const visionActor: AuthenticatedAgentActor = {
      actorType: 'api_key',
      actorId: 'k-vis',
      actorName: 'Antigravity Ingest',
      scope: 'vision_annotator',
    };

    const specRes = await service.invokeTool('get_knowledge_spec', { includeExamples: false }, readOnly);
    expect(specRes.ok).toBe(true);
    expect((specRes.data as { specVersion: string }).specVersion).toBe('1.0');

    await expect(
      service.invokeTool('propose_knowledge_entry', { entry: { title: 'Test', content: 'Body' } }, readOnly),
    ).rejects.toThrow(ForbiddenException);

    const proposeRes = await service.invokeTool(
      'propose_knowledge_entry',
      {
        entry: {
          template: 'filament_spec',
          kicker: 'CAILAB PETG',
          title: 'Demo',
          content: 'Nhiệt vòi 235°C',
        },
      },
      visionActor,
    );
    expect(proposeRes.ok).toBe(true);
    expect(datasetMock.importKnowledge).toHaveBeenCalledWith(
      expect.objectContaining({ defaultTrustLevel: 'unverified' }),
      expect.objectContaining({ forceUnverified: true, aiGenerated: true, maxItems: 25 }),
    );
  });
});
