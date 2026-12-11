import * as dgram from 'node:dgram';
import * as net from 'node:net';

export const FLASHFORGE_DISCOVERY_PORT_NEW = 48899;
export const FLASHFORGE_DISCOVERY_PORT_LEGACY = 19000;
export const FLASHFORGE_DISCOVERY_LISTEN_PORT = 18007;
export const FLASHFORGE_TCP_PORT = 8899;
export const FLASHFORGE_DISCOVERY_MIN_BINARY_LEN = 0xc4;
export const FLASHFORGE_DISCOVERY_SN_OFFSET = 0x92;

export const FLASHFORGE_DISCOVERY_PROBE_48899 = Buffer.from([
  0x77, 0x77, 0x77, 0x2e, 0x75, 0x73, 0x72, 0x22, 0x65, 0x36, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00,
]);

const SERIAL_CANDIDATE_KEYS = [
  'serialNumber',
  'sn',
  'SN',
  'printerSn',
  'machineSn',
  'deviceSn',
  'serial',
  'serial_number',
] as const;

function asPlainObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

/**
 * Builds the 16-byte legacy FlashForge `:19000` discovery probe packet
 * (`<4-byte client IPv4> + "FP" + 10 zero bytes`).
 */
export function buildFlashForgeLegacy19000Probe(localIp?: string): Buffer {
  const buf = Buffer.alloc(16, 0);
  const parts = localIp?.trim().split('.') ?? [];
  const octets = parts.length === 4 ? parts.map((p) => Number(p)) : [];
  const validOctets = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);

  if (validOctets) {
    buf[0] = octets[0];
    buf[1] = octets[1];
    buf[2] = octets[2];
    buf[3] = octets[3];
  } else {
    buf[0] = 0xc0;
    buf[1] = 0xa8;
    buf[2] = 0x00;
    buf[3] = 0xde;
  }

  buf[4] = 0x46; // 'F'
  buf[5] = 0x50; // 'P'
  return buf;
}

/**
 * Reads a null-terminated printable ASCII string from a binary discovery buffer.
 */
export function trimNullTerminatedAscii(buf: Buffer, offset: number, maxLen: number): string {
  if (offset < 0 || offset >= buf.length || maxLen <= 0) return '';
  const end = Math.min(buf.length, offset + maxLen);
  let out = '';
  for (let i = offset; i < end; i++) {
    const byte = buf[i];
    if (byte === 0x00) break;
    if (byte >= 0x20 && byte <= 0x7e) {
      out += String.fromCharCode(byte);
    }
  }
  return out.trim();
}

/**
 * Parses a FlashForge UDP discovery response packet (`:48899`/`:18007` binary struct
 * or shorter legacy UTF-8/ASCII discovery reply).
 */
export function parseFlashForgeUdpReply(
  rawBuf: Buffer,
): { name: string | null; serialNumber: string | null } | null {
  if (rawBuf.length < 4) return null;

  if (rawBuf.length >= FLASHFORGE_DISCOVERY_MIN_BINARY_LEN) {
    const name = trimNullTerminatedAscii(rawBuf, 0x00, 128) || null;
    const snCandidate = trimNullTerminatedAscii(rawBuf, FLASHFORGE_DISCOVERY_SN_OFFSET, 32);
    const serialNumber = /^[A-Za-z0-9_-]{4,32}$/.test(snCandidate) ? snCandidate : null;
    if (name || serialNumber) {
      return { name, serialNumber };
    }
  }

  const text = rawBuf.toString('utf8').replace(/\0+/g, '\n').trim();
  const explicitSnMatch = /(?:^|[\r\n\s])SN\s*:\s*([A-Za-z0-9_-]{4,32})/i.exec(text);
  const isCreatorOrFf = /flashforge|creator|adventurer|ad5x|ad5m|c5p/i.test(text);
  if (!isCreatorOrFf && rawBuf.length < 128 && !explicitSnMatch) {
    return null;
  }

  const cleanTokens = text
    .split(/[\r\n\t]+|\s{2,}/)
    .map((t) => t.replace(/[^\x20-\x7e]/g, '').trim())
    .filter((t) => t.length >= 2);

  const name =
    cleanTokens.find((t) => /creator|flashforge|adventurer|ad5/i.test(t)) ?? cleanTokens[0] ?? null;

  const serialNumber =
    explicitSnMatch?.[1]?.trim() ??
    cleanTokens.find(
      (t) =>
        /^[A-Z0-9]{8,24}$/i.test(t) &&
        /\d/.test(t) &&
        !/^\d+$/.test(t) &&
        !t.includes(':') &&
        !t.includes('.'),
    ) ??
    null;

  return {
    name: name ? name.slice(0, 64) : null,
    serialNumber,
  };
}

/**
 * Extracts `SN: ...` or `Serial Number: ...` from a FlashForge TCP `:8899` `~M115` reply.
 */
export function parseFlashForgeM115Serial(raw: string): string | null {
  const match = /(?:^|\r?\n)\s*(?:SN|Serial\s*Number)\s*:\s*([A-Za-z0-9_-]{4,32})/i.exec(raw);
  return match?.[1]?.trim() || null;
}

/**
 * Extracts a FlashForge serial number from JSON responses (`/product`, `/detail`, etc.)
 * across root and nested `detail` / `data` / `product` objects.
 */
export function extractFlashForgeSerialFromJson(raw: unknown): string | null {
  const root = asPlainObject(raw);
  if (!root) return null;

  const candidates = [
    root,
    asPlainObject(root.detail),
    asPlainObject(root.data),
    asPlainObject(root.product),
  ];

  for (const obj of candidates) {
    if (!obj) continue;
    for (const key of SERIAL_CANDIDATE_KEYS) {
      const val = obj[key];
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed) return trimmed;
      }
    }
  }

  return null;
}

function subnetBroadcastForIp(ip: string): string | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (nums[0] === 127) return null;
  return `${nums[0]}.${nums[1]}.${nums[2]}.255`;
}

/**
 * Directly probes a FlashForge printer IP via UDP discovery (`:48899` with `:18007` listener
 * and legacy `:19000`) to recover its Serial Number and device name.
 */
export function probeFlashForgeUdpSerial(
  ip: string,
  opts?: { timeoutMs?: number; listenPort?: number; portNew?: number; portLegacy?: number },
): Promise<{ serialNumber: string | null; name: string | null }> {
  const timeoutMs = opts?.timeoutMs ?? 1_200;
  const listenPort = opts?.listenPort ?? FLASHFORGE_DISCOVERY_LISTEN_PORT;
  const portNew = opts?.portNew ?? FLASHFORGE_DISCOVERY_PORT_NEW;
  const portLegacy = opts?.portLegacy ?? FLASHFORGE_DISCOVERY_PORT_LEGACY;

  return new Promise((resolve) => {
    let finished = false;
    let bestName: string | null = null;
    let activeSocket: dgram.Socket | null = null;

    const finish = (serialNumber: string | null, name: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (activeSocket) {
        try {
          activeSocket.close();
        } catch {
          /* ignore */
        }
        activeSocket = null;
      }
      resolve({ serialNumber, name: name ?? bestName });
    };

    const timer = setTimeout(() => finish(null, bestName), timeoutMs);

    const sendProbes = (sock: dgram.Socket) => {
      const legacyProbe = buildFlashForgeLegacy19000Probe();
      sock.send(FLASHFORGE_DISCOVERY_PROBE_48899, portNew, ip, () => {});
      sock.send(legacyProbe, portLegacy, ip, () => {});

      const broadcastIp = subnetBroadcastForIp(ip);
      if (broadcastIp) {
        try {
          sock.setBroadcast(true);
          sock.send(FLASHFORGE_DISCOVERY_PROBE_48899, portNew, broadcastIp, () => {});
          sock.send(legacyProbe, portLegacy, '225.0.0.9', () => {});
        } catch {
          /* ignore broadcast permission errors */
        }
      }
    };

    const attachSocket = (bindPort: number, allowFallback: boolean) => {
      if (finished) return;
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      activeSocket = sock;

      sock.on('message', (msg, rinfo) => {
        if (rinfo.address !== ip && !(ip === '127.0.0.1' && rinfo.address === '127.0.0.1')) {
          return;
        }
        const parsed = parseFlashForgeUdpReply(msg);
        if (!parsed) return;
        if (parsed.name && !bestName) bestName = parsed.name;
        if (parsed.serialNumber) {
          finish(parsed.serialNumber, parsed.name);
        }
      });

      sock.on('error', () => {
        if (activeSocket === sock) activeSocket = null;
        try {
          sock.close();
        } catch {
          /* ignore */
        }
        if (allowFallback && !finished) {
          attachSocket(0, false);
        } else {
          finish(null, bestName);
        }
      });

      sock.bind(bindPort, () => {
        if (finished) {
          try {
            sock.close();
          } catch {
            /* ignore */
          }
          return;
        }
        sendProbes(sock);
      });
    };

    attachSocket(listenPort, listenPort !== 0);
  });
}

/**
 * Directly queries FlashForge legacy TCP `:8899` (`~M601 S1` -> `~M115`) to read `SN:`.
 */
export function probeFlashForgeTcp8899Serial(
  ip: string,
  opts?: { timeoutMs?: number; port?: number },
): Promise<string | null> {
  const timeoutMs = opts?.timeoutMs ?? 1_200;
  const port = opts?.port ?? FLASHFORGE_TCP_PORT;

  return new Promise((resolve) => {
    let finished = false;
    let m115Sent = false;
    let acc = '';
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const sock = new net.Socket();

    const finish = (sn: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(overallTimer);
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(sn);
    };

    const sendM115 = () => {
      if (finished || m115Sent) return;
      m115Sent = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      try {
        sock.write('~M115\r\n');
      } catch {
        finish(null);
      }
    };

    const overallTimer = setTimeout(() => finish(parseFlashForgeM115Serial(acc)), timeoutMs);
    sock.setTimeout(timeoutMs);

    sock.on('connect', () => {
      try {
        sock.write('~M601 S1\r\n');
      } catch {
        finish(null);
        return;
      }
      fallbackTimer = setTimeout(sendM115, 200);
    });

    sock.on('data', (chunk) => {
      if (acc.length < 8192) {
        acc += chunk.toString('utf8');
        if (acc.length > 8192) acc = acc.slice(0, 8192);
      }
      if (!m115Sent && /Control Success|CMD M601|\bok\b/i.test(acc)) {
        sendM115();
      }
      const sn = parseFlashForgeM115Serial(acc);
      if (sn) {
        try {
          sock.write('~M602\r\n');
        } catch {
          /* ignore */
        }
        finish(sn);
      }
    });

    sock.on('timeout', () => finish(parseFlashForgeM115Serial(acc)));
    sock.on('error', () => finish(parseFlashForgeM115Serial(acc)));
    sock.on('close', () => finish(parseFlashForgeM115Serial(acc)));

    sock.connect(port, ip);
  });
}

/**
 * Concurrently runs UDP (`:48899`/`:19000`) and TCP (`:8899` `~M115`) probes against `ip`,
 * resolving immediately as soon as either source yields a valid Serial Number.
 */
export function discoverFlashForgeSerialNumber(
  ip: string,
  opts?: {
    timeoutMs?: number;
    tcpPort?: number;
    udpListenPort?: number;
    udpPortNew?: number;
    udpPortLegacy?: number;
  },
): Promise<{ serialNumber: string | null; source: 'udp' | 'tcp-8899' | null; name: string | null }> {
  const timeoutMs = opts?.timeoutMs ?? 1_500;

  return new Promise((resolve) => {
    let settled = false;
    let remaining = 2;
    let bestName: string | null = null;

    const finish = (result: {
      serialNumber: string | null;
      source: 'udp' | 'tcp-8899' | null;
      name: string | null;
    }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    void probeFlashForgeUdpSerial(ip, {
      timeoutMs,
      listenPort: opts?.udpListenPort,
      portNew: opts?.udpPortNew,
      portLegacy: opts?.udpPortLegacy,
    })
      .then((udpRes) => {
        if (udpRes.name) bestName = udpRes.name;
        if (udpRes.serialNumber) {
          finish({ serialNumber: udpRes.serialNumber, source: 'udp', name: bestName });
          return;
        }
        remaining--;
        if (remaining === 0) {
          finish({ serialNumber: null, source: null, name: bestName });
        }
      })
      .catch(() => {
        remaining--;
        if (remaining === 0) {
          finish({ serialNumber: null, source: null, name: bestName });
        }
      });

    void probeFlashForgeTcp8899Serial(ip, {
      timeoutMs,
      port: opts?.tcpPort,
    })
      .then((tcpSn) => {
        if (tcpSn) {
          finish({ serialNumber: tcpSn, source: 'tcp-8899', name: bestName });
          return;
        }
        remaining--;
        if (remaining === 0) {
          finish({ serialNumber: null, source: null, name: bestName });
        }
      })
      .catch(() => {
        remaining--;
        if (remaining === 0) {
          finish({ serialNumber: null, source: null, name: bestName });
        }
      });
  });
}
