import * as tls from 'node:tls';

export interface BambuFtpsUploadOptions {
  host: string;
  port?: number;
  username?: string;
  password: string;
  remoteFilename: string;
  content: Buffer;
  timeoutMs?: number;
}

/**
 * Minimal, zero-dependency Implicit FTPS (port 990) uploader tailored for Bambu Lab printers (A1 / P1 / X1).
 * Reuses the TLS session from the control channel onto the PASV data channel (required by Bambu's vsftpd).
 */
export async function uploadFileToBambuFtps(opts: BambuFtpsUploadOptions): Promise<void> {
  const port = opts.port ?? 990;
  const username = opts.username ?? 'bblp';
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const safeRemote = opts.remoteFilename.replace(/^\/+/, '').replace(/[/\\]/g, '_');

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        control.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      finish(new Error(`Bambu FTPS upload timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    const control = tls.connect({
      host: opts.host,
      port,
      rejectUnauthorized: false,
    });

    let lineBuf = '';
    const lineQueue: string[] = [];
    let waitingLine: ((line: string) => void) | null = null;

    const pushLine = (line: string) => {
      if (waitingLine) {
        const fn = waitingLine;
        waitingLine = null;
        fn(line);
      } else {
        lineQueue.push(line);
      }
    };

    const readResponse = async (): Promise<{ code: number; text: string }> => {
      const lines: string[] = [];
      while (true) {
        const line = await new Promise<string>((res) => {
          if (lineQueue.length > 0) res(lineQueue.shift()!);
          else waitingLine = res;
        });
        lines.push(line);
        // FTP final line has format "XYZ <message>" (space after 3 digits, not hyphen)
        const m = /^(\d{3}) /.exec(line);
        if (m) {
          return { code: Number(m[1]), text: lines.join('\n') };
        }
      }
    };

    const sendCmd = async (cmd: string): Promise<{ code: number; text: string }> => {
      control.write(`${cmd}\r\n`);
      return readResponse();
    };

    control.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8');
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        if (line.length > 0) pushLine(line);
        idx = lineBuf.indexOf('\n');
      }
    });

    control.on('error', (err) => finish(err));
    control.on('close', () => {
      if (!settled) finish(new Error('Bambu FTPS connection closed unexpectedly'));
    });

    control.once('secureConnect', () => {
      void (async () => {
        try {
          const greet = await readResponse();
          if (greet.code >= 400) throw new Error(`FTPS greeting failed: ${greet.text}`);

          const userRes = await sendCmd(`USER ${username}`);
          if (userRes.code >= 400) throw new Error(`FTPS USER rejected: ${userRes.text}`);

          const passRes = await sendCmd(`PASS ${opts.password}`);
          if (passRes.code >= 400) {
            throw new Error(`FTPS login failed (check Bambu LAN Access Code): ${passRes.text}`);
          }

          await sendCmd('PBSZ 0');
          await sendCmd('PROT P');
          await sendCmd('TYPE I');

          const pasvRes = await sendCmd('PASV');
          const m = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(pasvRes.text);
          if (!m) throw new Error(`FTPS PASV parse failed: ${pasvRes.text}`);
          const dataPort = Number(m[5]) * 256 + Number(m[6]);

          const tlsSession = control.getSession();
          const dataSocket = tls.connect({
            host: opts.host,
            port: dataPort,
            rejectUnauthorized: false,
            session: tlsSession,
          });

          const dataReady = new Promise<void>((res, rej) => {
            dataSocket.once('secureConnect', () => res());
            dataSocket.once('error', (e) => rej(e));
          });

          const storRes = await sendCmd(`STOR /${safeRemote}`);
          if (storRes.code >= 400) {
            dataSocket.destroy();
            throw new Error(`FTPS STOR rejected: ${storRes.text}`);
          }

          await dataReady;
          await new Promise<void>((res, rej) => {
            dataSocket.once('error', (e) => rej(e));
            dataSocket.end(opts.content, () => res());
          });

          const doneRes = await readResponse();
          if (doneRes.code >= 400) {
            throw new Error(`FTPS transfer did not complete: ${doneRes.text}`);
          }

          try {
            await sendCmd('QUIT');
          } catch {
            /* ignore */
          }
          finish();
        } catch (err) {
          finish(err as Error);
        }
      })();
    });
  });
}

export interface BambuFtpsConnOptions {
  host: string;
  port?: number;
  username?: string;
  password: string;
  timeoutMs?: number;
}

export interface BambuSdFileEntry {
  name: string;
  path: string;
  sizeBytes: number;
  kind: 'model' | 'timelapse' | 'other';
  modifiedAt?: string;
}

async function runBambuFtpsSession<T>(
  opts: BambuFtpsConnOptions,
  fn: (ctx: {
    sendCmd: (cmd: string) => Promise<{ code: number; text: string }>;
    readResponse: () => Promise<{ code: number; text: string }>;
    openPasvData: () => Promise<tls.TLSSocket>;
  }) => Promise<T>,
): Promise<T> {
  const port = opts.port ?? 990;
  const username = opts.username ?? 'bblp';
  const timeoutMs = opts.timeoutMs ?? 25_000;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        control.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve(val as T);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Bambu FTPS timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    const control = tls.connect({ host: opts.host, port, rejectUnauthorized: false });
    let lineBuf = '';
    const lineQueue: string[] = [];
    let waitingLine: ((line: string) => void) | null = null;

    const pushLine = (line: string) => {
      if (waitingLine) {
        const cb = waitingLine;
        waitingLine = null;
        cb(line);
      } else {
        lineQueue.push(line);
      }
    };

    const readResponse = async (): Promise<{ code: number; text: string }> => {
      const lines: string[] = [];
      while (true) {
        const line = await new Promise<string>((res) => {
          if (lineQueue.length > 0) res(lineQueue.shift()!);
          else waitingLine = res;
        });
        lines.push(line);
        const m = /^(\d{3}) /.exec(line);
        if (m) return { code: Number(m[1]), text: lines.join('\n') };
      }
    };

    const sendCmd = async (cmd: string) => {
      control.write(`${cmd}\r\n`);
      return readResponse();
    };

    const openPasvData = async () => {
      const pasvRes = await sendCmd('PASV');
      const m = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(pasvRes.text);
      if (!m) throw new Error(`FTPS PASV failed: ${pasvRes.text}`);
      const dataPort = Number(m[5]) * 256 + Number(m[6]);
      return tls.connect({
        host: opts.host,
        port: dataPort,
        rejectUnauthorized: false,
        session: control.getSession(),
      });
    };

    control.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8');
      let idx = lineBuf.indexOf('\n');
      while (idx !== -1) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        if (line.length > 0) pushLine(line);
        idx = lineBuf.indexOf('\n');
      }
    });
    control.on('error', (err) => finish(err));
    control.on('close', () => {
      if (!settled) finish(new Error('Bambu FTPS closed unexpectedly'));
    });

    control.once('secureConnect', () => {
      void (async () => {
        try {
          const greet = await readResponse();
          if (greet.code >= 400) throw new Error(`FTPS greeting failed: ${greet.text}`);
          const u = await sendCmd(`USER ${username}`);
          if (u.code >= 400) throw new Error(`FTPS USER rejected: ${u.text}`);
          const p = await sendCmd(`PASS ${opts.password}`);
          if (p.code >= 400) throw new Error(`FTPS login failed: ${p.text}`);
          await sendCmd('PBSZ 0');
          await sendCmd('PROT P');
          await sendCmd('TYPE I');
          const result = await fn({ sendCmd, readResponse, openPasvData });
          try {
            await sendCmd('QUIT');
          } catch {
            /* ignore */
          }
          finish(undefined, result);
        } catch (err) {
          finish(err as Error);
        }
      })();
    });
  });
}

function parseUnixFtpList(text: string, dirPrefix: string): BambuSdFileEntry[] {
  const out: BambuSdFileEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('d') || line.startsWith('total ')) continue;
    // Standard Unix ls -l line: -rw-r--r-- 1 ftp ftp 123456 Dec 04 12:34 filename.3mf
    const m = /^[-l]\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\w+\s+\d+\s+[\d:]+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const sizeBytes = Number(m[1]) || 0;
    const modifiedAt = m[2];
    const name = m[3].trim();
    if (!name || name === '.' || name === '..') continue;
    const isModel = /\.(3mf|gcode|gco)$/i.test(name);
    const isTimelapse = /\.(mp4|avi)$/i.test(name);
    if (!isModel && !isTimelapse) continue;
    const cleanDir = dirPrefix === '/' ? '' : dirPrefix.replace(/\/$/, '');
    out.push({
      name,
      path: `${cleanDir}/${name}`,
      sizeBytes,
      kind: isTimelapse ? 'timelapse' : 'model',
      modifiedAt,
    });
  }
  return out;
}

/** Lists printable `.3mf`/`.gcode` files and `.mp4`/`.avi` timelapses on the Bambu SD card over FTPS `:990`. */
export async function listBambuFtpsFiles(opts: BambuFtpsConnOptions): Promise<BambuSdFileEntry[]> {
  return runBambuFtpsSession(opts, async ({ sendCmd, readResponse, openPasvData }) => {
    const readDir = async (dir: string): Promise<BambuSdFileEntry[]> => {
      try {
        const dataSock = await openPasvData();
        const chunks: Buffer[] = [];
        const dataDone = new Promise<Buffer>((res) => {
          dataSock.on('data', (c: Buffer) => chunks.push(c));
          dataSock.on('end', () => res(Buffer.concat(chunks)));
          dataSock.on('error', () => res(Buffer.concat(chunks)));
          dataSock.on('close', () => res(Buffer.concat(chunks)));
        });
        const listRes = await sendCmd(`LIST ${dir}`);
        if (listRes.code >= 400) {
          dataSock.destroy();
          return [];
        }
        const raw = await dataDone;
        await readResponse().catch(() => {});
        return parseUnixFtpList(raw.toString('utf8'), dir);
      } catch {
        return [];
      }
    };

    const rootFiles = await readDir('/');
    const cacheFiles = await readDir('/cache');
    const timelapseFiles = await readDir('/timelapse');
    const seen = new Set<string>();
    return [...rootFiles, ...cacheFiles, ...timelapseFiles].filter((f) => {
      if (seen.has(f.path)) return false;
      seen.add(f.path);
      return true;
    });
  });
}

/** Deletes a file from the Bambu SD card over FTPS `:990`. */
export async function deleteBambuFtpsFile(
  opts: BambuFtpsConnOptions & { remotePath: string },
): Promise<void> {
  const safePath = `/${opts.remotePath.replace(/^\/+/, '').replace(/\.\./g, '')}`;
  await runBambuFtpsSession(opts, async ({ sendCmd }) => {
    const res = await sendCmd(`DELE ${safePath}`);
    if (res.code >= 400) throw new Error(`FTPS DELE failed: ${res.text}`);
  });
}

/** Downloads a file (e.g. `.mp4` timelapse or `.3mf`) from the Bambu SD card over FTPS `:990`. */
export async function downloadBambuFtpsFile(
  opts: BambuFtpsConnOptions & { remotePath: string },
): Promise<Buffer> {
  const safePath = `/${opts.remotePath.replace(/^\/+/, '').replace(/\.\./g, '')}`;
  return runBambuFtpsSession(opts, async ({ sendCmd, readResponse, openPasvData }) => {
    const dataSock = await openPasvData();
    const chunks: Buffer[] = [];
    const dataDone = new Promise<Buffer>((res, rej) => {
      dataSock.on('data', (c: Buffer) => chunks.push(c));
      dataSock.on('end', () => res(Buffer.concat(chunks)));
      dataSock.on('error', (e) => rej(e));
    });
    const retrRes = await sendCmd(`RETR ${safePath}`);
    if (retrRes.code >= 400) {
      dataSock.destroy();
      throw new Error(`FTPS RETR failed: ${retrRes.text}`);
    }
    const buf = await dataDone;
    await readResponse().catch(() => {});
    return buf;
  });
}
