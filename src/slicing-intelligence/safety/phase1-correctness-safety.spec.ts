import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it, vi } from 'vitest';
import * as zlib from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { QueueService } from '../../queue/queue.service';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { slicerSettingsSchema } from '../../slicer/slicer.schemas';
import { verifyEffectiveGcodeConfiguration } from '../configuration/effective-config-pipeline';
import {
  auditGcodeFirmwareCompatibility,
  translateGcodeForFirmwareDialect,
} from './firmware-capability-registry';
import { HardwareSafetyGateService } from './hardware-safety-gate.service';

/** Helper creating a minimal valid ZIP (.3mf) buffer containing Metadata/plate_1.gcode for unit tests only. */
function buildSynthetic3mfZip(entries: Array<{ name: string; text: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.from(entry.text, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe('Phase 1 — Core Correctness, Firmware Registry & 3-Tier Hardware Safety Gate', () => {
  const validator = new GcodeValidatorService();
  const safetyGate = new HardwareSafetyGateService(validator);
  const kobraSpecs = resolvePrinterHardwareSpecs('anycubic', 'kobra-x');

  it('scales default process line widths proportionally for 0.6mm nozzle and caps multi-spool volumetric speeds', async () => {
    const builders = (await import(
      pathToFileURL(path.resolve(__dirname, '../../../slicer-worker/profile-builders.mjs')).href
    )) as {
      buildOrcaProfiles: (payload: Record<string, unknown>) => {
        machine: Record<string, unknown>;
        process: Record<string, unknown>;
        filaments: Array<Record<string, unknown>>;
      };
    };

    const res = builders.buildOrcaProfiles({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      buildVolumeMm: { x: 260, y: 260, z: 260 },
      settings: {
        materialCode: 'PLA',
        elegooProfiles: {
          machine: { nozzle_diameter: 0.6 },
          filament: { filament_max_volumetric_speed: '28' },
        },
        projectFilaments: [
          { id: 1, material: 'PLA', colorHex: '#00AE42', nozzleTemp: 210, bedTemp: 60 },
          {
            id: 2,
            material: 'PETG',
            colorHex: '#FF0000',
            nozzleTemp: 240,
            firstNozzleTemp: 245,
            bedTemp: 75,
            maxVolSpeed: 30,
          },
        ],
      },
    });

    expect(res.machine.printer_model).toBe('Anycubic Kobra X');
    expect(res.process.line_width).toBe('0.63');
    expect(res.process.initial_layer_line_width).toBe('0.75');
    // Both spools must be capped to Kobra X 15 mm³/s ceiling
    expect(res.filaments[0].filament_max_volumetric_speed).toEqual(['15']);
    expect(res.filaments[1].filament_max_volumetric_speed).toEqual(['15']);
    // Slot 2 preserves its own material & first-layer temperature delta!
    expect(res.filaments[1].filament_type).toEqual(['PETG']);
    expect(res.filaments[1].nozzle_temperature).toEqual(['240']);
    expect(res.filaments[1].nozzle_temperature_initial_layer).toEqual(['245']);
  });

  it('FirmwareCapabilityRegistry translates Kobra X SET_PRESSURE_ADVANCE -> M900 K and marks M486/G2 as unverified', () => {
    const rawKlipper = [
      'G9111 bedTemp=60 extruderTemp=205',
      'SET_PRESSURE_ADVANCE ADVANCE=0.042',
      'M204 P2500 T4000',
      'EXCLUDE_OBJECT_START NAME=part1',
      'G2 X50 Y50 I10 J0 E1.2',
      'M486 S0',
    ].join('\n');

    const tr = translateGcodeForFirmwareDialect(rawKlipper, 'anycubic', 'kobra-x');
    expect(tr.gcodeText).toContain('M900 K0.042');
    expect(tr.gcodeText).not.toMatch(/^SET_PRESSURE_ADVANCE/m);
    expect(tr.gcodeText).toContain('M204 S2500');
    expect(tr.translations).toEqual([
      { from: 'SET_PRESSURE_ADVANCE', to: 'M900', count: 1 },
      { from: 'M204 P', to: 'M204 S', count: 1 },
    ]);

    const audit = auditGcodeFirmwareCompatibility(tr.gcodeText, 'anycubic', 'kobra-x');
    expect(audit.supportedCommands).toContain('G9111');
    expect(audit.supportedCommands).toContain('M900');
    expect(audit.supportedCommands).toContain('M204');
    expect(audit.supportedCommands).toContain('EXCLUDE_OBJECT_START');
    expect(audit.unverifiedCommands).toContain('G2');
    expect(audit.unverifiedCommands).toContain('M486');
  });

  it('EffectiveConfigPipeline verifies executed G-code commands and catches silent temperature overwrites', () => {
    const overwrittenGcode = [
      'G9111 bedTemp=60 extruderTemp=220',
      'M900 K0.04',
      'G1 X50 Y50 Z0.2 E1.0',
      ';CONFIG_BLOCK_START',
      '; nozzle_temperature = 220',
      '; layer_height = 0.2',
      '; wall_loops = 3',
      '; filament_flow_ratio = 0.96',
      ';CONFIG_BLOCK_END',
    ].join('\n');

    const bad = verifyEffectiveGcodeConfiguration({
      requested: { nozzleTemp: 205, bedTemp: 60, layerHeightMm: 0.2, wallLoops: 3, flowRatio: 0.96 },
      resolved: { nozzle_temperature: 205, bed_temperature: 60 },
      gcodeText: overwrittenGcode,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
    });
    expect(bad.verified).toBe(false);
    expect(bad.discrepancies.some((d) => d.parameter === 'nozzle_temperature')).toBe(true);

    const goodGcode = overwrittenGcode.replace(/220/g, '205');
    const good = verifyEffectiveGcodeConfiguration({
      requested: { nozzleTemp: 205, bedTemp: 60, layerHeightMm: 0.2, wallLoops: 3, flowRatio: 0.96 },
      resolved: { nozzle_temperature: 205, bed_temperature: 60 },
      gcodeText: goodGcode,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
    });
    expect(good.verified).toBe(true);
    expect(good.executedCommands.nozzleTempsC).toEqual([205]);
    expect(good.executedCommands.bedTempsC).toEqual([60]);
    expect(good.executedCommands.pressureAdvanceK).toEqual([0.04]);
  });

  it('3-Tier Safety Gate does NOT reject preset nominal flow > max_volumetric_speed when Orca cap keeps effective flow safe', () => {
    // 0.2mm * 0.45mm * 300mm/s = 27 mm³/s nominal > 24 mm³/s Kobra X ceiling,
    // BUT filament_max_volumetric_speed = 12 mm³/s instructs OrcaSlicer to clamp effective speed!
    const settings = slicerSettingsSchema.parse({
      materialCode: 'PLA',
      layerHeightMm: 0.2,
      nozzleTemp: 210,
      bedTemp: 60,
      printSpeedMmS: 300,
      elegooProfiles: {
        machine: { nozzle_diameter: 0.4 },
        process: { layer_height: 0.2, line_width: 0.45, sparse_infill_speed: 300 },
        filament: { filament_max_volumetric_speed: 12 },
      },
    });

    const report = safetyGate.evaluateFull({
      settings,
      specs: kobraSpecs,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
    });
    expect(report.safe).toBe(true);
    expect(report.blocked).toBe(false);
    expect(report.volumetricBreakdown.presetNominalVolumetricMm3S).toBe(27);
    expect(report.volumetricBreakdown.cappedByOrca).toBe(true);
    expect(report.volumetricBreakdown.orcaEffectiveVolumetricMm3S).toBe(12);
    expect(report.volumetricBreakdown.physicalAchievableMm3S).toBeNull();
  });

  it('3-Tier Safety Gate blocks unsafe layer_height/nozzle ratio, dangerous custom layerActions, and unsafe .3mf embedded G-code', () => {
    const badSettings = slicerSettingsSchema.parse({
      layerHeightMm: 0.4,
      elegooProfiles: { machine: { nozzle_diameter: 0.4 }, process: { layer_height: 0.4 } },
      layerActions: [{ layer: 5, type: 'custom', gcode: 'SAVE_CONFIG' }],
    });
    const bad3mf = buildSynthetic3mfZip([
      {
        name: 'Metadata/plate_1.gcode',
        text: 'G90\nG9111 bedTemp=60 extruderTemp=340\nG2 X300 Y300 I5 J0 E1.0\n',
      },
    ]);

    const report = safetyGate.evaluateFull({
      settings: badSettings,
      specs: kobraSpecs,
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      artifact: { filename: 'bad_test.3mf', content: bad3mf },
    });
    expect(report.safe).toBe(false);
    expect(report.blocked).toBe(true);
    expect(report.findings.some((f) => f.code === 'LAYER_HEIGHT_EXCEEDS_NOZZLE_RATIO')).toBe(true);
    expect(report.findings.some((f) => f.code === 'DANGEROUS_LAYER_ACTION_GCODE')).toBe(true);
    expect(report.finalGcodeValidation?.safe).toBe(false);
    expect(report.finalGcodeValidation?.violations.some((v) => v.includes('340°C'))).toBe(true);
    expect(report.finalGcodeValidation?.violations.some((v) => v.includes('exceeds build volume'))).toBe(
      true,
    );
  });

  it('QueueService enforces backend safety gate on enqueue, assignPrinter, and dispatch (blocking dangerous & cross-brand G-code)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'badee-p1-queue-'));
    const elegooFile = path.join(tmpDir, 'elegoo_job.gcode');
    await fs.writeFile(
      elegooFile,
      '; badee_target_brand = elegoo\n; badee_target_model = cc1\nG90\nM729\nG1 X50 Y50 Z0.2 E1.0\n',
      'utf8',
    );

    const kobraPrinter = {
      id: 'p_kobra',
      name: 'Kobra X #1',
      brand: 'anycubic',
      model: 'kobra-x',
      hardwareSpecs: null,
      bedStatus: 'clean',
      isEnabled: true,
    };

    const prismaMock = {
      printer: {
        findUnique: vi.fn().mockResolvedValue(kobraPrinter),
      },
      printJob: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'j_cross',
          printerId: null,
          filename: 'elegoo_job.gcode',
          storagePath: elegooFile,
          status: 'queued',
        }),
        create: vi.fn(),
        update: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const uploadMock = vi.fn();
    const registryMock = Object.assign(new EventEmitter(), {
      getDriver: vi.fn().mockReturnValue({
        getState: () => ({ connectionState: 'connected', workState: 'idle' }),
        uploadAndPrint: uploadMock,
      }),
    });
    const spoolsMock = { deductFilamentGrams: vi.fn() };
    const queue = new QueueService(
      prismaMock as never,
      registryMock as never,
      spoolsMock as never,
      undefined,
      validator,
    );

    try {
      // 1. enqueue blocks dangerous G9111 over-temp + M104 SNaN
      await expect(
        queue.enqueue({
          printerId: 'p_kobra',
          filename: 'bad.gcode',
          gcodeText: 'G9111 bedTemp=60 extruderTemp=400\nM104 SNaN\n',
        }),
      ).rejects.toThrow(/blocked by backend safety gate/i);

      // 2. assignPrinter blocks reassigning Elegoo G-code to Kobra X
      await expect(queue.assignPrinter('j_cross', { printerId: 'p_kobra' })).rejects.toThrow(
        /blocked by backend safety gate/i,
      );

      // 3. dispatch blocks sending Elegoo G-code to Kobra X BEFORE transaction/driver upload
      await expect(queue.dispatch('j_cross', { printerId: 'p_kobra', slotIndex: 0 })).rejects.toThrow(
        /blocked by backend safety gate/i,
      );
      expect(uploadMock).not.toHaveBeenCalled();
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
