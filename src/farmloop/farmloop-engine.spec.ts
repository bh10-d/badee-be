import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { buildCooldownAndEjectionBlock, buildDryRunSweepGcode } from './detachment-gcode-builder.util';
import type { FarmLoopSettings } from './farmloop.types';
import { buildLoopContinuationStart, parseGcodeSections } from './gcode-section-parser.util';
import { applyBottomSurfaceFlow, applyDetachmentTuning } from './gcode-tuning-rewriter.util';
import { computeSafeAutoSweepPlan, resolvePrinterEjectionKinematics } from './printer-ejection-kinematics';
import { extractGcodeFromUpload, repackage3mfWithGcode, writeZipEntriesSafe } from './threemf-archive.util';

const SAMPLE_GCODE_M83 = [
  '; HEADER_BLOCK_START',
  '; estimated printing time (normal mode) = 15m 30s',
  '; filament used [g] = 12.4',
  '; filament used [mm] = 4150',
  'M140 S60',
  'M104 S210',
  'G28',
  'M190 S60',
  'M109 S210',
  'G90',
  'M83',
  'G0 X10 Y2 Z0.28 F3000',
  'G1 X80 Y2 E6.0 F1500 ; purge line',
  ';LAYER_CHANGE',
  ';Z:0.2',
  ';TYPE:Bottom surface',
  'G0 X100 Y100 Z0.2 F9000',
  'G1 X140 Y100 E2.0 F1800',
  'G1 X140 Y140 E2.0 F1800',
  'G1 E-0.8 F2400 ; retract',
  ';LAYER_CHANGE',
  ';Z:10.0',
  'G0 X100 Y100 Z10.0 F9000',
  'G1 X140 Y140 E2.0 F1800',
  'M104 S0',
  'M140 S0',
  'M84',
].join('\n');

const SAMPLE_GCODE_M82 = [
  '; estimated printing time = 10m',
  '; filament used [g] = 8.0',
  'G90',
  'M82',
  'G92 E0',
  'M140 S60',
  'M104 S205',
  ';LAYER_CHANGE',
  ';Z:0.2',
  'G0 X90 Y90 Z0.2 F9000',
  'G1 X130 Y90 E2.0 F1800',
  'G1 X130 Y130 E4.0 F1800',
  'G1 E3.2 F2400',
  ';LAYER_CHANGE',
  ';Z:5.0',
  'G0 X90 Y90 Z5.0 F9000',
  'G1 X130 Y90 E5.2 F1800',
  'M104 S0',
  'M140 S0',
].join('\n');

describe('FarmLoop G-code & 3MF Engine', () => {
  const validator = new GcodeValidatorService();

  it('parses part 3D bounds while ignoring edge purge lines', () => {
    const parsed = parseGcodeSections(SAMPLE_GCODE_M83);
    expect(parsed.geometry.minX).toBe(100);
    expect(parsed.geometry.maxX).toBe(140);
    expect(parsed.geometry.minY).toBe(100);
    expect(parsed.geometry.maxY).toBe(140);
    expect(parsed.geometry.maxZ).toBe(10);
    expect(parsed.geometry.filamentGrams).toBe(12.4);
    expect(parsed.geometry.estimatedSec).toBe(930);
    expect(parsed.geometry.zProfileSlices).toBeDefined();
    expect(parsed.geometry.zProfileSlices!.length).toBeGreaterThanOrEqual(2);
    expect(parsed.geometry.zProfileSlices![0].zMin).toBe(0);
    expect(parsed.geometry.zProfileSlices![parsed.geometry.zProfileSlices!.length - 1].zMax).toBe(10);
  });

  it('flags thin parts (<3mm) with critical safety warning and computes safe centered lanes', () => {
    const kin = resolvePrinterEjectionKinematics('elegoo', 'cc1');
    const thinRes = computeSafeAutoSweepPlan(kin, {
      minX: 100,
      maxX: 150,
      minY: 100,
      maxY: 150,
      maxZ: 2.0,
      widthMm: 50,
      depthMm: 50,
      heightMm: 2.0,
      footprintAreaMm2: 2500,
      hasBrimOrRaft: false,
    });
    expect(thinRes.warnings.some((w) => w.code === 'flat_part_too_thin' && w.severity === 'critical')).toBe(
      true,
    );
    expect(thinRes.settings.pushHeightMm).toBeGreaterThanOrEqual(2.0);
  });

  it('scales Layer 1 Bottom Surface Flow accurately in both M83 and M82 without corrupting retracts', () => {
    const parsedM83 = parseGcodeSections(SAMPLE_GCODE_M83);
    const outM83 = applyBottomSurfaceFlow(parsedM83.bodyLines, 0.95, {
      absE: parsedM83.bodyInitialAbsE,
      prevE: parsedM83.bodyInitialE,
    });
    expect(outM83.some((l) => l.includes('E1.9'))).toBe(true);
    expect(outM83.some((l) => l.includes('E-0.8'))).toBe(true); // retract untouched
    expect(outM83[outM83.length - 1]).toContain('E2'); // layer 2 untouched

    const parsedM82 = parseGcodeSections(SAMPLE_GCODE_M82);
    const outM82 = applyBottomSurfaceFlow(parsedM82.bodyLines, 0.9);
    // Layer 1 forward: +2.0 * 0.9 = 1.8, then +2.0 * 0.9 = 3.6, then retract -0.8 -> 2.8, then layer 2 +2.0 -> 4.8
    expect(outM82.some((l) => l.includes('E1.8'))).toBe(true);
    expect(outM82.some((l) => l.includes('E3.6'))).toBe(true);
    expect(outM82.some((l) => l.includes('E2.8'))).toBe(true);
    expect(outM82.some((l) => l.includes('E4.8'))).toBe(true);
  });

  it('emits dialect-accurate Z-offset, bed temp override, cooldown & 5-step low-accel sweeps passing GcodeValidatorService across Elegoo, Bambu & Anycubic', () => {
    const machines: Array<{ brand: 'elegoo' | 'bambu' | 'anycubic'; model: string }> = [
      { brand: 'elegoo', model: 'cc1' },
      { brand: 'bambu', model: 'a1' },
      { brand: 'bambu', model: 'p1s' },
      { brand: 'anycubic', model: 'kobra-x' },
    ];

    for (const m of machines) {
      const kin = resolvePrinterEjectionKinematics(m.brand, m.model);
      const parsed = parseGcodeSections(SAMPLE_GCODE_M83);
      const plan = computeSafeAutoSweepPlan(kin, parsed.geometry, 'push_only', 'PLA');
      const settings: FarmLoopSettings = {
        ...plan.settings,
        bedTempOverrideC: 55,
        zOffsetMm: 0.04,
        bottomSurfaceFlow: 0.96,
      };

      const tuned = applyDetachmentTuning(
        parsed,
        settings,
        kin.firmwareDialect,
        kin.thermalLimits.maxBedTemp,
      );
      const eject = buildCooldownAndEjectionBlock({
        kinematics: kin,
        settings,
        geometry: parsed.geometry,
        includeRehomeForNextLoop: true,
      });
      const contStart = buildLoopContinuationStart(kin.firmwareDialect, 210, 55, kin);

      const fullText = [
        `; badee_target_brand = ${m.brand}`,
        `; badee_target_model = ${m.model}`,
        ...parsed.headerLines,
        ...tuned.startLines,
        ...tuned.bodyLines,
        ...eject.lines,
        ...contStart,
        ...tuned.bodyLines,
        ...tuned.endLines,
      ].join('\n');

      const validation = validator.validate(fullText, {
        maxNozzleTemp: kin.thermalLimits.maxNozzleTemp,
        maxBedTemp: kin.thermalLimits.maxBedTemp,
        buildVolume: kin.buildVolumeMm,
        travelLimitsMm: kin.travelLimitsMm,
        printerBrand: m.brand,
        printerModel: m.model,
        remainingRentalSec: null,
      });

      expect(validation.safe, `${m.brand}/${m.model}: ${validation.violations.join(', ')}`).toBe(true);
      expect(fullText).toContain('M104 S0');
      expect(fullText).toContain('M204 S800');
      expect(fullText).toContain('M140 S55');

      if (m.brand === 'elegoo') {
        expect(fullText).toContain('TEMPERATURE_WAIT SENSOR=heater_bed MAXIMUM=30');
        expect(fullText).toContain('SET_GCODE_OFFSET Z_ADJUST=0.040');
      } else if (m.brand === 'bambu') {
        expect(fullText).not.toContain('M190 R');
        expect(fullText).toContain('M190 S30');
        expect(fullText).toContain('M400 S240');
        expect(fullText).toContain('G29.1 Z0.040');
      } else if (m.brand === 'anycubic') {
        expect(fullText).not.toContain('M106 P2');
        expect(fullText).not.toContain('M106 P3');
        expect(fullText).toContain('M290 Z0.040');
      }
    }
  });

  it('clamps pushHeightMm >= 2.0mm and shifts sweep lanes out of Bambu P1S front-left cutter keep-out zone', () => {
    const kin = resolvePrinterEjectionKinematics('bambu', 'p1s');
    const settings: FarmLoopSettings = {
      ...computeSafeAutoSweepPlan(kin, {
        minX: 100,
        maxX: 140,
        minY: 100,
        maxY: 140,
        maxZ: 20,
        widthMm: 40,
        depthMm: 40,
        heightMm: 20,
        footprintAreaMm2: 1600,
        hasBrimOrRaft: false,
      }).settings,
      pushHeightMm: 0.5, // dangerously low attempt
      sweepConfig: {
        pushes: [{ xPositions: [12], heightMm: 0.5, speed: 'slow', startY: 200, endY: 10 }],
        clearings: 0,
        pushAccelMmS2: 800,
        approachClearanceZMm: 25,
      },
    };

    const res = buildCooldownAndEjectionBlock({
      kinematics: kin,
      settings,
      geometry: { minX: 100, maxX: 140, minY: 100, maxY: 140, maxZ: 20 },
    });

    expect(res.warnings.some((w) => w.code === 'push_height_clamped')).toBe(true);
    expect(res.warnings.some((w) => w.code === 'keep_out_overlap')).toBe(true);
    const pushSeg = res.simulatedPaths.find((s) => s.passType === 'push');
    expect(pushSeg).toBeDefined();
    expect(pushSeg!.z1).toBeGreaterThanOrEqual(2.0);
    expect(pushSeg!.x1).toBeGreaterThanOrEqual(28);
  });

  it('builds Dry-Run G-code with strictly ZERO heater commands', () => {
    const kin = resolvePrinterEjectionKinematics('elegoo', 'cc1');
    const plan = computeSafeAutoSweepPlan(kin, {
      minX: 90,
      maxX: 140,
      minY: 90,
      maxY: 140,
      maxZ: 25,
      widthMm: 50,
      depthMm: 50,
      heightMm: 25,
      footprintAreaMm2: 2500,
      hasBrimOrRaft: false,
    });
    const dryRun = buildDryRunSweepGcode(kin, plan.settings);
    const validation = validator.validate(dryRun, {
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
  });

  it('repackages .gcode.3mf archives preserving extra entries and updating Metadata/plate_1.gcode.md5', () => {
    const fake3mf = writeZipEntriesSafe([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), compress: false },
      { name: 'Metadata/plate_1.gcode', data: Buffer.from(SAMPLE_GCODE_M83, 'utf8'), compress: true },
      { name: 'Metadata/plate_1.gcode.md5', data: Buffer.from('oldmd5', 'utf8'), compress: false },
      {
        name: 'Metadata/plate_1.png',
        data: Buffer.from('PNG_DUMMY_DATA_0123456789', 'utf8'),
        compress: false,
      },
    ]);

    const extracted = extractGcodeFromUpload('benchy.gcode.3mf', fake3mf);
    expect(extracted.fileFormat).toBe('threemf');
    expect(extracted.platePath).toBe('Metadata/plate_1.gcode');
    expect(extracted.hasThumbnail).toBe(true);

    const modifiedGcode = `${extracted.gcodeText}\n; FARMLOOP_TAG`;
    const repacked = repackage3mfWithGcode(extracted.entries, extracted.platePath!, modifiedGcode);
    const expectedMd5 = createHash('md5').update(Buffer.from(modifiedGcode, 'utf8')).digest('hex');
    expect(repacked.md5Hex).toBe(expectedMd5);

    const reExtracted = extractGcodeFromUpload('FL_S1_benchy.gcode.3mf', repacked.buffer);
    expect(reExtracted.gcodeText).toContain('; FARMLOOP_TAG');
    const md5Entry = reExtracted.entries.find((e) => e.name === 'Metadata/plate_1.gcode.md5');
    expect(md5Entry?.data.toString('utf8')).toBe(expectedMd5);
  });
});
