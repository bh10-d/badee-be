import { createCipheriv } from 'crypto';
import { describe, expect, it } from 'vitest';
import { ElegooCc1Driver } from '../../../elegoo/drivers/cc1/cc1.driver';
import { ElegooCc2Driver } from '../../../elegoo/drivers/cc2/cc2.driver';
import { AnycubicKobraXDriver, computeAnycubicCtrlSign, decryptAnycubicCtrlInfo } from './kobra-x.driver';

describe('Anycubic Kobra X LAN Mode /ctrl handshake', () => {
  const token = '0123456789abcdeffedcba9876543210';

  it('computes deterministic MD5 signature for POST /ctrl', () => {
    const sig = computeAnycubicCtrlSign(token, '1700000000000', 'ab12cd');
    expect(sig).toMatch(/^[a-f0-9]{32}$/);
    expect(sig).toBe(computeAnycubicCtrlSign(token, '1700000000000', 'ab12cd'));
  });

  it('decrypts AES-128-CBC /ctrl credentials blob using token[16:32]', () => {
    const key = Buffer.from(token.slice(16, 32), 'utf8');
    const ivToken = 'abcdef1234567890';
    const iv = Buffer.from(ivToken, 'utf8');
    const plain = JSON.stringify({
      broker: 'mqtts://192.168.10.207:9883',
      username: 'lan-user',
      password: 'lan-password',
      deviceId: 'kobra-x-20030',
    });

    const cipher = createCipheriv('aes-128-cbc', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64');

    const result = decryptAnycubicCtrlInfo(encrypted, token, ivToken);
    expect(result).toEqual({
      broker: 'mqtts://192.168.10.207:9883',
      username: 'lan-user',
      password: 'lan-password',
      deviceId: 'kobra-x-20030',
      clientCertPem: undefined,
      clientKeyPem: undefined,
    });
  });

  it('detects 0 boxes (1 external), 1 ACE box (4 slots), and 2 ACE boxes (8 slots) dynamically on Kobra X', () => {
    const driver = new AnycubicKobraXDriver({
      printerId: 'kx-1',
      brand: 'anycubic',
      model: 'kobra-x',
      ip: '192.0.2.10',
      credentials: {},
    });

    // Empty box array -> built-in 4-in-1 Kobra X hub (4 slots, detectedBoxes = 0)
    driver.processTelemetryMessage('anycubic/test/multiColorBox/report', {
      data: { multi_color_box: [] },
    });
    expect(driver.getState().filamentRack?.totalSlots).toBe(4);
    expect(driver.getState().filamentRack?.detectedBoxes).toBe(0);
    expect(driver.getState().filamentSlots).toHaveLength(4);

    // 1 ACE Pro box -> 4 slots
    driver.processTelemetryMessage('anycubic/test/multiColorBox/report', {
      data: {
        multi_color_box: [
          {
            id: 0,
            loaded_slot: 1,
            slots: [
              { index: 0, type: 'PLA', color: [255, 0, 0], status: 5 },
              { index: 1, type: 'PETG', color: [0, 255, 0], status: 5 },
            ],
          },
        ],
      },
    });
    expect(driver.getState().filamentRack?.totalSlots).toBe(4);
    expect(driver.getState().filamentRack?.detectedBoxes).toBe(1);
    expect(driver.getState().filamentSlots?.[0]).toMatchObject({
      slot: 1,
      label: 'A1',
      material: 'PLA',
      colorHex: '#ff0000',
    });
    expect(driver.getState().filamentSlots?.[1]).toMatchObject({
      slot: 2,
      label: 'A2',
      status: 'active',
      material: 'PETG',
    });

    // 2 chained ACE Pro boxes -> 8 slots (A1..A4, B1..B4)
    driver.processTelemetryMessage('anycubic/test/multiColorBox/report', {
      data: {
        multi_color_box: [
          { id: 0, loaded_slot: 0, slots: [{ index: 0, type: 'PLA', color: [10, 20, 30], status: 5 }] },
          { id: 1, loaded_slot: -1, slots: [{ index: 2, type: 'TPU', color: [255, 165, 0], status: 5 }] },
        ],
      },
    });
    expect(driver.getState().filamentRack?.totalSlots).toBe(8);
    expect(driver.getState().filamentRack?.detectedBoxes).toBe(2);
    expect(driver.getState().filamentSlots?.[6]).toMatchObject({
      slot: 7,
      label: 'B3',
      boxId: 1,
      material: 'TPU',
    });
  });

  it('reports honest slot defaults for Elegoo CC1 and parses optional Canvas telemetry on CC2', () => {
    const cc1 = new ElegooCc1Driver({
      printerId: 'cc1-1',
      brand: 'elegoo',
      model: 'cc1',
      ip: '192.0.2.11',
      credentials: {},
    });
    expect(cc1.getCapabilities().multiMaterial).toBe(false);
    expect(cc1.getState().filamentRack?.totalSlots).toBe(1);

    const cc2 = new ElegooCc2Driver({
      printerId: 'cc2-1',
      brand: 'elegoo',
      model: 'cc2',
      ip: '192.0.2.12',
      credentials: {},
    });
    expect(cc2.getState().filamentRack?.totalSlots).toBe(1);
    expect(cc2.getState().filamentRack?.supportsSlotEdit).toBe(false);

    cc2.processStatusDelta({
      canvas: [
        {
          id: 0,
          loaded_slot: 0,
          slots: [
            { type: 'PLA+', color: [22, 119, 255] },
            { type: 'PETG', color: [16, 185, 129] },
          ],
        },
      ],
    });
    expect(cc2.getState().filamentRack?.totalSlots).toBe(4);
    expect(cc2.getState().filamentRack?.detectedBoxes).toBe(1);
    expect(cc2.getState().filamentSlots?.[0]).toMatchObject({
      label: 'A1',
      material: 'PLA+',
      status: 'active',
    });
  });
});
