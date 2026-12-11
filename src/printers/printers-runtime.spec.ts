import { describe, expect, it } from 'vitest';
import { computeRuntimeFromJobs } from './printers.service';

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
