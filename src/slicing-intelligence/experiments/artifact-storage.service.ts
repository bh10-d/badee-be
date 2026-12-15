import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gunzipSync, gzipSync } from 'zlib';

/**
 * Deduplicated Experiment Artifact Storage Service (Master Plan V2 — Phase 9.5).
 *
 * Isolated completely from Print Farm queue uploads (`uploads/`):
 *  - Content-addressed SHA-256 deduplication across G-code (.gcode.gz), STL (.stl),
 *    JSON measurement reports (.measurement.json.gz), and config snapshots (.config.json).
 *  - Enforces configurable storage quotas (`maxTotalBytes`) so batch slicing cannot exhaust disk.
 *  - Supports retention pruning (`applyRetentionPolicy`) with optional held-out preservation.
 */

export type ExperimentArtifactKind = 'gcode_gz' | 'stl' | 'measurement_json_gz' | 'config_json';

export interface StoredArtifactReceipt {
  kind: ExperimentArtifactKind;
  sha256: string;
  relativePath: string;
  absolutePath: string;
  rawBytes: number;
  storedBytes: number;
  compressionRatio: number;
  deduplicatedHit: boolean;
}

export interface StorageUsageSummary {
  rootDir: string;
  totalFiles: number;
  totalBytes: number;
  quotaBytes: number;
  utilizationRatio: number;
  byKind: Record<ExperimentArtifactKind, { files: number; bytes: number }>;
}

export interface RetentionPolicyResult {
  scannedFiles: number;
  deletedFiles: number;
  reclaimedBytes: number;
  preservedPinnedCount: number;
}

export interface ExperimentArtifactStorageOptions {
  rootDir: string;
  /** Default 5 GB storage quota */
  maxTotalBytes?: number;
}

const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

export class ExperimentArtifactStorageService {
  private readonly rootDir: string;
  private readonly maxTotalBytes: number;
  /** Lazily initialized O(1) tracked usage counter so `storeBytes()` never does an O(N^2) tree walk on every write! */
  private cachedUsageBytes: number | null = null;

  constructor(options: ExperimentArtifactStorageOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_QUOTA_BYTES;
  }

  getRootDir(): string {
    return this.rootDir;
  }

  /** Adjusts cached byte counter when external retention deletes a stored artifact. */
  notifyBytesFreed(freedBytes: number): void {
    if (this.cachedUsageBytes !== null && freedBytes > 0) {
      this.cachedUsageBytes = Math.max(0, this.cachedUsageBytes - freedBytes);
    }
  }

  invalidateUsageCache(): void {
    this.cachedUsageBytes = null;
  }

  private subdirFor(kind: ExperimentArtifactKind): { dir: string; ext: string } {
    switch (kind) {
      case 'gcode_gz':
        return { dir: 'gcode', ext: '.gcode.gz' };
      case 'stl':
        return { dir: 'stl', ext: '.stl' };
      case 'measurement_json_gz':
        return { dir: 'measurements', ext: '.measurement.json.gz' };
      case 'config_json':
        return { dir: 'configs', ext: '.config.json' };
    }
  }

  private ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  }

  private computeCurrentUsageBytes(): number {
    if (this.cachedUsageBytes !== null) return this.cachedUsageBytes;
    if (!fs.existsSync(this.rootDir)) {
      this.cachedUsageBytes = 0;
      return 0;
    }
    let total = 0;
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            /* ignore transient file */
          }
        }
      }
    };
    walk(this.rootDir);
    this.cachedUsageBytes = total;
    return total;
  }

  private storeBytes(
    kind: ExperimentArtifactKind,
    rawBuf: Buffer,
    compress: boolean,
    precomputedSha256?: string,
  ): StoredArtifactReceipt {
    const sha256 = precomputedSha256 || createHash('sha256').update(rawBuf).digest('hex');
    const { dir, ext } = this.subdirFor(kind);
    const shard = sha256.slice(0, 2);
    const targetDir = path.join(this.rootDir, dir, shard);
    const filename = `${sha256}${ext}`;
    const absolutePath = path.join(targetDir, filename);
    const relativePath = path.posix.join(dir, shard, filename);

    if (fs.existsSync(absolutePath)) {
      const existingBytes = fs.statSync(absolutePath).size;
      return {
        kind,
        sha256,
        relativePath,
        absolutePath,
        rawBytes: rawBuf.length,
        storedBytes: existingBytes,
        compressionRatio: rawBuf.length > 0 ? Math.round((existingBytes / rawBuf.length) * 1000) / 1000 : 1,
        deduplicatedHit: true,
      };
    }

    // Fast gzip level 1 cuts synchronous compression CPU by ~3-5x on large G-code while preserving ~90% of ratio
    const payload = compress ? gzipSync(rawBuf, { level: 1 }) : rawBuf;
    const currentUsage = this.computeCurrentUsageBytes();
    if (currentUsage + payload.length > this.maxTotalBytes) {
      throw new Error(
        `Experiment artifact storage quota exceeded: current=${currentUsage}B + new=${payload.length}B > quota=${this.maxTotalBytes}B`,
      );
    }

    this.ensureDir(targetDir);
    const tmpPath = `${absolutePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, payload);
    fs.renameSync(tmpPath, absolutePath);
    if (this.cachedUsageBytes !== null) {
      this.cachedUsageBytes += payload.length;
    }

    return {
      kind,
      sha256,
      relativePath,
      absolutePath,
      rawBytes: rawBuf.length,
      storedBytes: payload.length,
      compressionRatio: rawBuf.length > 0 ? Math.round((payload.length / rawBuf.length) * 1000) / 1000 : 1,
      deduplicatedHit: false,
    };
  }

  storeGcode(gcodeTextOrBuffer: string | Buffer, precomputedSha256?: string): StoredArtifactReceipt {
    const buf =
      typeof gcodeTextOrBuffer === 'string' ? Buffer.from(gcodeTextOrBuffer, 'utf8') : gcodeTextOrBuffer;
    return this.storeBytes('gcode_gz', buf, true, precomputedSha256);
  }

  readGcode(relativePath: string, expectedSha256?: string): string {
    const full = path.resolve(this.rootDir, relativePath);
    if (!full.startsWith(this.rootDir)) {
      throw new Error(`Path traversal rejected for artifact path "${relativePath}"`);
    }
    const raw = gunzipSync(fs.readFileSync(full));
    if (expectedSha256) {
      const actual = createHash('sha256').update(raw).digest('hex');
      if (actual !== expectedSha256) {
        throw new Error(`G-code artifact integrity mismatch: expected ${expectedSha256}, got ${actual}`);
      }
    }
    return raw.toString('utf8');
  }

  storeStl(stlBuffer: Buffer, precomputedSha256?: string): StoredArtifactReceipt {
    return this.storeBytes('stl', stlBuffer, false, precomputedSha256);
  }

  storeMeasurementReport(report: unknown): StoredArtifactReceipt {
    const buf = Buffer.from(JSON.stringify(report), 'utf8');
    return this.storeBytes('measurement_json_gz', buf, true);
  }

  readMeasurementReport<T = unknown>(relativePath: string): T {
    const full = path.resolve(this.rootDir, relativePath);
    if (!full.startsWith(this.rootDir)) {
      throw new Error(`Path traversal rejected for artifact path "${relativePath}"`);
    }
    const raw = gunzipSync(fs.readFileSync(full));
    return JSON.parse(raw.toString('utf8')) as T;
  }

  storeConfigSnapshot(snapshot: unknown): StoredArtifactReceipt {
    const buf = Buffer.from(JSON.stringify(snapshot, null, 2), 'utf8');
    return this.storeBytes('config_json', buf, false);
  }

  getStorageUsage(): StorageUsageSummary {
    const byKind: StorageUsageSummary['byKind'] = {
      gcode_gz: { files: 0, bytes: 0 },
      stl: { files: 0, bytes: 0 },
      measurement_json_gz: { files: 0, bytes: 0 },
      config_json: { files: 0, bytes: 0 },
    };

    const kinds: ExperimentArtifactKind[] = ['gcode_gz', 'stl', 'measurement_json_gz', 'config_json'];
    let totalFiles = 0;
    let totalBytes = 0;

    for (const kind of kinds) {
      const base = path.join(this.rootDir, this.subdirFor(kind).dir);
      if (!fs.existsSync(base)) continue;
      const walk = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) {
            const sz = fs.statSync(full).size;
            byKind[kind].files++;
            byKind[kind].bytes += sz;
            totalFiles++;
            totalBytes += sz;
          }
        }
      };
      walk(base);
    }

    return {
      rootDir: this.rootDir,
      totalFiles,
      totalBytes,
      quotaBytes: this.maxTotalBytes,
      utilizationRatio:
        this.maxTotalBytes > 0 ? Math.round((totalBytes / this.maxTotalBytes) * 10000) / 10000 : 0,
      byKind,
    };
  }

  /**
   * Prunes expired artifacts older than `maxAgeMs` while preserving pinned hashes
   * (e.g., held-out test set artifacts or active golden fixtures).
   */
  applyRetentionPolicy(opts: {
    maxAgeMs: number;
    pinnedSha256Set?: ReadonlySet<string>;
    nowMs?: number;
  }): RetentionPolicyResult {
    const now = opts.nowMs ?? Date.now();
    const pinned = opts.pinnedSha256Set ?? new Set<string>();
    let scannedFiles = 0;
    let deletedFiles = 0;
    let reclaimedBytes = 0;
    let preservedPinnedCount = 0;

    if (!fs.existsSync(this.rootDir)) {
      return { scannedFiles, deletedFiles, reclaimedBytes, preservedPinnedCount };
    }

    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          scannedFiles++;
          const hashPrefix = entry.name.split('.')[0];
          if (pinned.has(hashPrefix)) {
            preservedPinnedCount++;
            continue;
          }
          const st = fs.statSync(full);
          if (now - st.mtimeMs >= opts.maxAgeMs) {
            reclaimedBytes += st.size;
            fs.unlinkSync(full);
            deletedFiles++;
            this.notifyBytesFreed(st.size);
          }
        }
      }
    };
    walk(this.rootDir);

    return { scannedFiles, deletedFiles, reclaimedBytes, preservedPinnedCount };
  }
}
