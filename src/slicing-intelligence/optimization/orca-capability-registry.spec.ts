import { describe, expect, it } from 'vitest';
import { observeZaaCapabilities } from './orca-capability-registry';

const evidence = {
  engineVersion: 'OrcaSlicer 2.5.3',
  sliceSucceeded: true,
  requested: {
    zaa_enabled: true,
    zaa_min_z: 0.05,
    zaa_minimize_perimeter_height: 35,
    zaa_dont_alternate_fill_direction: false,
  },
  effective: {
    zaa_enabled: '1',
    zaa_min_z: '0.05',
    zaa_minimize_perimeter_height: '35',
    zaa_dont_alternate_fill_direction: '0',
  },
};
describe('Orca capability evidence stages', () => {
  it('does not infer motion or hardware safety from accepted effective configuration', () => {
    const reports = observeZaaCapabilities(evidence);
    expect(
      reports.every((r) => r.executableAccepted === 'observed' && r.effectiveConfigMatches === 'observed'),
    ).toBe(true);
    expect(
      reports.every(
        (r) =>
          r.intendedEffect === 'unknown' && r.hardwareCompatibility === 'UNKNOWN' && !r.productionEligible,
      ),
    ).toBe(true);
  });
  it('retains no-op evidence and attributes a matched non-planar effect only to the toggle', () => {
    const motion = {
      baselineEnabled: false,
      baselineNonPlanarSegments: 0,
      candidateNonPlanarSegments: 0,
      baselineToolpathHash: 'same',
      candidateToolpathHash: 'same',
    };
    expect(observeZaaCapabilities({ ...evidence, matchedMotion: motion })[0].intendedEffect).toBe(
      'not_observed',
    );
    const changed = observeZaaCapabilities({
      ...evidence,
      matchedMotion: { ...motion, candidateNonPlanarSegments: 10, candidateToolpathHash: 'different' },
    });
    expect(changed[0].intendedEffect).toBe('observed');
    expect(changed.slice(1).every((r) => r.intendedEffect === 'unknown')).toBe(true);
  });
  it('rejects ignored values, invalid ranges and evidence from another executable version', () => {
    expect(
      observeZaaCapabilities({ ...evidence, effective: { ...evidence.effective, zaa_enabled: '0' } })[0]
        .effectiveConfigMatches,
    ).toBe('mismatch');
    expect(
      observeZaaCapabilities({ ...evidence, requested: { ...evidence.requested, zaa_min_z: -1 } })[1]
        .executableAccepted,
    ).toBe('unknown');
    expect(
      observeZaaCapabilities({ ...evidence, engineVersion: 'OrcaSlicer 2.3.0' }).every(
        (r) => r.executableAccepted === 'unknown',
      ),
    ).toBe(true);
  });
});
