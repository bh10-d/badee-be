import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { computeFarmAnalytics } from '../orders/orders.service';
import { QueueService } from '../queue/queue.service';
import { computeRemainingSpoolGrams } from './spools.service';

describe('SpoolsService helpers', () => {
  it('deducts grams accurately and clamps at zero', () => {
    expect(computeRemainingSpoolGrams(1000, 42.36)).toBe(957.6);
    expect(computeRemainingSpoolGrams(25, 80)).toBe(0);
    expect(computeRemainingSpoolGrams(500, 0)).toBe(500);
    expect(computeRemainingSpoolGrams(500, -10)).toBe(500);
    expect(computeRemainingSpoolGrams(500, Number.NaN)).toBe(500);
  });
});

describe('Farm Analytics aggregator', () => {
  it('aggregates success rate, hours, grams, cost, revenue, spools, and per-printer/material stats', () => {
    const t0 = new Date('2026-12-01T10:00:00Z');
    const t1 = new Date('2026-12-01T12:00:00Z'); // 2h

    const res = computeFarmAnalytics({
      printers: [
        { id: 'p1', name: 'Bambu A1', brand: 'bambu', model: 'a1' },
        { id: 'p2', name: 'Kobra X', brand: 'anycubic', model: 'kobra-x' },
      ],
      jobs: [
        {
          printerId: 'p1',
          status: 'completed',
          estimatedSec: 3600,
          filamentGrams: 100,
          startedAt: t0,
          finishedAt: t1,
        },
        {
          printerId: 'p1',
          status: 'failed',
          estimatedSec: 1800,
          filamentGrams: 50,
          startedAt: null,
          finishedAt: null,
        },
        {
          printerId: 'p2',
          status: 'completed',
          estimatedSec: 3600,
          filamentGrams: 200,
          startedAt: null,
          finishedAt: null,
        },
        {
          printerId: null,
          status: 'queued',
          estimatedSec: 7200,
          filamentGrams: 500,
          startedAt: null,
          finishedAt: null,
        },
      ],
      orders: [
        { quantity: 2, estimatedGrams: 50, totalPriceVnd: 180_000, material: { code: 'PLA' } },
        { quantity: 1, estimatedGrams: 120, totalPriceVnd: 250_000, material: { code: 'PETG' } },
      ],
      spools: [
        { remainingGrams: 850, costVndPerKg: 300_000 },
        { remainingGrams: 120, costVndPerKg: 400_000 }, // low (< 200g)
      ],
    });

    expect(res.summary.totalPrints).toBe(3);
    expect(res.summary.completedPrints).toBe(2);
    expect(res.summary.failedPrints).toBe(1);
    expect(res.summary.successRatePct).toBe(66.7);
    expect(res.summary.totalPrintHours).toBe(3.5); // 2h + 0.5h + 1h
    expect(res.summary.totalFilamentGrams).toBe(300); // 100 + 200 (failed excluded)
    expect(res.summary.estimatedMaterialCostVnd).toBe(105_000); // 0.3kg * avg 350k
    expect(res.summary.totalOrderRevenueVnd).toBe(430_000);
    expect(res.summary.activeSpoolsCount).toBe(2);
    expect(res.summary.lowSpoolsCount).toBe(1);
    expect(res.byPrinter[0].printerId).toBe('p1');
    expect(res.byMaterial[0].materialCode).toBe('PETG');
  });
});

describe('QueueService Auto-Dispatcher & Spool Auto-Deduction', () => {
  it('dispatches highest-priority queued job with storagePath to clean connected idle pool printer', async () => {
    const prismaMock = {
      printer: {
        findMany: vi.fn().mockResolvedValue([{ id: 'p1', name: 'Bambu A1' }]),
      },
      printJob: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            {
              id: 'j1',
              printerId: null,
              filename: 'benchy.gcode',
              storagePath: '/tmp/benchy.gcode',
              priority: 10,
            },
          ]),
      },
    };
    const registryMock = Object.assign(new EventEmitter(), {
      getDriver: vi.fn().mockReturnValue({
        getState: () => ({ connectionState: 'connected', workState: 'idle' }),
      }),
    });
    const spoolsMock = { deductFilamentGrams: vi.fn().mockResolvedValue({ deducted: true }) };

    const svc = new QueueService(prismaMock as never, registryMock as never, spoolsMock as never);
    const dispatchSpy = vi.spyOn(svc, 'dispatch').mockResolvedValue({ id: 'j1' } as never);

    const count = await svc.runAutoDispatchTick();
    expect(count).toBe(1);
    expect(dispatchSpy).toHaveBeenCalledWith('j1', { printerId: 'p1', slotIndex: 0 });
    expect(svc.getAutoDispatchState().dispatchedCount).toBe(1);
  });

  it('auto-completes active PrintJob and deducts filament grams when printer transitions printing -> idle', async () => {
    const prismaMock = {
      printJob: {
        findFirst: vi.fn().mockResolvedValue({ id: 'j99', filamentGrams: 48.5 }),
        update: vi.fn().mockResolvedValue({ id: 'j99', status: 'completed' }),
      },
    };
    const registryMock = new EventEmitter();
    const spoolsMock = { deductFilamentGrams: vi.fn().mockResolvedValue({ deducted: true }) };

    const svc = new QueueService(prismaMock as never, registryMock as never, spoolsMock as never);
    svc.onModuleInit();

    registryMock.emit('state', { printerId: 'p1', workState: 'printing', statusText: 'Printing' });
    await new Promise((r) => setTimeout(r, 15));
    registryMock.emit('state', { printerId: 'p1', workState: 'idle', statusText: 'Idle' });
    await new Promise((r) => setTimeout(r, 15));

    expect(prismaMock.printJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'j99' },
        data: expect.objectContaining({ status: 'completed' }),
      }),
    );
    expect(spoolsMock.deductFilamentGrams).toHaveBeenCalledWith('p1', 48.5);
    svc.onModuleDestroy();
  });
});
