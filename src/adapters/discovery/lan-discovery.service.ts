import * as dgram from 'node:dgram';
import * as net from 'node:net';
import * as os from 'node:os';
import * as tls from 'node:tls';
import { Injectable, Logger } from '@nestjs/common';
import { isAllowedPrinterIp } from '../../common/network.util';
import { resolveBambuModelByIdOrSerial, resolveBambuModelBySerial } from '../bambu/bambu-catalog';
import { resolveFlashForgeModel } from '../flashforge/flashforge-catalog';
import {
  buildFlashForgeLegacy19000Probe,
  discoverFlashForgeSerialNumber,
  extractFlashForgeSerialFromJson,
  FLASHFORGE_DISCOVERY_LISTEN_PORT,
  FLASHFORGE_DISCOVERY_PORT_LEGACY,
  FLASHFORGE_DISCOVERY_PORT_NEW,
  FLASHFORGE_DISCOVERY_PROBE_48899,
  parseFlashForgeUdpReply,
} from '../flashforge/protocol/flashforge-discovery.util';

export interface DiscoveredPrinter {
  ip: string;
  brand: 'elegoo' | 'anycubic' | 'bambu' | 'flashforge';
  model: string;
  name: string;
  serialNumber: string | null;
  firmware: string | null;
  protocol:
    | 'sdcp-udp'
    | 'anycubic-lan-http'
    | 'bambu-ssdp'
    | 'bambu-tls'
    | 'flashforge-udp'
    | 'flashforge-http';
}

export interface LanDiscoveryResult {
  scannedSubnets: string[];
  durationMs: number;
  printers: DiscoveredPrinter[];
}

export interface LanDiscoveryOptions {
  /** Optional private IPv4 /24 prefix like "192.168.1" or "192.168.1.0/24". */
  subnet?: string;
  /** Discovery timeout in milliseconds (clamped 1000..5000). */
  timeoutMs?: number;
}

/**
 * Validates and normalizes an optional private RFC1918 /24 subnet prefix (e.g. "192.168.1").
 * Returns null if the subnet is invalid or not a private LAN range (prevents SSRF).
 */
export function normalizePrivateSubnet(raw: string): string | null {
  const cleaned = raw.trim().replace(/\/24$/, '');
  const parts = cleaned.split('.');
  if (parts.length !== 3 && parts.length !== 4) return null;
  const nums = parts.slice(0, 3).map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [a, b] = nums;
  // Strictly allow RFC1918 private LAN subnets only (10.x.x.x, 172.16-31.x.x, 192.168.x.x)
  const isRfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isRfc1918) return null;
  const prefix = `${nums[0]}.${nums[1]}.${nums[2]}`;
  if (!isAllowedPrinterIp(`${prefix}.10`)) return null;
  return prefix;
}

const VIRTUAL_IFACE_PATTERN =
  /vethernet|wsl|docker|hyper-v|vmware|virtualbox|vbox|tailscale|zerotier|hamachi|loopback|utun|br-/i;

/**
 * Auto-detects private IPv4 /24 subnets attached to physical LAN/Wi-Fi interfaces,
 * filtering out WSL/Docker/Hyper-V virtual adapters that waste scan budget.
 */
export function detectLocalSubnets(): string[] {
  const ifaces = os.networkInterfaces();
  const physical = new Set<string>();
  const fallback = new Set<string>();

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    const isVirtual = VIRTUAL_IFACE_PATTERN.test(name);
    for (const addr of entries) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const prefix = normalizePrivateSubnet(addr.address);
      if (!prefix) continue;
      if (isVirtual) fallback.add(prefix);
      else physical.add(prefix);
    }
  }

  const chosen = physical.size > 0 ? Array.from(physical) : Array.from(fallback);
  // Prioritize 192.168.x home/workshop LANs first, capped at 2 subnets
  return chosen
    .sort((a, b) => (a.startsWith('192.168.') ? -1 : b.startsWith('192.168.') ? 1 : a.localeCompare(b)))
    .slice(0, 2);
}

/**
 * Parses an Elegoo SDCP UDP `:3000` response to `M99999`.
 */
export function parseElegooSdcpPacket(raw: string, fallbackIp: string): DiscoveredPrinter | null {
  try {
    const parsed = JSON.parse(raw) as {
      Data?: {
        Name?: string;
        MachineName?: string;
        BrandName?: string;
        MainboardIP?: string;
        MainboardID?: string;
        FirmwareVersion?: string;
      };
    };
    const data = parsed?.Data;
    if (!data || typeof data !== 'object') return null;

    const ip =
      typeof data.MainboardIP === 'string' && isAllowedPrinterIp(data.MainboardIP)
        ? data.MainboardIP
        : fallbackIp;
    if (!isAllowedPrinterIp(ip)) return null;

    const rawName = (data.Name || data.MachineName || 'Elegoo Printer').trim();
    const lowerMachine = `${data.MachineName ?? ''} ${rawName}`.toLowerCase();
    // Distinguish Centauri Carbon 2 (CC2 — MQTT :1883) vs Centauri Carbon (CC1 — SDCP WS :3030)
    const isCc2 =
      lowerMachine.includes('cc2') || lowerMachine.includes('carbon 2') || lowerMachine.includes('carbon2');
    const model = isCc2 ? 'cc2' : 'cc1';

    return {
      ip,
      brand: 'elegoo',
      model,
      name: rawName,
      serialNumber: typeof data.MainboardID === 'string' && data.MainboardID ? data.MainboardID : null,
      firmware:
        typeof data.FirmwareVersion === 'string' && data.FirmwareVersion ? data.FirmwareVersion : null,
      protocol: 'sdcp-udp',
    };
  } catch {
    return null;
  }
}

/**
 * Parses an Anycubic LAN Mode HTTP `:18910/info` JSON response.
 * Real Anycubic Kobra 3 / S1 / Kobra X firmware returns:
 * `{ ctrlType: "lan", token: "...", ctrlInfoUrl: "http://<ip>:18910/ctrl", modelId: 20025, cn: "...", usn: "uuid:fdm:..." }`
 */
export function parseAnycubicInfoResponse(payload: unknown, ip: string): DiscoveredPrinter | null {
  if (!payload || typeof payload !== 'object' || !isAllowedPrinterIp(ip)) return null;
  const obj = payload as Record<string, unknown>;
  const nested = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : obj;

  const ctrlType = typeof nested.ctrlType === 'string' ? nested.ctrlType : '';
  const usn = typeof nested.usn === 'string' ? nested.usn : '';
  const modelId = nested.modelId ?? nested.model_id ?? null;
  const modelStr = String(nested.model ?? nested.machine_name ?? nested.device_type ?? '');
  const nameStr = String(nested.name ?? nested.device_name ?? modelStr ?? '');
  const rawSn = nested.cn ?? nested.sn ?? nested.device_id ?? nested.id ?? null;
  const sn = rawSn !== null && rawSn !== undefined && String(rawSn).trim() ? String(rawSn).trim() : null;
  const fw = nested.firmware ?? nested.firmware_version ?? nested.version ?? null;

  // Recognize real Anycubic LAN Mode fields (`ctrlType`, `ctrlInfoUrl`, `modelId`, `usn`, `cn`, `model`)
  const isAnycubicShape = Boolean(
    ctrlType ||
      nested.ctrlInfoUrl ||
      modelId !== null ||
      usn.toLowerCase().includes('fdm') ||
      modelStr ||
      nameStr ||
      sn,
  );
  if (!isAnycubicShape) return null;

  const displayName =
    nameStr.trim() ||
    (modelId !== null ? `Anycubic Kobra (${modelId})` : `Anycubic Kobra (${ip.split('.').pop()})`);

  return {
    ip,
    brand: 'anycubic',
    model: 'kobra-x',
    name: displayName,
    serialNumber: sn,
    firmware: typeof fw === 'string' && fw.trim() ? fw.trim() : null,
    protocol: 'anycubic-lan-http',
  };
}

/**
 * Parses a Bambu Lab SSDP UDP `:2021`/`:1990` NOTIFY or 200 OK response packet across all 16 BBL models.
 * Ignores outgoing `M-SEARCH` echo packets.
 */
export function parseBambuSsdpPacket(raw: string, fallbackIp: string): DiscoveredPrinter | null {
  if (/^\s*M-SEARCH\b/i.test(raw)) return null;
  if (!/bambu\.com|urn:bambulab-com/i.test(raw)) return null;

  const headers = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }

  const locRaw = headers.get('location') || '';
  const ipCandidate = locRaw.replace(/^https?:\/\//i, '').split(/[/:]/)[0] || fallbackIp;
  const ip = isAllowedPrinterIp(ipCandidate) ? ipCandidate : fallbackIp;
  if (!isAllowedPrinterIp(ip)) return null;

  const usn = headers.get('usn')?.split('::')[0]?.trim() || null;
  const devModel = headers.get('devmodel.bambu.com') || '';
  const devName = headers.get('devname.bambu.com') || '';
  const firmware = headers.get('devversion.bambu.com') || null;
  if (!usn && !devModel && !devName) return null;

  const def = resolveBambuModelByIdOrSerial(devModel, usn, devName);
  const name = devName || (usn ? `${def.displayName} (${usn.slice(-4)})` : def.displayName);

  return {
    ip,
    brand: 'bambu',
    model: def.slug,
    name,
    serialNumber: usn,
    firmware,
    protocol: 'bambu-ssdp',
  };
}

/**
 * Parses a Bambu Lab MQTT TLS `:8883` peer certificate (`issuer.O = "BBL Technologies Co., Ltd"`,
 * `subject.CN = "<15-char Serial Number>"`) into a `DiscoveredPrinter` using `sn_prefix` lookup.
 * Works reliably even on Wi-Fi networks with multicast/SSDP AP isolation!
 */
export function parseBambuTlsCert(
  ip: string,
  cert:
    | {
        subject?: { CN?: string | string[] };
        issuer?: { O?: string | string[]; CN?: string | string[] };
      }
    | null
    | undefined,
): DiscoveredPrinter | null {
  if (!cert || !isAllowedPrinterIp(ip)) return null;
  const issuerO = Array.isArray(cert.issuer?.O) ? cert.issuer?.O[0] : cert.issuer?.O;
  const issuerCN = Array.isArray(cert.issuer?.CN) ? cert.issuer?.CN[0] : cert.issuer?.CN;
  const subjectCN = Array.isArray(cert.subject?.CN) ? cert.subject?.CN[0] : cert.subject?.CN;

  const issuerStr = `${issuerO ?? ''} ${issuerCN ?? ''}`;
  const sn = typeof subjectCN === 'string' ? subjectCN.trim() : '';
  const isBblIssuer = /\bBBL\b|Bambu/i.test(issuerStr);
  const bySn = resolveBambuModelBySerial(sn);
  if (!isBblIssuer && !bySn) return null;

  const def = bySn ?? resolveBambuModelByIdOrSerial(null, sn, null);
  const cleanSn = /^[A-Z0-9]{10,24}$/i.test(sn) ? sn : null;
  const suffix = cleanSn ? ` (${cleanSn.slice(-4)})` : '';

  return {
    ip,
    brand: 'bambu',
    model: def.slug,
    name: `${def.displayName}${suffix}`,
    serialNumber: cleanSn,
    firmware: null,
    protocol: 'bambu-tls',
  };
}

/**
 * Parses a FlashForge UDP `:48899` / `:19000` discovery reply packet (`0xC4+` binary struct
 * or legacy UTF-8/ASCII payload emitted by Creator 5 / Adventurer 5M series).
 */
export function parseFlashForgeDiscoveryPacket(rawBuf: Buffer, fallbackIp: string): DiscoveredPrinter | null {
  if (!isAllowedPrinterIp(fallbackIp)) return null;
  const parsed = parseFlashForgeUdpReply(rawBuf);
  if (!parsed) return null;

  const name = parsed.name || `FlashForge (${fallbackIp.split('.').pop()})`;
  const def = resolveFlashForgeModel(name);

  return {
    ip: fallbackIp,
    brand: 'flashforge',
    model: def.slug,
    name: name.slice(0, 64),
    serialNumber: parsed.serialNumber,
    firmware: null,
    protocol: 'flashforge-udp',
  };
}

/**
 * Parses a FlashForge `:8898/product` or `:8898/detail` JSON response.
 */
export function parseFlashForgeProductResponse(payload: unknown, ip: string): DiscoveredPrinter | null {
  if (!payload || typeof payload !== 'object' || !isAllowedPrinterIp(ip)) return null;
  const root = payload as Record<string, unknown>;
  const nested =
    (root.detail && typeof root.detail === 'object' ? (root.detail as Record<string, unknown>) : null) ??
    (root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null) ??
    root;

  const modelStr = String(nested.model ?? nested.productType ?? nested.deviceName ?? '').trim();
  const nameStr = String(nested.deviceName ?? nested.name ?? modelStr ?? '').trim();
  const sn = extractFlashForgeSerialFromJson(payload);
  const fw =
    typeof (nested.firmwareVersion ?? nested.firmware) === 'string' &&
    String(nested.firmwareVersion ?? nested.firmware).trim()
      ? String(nested.firmwareVersion ?? nested.firmware).trim()
      : null;

  const hasFlashForgeShape = Boolean(
    modelStr ||
      nameStr ||
      sn ||
      nested.toolCount !== undefined ||
      nested.platTemp !== undefined ||
      nested.rightTemp !== undefined ||
      root.code !== undefined,
  );
  if (!hasFlashForgeShape) return null;

  const def = resolveFlashForgeModel(`${modelStr} ${nameStr}`);
  return {
    ip,
    brand: 'flashforge',
    model: def.slug,
    name: nameStr || `${def.displayName} (${ip.split('.').pop()})`,
    serialNumber: sn,
    firmware: fw,
    protocol: 'flashforge-http',
  };
}

/**
 * Multi-brand LAN discovery service (Elegoo SDCP UDP `:3000` + Anycubic LAN HTTP `:18910/info`).
 * Strictly restricted to private RFC1918 subnets so it can never be abused for external SSRF.
 */
@Injectable()
export class LanDiscoveryService {
  private readonly logger = new Logger(LanDiscoveryService.name);

  async scan(opts: LanDiscoveryOptions = {}): Promise<LanDiscoveryResult> {
    const startedAt = Date.now();
    const timeoutMs = Math.max(1000, Math.min(5000, Number(opts.timeoutMs) || 2200));

    let prefixes: string[];
    if (opts.subnet?.trim()) {
      const normalized = normalizePrivateSubnet(opts.subnet);
      if (!normalized) {
        throw new Error('Subnet must be a private LAN IPv4 /24 range (e.g. 192.168.1.0/24)');
      }
      prefixes = [normalized];
    } else {
      prefixes = detectLocalSubnets();
    }

    const [elegooPrinters, anycubicPrinters, bambuSsdp, bambuTls, flashForgePrinters] = await Promise.all([
      this.scanElegooSdcp(prefixes, timeoutMs),
      this.scanAnycubicLanHttp(prefixes, Math.max(timeoutMs, 4200)),
      this.scanBambuSsdp(prefixes, Math.max(timeoutMs, 2600)),
      this.scanBambuTls8883(prefixes),
      this.scanFlashForgeLan(prefixes, timeoutMs),
    ]);

    const byIp = new Map<string, DiscoveredPrinter>();
    // Prefer SSDP first (carries custom DevName & firmware), then fill/enrich with TLS :8883 cert scan
    for (const p of [
      ...elegooPrinters,
      ...anycubicPrinters,
      ...bambuSsdp,
      ...bambuTls,
      ...flashForgePrinters,
    ]) {
      const existing = byIp.get(p.ip);
      if (!existing) {
        byIp.set(p.ip, p);
      } else if (!existing.serialNumber && p.serialNumber) {
        existing.serialNumber = p.serialNumber;
      }
    }

    const printers = Array.from(byIp.values()).sort((a, b) => a.ip.localeCompare(b.ip));
    this.logger.log(
      `LAN scan across [${prefixes.map((p) => `${p}.0/24`).join(', ')}] found ${printers.length} printer(s) in ${Date.now() - startedAt}ms`,
    );

    return {
      scannedSubnets: prefixes.map((p) => `${p}.0/24`),
      durationMs: Date.now() - startedAt,
      printers,
    };
  }

  private scanBambuSsdp(prefixes: string[], timeoutMs: number): Promise<DiscoveredPrinter[]> {
    return new Promise((resolve) => {
      const found = new Map<string, DiscoveredPrinter>();
      const sockets: dgram.Socket[] = [];
      let closed = false;

      const finish = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        for (const s of sockets) {
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
        resolve(Array.from(found.values()));
      };

      const timer = setTimeout(finish, timeoutMs);

      const localIfaceIps: string[] = [];
      for (const [name, entries] of Object.entries(os.networkInterfaces())) {
        if (!entries || VIRTUAL_IFACE_PATTERN.test(name)) continue;
        for (const addr of entries) {
          if (addr.family === 'IPv4' && !addr.internal) localIfaceIps.push(addr.address);
        }
      }

      const onMsg = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        const printer = parseBambuSsdpPacket(msg.toString('utf8'), rinfo.address);
        if (printer) found.set(printer.ip, printer);
      };

      // Listen on both Bambu SSDP ports (2021 & 1990) joined on each physical LAN IPv4 interface
      for (const port of [2021, 1990]) {
        const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        listener.on('error', () => {});
        listener.on('message', onMsg);
        listener.bind(port, () => {
          for (const ifaceIp of localIfaceIps) {
            try {
              listener.addMembership('239.255.255.250', ifaceIp);
            } catch {
              /* ignore */
            }
          }
        });
        sockets.push(listener);
      }

      // Actively broadcast M-SEARCH from each physical LAN IPv4 interface
      for (const ifaceIp of localIfaceIps) {
        const probe = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        probe.on('error', () => {});
        probe.on('message', onMsg);
        probe.bind(0, ifaceIp, () => {
          try {
            probe.setBroadcast(true);
          } catch {
            /* ignore */
          }
          try {
            probe.setMulticastInterface(ifaceIp);
          } catch {
            /* ignore */
          }
          const targets = new Set<string>(['239.255.255.250', ...prefixes.map((p) => `${p}.255`)]);
          for (const target of targets) {
            for (const port of [2021, 1990]) {
              const req = Buffer.from(
                `M-SEARCH * HTTP/1.1\r\nHOST: ${target}:${port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n`,
                'utf8',
              );
              probe.send(req, port, target);
            }
          }
        });
        sockets.push(probe);
      }

      if (sockets.length === 0) {
        clearTimeout(timer);
        finish();
      }
    });
  }

  /**
   * Sweeps TCP/TLS `:8883` across candidate LAN IPs in batches of 64 to read Bambu Lab `BBL CA`
   * TLS certificates (`subject.CN` = 15-char Serial Number). Finds Bambu A1/P1/X1/H2 printers in ~1.2s
   * even when Wi-Fi routers drop UDP multicast/SSDP!
   */
  private async scanBambuTls8883(prefixes: string[]): Promise<DiscoveredPrinter[]> {
    const found: DiscoveredPrinter[] = [];
    const candidateIps: string[] = [];
    for (const prefix of prefixes) {
      for (let host = 1; host <= 254; host++) {
        const ip = `${prefix}.${host}`;
        if (isAllowedPrinterIp(ip)) candidateIps.push(ip);
      }
    }

    const BATCH = 64;
    for (let i = 0; i < candidateIps.length; i += BATCH) {
      const slice = candidateIps.slice(i, i + BATCH);
      const batchRes = await Promise.all(slice.map((ip) => this.probeSingleBambuTls(ip)));
      for (const item of batchRes) {
        if (item) found.push(item);
      }
    }
    return found;
  }

  private probeSingleBambuTls(ip: string): Promise<DiscoveredPrinter | null> {
    return new Promise((resolve) => {
      let settled = false;
      const raw = net.connect({ host: ip, port: 8883, timeout: 550 });
      const done = (val: DiscoveredPrinter | null) => {
        if (settled) return;
        settled = true;
        try {
          raw.destroy();
        } catch {
          /* ignore */
        }
        resolve(val);
      };

      raw.on('timeout', () => done(null));
      raw.on('error', () => done(null));
      raw.once('connect', () => {
        raw.removeAllListeners();
        const sock = tls.connect({
          socket: raw,
          rejectUnauthorized: false,
          timeout: 900,
        });
        sock.once('secureConnect', () => {
          const cert = sock.getPeerCertificate();
          const parsed = parseBambuTlsCert(ip, cert);
          try {
            sock.destroy();
          } catch {
            /* ignore */
          }
          done(parsed);
        });
        sock.on('error', () => {
          try {
            sock.destroy();
          } catch {
            /* ignore */
          }
          done(null);
        });
        sock.on('timeout', () => {
          try {
            sock.destroy();
          } catch {
            /* ignore */
          }
          done(null);
        });
      });
    });
  }

  private scanElegooSdcp(prefixes: string[], timeoutMs: number): Promise<DiscoveredPrinter[]> {
    return new Promise((resolve) => {
      const found = new Map<string, DiscoveredPrinter>();
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      let closed = false;

      const finish = () => {
        if (closed) return;
        closed = true;
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        resolve(Array.from(found.values()));
      };

      const timer = setTimeout(finish, timeoutMs);

      socket.on('error', () => {
        clearTimeout(timer);
        finish();
      });

      socket.on('message', (msg, rinfo) => {
        const printer = parseElegooSdcpPacket(msg.toString('utf8'), rinfo.address);
        if (printer) {
          found.set(printer.ip, printer);
        }
      });

      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
          const payload = Buffer.from('M99999', 'utf8');
          const targets = new Set<string>(['255.255.255.255']);
          for (const prefix of prefixes) {
            targets.add(`${prefix}.255`);
          }
          for (const target of targets) {
            socket.send(payload, 3000, target, () => {
              /* ignore individual broadcast send errors */
            });
          }
        } catch {
          clearTimeout(timer);
          finish();
        }
      });
    });
  }

  private probeTcpPort(ip: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = new net.Socket();
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
      sock.connect(port, ip);
    });
  }

  private async scanAnycubicLanHttp(prefixes: string[], budgetMs: number): Promise<DiscoveredPrinter[]> {
    if (prefixes.length === 0) return [];
    const deadline = Date.now() + budgetMs;
    const hosts: string[] = [];
    for (const prefix of prefixes) {
      for (let last = 1; last <= 254; last++) {
        hosts.push(`${prefix}.${last}`);
      }
    }

    const found: DiscoveredPrinter[] = [];
    const concurrency = 64;
    let cursor = 0;

    const worker = async () => {
      while (cursor < hosts.length && Date.now() < deadline) {
        const ip = hosts[cursor++];
        try {
          const res = await fetch(`http://${ip}:18910/info`, {
            method: 'GET',
            signal: AbortSignal.timeout(500),
          });
          if (res.ok) {
            const json = await res.json().catch(() => null);
            const parsed = parseAnycubicInfoResponse(json, ip);
            if (parsed) {
              found.push(parsed);
              continue;
            }
          }
          // Some Anycubic Kobra firmwares return 401/403/404 on unauthenticated /info
          // while still running LAN Mode on :18910 + mTLS MQTT :9883.
          const hasMqtt9883 = await this.probeTcpPort(ip, 9883, 350);
          if (hasMqtt9883) {
            found.push({
              ip,
              brand: 'anycubic',
              model: 'kobra-x',
              name: `Anycubic LAN (${ip.split('.').pop()})`,
              serialNumber: null,
              firmware: null,
              protocol: 'anycubic-lan-http',
            });
          }
        } catch {
          /* host offline or :18910 closed — expected */
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return found;
  }

  private async scanFlashForgeLan(prefixes: string[], timeoutMs: number): Promise<DiscoveredPrinter[]> {
    const [udpFound, httpFound] = await Promise.all([
      this.scanFlashForgeUdp(prefixes, Math.min(timeoutMs, 2000)),
      this.scanFlashForgeHttp8898(prefixes, Math.max(timeoutMs, 3500)),
    ]);

    const byIp = new Map<string, DiscoveredPrinter>();
    const isGenericFallbackName = (item: DiscoveredPrinter) =>
      /^FlashForge Creator 5 Pro \(\d+\)$/.test(item.name);

    for (const item of [...udpFound, ...httpFound]) {
      const existing = byIp.get(item.ip);
      if (!existing) {
        byIp.set(item.ip, { ...item });
      } else {
        if (!existing.serialNumber && item.serialNumber) {
          existing.serialNumber = item.serialNumber;
        }
        if (!existing.firmware && item.firmware) {
          existing.firmware = item.firmware;
        }
        if (isGenericFallbackName(existing) && !isGenericFallbackName(item)) {
          existing.name = item.name;
          existing.model = item.model;
        }
      }
    }

    const printers = Array.from(byIp.values());
    const missingSn = printers.filter((p) => !p.serialNumber);
    if (missingSn.length > 0) {
      await Promise.all(
        missingSn.map(async (item) => {
          try {
            const res = await discoverFlashForgeSerialNumber(item.ip, { timeoutMs: 900 });
            if (res.serialNumber) {
              item.serialNumber = res.serialNumber;
            }
            if (res.name && isGenericFallbackName(item)) {
              item.name = res.name.slice(0, 64);
              item.model = resolveFlashForgeModel(res.name).slug;
            }
          } catch {
            /* best-effort unicast SN enrichment */
          }
        }),
      );
    }

    return printers;
  }

  private scanFlashForgeUdp(prefixes: string[], timeoutMs: number): Promise<DiscoveredPrinter[]> {
    return new Promise((resolve) => {
      const found = new Map<string, DiscoveredPrinter>();
      const sockets: dgram.Socket[] = [];
      let closed = false;

      const finish = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        for (const s of sockets) {
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
        resolve(Array.from(found.values()));
      };

      const timer = setTimeout(finish, timeoutMs);

      const onMsg = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        const parsed = parseFlashForgeDiscoveryPacket(msg, rinfo.address);
        if (parsed) {
          const prev = found.get(parsed.ip);
          if (!prev || (!prev.serialNumber && parsed.serialNumber)) {
            found.set(parsed.ip, parsed);
          }
        }
      };

      // Listener on port 18007 for modern FlashForge `:48899` replies
      const listener18007 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      listener18007.on('error', () => {
        /* port 18007 may already be bound by OrcaSlicer/FlashPrint */
      });
      listener18007.on('message', onMsg);
      try {
        listener18007.bind(FLASHFORGE_DISCOVERY_LISTEN_PORT);
      } catch {
        /* ignore synchronous bind errors */
      }
      sockets.push(listener18007);

      const localIfaceIps: string[] = [];
      for (const [name, entries] of Object.entries(os.networkInterfaces())) {
        if (!entries || VIRTUAL_IFACE_PATTERN.test(name)) continue;
        for (const addr of entries) {
          if (addr.family === 'IPv4' && !addr.internal) localIfaceIps.push(addr.address);
        }
      }
      const bindAddrs = localIfaceIps.length > 0 ? localIfaceIps : ['0.0.0.0'];

      for (const ifaceIp of bindAddrs) {
        const probe = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        probe.on('error', () => {});
        probe.on('message', onMsg);
        probe.bind(0, ifaceIp === '0.0.0.0' ? undefined : ifaceIp, () => {
          try {
            probe.setBroadcast(true);
          } catch {
            /* ignore */
          }
          const bcastTargets = new Set<string>(['255.255.255.255']);
          for (const prefix of prefixes) {
            bcastTargets.add(`${prefix}.255`);
          }
          const legacyPayload = buildFlashForgeLegacy19000Probe(ifaceIp === '0.0.0.0' ? undefined : ifaceIp);
          for (const target of bcastTargets) {
            probe.send(FLASHFORGE_DISCOVERY_PROBE_48899, FLASHFORGE_DISCOVERY_PORT_NEW, target, () => {});
            probe.send(legacyPayload, FLASHFORGE_DISCOVERY_PORT_LEGACY, target, () => {});
          }
          probe.send(legacyPayload, FLASHFORGE_DISCOVERY_PORT_LEGACY, '225.0.0.9', () => {});
        });
        sockets.push(probe);
      }
    });
  }

  private async scanFlashForgeHttp8898(prefixes: string[], budgetMs: number): Promise<DiscoveredPrinter[]> {
    if (prefixes.length === 0) return [];
    const deadline = Date.now() + budgetMs;
    const hosts: string[] = [];
    for (const prefix of prefixes) {
      for (let last = 1; last <= 254; last++) {
        hosts.push(`${prefix}.${last}`);
      }
    }

    const found: DiscoveredPrinter[] = [];
    const concurrency = 64;
    let cursor = 0;

    const worker = async () => {
      while (cursor < hosts.length && Date.now() < deadline) {
        const ip = hosts[cursor++];
        const open = await this.probeTcpPort(ip, 8898, 350);
        if (!open) continue;
        try {
          const res = await fetch(`http://${ip}:8898/product`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(600),
          });
          if (res.ok) {
            const json = await res.json().catch(() => null);
            const parsed = parseFlashForgeProductResponse(json, ip);
            if (parsed) {
              found.push(parsed);
              continue;
            }
          }
        } catch {
          /* /product may require checkCode */
        }
        found.push({
          ip,
          brand: 'flashforge',
          model: 'creator-5-pro',
          name: `FlashForge Creator 5 Pro (${ip.split('.').pop()})`,
          serialNumber: null,
          firmware: null,
          protocol: 'flashforge-http',
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return found;
  }
}
