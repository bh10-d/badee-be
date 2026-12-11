import * as jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import {
  analyzeBedCleanliness,
  decodeJpegToRgba,
  evaluateDebrisMotion,
  getDefaultBedVisionCalibration,
  projectPoint,
  solveHomography,
} from './bed-vision-analyzer.util';
import { buildTargetedResweepGcode } from './detachment-gcode-builder.util';
import type { BedVisionCalibration, NormalizedPoint } from './farmloop.types';
import { resolvePrinterEjectionKinematics } from './printer-ejection-kinematics';

function makeSyntheticObliqueBedJpeg(opts: {
  width: number;
  height: number;
  bedQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint];
  brightnessGain?: number;
  debrisBoxesMm?: Array<{
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    rgb: [number, number, number];
  }>;
}): Buffer {
  const { width, height, bedQuad, brightnessGain = 1.0, debrisBoxesMm = [] } = opts;
  const rgba = new Uint8Array(width * height * 4);

  // Inverse homography: image normalized (u,v) -> bed mm (0..256)
  const bedCornersMm: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0, y: 256 },
    { x: 256, y: 256 },
    { x: 256, y: 0 },
    { x: 0, y: 0 },
  ];
  const hImgToBed = solveHomography(bedQuad, bedCornersMm);

  for (let py = 0; py < height; py++) {
    const v = py / (height - 1);
    for (let px = 0; px < width; px++) {
      const u = px / (width - 1);
      const mm = projectPoint(hImgToBed, u, v);
      const idx = (py * width + px) * 4;

      let r = 24;
      let g = 28;
      let b = 36;

      if (mm.x >= 0 && mm.x <= 256 && mm.y >= 0 && mm.y <= 256) {
        // Textured PEI dark slate with subtle 20mm grid lines
        const onGrid = Math.abs(mm.x % 20) < 1.2 || Math.abs(mm.y % 20) < 1.2;
        r = onGrid ? 58 : 42;
        g = onGrid ? 64 : 46;
        b = onGrid ? 76 : 54;

        for (const box of debrisBoxesMm) {
          if (mm.x >= box.minX && mm.x <= box.maxX && mm.y >= box.minY && mm.y <= box.maxY) {
            [r, g, b] = box.rgb;
          }
        }
      }

      rgba[idx] = Math.min(255, Math.round(r * brightnessGain));
      rgba[idx + 1] = Math.min(255, Math.round(g * brightnessGain));
      rgba[idx + 2] = Math.min(255, Math.round(b * brightnessGain));
      rgba[idx + 3] = 255;
    }
  }

  return jpeg.encode({ width, height, data: rgba }, 92).data;
}

describe('Camera Dirty-Bed Vision Analyzer', () => {
  const validator = new GcodeValidatorService();

  it('solves planar homography with sub-0.5mm accuracy', () => {
    const cal = getDefaultBedVisionCalibration();
    const bedCorners: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
      { x: 0, y: 256 },
      { x: 256, y: 256 },
      { x: 256, y: 0 },
      { x: 0, y: 0 },
    ];
    const hBedToImg = solveHomography(bedCorners, cal.bedQuad);
    const hImgToBed = solveHomography(cal.bedQuad, bedCorners);

    const testPt = { x: 137.4, y: 84.2 };
    const uv = projectPoint(hBedToImg, testPt.x, testPt.y);
    const roundTrip = projectPoint(hImgToBed, uv.x, uv.y);

    expect(Math.hypot(roundTrip.x - testPt.x, roundTrip.y - testPt.y)).toBeLessThan(0.5);
  });

  it('reports CLEAN under +20% exposure shift with zero false positives', () => {
    const cal: BedVisionCalibration = getDefaultBedVisionCalibration();
    const kin = resolvePrinterEjectionKinematics('elegoo', 'cc1');

    const baseJpg = makeSyntheticObliqueBedJpeg({
      width: 320,
      height: 180,
      bedQuad: cal.bedQuad,
      brightnessGain: 1.0,
    });
    const brightLiveJpg = makeSyntheticObliqueBedJpeg({
      width: 320,
      height: 180,
      bedQuad: cal.bedQuad,
      brightnessGain: 1.2,
    });

    const scan = analyzeBedCleanliness(
      'printer-1',
      decodeJpegToRgba(brightLiveJpg),
      decodeJpegToRgba(baseJpg),
      cal,
      kin,
    );

    expect(scan.status).toBe('clean');
    expect(scan.clusters).toHaveLength(0);
    expect(scan.exposureGain).toBeGreaterThan(1.1);
  });

  it('detects multiple leftover parts at real mm coordinates and generates safety-validated targeted re-sweep G-code', () => {
    const cal: BedVisionCalibration = getDefaultBedVisionCalibration();
    const kin = resolvePrinterEjectionKinematics('elegoo', 'cc1');

    const baseJpg = makeSyntheticObliqueBedJpeg({
      width: 320,
      height: 180,
      bedQuad: cal.bedQuad,
    });

    // Place 2 distinct colored leftover parts on the plate
    const dirtyJpg = makeSyntheticObliqueBedJpeg({
      width: 320,
      height: 180,
      bedQuad: cal.bedQuad,
      debrisBoxesMm: [
        { minX: 48, maxX: 88, minY: 110, maxY: 150, rgb: [230, 110, 40] }, // ~ (68, 130)
        { minX: 170, maxX: 210, minY: 50, maxY: 90, rgb: [220, 220, 235] }, // ~ (190, 70)
      ],
    });

    const scan = analyzeBedCleanliness(
      'printer-1',
      decodeJpegToRgba(dirtyJpg),
      decodeJpegToRgba(baseJpg),
      cal,
      kin,
    );

    expect(scan.status).toBe('dirty');
    expect(scan.clusters.length).toBe(2);

    const hasCluster1 = scan.clusters.some(
      (c) => Math.abs(c.centerXMm - 68) < 20 && Math.abs(c.centerYMm - 130) < 20,
    );
    const hasCluster2 = scan.clusters.some(
      (c) => Math.abs(c.centerXMm - 190) < 20 && Math.abs(c.centerYMm - 70) < 20,
    );
    expect(hasCluster1).toBe(true);
    expect(hasCluster2).toBe(true);

    const sweep = buildTargetedResweepGcode(kin, scan.clusters, {
      pushHeightMm: 4.0,
      pushAccelMmS2: 800,
      speed: 'slow',
    });
    const validation = validator.validate(sweep.gcodeText, {
      maxNozzleTemp: kin.thermalLimits.maxNozzleTemp,
      maxBedTemp: kin.thermalLimits.maxBedTemp,
      buildVolume: kin.buildVolumeMm,
      travelLimitsMm: kin.travelLimitsMm,
      printerBrand: 'elegoo',
      printerModel: 'cc1',
      remainingRentalSec: null,
    });
    expect(validation.safe).toBe(true);
    expect(validation.stats.maxNozzleTemp).toBe(0);
    expect(validation.stats.maxBedTemp).toBe(0);
    expect(sweep.passes.length).toBe(2);
  });

  it('flags stuck part when debris barely shifts between scans to abort endless ramming', () => {
    const prev = [
      {
        id: 1,
        minXMm: 96,
        maxXMm: 144,
        minYMm: 96,
        maxYMm: 144,
        centerXMm: 120,
        centerYMm: 120,
        widthMm: 48,
        depthMm: 48,
        areaMm2: 2304,
        maxScore: 80,
        confidence: 0.8,
        imageQuad: [
          { x: 0.4, y: 0.4 },
          { x: 0.6, y: 0.4 },
          { x: 0.6, y: 0.6 },
          { x: 0.4, y: 0.6 },
        ] as [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
      },
    ];
    const nextUnmoved = [
      {
        ...prev[0],
        centerXMm: 122,
        centerYMm: 121,
        areaMm2: 2200,
      },
    ];
    const motion = evaluateDebrisMotion(prev, nextUnmoved);
    expect(motion.stuck).toBe(true);
    expect(motion.cleared).toBe(false);

    const cleared = evaluateDebrisMotion(prev, []);
    expect(cleared.cleared).toBe(true);
    expect(cleared.stuck).toBe(false);
  });
});
