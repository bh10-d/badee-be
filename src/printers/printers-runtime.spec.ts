import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { AuthTokenPayload } from '../auth/token.util';
import { computeRuntimeFromJobs, PrintersService } from './printers.service';

vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
}));

describe('computeRuntimeFromJobs', () => {
  it('computes totalPrintSeconds, totalPrintsCount, and completedPrintsCount accurately', () => {
    const tenMinAgo = new Date(Date.now() - 600_000);
    const summary = computeRuntimeFromJobs([
      // Completed job with startedAt + finishedAt (30 min = 1800s)
      {
        status: 'completed',
        startedAt: new Date('2026-12-04T08:00:00Z'),
        finishedAt: new Date('2026-12-04T08:30:00Z'),
        estimatedSec: 1500,
      },
      // Completed job without timestamps -> falls back to estimatedSec (1200s)
      {
        status: 'completed',
        startedAt: null,
        finishedAt: null,
        estimatedSec: 1200,
      },
      // Currently printing job started 10 min ago (~600s)
      {
        status: 'printing',
        startedAt: tenMinAgo,
        finishedAt: null,
        estimatedSec: 3600,
      },
      // Queued job (should not count toward prints or runtime)
      {
        status: 'queued',
        startedAt: null,
        finishedAt: null,
        estimatedSec: 900,
      },
    ]);

    expect(summary.totalPrintSeconds).toBeGreaterThanOrEqual(1800 + 1200 + 595);
    expect(summary.totalPrintSeconds).toBeLessThanOrEqual(1800 + 1200 + 605);
    expect(summary.totalPrintsCount).toBe(3);
    expect(summary.completedPrintsCount).toBe(2);
  });

  it('ignores corrupt >7d durations and falls back to estimatedSec when completed', () => {
    const summary = computeRuntimeFromJobs([
      {
        status: 'completed',
        startedAt: new Date('2025-01-01T00:00:00Z'),
        finishedAt: new Date('2026-01-01T00:00:00Z'),
        estimatedSec: 2000,
      },
    ]);
    expect(summary.totalPrintSeconds).toBe(2000);
    expect(summary.completedPrintsCount).toBe(1);
  });
});

describe('PrintersService.uploadAndPrint (Bambu A1 + AMS & null metadata)', () => {
  it('accepts estimatedSec: null and filamentGrams: null when starting an AMS print', async () => {
    const uploadMock = vi.fn().mockResolvedValue({
      uploaded: true,
      started: true,
      filename: 'test_bambu.gcode.3mf',
    });
    const printJobCreateMock = vi.fn().mockResolvedValue({ id: 'pj-1' });
    const prismaMock = {
      printer: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'printer-a1',
          name: 'Bambu A1',
          brand: 'bambu',
          model: 'a1',
          bedStatus: 'clean',
          isEnabled: true,
          hardwareSpecs: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      printJob: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        create: printJobCreateMock,
      },
      printerEvent: {
        create: vi.fn().mockResolvedValue({}),
      },
    };
    const registryMock = {
      getDriver: vi.fn().mockReturnValue({
        getFirmwareSpecs: () => null,
        getState: () => ({ workState: 'idle' }),
        uploadAndPrint: uploadMock,
      }),
    };
    const gcodeValidatorMock = {
      validateArtifact: vi.fn().mockReturnValue({
        safe: true,
        violations: [],
        warnings: [],
        metadata: { estimatedSec: null, filamentGrams: null },
      }),
    };

    const service = new PrintersService(
      prismaMock as never,
      registryMock as never,
      {} as never,
      {} as never,
      gcodeValidatorMock as never,
      {} as never,
    );

    const user: AuthTokenPayload = {
      sub: 'user-1',
      email: 'op@example.com',
      role: 'operator',
      name: 'Operator',
      exp: Math.floor(Date.now() / 1000) + 3600,
    };

    const res = await service.uploadAndPrint(
      'printer-a1',
      {
        filename: 'test_bambu.gcode',
        gcodeText: 'G28\nM104 S220\nG1 X10 Y10 Z0.2\n',
        startNow: true,
        autoLevel: true,
        slotIndex: 0,
        amsMapping: [1, -1],
        useAms: true,
        flowCali: true,
        estimatedSec: null,
        filamentGrams: null,
      },
      user,
    );

    expect(res.started).toBe(true);
    expect(uploadMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'test_bambu.gcode',
        amsMapping: [1, -1],
        useAms: true,
        flowCali: true,
      }),
    );
    expect(printJobCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          estimatedSec: null,
          filamentGrams: null,
        }),
      }),
    );
  });
});

describe('slicer-worker parseGcodeStats', () => {
  it('parses total estimated time and model printing time colon headers as well as equals headers', async () => {
    const modUrl = pathToFileURL(path.resolve(__dirname, '../../slicer-worker/gcode-templates.mjs')).href;
    const { parseGcodeStats } = (await import(modUrl)) as {
      parseGcodeStats: (gcode: string) => { estimatedSec: number | null; filamentGrams: number };
    };

    const bambuColon = parseGcodeStats(
      '; model printing time: 1h 0m 0s; total estimated time: 1h 5m 30s\n; filament used [g] = 12.4, 3.1\nG28\n',
    );
    expect(bambuColon.estimatedSec).toBe(3930);
    expect(bambuColon.filamentGrams).toBe(15.5);

    const orcaEquals = parseGcodeStats(
      '; estimated printing time (normal mode) = 2m 15s\n; filament used [g] = 5.0\nG28\n',
    );
    expect(orcaEquals.estimatedSec).toBe(135);
  });
});
