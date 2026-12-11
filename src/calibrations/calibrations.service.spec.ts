import { describe, expect, it } from 'vitest';
import { mergeTunedProfilePatch } from './calibrations.service';

describe('mergeTunedProfilePatch', () => {
  it('merges only valid finite fields and clamps them to hardware-safe ranges', () => {
    const patch = mergeTunedProfilePatch(
      {
        optimalNozzleTemp: 205.4,
        optimalBedTemp: 60,
        optimalFlowRatio: 0.9623,
        optimalTopFlowRatio: 0.95,
        optimalPaK: 0.036,
        optimalRetractLen: 1.2,
        optimalRetractSpeed: 40,
        optimalOuterSpeed: 120,
        optimalOuterAccel: 4000,
        optimalJerk: 9,
      },
      '  Tile 0.95 smoothest, zero stringing at 205C  ',
    );

    expect(patch).toEqual({
      optimalNozzleTemp: 205,
      optimalBedTemp: 60,
      optimalFlowRatio: 0.962,
      optimalTopFlowRatio: 0.95,
      optimalPaK: 0.036,
      optimalRetractLen: 1.2,
      optimalRetractSpeed: 40,
      optimalOuterSpeed: 120,
      optimalOuterAccel: 4000,
      optimalJerk: 9,
      notes: 'Tile 0.95 smoothest, zero stringing at 205C',
    });
  });

  it('clamps extreme out-of-range inputs and ignores null/undefined fields', () => {
    const patch = mergeTunedProfilePatch({
      optimalNozzleTemp: 500,
      optimalFlowRatio: 2.5,
      optimalPaK: -0.5,
      optimalRetractLen: null,
      optimalJerk: undefined,
    });

    expect(patch).toEqual({
      optimalNozzleTemp: 320,
      optimalFlowRatio: 1.3,
      optimalPaK: 0,
    });
  });
});
