import { describe, expect, it } from 'vitest';
import { isValidOrderTransition } from './orders.service';

describe('isValidOrderTransition', () => {
  it('allows standard 6-stage lifecycle transitions and QC reprint', () => {
    expect(isValidOrderTransition('quoted', 'paid')).toBe(true);
    expect(isValidOrderTransition('quoted', 'queued')).toBe(true);
    expect(isValidOrderTransition('paid', 'queued')).toBe(true);
    expect(isValidOrderTransition('queued', 'printing')).toBe(true);
    expect(isValidOrderTransition('printing', 'qc')).toBe(true);
    expect(isValidOrderTransition('qc', 'completed')).toBe(true);
    expect(isValidOrderTransition('qc', 'queued')).toBe(true);
    expect(isValidOrderTransition('cancelled', 'quoted')).toBe(true);
  });

  it('blocks illegal transitions', () => {
    expect(isValidOrderTransition('completed', 'queued')).toBe(false);
    expect(isValidOrderTransition('quoted', 'completed')).toBe(false);
    expect(isValidOrderTransition('paid', 'qc')).toBe(false);
  });
});
