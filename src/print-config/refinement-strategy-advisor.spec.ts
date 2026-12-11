import { describe, expect, it } from 'vitest';
import { resolveMachineEnvelope } from './print-quality-analyzer';
import {
  type KnowledgeAdvisorySignals,
  normalizeSceneOrientationSignals,
  type SurfaceDiagnosticSignals,
  synthesizeRefinementStrategies,
} from './refinement-strategy-advisor';

function makeStatueSurfaceSignals(
  overrides: Partial<SurfaceDiagnosticSignals> = {},
): SurfaceDiagnosticSignals {
  return {
    geometryClass: 'organic_curved',
    layerHeightMm: 0.2,
    wallLoops: 3,
    sizeMm: { x: 42, y: 40, z: 99 },
    slendernessRatio: 2.48,
    supportRatio: 0.18,
    hasTreeSupport: true,
    supportStyle: 'default',
    supportOnBuildPlateOnly: false,
    supportTopZDistanceMm: 0.2,
    brimType: 'no_brim',
    brimWidthMm: 0,
    onlyOneWallTop: true,
    preciseOuterWall: true,
    topSurfacePattern: 'monotonicline',
    infillWallOverlapPct: 15,
    exposedMidTopSurfaceLayers: 14,
    midTopSurfaceSegCount: 380,
    midTopShortStrokeRatio: 0.78,
    exposedTopZones: [
      {
        startLayer: 284,
        endLayer: 297,
        zStartMm: 56.8,
        zEndMm: 59.4,
        layerCount: 14,
        topSegments: 290,
        shortStrokeRatio: 0.8,
        avgStrokeMm: 1.85,
      },
      {
        startLayer: 345,
        endLayer: 356,
        zStartMm: 69.0,
        zEndMm: 71.2,
        layerCount: 12,
        topSegments: 140,
        shortStrokeRatio: 0.72,
        avgStrokeMm: 2.05,
      },
    ],
    slopeOverlapAnalysis: {
      layerHeightMm: 0.2,
      outerWallLineWidthMm: 0.42,
      wallLoops: 3,
      onlyOneWallTop: true,
      topSurfacePattern: 'monotonicline',
      infillWallOverlapPct: 15,
      singleWallCoveredAngleDeg: 25,
      stepOverAt12DegMm: 0.94,
      geometryClass: 'organic_curved',
      hasTreeSupport: true,
    },
    activeIssueCategories: ['shallow_slope_top_exposure'],
    ...overrides,
  };
}

const SAMPLE_KNOWLEDGE_SIGNALS: KnowledgeAdvisorySignals = {
  hasCriticalHardwareAlerts: false,
  citations: [
    {
      entryId: 'kb-smooth-135',
      title: '[Tony Swift Tập 135] Bề mặt mịn hơn với lớp thay đổi',
      trustLevel: 'community',
      matchedTags: ['stair_stepping', 'shallow_slope_top_exposure'],
    },
    {
      entryId: 'kb-statue-127',
      title: '[Tony Swift Tập 127] Tượng nhỏ & đặt support sạch',
      trustLevel: 'community',
      matchedTags: ['support_scarring', 'overhang_sag'],
    },
  ],
};

describe('refinement-strategy-advisor (isolated pure module)', () => {
  const kobraEnvelope = resolveMachineEnvelope('anycubic', 'kobra-x', { nozzle_diameter: 0.4 });

  it('proposes Strategy A (0.10mm local Z-bands + Normal Snug unlock) & Strategy B (-30° tilt) from read-only signals', () => {
    const strategies = synthesizeRefinementStrategies({
      surfaceSignals: makeStatueSurfaceSignals(),
      knowledgeSignals: SAMPLE_KNOWLEDGE_SIGNALS,
      sceneSignals: normalizeSceneOrientationSignals({
        objectCount: 1,
        maxTiltDeg: 0,
        buildVolumeMm: { x: 260, y: 260, z: 260 },
      }),
      machineEnvelope: kobraEnvelope,
      lang: 'vi',
    });

    expect(strategies.map((s) => s.id)).toEqual(['local_fine_z_bands', 'tilt_statue_reorient']);

    // Strategy A checks
    const localFine = strategies[0];
    expect(localFine.requiresSupportSwitch).toBe(true);
    expect(localFine.safetyGatePassed).toBe(true);
    expect(localFine.transformIntent).toBeNull();
    expect(localFine.parameterPatches.find((p) => p.key === 'support_type')?.to).toBe('normal(auto)');
    expect(localFine.parameterPatches.find((p) => p.key === 'support_style')?.to).toBe('snug');
    expect(localFine.parameterPatches.find((p) => p.key === 'support_top_z_distance')?.to).toBe(0.24);
    expect(localFine.heightRanges).toHaveLength(2);
    expect(localFine.heightRanges[0].overrides.layer_height).toBe(0.1);
    expect(localFine.heightRanges[0].overrides.wall_loops).toBe(7);
    expect(localFine.citations.some((c) => c.entryId === 'kb-smooth-135')).toBe(true);

    // Strategy B checks
    const tilt = strategies[1];
    expect(tilt.applied).toBe(false);
    expect(tilt.safetyGatePassed).toBe(true);
    expect(tilt.transformIntent).toEqual({
      mode: 'tilt_back',
      axis: 'x',
      angleDeg: -30,
      alternateAngleDeg: 30,
      dropToBed: true,
      clearAiHeightRanges: true,
    });
    expect(tilt.parameterPatches.find((p) => p.key === 'support_on_build_plate_only')?.to).toBe(true);
    expect(tilt.parameterPatches.find((p) => p.key === 'brim_type')?.to).toBe('outer_only');
    expect(tilt.parameterPatches.find((p) => p.key === 'brim_width')?.to).toBe(6);
    expect(tilt.citations.some((c) => c.entryId === 'kb-statue-127')).toBe(true);
  });

  it('omits support_type switch when Normal Support is already active & avoids no-op patches', () => {
    const strategies = synthesizeRefinementStrategies({
      surfaceSignals: makeStatueSurfaceSignals({
        hasTreeSupport: false,
        supportStyle: 'snug',
        supportOnBuildPlateOnly: true,
        onlyOneWallTop: false,
        preciseOuterWall: false,
        topSurfacePattern: 'concentric',
        infillWallOverlapPct: 30,
        brimType: 'outer_only',
        brimWidthMm: 8,
      }),
      knowledgeSignals: SAMPLE_KNOWLEDGE_SIGNALS,
      sceneSignals: normalizeSceneOrientationSignals({
        objectCount: 1,
        maxTiltDeg: 0,
        buildVolumeMm: { x: 260, y: 260, z: 260 },
      }),
      machineEnvelope: kobraEnvelope,
      lang: 'en',
    });

    const localFine = strategies.find((s) => s.id === 'local_fine_z_bands');
    expect(localFine).toBeDefined();
    expect(localFine?.requiresSupportSwitch).toBe(false);
    expect(localFine?.parameterPatches).toHaveLength(0);
    expect(localFine?.heightRanges[0].overrides.layer_height).toBe(0.1);

    const tilt = strategies.find((s) => s.id === 'tilt_statue_reorient');
    expect(tilt).toBeDefined();
    // Already build-plate-only + 8mm outer brim -> zero redundant parameter patches
    expect(tilt?.parameterPatches).toHaveLength(0);
  });

  it('suppresses Strategy B when tilted statue would exceed build volume (Hardware Safety Gate)', () => {
    const strategies = synthesizeRefinementStrategies({
      surfaceSignals: makeStatueSurfaceSignals({
        sizeMm: { x: 120, y: 120, z: 220 },
      }),
      knowledgeSignals: SAMPLE_KNOWLEDGE_SIGNALS,
      sceneSignals: normalizeSceneOrientationSignals({
        objectCount: 1,
        maxTiltDeg: 0,
        buildVolumeMm: { x: 180, y: 180, z: 180 }, // Bambu A1 mini bed
      }),
      machineEnvelope: resolveMachineEnvelope('bambu', 'a1-mini', { nozzle_diameter: 0.4 }),
      lang: 'vi',
    });

    expect(strategies.some((s) => s.id === 'tilt_statue_reorient')).toBe(false);
    expect(strategies.some((s) => s.id === 'local_fine_z_bands')).toBe(true);
  });

  it('marks Strategy B applied when scene orientation signal reports model is already tilted', () => {
    const strategies = synthesizeRefinementStrategies({
      surfaceSignals: makeStatueSurfaceSignals(),
      knowledgeSignals: SAMPLE_KNOWLEDGE_SIGNALS,
      sceneSignals: normalizeSceneOrientationSignals({
        objectCount: 1,
        maxTiltDeg: 30,
        buildVolumeMm: { x: 260, y: 260, z: 260 },
        activeStrategyIds: ['tilt_statue_reorient'],
      }),
      machineEnvelope: kobraEnvelope,
      lang: 'vi',
    });

    const tilt = strategies.find((s) => s.id === 'tilt_statue_reorient');
    expect(tilt?.applied).toBe(true);
  });

  it('respects brand hiddenKeysFilter so unsupported keys never leak through', () => {
    const strategies = synthesizeRefinementStrategies({
      surfaceSignals: makeStatueSurfaceSignals(),
      knowledgeSignals: SAMPLE_KNOWLEDGE_SIGNALS,
      sceneSignals: normalizeSceneOrientationSignals({ objectCount: 1, maxTiltDeg: 0 }),
      machineEnvelope: kobraEnvelope,
      hiddenKeysFilter: {
        process: new Set(['support_style', 'brim_type']),
        filament: new Set(),
        machine: new Set(),
      },
      lang: 'vi',
    });

    const localFine = strategies.find((s) => s.id === 'local_fine_z_bands');
    expect(localFine?.parameterPatches.some((p) => p.key === 'support_style')).toBe(false);
    expect(localFine?.safetyNotes.some((n) => n.includes('support_style'))).toBe(true);

    const tilt = strategies.find((s) => s.id === 'tilt_statue_reorient');
    expect(tilt?.parameterPatches.some((p) => p.key === 'brim_type')).toBe(false);
    expect(tilt?.safetyNotes.some((n) => n.includes('brim_type'))).toBe(true);
  });
});
