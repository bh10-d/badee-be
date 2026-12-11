import { describe, expect, it } from 'vitest';
import type { UnifiedPrinterState } from '../../core/printer-driver.interface';
import { parseBambuSsdpPacket, parseBambuTlsCert } from '../../discovery/lan-discovery.service';
import { BAMBU_MODELS, resolveBambuModelBySerial } from '../bambu-catalog';
import { packageGcodeIntoBambu3mf } from './bambu-3mf.util';
import {
  buildBambuCameraAuthPacket,
  buildMjpegAtomicPart,
  extractBambuCameraFrames,
} from './bambu-camera.util';
import { decodeBambuHmsList } from './bambu-hms.util';
import {
  mapSpeedModeToBambuLevel,
  mergeBambuTelemetry,
  normalizeBambuColorHex,
  parseBambuFanPercent,
} from './bambu-telemetry.util';

function baseState(): UnifiedPrinterState {
  return {
    printerId: 'p-bambu-1',
    brand: 'bambu',
    model: 'a1',
    ip: '192.168.10.64',
    serialNumber: '039899692800079',
    connectionState: 'connected',
    workState: 'idle',
    statusText: 'Idle',
    temperatures: {
      nozzle: { actual: 25, target: 0 },
      bed: { actual: 24, target: 0 },
      chamber: { actual: null },
    },
    print: null,
    fans: { model: null, aux: null, case: null },
    lightOn: false,
    camera: { available: false, streamUrl: null, protocol: 'none' },
    updatedAt: 0,
  };
}

describe('Bambu Lab 16-model catalog, LAN discovery, .gcode.3mf & AMS telemetry', () => {
  it('registers all 16 BambuStudio FDM models and resolves SN prefixes', () => {
    expect(BAMBU_MODELS.length).toBe(16);
    expect(resolveBambuModelBySerial('039899692800079')?.slug).toBe('a1');
    expect(resolveBambuModelBySerial('030123456789012')?.slug).toBe('a1-mini');
    expect(resolveBambuModelBySerial('01P00A123456789')?.slug).toBe('p1s');
    expect(resolveBambuModelBySerial('00M09A123456789')?.slug).toBe('x1c');
    expect(resolveBambuModelBySerial('09412A123456789')?.slug).toBe('h2d');
  });

  it('identifies Bambu Lab A1 from TLS :8883 certificate even when SSDP multicast is blocked', () => {
    const discovered = parseBambuTlsCert('192.168.10.64', {
      subject: { CN: '039899692800079' },
      issuer: { O: 'BBL Technologies Co., Ltd', CN: 'BBL CA' },
    });
    expect(discovered).toEqual({
      ip: '192.168.10.64',
      brand: 'bambu',
      model: 'a1',
      name: 'Bambu Lab A1 (0079)',
      serialNumber: '039899692800079',
      firmware: null,
      protocol: 'bambu-tls',
    });
  });

  it('merges live print state, temperatures, fan, light, and 4-slot AMS Lite trays', () => {
    const next = mergeBambuTelemetry(baseState(), {
      gcode_state: 'RUNNING',
      nozzle_temper: 214.6,
      nozzle_target_temper: 215,
      bed_temper: 60.1,
      bed_target_temper: 60,
      mc_percent: 42,
      layer_num: 58,
      total_layer_num: 140,
      mc_remaining_time: 23,
      subtask_name: 'plate_1_benchy.3mf',
      cooling_fan_speed: '12',
      lights_report: [{ node: 'chamber_light', mode: 'on' }],
      ams: {
        tray_now: '1',
        ams: [
          {
            id: '0',
            tray: [
              { id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF' },
              { id: '1', tray_type: 'PLA', tray_color: '1677FFFF' },
              { id: '2', tray_type: 'PETG', tray_color: '00AE42FF' },
              { id: '3', tray_type: '' },
            ],
          },
        ],
      },
    });

    expect(next.workState).toBe('printing');
    expect(next.fans.model).toBe(80);
    expect(next.lightOn).toBe(true);
    expect(next.filamentSlots).toHaveLength(4);
    expect(next.filamentSlots?.[1]).toMatchObject({
      slot: 2,
      label: 'A2',
      material: 'PLA',
      colorHex: '#1677FF',
      status: 'active',
    });
  });

  it('packages G-code into valid PKZIP .gcode.3mf and builds 80-byte camera auth packet', () => {
    const zip = packageGcodeIntoBambu3mf(Buffer.from('G28\nG1 X10 Y10 E1 F1200\n', 'utf8'));
    // PK\x03\x04 ZIP magic
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.includes(Buffer.from('Metadata/plate_1.gcode'))).toBe(true);
    expect(zip.includes(Buffer.from('Metadata/plate_1.gcode.md5'))).toBe(true);

    const auth = buildBambuCameraAuthPacket('12345678');
    expect(auth.length).toBe(80);
    expect(auth.readUInt32LE(0)).toBe(0x40);
    expect(auth.readUInt32LE(4)).toBe(0x3000);
    expect(auth.subarray(16, 20).toString('ascii')).toBe('bblp');
    expect(auth.subarray(48, 56).toString('ascii')).toBe('12345678');

    expect(mapSpeedModeToBambuLevel(160)).toBe('4');
    expect(parseBambuFanPercent('15')).toBe(100);
    expect(normalizeBambuColorHex('00AE42FF')).toBe('#00AE42');
  });

  it('parses Bambu SSDP notify packets and ignores M-SEARCH echo packets', () => {
    const echo =
      'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:2021\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n';
    expect(parseBambuSsdpPacket(echo, '192.168.10.21')).toBeNull();

    const notify = [
      'NOTIFY * HTTP/1.1',
      'Location: 192.168.10.64',
      'USN: 039899692800079',
      'DevName.bambu.com: A1 Workshop',
      'DevModel.bambu.com: N2S',
      'DevVersion.bambu.com: 01.04.00.00',
    ].join('\r\n');

    expect(parseBambuSsdpPacket(notify, '192.168.10.64')).toEqual({
      ip: '192.168.10.64',
      brand: 'bambu',
      model: 'a1',
      name: 'A1 Workshop',
      serialNumber: '039899692800079',
      firmware: '01.04.00.00',
      protocol: 'bambu-ssdp',
    });
  });

  it('demuxes coalesced non-mod4 Bambu :6000 frames without drops and terminates MJPEG parts immediately', () => {
    const makeFrame = (len: number, fillByte: number) => {
      const hdr = Buffer.alloc(16, 0);
      hdr.writeUInt32LE(len, 0);
      hdr.writeUInt32LE(0, 4);
      hdr.writeUInt32LE(1, 8);
      const jpeg = Buffer.alloc(len, fillByte);
      jpeg[0] = 0xff;
      jpeg[1] = 0xd8;
      jpeg[2] = 0xff;
      jpeg[len - 2] = 0xff;
      jpeg[len - 1] = 0xd9;
      return Buffer.concat([hdr, jpeg]);
    };

    // Exact non-mod4 lengths matching live A1 captures (mod4 = 2, 1, 3) + partial 4th frame
    const f1 = makeFrame(102, 0x11);
    const f2 = makeFrame(101, 0x22);
    const f3 = makeFrame(103, 0x33);
    const partial = makeFrame(120, 0x44).subarray(0, 40);

    const { frames, remaining } = extractBambuCameraFrames(Buffer.concat([f1, f2, f3, partial]));
    expect(frames).toHaveLength(3);
    expect(frames[0].length).toBe(102);
    expect(frames[1].length).toBe(101);
    expect(frames[2].length).toBe(103);
    expect(remaining.length).toBe(40);

    // Atomic MJPEG part must end immediately with \r\n--frame\r\n so Chrome paints with 0ms stall
    const part = buildMjpegAtomicPart(frames[0]);
    expect(part.subarray(part.length - 11).toString('ascii')).toBe('\r\n--frame\r\n');
  });

  it('decodes Bambu HMS alerts, print_error, skipped objects s_obj, chamber target & AMS humidity/temp', () => {
    const decoded = decodeBambuHmsList([{ attr: 0x07002000, code: 0x00020002 }], 0x05000001);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.code).toBe('0700-2000-0002-0002');
    expect(decoded[0]?.severity).toBe('error');
    expect(decoded[0]?.wikiUrl).toContain('0700_2000_0002_0002');
    expect(decoded[1]?.code).toBe('0x05000001');
    expect(decodeBambuHmsList([], 0)).toHaveLength(0);

    const next = mergeBambuTelemetry(baseState(), {
      chamber_temper: 42.3,
      chamber_target_temper: 55,
      s_obj: [101, 103],
      hms: [{ attr: 0x07002000, code: 0x00020002 }],
      ams: {
        tray_now: '0',
        ams: [
          {
            id: '0',
            humidity: '5',
            temp: '28.4',
            tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FF0000FF' }],
          },
        ],
      },
    });
    expect(next.temperatures.chamber.actual).toBe(42.3);
    expect(next.temperatures.chamber.target).toBe(55);
    expect(next.skippedObjectIds).toEqual([101, 103]);
    expect(next.hmsAlerts?.[0]?.code).toBe('0700-2000-0002-0002');
    expect(next.filamentRack?.humidityPct).toBe(18);
    expect(next.filamentRack?.tempC).toBe(28.4);
  });
});
