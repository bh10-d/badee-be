import { describe, expect, it } from 'vitest';
import { GcodeValidatorService } from './gcode-validator.service';

describe('GcodeValidatorService', () => {
  const validator = new GcodeValidatorService();
  const baseLimits = {
    maxNozzleTemp: 250,
    maxBedTemp: 90,
    buildVolume: { x: 256, y: 256, z: 256 },
    remainingRentalSec: 7200, // 2h remaining
  };

  it('passes a safe sliced G-code file and extracts OrcaSlicer metadata', () => {
    const safeGcode = [
      '; estimated printing time (normal mode) = 1h 15m 30s',
      '; filament used [g] = 42.6',
      'G90',
      'M104 S215',
      'M140 S60',
      'G1 X10 Y10 Z0.2 E1.5',
      'G1 X120 Y120 Z0.2 E12.0',
    ].join('\n');

    const res = validator.validate(safeGcode, baseLimits);
    expect(res.safe).toBe(true);
    expect(res.violations).toHaveLength(0);
    expect(res.metadata.estimatedSec).toBe(4530);
    expect(res.metadata.filamentGrams).toBe(42.6);
  });

  it('blocks dangerous commands, over-temperature, out-of-bounds, and overtime jobs', () => {
    const badGcode = [
      '; estimated printing time (normal mode) = 4h 0m 0s',
      'M500',
      'M303 E0 S220',
      'M109 S290',
      'M190 S110',
      'G1 X310 Y10 Z5',
    ].join('\n');

    const res = validator.validate(badGcode, baseLimits);
    expect(res.safe).toBe(false);
    expect(res.violations.some((v) => v.includes('M500'))).toBe(true);
    expect(res.violations.some((v) => v.includes('M303'))).toBe(true);
    expect(res.violations.some((v) => v.includes('290°C'))).toBe(true);
    expect(res.violations.some((v) => v.includes('110°C'))).toBe(true);
    expect(res.violations.some((v) => v.includes('exceeds build volume'))).toBe(true);
    expect(res.violations.some((v) => v.includes('remaining rental window'))).toBe(true);
  });

  it('blocks hardware-damaging motor/accel/speed/chamber overrides and tight travel limits', () => {
    const attackGcode = [
      'G90',
      'M906 X2500',
      'M92 X400',
      'M206 Z-50',
      'M141 S55',
      'M204 P35000',
      'M220 S250',
      'M221 S190',
      'G1 X-20 Y10 Z1',
    ].join('\n');

    const res = validator.validate(attackGcode, {
      ...baseLimits,
      maxChamberTemp: 0,
      travelLimitsMm: { minX: -10, maxX: 260, minY: -10, maxY: 260, minZ: -2, maxZ: 260 },
      maxAccelMmS2: 20000,
      maxFeedratePct: 160,
      maxFlowPct: 150,
    });

    expect(res.safe).toBe(false);
    expect(res.violations.some((v) => v.includes('M906'))).toBe(true);
    expect(res.violations.some((v) => v.includes('M92'))).toBe(true);
    expect(res.violations.some((v) => v.includes('M206'))).toBe(true);
    expect(res.violations.some((v) => v.includes('Chamber heating'))).toBe(true);
    expect(res.violations.some((v) => v.includes('Acceleration 35000'))).toBe(true);
    expect(res.violations.some((v) => v.includes('M220 S250'))).toBe(true);
    expect(res.violations.some((v) => v.includes('M221 S190'))).toBe(true);
    expect(res.violations.some((v) => v.includes('exceeds build volume'))).toBe(true);
  });

  it('blocks Klipper SET_VELOCITY_LIMIT over-acceleration and cross-brand macros', () => {
    const elegooOnAnycubic = [
      'G90',
      'M729',
      'M6211 A1 L200 T0',
      'M106 P3 S255',
      'SET_VELOCITY_LIMIT ACCEL=20000',
    ].join('\n');

    const resAnycubic = validator.validate(elegooOnAnycubic, {
      ...baseLimits,
      printerBrand: 'anycubic',
      maxAccelMmS2: 10000,
    });
    expect(resAnycubic.safe).toBe(false);
    expect(resAnycubic.violations.some((v) => v.includes('M729'))).toBe(true);
    expect(resAnycubic.violations.some((v) => v.includes('M6211'))).toBe(true);
    expect(resAnycubic.violations.some((v) => v.includes('M106 P3'))).toBe(true);
    expect(resAnycubic.violations.some((v) => v.includes('SET_VELOCITY_LIMIT'))).toBe(true);

    const anycubicOnElegoo = 'G9111 bedTemp=60 extruderTemp=220\nG1 X50 Y50 Z0.2 E2';
    const resElegoo = validator.validate(anycubicOnElegoo, {
      ...baseLimits,
      printerBrand: 'elegoo',
    });
    expect(resElegoo.safe).toBe(false);
    expect(resElegoo.violations.some((v) => v.includes('G9111'))).toBe(true);
  });

  it('blocks G-code stamped for a different printer brand or model', () => {
    const elegooStamped = [
      '; badee_target_brand = elegoo',
      '; badee_target_model = cc1',
      'G90',
      'G1 X50 Y50 Z0.2 E2',
    ].join('\n');

    const resWrongBrand = validator.validate(elegooStamped, {
      ...baseLimits,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
    });
    expect(resWrongBrand.safe).toBe(false);
    expect(resWrongBrand.violations.some((v) => v.includes('Wrong target printer'))).toBe(true);
    expect(resWrongBrand.metadata.targetStamp).toEqual({ brand: 'elegoo', model: 'cc1' });

    const resWrongModel = validator.validate(elegooStamped, {
      ...baseLimits,
      printerBrand: 'elegoo',
      printerModel: 'cc2',
    });
    expect(resWrongModel.safe).toBe(false);
    expect(resWrongModel.violations.some((v) => v.includes('Wrong target model'))).toBe(true);

    const resMatch = validator.validate(elegooStamped, {
      ...baseLimits,
      printerBrand: 'elegoo',
      printerModel: 'cc1',
    });
    expect(resMatch.safe).toBe(true);
  });
});
