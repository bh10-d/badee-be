import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { type IntervalHistogram, monitorEventLoopDelay, performance } from 'perf_hooks';

/**
 * Runtime Health, Explicit-Scope Memory Telemetry, Event-Loop Monitor & Disk Pressure Guard
 * (Phase 11.5 — Runtime Stability, Memory & Storage Management).
 *
 * Provides:
 *  - Continuous Node.js event-loop delay histogram (p50/p95/p99/max in ms).
 *  - Explicit-scope memory snapshot distinguishing:
 *      * Daemon RSS (current & lifetime high-water mark)
 *      * V8 heapUsed / heapTotal / external / arrayBuffers
 *      * Container cgroup memory usage & limit (Linux cgroup v2/v1)
 *      * Per-OrcaSlicer child process RSS (via `/proc/<pid>/status` VmRSS on Linux)
 *  - Non-fabricating filesystem free-space probe (`statfsSync`) that explicitly returns
 *    `status: 'UNKNOWN'` when host/mount free space cannot be measured.
 *  - V8 SlicedString detachment helper to prevent retaining 100+ MB parent G-code buffers.
 */

export interface EventLoopDelayMetrics {
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

export interface HeartbeatHealthMetrics {
  expectedIntervalMs: number;
  lastLagMs: number;
  maxLagMs: number;
  consecutiveDelayedCount: number;
  lastCommandAckLatencyMs: number | null;
}

export interface ScopedMemorySnapshot {
  capturedAt: string;
  /** Shared Node.js worker daemon current resident set size (MB) */
  daemonRssMb: number;
  /** Shared Node.js worker daemon process lifetime high-water mark (MB) */
  daemonPeakRssMb: number;
  /** V8 JS heap currently used (MB) */
  v8HeapUsedMb: number;
  /** V8 JS heap total allocated (MB) */
  v8HeapTotalMb: number;
  /** V8 external C++ objects bound to JS (MB) */
  v8ExternalMb: number;
  /** V8 ArrayBuffers / Node Buffers allocated (MB) */
  v8ArrayBuffersMb: number;
  /** Sum of active OrcaSlicer child process RSS (MB), null if unavailable */
  orcaChildrenTotalRssMb: number | null;
  /** Per-PID OrcaSlicer child RSS (MB) */
  orcaChildrenByPidMb: Record<number, number>;
  /** Linux cgroup container current memory usage (MB), null if non-Linux or unavailable */
  containerMemoryCurrentMb: number | null;
  /** Linux cgroup container memory limit (MB), null if unlimited or unavailable */
  cgroupMemoryLimitMb: number | null;
  /** Container memory utilization % (preferred over os.freemem when cgroup limit exists) */
  containerMemoryUsedPct: number | null;
  /** OS/VM memory utilization % */
  osRamUsedPct: number;
  /** Authoritative RAM pressure % used by AdaptivePerformanceController */
  effectiveRamPressurePct: number;
  /** Explicit scope label for effectiveRamPressurePct */
  effectiveRamPressureScope: 'cgroup_container' | 'os_host';
  /** Cache memory consumption breakdown (MB) */
  caches: {
    stlBufferCacheMb: number;
    stlBufferCacheMaxMb: number;
    cellRuntimeCacheEntries: number;
    cellRuntimeCacheMaxEntries: number;
  };
}

export type DiskPressureStatus = 'OK' | 'WARNING' | 'CRITICAL' | 'UNKNOWN';

export interface MountDiskProbe {
  label: string;
  targetPath: string;
  status: DiskPressureStatus;
  totalMb: number | null;
  freeMb: number | null;
  availableMb: number | null;
  usedPct: number | null;
  note: string | null;
}

export interface DiskPressureReport {
  checkedAt: string;
  overallStatus: DiskPressureStatus;
  minFreeReserveMb: number;
  activeJobTempReservedMb?: number;
  shouldBlockDispatch: boolean;
  reason: string | null;
  mounts: MountDiskProbe[];
}

export interface HostDiskStatusFile {
  schemaVersion: '1.0.0';
  probedAt: string;
  drives: Array<{
    label: string;
    driveLetter: string;
    targetPath: string;
    totalMb: number | null;
    freeMb: number | null;
    note?: string | null;
  }>;
}

/**
 * Dynamic per-job temporary storage reservation tracker (Phase 11.5.1 Acceptance Item 4).
 * Reserves expected peak temp G-code space per active job on top of the checkpoint reserve
 * and releases it immediately on completion, failure, or cancellation.
 */
export class DynamicDiskReservationTracker {
  private readonly active = new Map<string, number>();

  static estimateJobTempReserveMb(stlBytes: number): number {
    const stlMb = Math.max(0.1, stlBytes / 1048576);
    // Conservative estimate: 20x STL size, bounded to [64 MB, 512 MB] per concurrent job
    return Math.min(512, Math.max(64, Math.ceil(stlMb * 20)));
  }

  reserve(jobId: string, reserveMb: number): () => void {
    const mb = Math.max(0, Math.round(reserveMb));
    this.active.set(jobId, mb);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.delete(jobId);
    };
  }

  getTotalReservedMb(): number {
    let sum = 0;
    for (const mb of this.active.values()) sum += mb;
    return sum;
  }

  getActiveCount(): number {
    return this.active.size;
  }

  clear(): void {
    this.active.clear();
  }
}

export interface FastWorkerHeartbeat {
  schemaVersion: '1.0.0';
  pid: number;
  state: string;
  heartbeatAt: string;
  uptimeSec: number;
  activeWorkerCount: number;
  activeOrcaProcesses: number;
  eventLoop: EventLoopDelayMetrics;
  heartbeatHealth: HeartbeatHealthMetrics;
  daemonRssMb: number;
  v8HeapUsedMb: number;
  containerMemoryCurrentMb: number | null;
  diskPressureStatus: DiskPressureStatus;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Detaches a short substring from a large parent V8 string (e.g. a 140 MiB G-code string)
 * so V8's `SlicedString` optimization does NOT retain the entire parent string in memory!
 */
export function detachV8SlicedString(str: string): string {
  if (!str || str.length === 0) return '';
  return Buffer.from(str, 'utf8').toString('utf8');
}

/**
 * Recursively detaches any V8 `SlicedString` leaf values inside a plain JSON-serializable object
 * so parsed measurement/validation reports never pin 100+ MB parent G-code strings in V8 heap.
 */
export function detachStringsDeep<T>(val: T): T {
  if (typeof val === 'string') {
    return detachV8SlicedString(val) as unknown as T;
  }
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => detachStringsDeep(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = detachStringsDeep(v);
  }
  return out as T;
}

export function readLinuxCgroupMemoryCurrentMb(): number | null {
  if (process.platform !== 'linux') return null;
  for (const p of ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').trim();
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes >= 0 && bytes < 1e15) {
        return round1(bytes / 1048576);
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function readLinuxCgroupMemoryLimitMb(): number | null {
  if (process.platform !== 'linux') return null;
  for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 64 * 1024 * 1024 && bytes < 1e15) {
        return round1(bytes / 1048576);
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Reads resident memory (VmRSS) of a specific Linux process ID and its direct children
 * (e.g. `taskset` -> `orca-slicer`). Returns null on non-Linux or if process already exited.
 */
export function readLinuxProcessTreeRssMb(pid: number): number | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  const visited = new Set<number>();
  const queue = [pid];
  let totalKb = 0;
  let foundAny = false;

  while (queue.length > 0 && visited.size < 32) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);

    try {
      const status = fs.readFileSync(`/proc/${cur}/status`, 'utf8');
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (m?.[1]) {
        totalKb += Number(m[1]);
        foundAny = true;
      }
    } catch {
      /* process exited */
    }

    // Traverse child PIDs (taskset -> orca-slicer)
    try {
      const childrenFile = `/proc/${cur}/task/${cur}/children`;
      if (fs.existsSync(childrenFile)) {
        const raw = fs.readFileSync(childrenFile, 'utf8').trim();
        if (raw) {
          for (const tok of raw.split(/\s+/)) {
            const cpid = Number(tok);
            if (Number.isInteger(cpid) && cpid > 0 && !visited.has(cpid)) {
              queue.push(cpid);
            }
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  return foundAny ? round1(totalKb / 1024) : null;
}

let processLifetimePeakRssMb = 0;

export function captureScopedMemorySnapshot(opts?: {
  orcaPids?: number[];
  stlBufferCacheBytes?: number;
  stlBufferCacheMaxBytes?: number;
  cellRuntimeCacheEntries?: number;
  cellRuntimeCacheMaxEntries?: number;
}): ScopedMemorySnapshot {
  const mem = process.memoryUsage();
  const daemonRssMb = round1(mem.rss / 1048576);
  if (daemonRssMb > processLifetimePeakRssMb) {
    processLifetimePeakRssMb = daemonRssMb;
  }

  const orcaChildrenByPidMb: Record<number, number> = {};
  let orcaChildrenTotalRssMb: number | null = null;
  if (opts?.orcaPids && opts.orcaPids.length > 0) {
    let sum = 0;
    let any = false;
    for (const pid of opts.orcaPids) {
      const mb = readLinuxProcessTreeRssMb(pid);
      if (mb !== null) {
        orcaChildrenByPidMb[pid] = mb;
        sum += mb;
        any = true;
      }
    }
    orcaChildrenTotalRssMb = any ? round1(sum) : null;
  } else if (process.platform === 'linux') {
    orcaChildrenTotalRssMb = 0;
  }

  const containerMemoryCurrentMb = readLinuxCgroupMemoryCurrentMb();
  const cgroupMemoryLimitMb = readLinuxCgroupMemoryLimitMb();
  const containerMemoryUsedPct =
    containerMemoryCurrentMb !== null && cgroupMemoryLimitMb !== null && cgroupMemoryLimitMb > 0
      ? round1((containerMemoryCurrentMb / cgroupMemoryLimitMb) * 100)
      : null;

  const osTotal = os.totalmem();
  const osFree = os.freemem();
  const osRamUsedPct = osTotal > 0 ? round1(((osTotal - osFree) / osTotal) * 100) : 0;

  const useContainerScope = containerMemoryUsedPct !== null;
  return {
    capturedAt: new Date().toISOString(),
    daemonRssMb,
    daemonPeakRssMb: processLifetimePeakRssMb,
    v8HeapUsedMb: round1(mem.heapUsed / 1048576),
    v8HeapTotalMb: round1(mem.heapTotal / 1048576),
    v8ExternalMb: round1(mem.external / 1048576),
    v8ArrayBuffersMb: round1(mem.arrayBuffers / 1048576),
    orcaChildrenTotalRssMb,
    orcaChildrenByPidMb,
    containerMemoryCurrentMb,
    cgroupMemoryLimitMb,
    containerMemoryUsedPct,
    osRamUsedPct,
    effectiveRamPressurePct: useContainerScope ? containerMemoryUsedPct! : osRamUsedPct,
    effectiveRamPressureScope: useContainerScope ? 'cgroup_container' : 'os_host',
    caches: {
      stlBufferCacheMb: round2((opts?.stlBufferCacheBytes ?? 0) / 1048576),
      stlBufferCacheMaxMb: round2((opts?.stlBufferCacheMaxBytes ?? 0) / 1048576),
      cellRuntimeCacheEntries: opts?.cellRuntimeCacheEntries ?? 0,
      cellRuntimeCacheMaxEntries: opts?.cellRuntimeCacheMaxEntries ?? 0,
    },
  };
}

/**
 * Probes actual filesystem free space using `fs.statfsSync`.
 * NEVER fabricates sufficient space when measurement fails — explicitly reports `status: 'UNKNOWN'`.
 */
export function probeMountDiskSpace(
  label: string,
  targetPath: string,
  opts?: { minFreeReserveMb?: number; warnFreeMb?: number },
): MountDiskProbe {
  const minFreeReserveMb = opts?.minFreeReserveMb ?? 512;
  const warnFreeMb = opts?.warnFreeMb ?? Math.max(minFreeReserveMb * 2, 1536);
  const resolved = path.resolve(targetPath);

  // Walk up to nearest existing parent directory if targetPath hasn't been created yet
  let probePath = resolved;
  while (!fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }

  try {
    if (typeof fs.statfsSync !== 'function' || !fs.existsSync(probePath)) {
      return {
        label,
        targetPath: resolved,
        status: 'UNKNOWN',
        totalMb: null,
        freeMb: null,
        availableMb: null,
        usedPct: null,
        note: 'statfs unavailable or path does not exist — cannot verify free disk space',
      };
    }
    const st = fs.statfsSync(probePath);
    const bsize = Number(st.bsize);
    const blocks = Number(st.blocks);
    const bfree = Number(st.bfree);
    const bavail = Number(st.bavail);
    if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(blocks) || blocks <= 0) {
      return {
        label,
        targetPath: resolved,
        status: 'UNKNOWN',
        totalMb: null,
        freeMb: null,
        availableMb: null,
        usedPct: null,
        note: 'statfs returned zero/non-finite block metrics (virtual mount) — reporting UNKNOWN',
      };
    }

    const totalMb = round1((blocks * bsize) / 1048576);
    const freeMb = round1((bfree * bsize) / 1048576);
    const availableMb = round1((bavail * bsize) / 1048576);
    const usedPct = totalMb > 0 ? round1(((totalMb - availableMb) / totalMb) * 100) : null;

    let status: DiskPressureStatus = 'OK';
    let note: string | null = null;
    if (availableMb < minFreeReserveMb) {
      status = 'CRITICAL';
      note = `Available space ${availableMb} MB < reserved checkpoint minimum ${minFreeReserveMb} MB`;
    } else if (availableMb < warnFreeMb) {
      status = 'WARNING';
      note = `Low disk space: ${availableMb} MB available (warning threshold ${warnFreeMb} MB)`;
    }

    return {
      label,
      targetPath: resolved,
      status,
      totalMb,
      freeMb,
      availableMb,
      usedPct,
      note,
    };
  } catch (err) {
    return {
      label,
      targetPath: resolved,
      status: 'UNKNOWN',
      totalMb: null,
      freeMb: null,
      availableMb: null,
      usedPct: null,
      note: `Disk probe error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function evaluateDiskPressure(
  targets: Array<{ label: string; targetPath: string }>,
  opts?: {
    minFreeReserveMb?: number;
    warnFreeMb?: number;
    activeJobTempReservedMb?: number;
    hostDiskStatusPath?: string | null;
  },
): DiskPressureReport {
  const minFreeReserveMb = opts?.minFreeReserveMb ?? Math.max(256, Number(process.env.LAB_MIN_FREE_DISK_MB || 512));
  const activeJobTempReservedMb = Math.max(0, Math.round(opts?.activeJobTempReservedMb ?? 0));
  const effectiveRequiredFreeMb = minFreeReserveMb + activeJobTempReservedMb;
  const warnFreeMb = opts?.warnFreeMb ?? Math.max(effectiveRequiredFreeMb * 2, 1536);

  const mounts = targets.map((t) =>
    probeMountDiskSpace(t.label, t.targetPath, {
      minFreeReserveMb: effectiveRequiredFreeMb,
      warnFreeMb,
    }),
  );

  // Include Windows host physical drive & Docker VHDX drive probe if configured (never assume Linux statfs covers C:!)
  if (opts?.hostDiskStatusPath) {
    let loadedHost: HostDiskStatusFile | null = null;
    try {
      if (fs.existsSync(opts.hostDiskStatusPath)) {
        const parsed = JSON.parse(fs.readFileSync(opts.hostDiskStatusPath, 'utf8')) as HostDiskStatusFile;
        const ageMs = parsed?.probedAt ? Date.now() - new Date(parsed.probedAt).getTime() : Infinity;
        if (Array.isArray(parsed?.drives) && Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= 180_000) {
          loadedHost = parsed;
        }
      }
    } catch {
      loadedHost = null;
    }

    if (loadedHost && loadedHost.drives.length > 0) {
      for (const d of loadedHost.drives) {
        if (typeof d.freeMb !== 'number' || !Number.isFinite(d.freeMb)) {
          mounts.push({
            label: d.label,
            targetPath: d.targetPath || d.driveLetter,
            status: 'UNKNOWN',
            totalMb: d.totalMb ?? null,
            freeMb: null,
            availableMb: null,
            usedPct: null,
            note: d.note ?? 'Windows host drive free space unmeasurable — reporting UNKNOWN',
          });
        } else {
          let status: DiskPressureStatus = 'OK';
          let note: string | null = d.note ?? null;
          if (d.freeMb < effectiveRequiredFreeMb) {
            status = 'CRITICAL';
            note = `Host ${d.driveLetter} free ${d.freeMb} MB < required ${effectiveRequiredFreeMb} MB (checkpoint ${minFreeReserveMb} + active jobs ${activeJobTempReservedMb} MB)`;
          } else if (d.freeMb < warnFreeMb) {
            status = 'WARNING';
            note = `Host ${d.driveLetter} low space: ${d.freeMb} MB free`;
          }
          mounts.push({
            label: d.label,
            targetPath: d.targetPath || d.driveLetter,
            status,
            totalMb: d.totalMb ?? null,
            freeMb: d.freeMb,
            availableMb: d.freeMb,
            usedPct:
              d.totalMb && d.totalMb > 0 ? round1(((d.totalMb - d.freeMb) / d.totalMb) * 100) : null,
            note,
          });
        }
      }
    } else if (process.platform === 'linux') {
      // Running inside Linux container without fresh Windows host probe: explicitly report UNKNOWN for host VHDX drive!
      mounts.push({
        label: 'windows_host_vhdx_drive',
        targetPath: opts.hostDiskStatusPath,
        status: 'UNKNOWN',
        totalMb: null,
        freeMb: null,
        availableMb: null,
        usedPct: null,
        note: 'Host disk probe (.control/host-disk-status.json) not present or stale — run host-disk-probe.ps1 on Windows host to monitor C:/Docker VHDX drive.',
      });
    }
  }

  const critical = mounts.filter((m) => m.status === 'CRITICAL');
  const warnings = mounts.filter((m) => m.status === 'WARNING');
  const unknowns = mounts.filter((m) => m.status === 'UNKNOWN');

  let overallStatus: DiskPressureStatus = 'OK';
  let reason: string | null = null;
  if (critical.length > 0) {
    overallStatus = 'CRITICAL';
    reason = critical.map((m) => `${m.label}: ${m.note}`).join(' | ');
  } else if (warnings.length > 0) {
    overallStatus = 'WARNING';
    reason = warnings.map((m) => `${m.label}: ${m.note}`).join(' | ');
  } else if (unknowns.length === mounts.length && mounts.length > 0) {
    overallStatus = 'UNKNOWN';
    reason = unknowns.map((m) => `${m.label}: ${m.note}`).join(' | ');
  }

  return {
    checkedAt: new Date().toISOString(),
    overallStatus,
    minFreeReserveMb,
    activeJobTempReservedMb,
    shouldBlockDispatch: critical.length > 0,
    reason,
    mounts,
  };
}

/**
 * Tracks Node.js event-loop responsiveness & heartbeat cadence for the Worker Daemon.
 */
export class ControlPlaneHealthMonitor {
  private readonly histogram: IntervalHistogram;
  private readonly expectedIntervalMs: number;
  /** Uses monotonic clock (`performance.now()`) so WSL2/NTP wall-clock jumps never fabricate false lag! */
  private lastTickAtMonoMs: number;
  private lastLagMs = 0;
  private maxLagMs = 0;
  private consecutiveDelayedCount = 0;
  private lastCommandAckLatencyMs: number | null = null;

  constructor(expectedHeartbeatIntervalMs = 1500) {
    this.expectedIntervalMs = expectedHeartbeatIntervalMs;
    this.lastTickAtMonoMs = performance.now();
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
  }

  recordHeartbeatTick(nowMonoMs = performance.now()): void {
    const elapsed = Math.max(0, nowMonoMs - this.lastTickAtMonoMs);
    const lag = Math.max(0, elapsed - this.expectedIntervalMs);
    this.lastLagMs = Math.round(lag);
    if (this.lastLagMs > this.maxLagMs) this.maxLagMs = this.lastLagMs;
    if (this.lastLagMs > this.expectedIntervalMs) {
      this.consecutiveDelayedCount++;
    } else {
      this.consecutiveDelayedCount = 0;
    }
    this.lastTickAtMonoMs = nowMonoMs;
  }

  recordCommandAck(requestedAtIso: string, acceptedAtMs = Date.now()): number {
    const reqMs = new Date(requestedAtIso).getTime();
    const latency = Number.isFinite(reqMs) ? Math.max(0, acceptedAtMs - reqMs) : 0;
    this.lastCommandAckLatencyMs = latency;
    return latency;
  }

  getEventLoopMetrics(): EventLoopDelayMetrics {
    const toMs = (ns: number) => (Number.isFinite(ns) && ns > 0 ? round2(ns / 1e6) : 0);
    return {
      p50Ms: toMs(this.histogram.percentile(50)),
      p95Ms: toMs(this.histogram.percentile(95)),
      p99Ms: toMs(this.histogram.percentile(99)),
      maxMs: toMs(this.histogram.max),
      meanMs: toMs(this.histogram.mean),
    };
  }

  getHeartbeatHealth(): HeartbeatHealthMetrics {
    return {
      expectedIntervalMs: this.expectedIntervalMs,
      lastLagMs: this.lastLagMs,
      maxLagMs: this.maxLagMs,
      consecutiveDelayedCount: this.consecutiveDelayedCount,
      lastCommandAckLatencyMs: this.lastCommandAckLatencyMs,
    };
  }

  stop(): void {
    try {
      this.histogram.disable();
    } catch {
      /* ignore */
    }
  }
}
