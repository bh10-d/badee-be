import { createDecipheriv, createHash } from 'crypto';
import type { UnifiedPrinterState } from '../../../core/printer-driver.interface';

export const KOBRA_X_MAX_NOZZLE_TEMP = 300;
export const KOBRA_X_MAX_BED_TEMP = 110;

/** Known Anycubic Kobra X MQTT status/result codes from real firmware reports. */
export const ANYCUBIC_RESULT_CODES: Record<number, { level: 'info' | 'warn'; label: string }> = {
  10401: { level: 'info', label: 'Print paused by user' },
  10601: { level: 'info', label: 'Print stopped by user' },
  10901: { level: 'warn', label: 'Axis not homed — click Home before moving' },
};

export interface AnycubicCtrlCredentials {
  broker?: string;
  username?: string;
  password?: string;
  deviceId?: string;
  clientCertPem?: string;
  clientKeyPem?: string;
}

export interface KobraXCredentials {
  lanToken?: string;
  mqttUsername?: string;
  mqttPassword?: string;
  deviceId?: string;
  modelId?: string;
  clientCertPem?: string;
  clientKeyPem?: string;
}

export interface KobraXRackBox {
  order: number;
  boxId: number;
  slots: Array<{
    localIndex: number;
    material: string;
    colorHex: string;
    status: 'empty' | 'loaded' | 'active';
  }>;
}

/**
 * Computes Anycubic LAN Mode `/ctrl` request signature:
 * `md5(md5(token[0:16]) + ts + nonce)` (lowercase hex).
 */
export function computeAnycubicCtrlSign(token: string, ts: string, nonce: string): string {
  const signKey = token.slice(0, 16);
  const inner = createHash('md5').update(signKey, 'utf8').digest('hex');
  return createHash('md5').update(`${inner}${ts}${nonce}`, 'utf8').digest('hex');
}

/**
 * Decrypts Anycubic LAN Mode `/ctrl` AES-128-CBC response (`data.info`) using `token[16:32]`
 * as the 16-byte AES key and `data.token` as IV source.
 */
export function decryptAnycubicCtrlInfo(
  encryptedInfo: string,
  baseToken: string,
  ivToken?: string,
): AnycubicCtrlCredentials | null {
  if (!encryptedInfo || baseToken.length < 32) return null;
  const key = Buffer.from(baseToken.slice(16, 32), 'utf8');
  const ivCandidates: Buffer[] = [];
  if (ivToken && ivToken.length >= 16) {
    ivCandidates.push(Buffer.from(ivToken.slice(0, 16), 'utf8'));
    ivCandidates.push(Buffer.from(ivToken.slice(-16), 'utf8'));
    ivCandidates.push(createHash('md5').update(ivToken, 'utf8').digest());
  }
  ivCandidates.push(Buffer.from(baseToken.slice(0, 16), 'utf8'));
  ivCandidates.push(key);
  ivCandidates.push(Buffer.alloc(16, 0));

  const encodings: Array<'base64' | 'hex'> = ['base64', 'hex'];

  for (const enc of encodings) {
    let cipherBuf: Buffer;
    try {
      cipherBuf = Buffer.from(encryptedInfo, enc);
      if (cipherBuf.length === 0 || cipherBuf.length % 16 !== 0) continue;
    } catch {
      continue;
    }

    for (const iv of ivCandidates) {
      if (iv.length !== 16) continue;
      try {
        const decipher = createDecipheriv('aes-128-cbc', key, iv);
        const plain = Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString('utf8');
        const parsed = JSON.parse(plain) as Record<string, unknown>;
        return {
          broker: typeof parsed.broker === 'string' ? parsed.broker : undefined,
          username: typeof parsed.username === 'string' ? parsed.username : undefined,
          password: typeof parsed.password === 'string' ? parsed.password : undefined,
          deviceId:
            typeof parsed.deviceId === 'string'
              ? parsed.deviceId
              : typeof parsed.device_id === 'string'
                ? parsed.device_id
                : undefined,
          clientCertPem:
            typeof parsed.cert === 'string'
              ? parsed.cert
              : typeof parsed.clientCert === 'string'
                ? parsed.clientCert
                : undefined,
          clientKeyPem:
            typeof parsed.key === 'string'
              ? parsed.key
              : typeof parsed.clientKey === 'string'
                ? parsed.clientKey
                : undefined,
        };
      } catch {
        /* try next IV/encoding candidate */
      }
    }
  }
  return null;
}

/** Rebuilds unified multi-slot ACE Pro / direct 4-port snapshot and slot routing map. */
export function rebuildKobraXRackSnapshot(
  rackBoxes: Map<number, KobraXRackBox>,
  slotRouting: Map<number, { boxId: number; localIndex: number }>,
): {
  filamentSlots: NonNullable<UnifiedPrinterState['filamentSlots']>;
  filamentRack: NonNullable<UnifiedPrinterState['filamentRack']>;
} {
  const ordered = Array.from(rackBoxes.values()).sort((a, b) => a.order - b.order);
  slotRouting.clear();
  if (ordered.length === 0) {
    for (let i = 0; i < 4; i++) {
      slotRouting.set(i + 1, { boxId: -1, localIndex: i });
    }
    return {
      filamentSlots: [1, 2, 3, 4].map((n) => ({
        slot: n,
        label: `A${n}`,
        boxId: -1,
        material: n === 1 ? 'PLA' : 'Empty',
        colorHex: n === 1 ? '#1677ff' : '#3f4451',
        status: n === 1 ? ('active' as const) : ('empty' as const),
      })),
      filamentRack: {
        detectedBoxes: 0,
        totalSlots: 4,
        supportsSlotEdit: true,
        source: 'telemetry',
        note: '4 cổng trực tiếp trên đầu in Kobra X (chưa gắn thêm ACE Pro ngoài)',
      },
    };
  }

  const boxLetters = ['A', 'B', 'C', 'D'];
  const allSlots: NonNullable<UnifiedPrinterState['filamentSlots']> = [];
  let globalSlot = 1;
  for (let bIdx = 0; bIdx < ordered.length; bIdx++) {
    const box = ordered[bIdx];
    const prefix = boxLetters[bIdx] ?? `M${bIdx + 1}`;
    for (const s of box.slots) {
      const slotNum = globalSlot++;
      slotRouting.set(slotNum, { boxId: box.boxId, localIndex: s.localIndex });
      allSlots.push({
        slot: slotNum,
        label: `${prefix}${s.localIndex + 1}`,
        boxId: box.boxId,
        material: s.material,
        colorHex: s.colorHex,
        status: s.status,
      });
    }
  }

  return {
    filamentSlots: allSlots,
    filamentRack: {
      detectedBoxes: ordered.length,
      totalSlots: allSlots.length,
      supportsSlotEdit: true,
      source: 'telemetry',
    },
  };
}
