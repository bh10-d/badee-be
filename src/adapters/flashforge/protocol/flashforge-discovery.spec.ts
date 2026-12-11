import { describe, expect, it, vi } from 'vitest';

const socketState = vi.hoisted(() => ({
  sentCommands: [] as string[],
  destroyed: false,
}));

vi.mock('node:net', async () => {
  const { EventEmitter } = await import('node:events');

  class MockSocket extends EventEmitter {
    setTimeout() {
      return this;
    }

    connect(_port: number, _host: string) {
      queueMicrotask(() => {
        this.emit('connect');
      });
      return this;
    }

    write(chunk: string | Uint8Array) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      socketState.sentCommands.push(text.trim());
      if (text.includes('M601')) {
        queueMicrotask(() => {
          this.emit('data', Buffer.from('CMD M601 Received.\r\nControl Success.\r\nok\r\n', 'utf8'));
        });
      } else if (text.includes('M115')) {
        queueMicrotask(() => {
          this.emit(
            'data',
            Buffer.from(
              'CMD M115 Received.\r\nMachine Type: FlashForge Creator 5 Pro\r\nSN: SNM2501001234\r\nok\r\n',
              'utf8',
            ),
          );
        });
      }
      return true;
    }

    destroy() {
      socketState.destroyed = true;
      return this;
    }
  }

  return { Socket: MockSocket };
});

import {
  buildFlashForgeLegacy19000Probe,
  extractFlashForgeSerialFromJson,
  FLASHFORGE_DISCOVERY_MIN_BINARY_LEN,
  FLASHFORGE_DISCOVERY_SN_OFFSET,
  parseFlashForgeM115Serial,
  parseFlashForgeUdpReply,
  probeFlashForgeTcp8899Serial,
} from './flashforge-discovery.util';

function makeBinaryDiscoveryPacket(opts: { size: number; name: string; serialNumber: string }): Buffer {
  const buf = Buffer.alloc(opts.size, 0);
  Buffer.from(opts.name, 'ascii').copy(buf, 0x00);
  Buffer.from(opts.serialNumber, 'ascii').copy(buf, FLASHFORGE_DISCOVERY_SN_OFFSET);
  return buf;
}

describe('flashforge-discovery.util', () => {
  it('builds 16-byte legacy :19000 probe with client IPv4 and FP magic bytes', () => {
    const buf = buildFlashForgeLegacy19000Probe('192.168.1.50');
    expect(buf.length).toBe(16);
    expect([...buf.subarray(0, 6)]).toEqual([192, 168, 1, 50, 0x46, 0x50]);

    const fallback = buildFlashForgeLegacy19000Probe();
    expect([...fallback.subarray(0, 6)]).toEqual([0xc0, 0xa8, 0x00, 0xde, 0x46, 0x50]);
  });

  it('parses 276-byte and 196-byte (0xC4) binary FlashForge UDP discovery packets', () => {
    const pkt276 = makeBinaryDiscoveryPacket({
      size: 276,
      name: 'FlashForge Creator 5 Pro',
      serialNumber: 'SNM2501001234',
    });
    expect(parseFlashForgeUdpReply(pkt276)).toEqual({
      name: 'FlashForge Creator 5 Pro',
      serialNumber: 'SNM2501001234',
    });

    const pkt196 = makeBinaryDiscoveryPacket({
      size: FLASHFORGE_DISCOVERY_MIN_BINARY_LEN,
      name: 'Creator 5',
      serialNumber: 'C5P99887766',
    });
    expect(parseFlashForgeUdpReply(pkt196)).toEqual({
      name: 'Creator 5',
      serialNumber: 'C5P99887766',
    });
  });

  it('parses legacy ASCII UDP discovery reply with SN: label', () => {
    const legacy = Buffer.from('FlashForge Creator 5 Pro\r\nSN: FF99887766\r\n', 'utf8');
    expect(parseFlashForgeUdpReply(legacy)).toEqual({
      name: 'FlashForge Creator 5 Pro',
      serialNumber: 'FF99887766',
    });
  });

  it('parses SN from multi-line TCP :8899 ~M115 output', () => {
    const m115 = [
      'CMD M115 Received.',
      'Machine Type: FlashForge Creator 5 Pro',
      'Machine Name: Workshop C5P',
      'Firmware: V2.7.5',
      'SN: SNM2501001234',
      'X: 256 Y: 256 Z: 256',
      'Tool Count: 4',
      'ok',
    ].join('\r\n');

    expect(parseFlashForgeM115Serial(m115)).toBe('SNM2501001234');
    expect(parseFlashForgeM115Serial('CMD M115 Received.\r\nok\r\n')).toBeNull();
  });

  it('extracts serial number across JSON envelope shapes and field aliases', () => {
    expect(extractFlashForgeSerialFromJson({ serialNumber: 'SN_ROOT' })).toBe('SN_ROOT');
    expect(extractFlashForgeSerialFromJson({ code: 0, detail: { sn: 'SN_DETAIL' } })).toBe('SN_DETAIL');
    expect(extractFlashForgeSerialFromJson({ code: 0, data: { machineSn: 'SN_DATA' } })).toBe('SN_DATA');
    expect(extractFlashForgeSerialFromJson({ product: { SN: 'SN_PRODUCT' } })).toBe('SN_PRODUCT');
    expect(extractFlashForgeSerialFromJson({ code: 0, detail: { serialNumber: '   ' } })).toBeNull();
    expect(extractFlashForgeSerialFromJson(null)).toBeNull();
  });

  it('probes TCP :8899 (~M601 S1 -> ~M115) and extracts SN using mocked Socket', async () => {
    socketState.sentCommands = [];
    socketState.destroyed = false;

    const sn = await probeFlashForgeTcp8899Serial('192.168.1.120', { timeoutMs: 1_500 });
    expect(sn).toBe('SNM2501001234');
    expect(socketState.sentCommands).toEqual(['~M601 S1', '~M115', '~M602']);
    expect(socketState.destroyed).toBe(true);
  });
});
