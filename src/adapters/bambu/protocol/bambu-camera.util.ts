import * as tls from 'node:tls';
import type { Request, Response } from 'express';

const MJPEG_BOUNDARY = 'frame';
const INITIAL_BOUNDARY = Buffer.from(`--${MJPEG_BOUNDARY}\r\n`, 'ascii');
const PART_TRAILER = Buffer.from(`\r\n--${MJPEG_BOUNDARY}\r\n`, 'ascii');
const JPEG_SOI_MARKER = Buffer.from([0xff, 0xd8, 0xff]);

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const LAST_FRAME_TTL_MS = 15_000;
const IDLE_LINGER_MS = 6_000;
const RECONNECT_DELAY_MS = 1_200;

/**
 * Builds the 80-byte Bambu Lab local camera authentication packet (`bambu:///local/<ip>?port=6000`):
 * - [0..3]   uint32 LE = 0x40 (64-byte payload)
 * - [4..7]   uint32 LE = 0x3000 (auth command)
 * - [8..15]  zeros
 * - [16..47] 32-byte ASCII username ("bblp", zero-padded)
 * - [48..79] 32-byte ASCII LAN Access Code (zero-padded)
 */
export function buildBambuCameraAuthPacket(accessCode: string, username = 'bblp'): Buffer {
  const pkt = Buffer.alloc(80, 0);
  pkt.writeUInt32LE(0x40, 0);
  pkt.writeUInt32LE(0x3000, 4);
  pkt.write(username.slice(0, 31), 16, 'ascii');
  pkt.write(accessCode.slice(0, 31), 48, 'ascii');
  return pkt;
}

/**
 * Builds a single atomic MJPEG multipart payload that ENDS with `\r\n--frame\r\n`.
 * Ending each frame immediately with the next boundary eliminates Chrome's classic 1-frame
 * `multipart/x-mixed-replace` stall (which otherwise adds +2s lag on 0.5 FPS Bambu A1/P1 streams).
 */
export function buildMjpegAtomicPart(jpeg: Buffer): Buffer {
  const header = Buffer.from(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, jpeg, PART_TRAILER]);
}

/**
 * Pure demuxer for Bambu Lab port `:6000` frames (`16-byte header` + exact `payloadSize` JPEG).
 * Verified on live Bambu Lab A1 (`N2S`) hardware: frames are tightly packed without 4-byte padding.
 * Safely resyncs past corrupted prefixes without discarding partially received upcoming frames.
 */
export function extractBambuCameraFrames(input: Buffer): {
  frames: Buffer[];
  remaining: Buffer;
} {
  const frames: Buffer[] = [];
  let offset = 0;

  while (input.length - offset >= 16) {
    const payloadSize = input.readUInt32LE(offset);

    if (payloadSize < 64 || payloadSize > MAX_FRAME_BYTES) {
      const soi = input.indexOf(JPEG_SOI_MARKER, offset + 16);
      if (soi >= offset + 16) {
        offset = soi - 16;
        continue;
      }
      // Keep only a small tail in case the header/SOI spans the next TCP chunk
      const keepFrom = Math.max(offset, input.length - 32);
      return { frames, remaining: Buffer.from(input.subarray(keepFrom)) };
    }

    if (input.length - offset < 16 + payloadSize) {
      break;
    }

    const bodyStart = offset + 16;
    const bodyEnd = bodyStart + payloadSize;

    // Verify JPEG SOI (`FF D8`) before consuming; if misaligned, resync to next valid header
    if (input[bodyStart] !== 0xff || input[bodyStart + 1] !== 0xd8) {
      const soi = input.indexOf(JPEG_SOI_MARKER, offset + 1);
      if (soi >= 16 && soi - 16 > offset) {
        offset = soi - 16;
        continue;
      }
      offset += 1;
      continue;
    }

    frames.push(Buffer.from(input.subarray(bodyStart, bodyEnd)));
    offset = bodyEnd;
  }

  const remaining =
    offset === 0 ? input : offset >= input.length ? Buffer.alloc(0) : Buffer.from(input.subarray(offset));

  return { frames, remaining };
}

interface ViewerClient {
  req: Request;
  res: Response;
  cleanup: () => void;
}

/**
 * Single-upstream shared camera broadcaster per Bambu printer IP.
 *
 * Why this matters on Bambu A1 / A1 mini / P1P / P1S:
 * 1. The onboard MCU only handles 1-2 concurrent `:6000` connections cleanly — sharing ONE TLS
 *    socket across all browser tabs eliminates connection contention and frame drops.
 * 2. Caches the latest JPEG frame (15s TTL) so re-opening Console paints in <20ms instead of
 *    waiting ~3.5s for TLS handshake + auth + next 0.5 FPS tick.
 * 3. Uses `setNoDelay(true)` + `flushHeaders()` + trailing `--frame\r\n` boundary + per-viewer
 *    backpressure skipping so every browser always displays the freshest frame immediately.
 * 4. Auto-closes upstream 6s after the last viewer disconnects so Bambu Studio / Handy are free.
 */
class BambuCameraStreamSession {
  private readonly viewers = new Set<ViewerClient>();
  private sock: tls.TLSSocket | null = null;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private expectedBytes = 16;

  private lastAtomicPart: Buffer | null = null;
  private lastFrameAt = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ip: string,
    private accessCode: string,
    private readonly onEvict: () => void,
  ) {}

  updateAccessCode(nextAccessCode: string): void {
    if (this.accessCode === nextAccessCode) return;
    this.accessCode = nextAccessCode;
    this.lastAtomicPart = null;
    this.lastFrameAt = 0;
    this.destroySocket();
    if (this.viewers.size > 0) {
      this.ensureConnected();
    }
  }

  addViewer(req: Request, res: Response): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    res.socket?.setNoDelay(true);
    res.setHeader('Content-Type', `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(INITIAL_BOUNDARY);

    const viewer: ViewerClient = {
      req,
      res,
      cleanup: () => this.removeViewer(viewer),
    };
    this.viewers.add(viewer);

    req.once('close', viewer.cleanup);
    res.once('close', viewer.cleanup);
    res.once('error', viewer.cleanup);

    // Paint cached frame immediately (<20ms) if still fresh
    if (this.lastAtomicPart && Date.now() - this.lastFrameAt < LAST_FRAME_TTL_MS) {
      try {
        res.write(this.lastAtomicPart);
      } catch {
        this.removeViewer(viewer);
        return;
      }
    }

    this.ensureConnected();
  }

  private removeViewer(viewer: ViewerClient): void {
    if (!this.viewers.delete(viewer)) return;
    viewer.req.off('close', viewer.cleanup);
    viewer.res.off('close', viewer.cleanup);
    viewer.res.off('error', viewer.cleanup);
    if (!viewer.res.writableEnded) {
      try {
        viewer.res.end();
      } catch {
        /* ignore */
      }
    }

    if (this.viewers.size === 0 && !this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.viewers.size === 0) {
          this.dispose();
        }
      }, IDLE_LINGER_MS);
    }
  }

  private ensureConnected(): void {
    if (this.sock && !this.sock.destroyed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.chunks = [];
    this.bufferedBytes = 0;
    this.expectedBytes = 16;

    const sock = tls.connect({
      host: this.ip,
      port: 6000,
      rejectUnauthorized: false,
      timeout: 12_000,
    });
    this.sock = sock;

    sock.once('secureConnect', () => {
      if (this.sock !== sock) return;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 10_000);
      sock.setTimeout(20_000);
      sock.write(buildBambuCameraAuthPacket(this.accessCode));
    });

    sock.on('data', (chunk: Buffer) => {
      if (this.sock !== sock) return;
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;

      if (this.bufferedBytes > MAX_BUFFER_BYTES) {
        this.destroySocket();
        this.scheduleReconnect();
        return;
      }

      // Avoid O(N^2) Buffer.concat on every 1.4KB TLS packet — flatten only once a full frame is ready
      if (this.bufferedBytes < this.expectedBytes) return;

      const combined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
      const { frames, remaining } = extractBambuCameraFrames(combined);

      this.chunks = remaining.length > 0 ? [remaining] : [];
      this.bufferedBytes = remaining.length;

      if (remaining.length >= 16) {
        const nextSize = remaining.readUInt32LE(0);
        this.expectedBytes = nextSize >= 64 && nextSize <= MAX_FRAME_BYTES ? 16 + nextSize : 16;
      } else {
        this.expectedBytes = 16;
      }

      for (const jpeg of frames) {
        this.broadcastFrame(jpeg);
      }
    });

    sock.on('timeout', () => {
      if (this.sock !== sock) return;
      this.destroySocket();
      this.scheduleReconnect();
    });

    sock.on('error', () => {
      if (this.sock !== sock) return;
      this.destroySocket();
      this.scheduleReconnect();
    });

    sock.on('close', () => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.scheduleReconnect();
    });
  }

  private broadcastFrame(jpeg: Buffer): void {
    const atomicPart = buildMjpegAtomicPart(jpeg);
    this.lastAtomicPart = atomicPart;
    this.lastFrameAt = Date.now();

    for (const viewer of Array.from(this.viewers)) {
      if (viewer.res.writableEnded || viewer.res.destroyed) {
        this.removeViewer(viewer);
        continue;
      }
      // Drop frame for slow viewer instead of queueing stale backlog (always show latest live frame)
      if (viewer.res.writableNeedDrain || viewer.res.writableLength > 512 * 1024) {
        continue;
      }
      try {
        viewer.res.write(atomicPart);
      } catch {
        this.removeViewer(viewer);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.viewers.size === 0) return;
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.viewers.size > 0) {
        this.ensureConnected();
      }
    }, RECONNECT_DELAY_MS);
  }

  private destroySocket(): void {
    if (this.sock) {
      const s = this.sock;
      this.sock = null;
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    this.chunks = [];
    this.bufferedBytes = 0;
    this.expectedBytes = 16;
  }

  private dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.destroySocket();
    this.lastAtomicPart = null;
    this.onEvict();
  }
}

const activeSessions = new Map<string, BambuCameraStreamSession>();

/**
 * Streams Bambu Lab local TLS `:6000` camera frames as ultra-low-latency MJPEG through the
 * shared per-printer broadcaster (`BambuCameraStreamSession`).
 */
export function streamBambuTls6000Camera(ip: string, accessCode: string, req: Request, res: Response): void {
  let session = activeSessions.get(ip);
  if (!session) {
    session = new BambuCameraStreamSession(ip, accessCode, () => {
      if (activeSessions.get(ip) === session) {
        activeSessions.delete(ip);
      }
    });
    activeSessions.set(ip, session);
  } else {
    session.updateAccessCode(accessCode);
  }

  session.addViewer(req, res);
}
