import { createHash } from 'crypto';
import * as fs from 'fs';
import { verifyRuntimeEngine } from './runtime-identity';
import * as os from 'os';
import * as path from 'path';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import {
  type AuthoritativeProfileContext,
  AuthoritativeProfileRegistryService,
} from '../configuration/authoritative-profile-registry.service';
import { resolveConfiguration } from '../configuration/config-resolver';
import { GeometryAnalysisService } from '../context/geometry-analysis.service';
import { buildPrintContext } from '../context/print-context';
import type { SlicerExecutionAdapter } from '../experiments/headless-slicing.service';
import { createStandaloneIntelligenceCore, resolveOfflineSlicerAdapter } from './shared-core-runtime';

/**
 * AUTO Performance Tuning & Hardware Benchmark Service for Portable Offline Lab
 * (Final Addendum — Auto Performance Tuning & Target Hardware Optimization).
 *
 * Strictly CPU-bound OrcaSlicer 2.3.0 CLI tuning:
 *  - ZERO GPU passthrough or CUDA dependency (OrcaSlicer slicing is pure CPU).
 *  - Probes real visible CPU cores (respecting Linux cgroup v1/v2 quotas) and RAM.
 *  - Benchmarks real OrcaSlicer slicing throughput across safe (concurrency, threadsPerJob) pairs.
 *  - Selects highest sustainable throughput within CPU/RAM guardrails for multi-day unattended runs.
 *  - Never claims benchmark results for hardware other than the machine that executed the run.
 */

export interface RuntimeHardwareProfile {
  detectedAt: string;
  hostname: string;
  platform: string;
  arch: string;
  cpuModel: string;
  osLogicalCores: number;
  cgroupCpuQuotaCores: number | null;
  effectiveCpuCores: number;
  osTotalRamMb: number;
  osFreeRamMb: number;
  cgroupMemLimitMb: number | null;
  effectiveRamMb: number;
  gpuPassthroughRequired: false;
  cudaRequired: false;
  orcaExecutionMode: 'cpu_only_headless';
  networkModeNote: string;
}

export interface PerfSweepCandidate {
  concurrency: number;
  threadsPerJob: number;
  label: string;
  rationale: string;
}

export interface PerfSweepPointResult {
  concurrency: number;
  threadsPerJob: number;
  label: string;
  slicesAttempted: number;
  slicesSucceeded: number;
  slicesFailed: number;
  wallDurationSec: number;
  avgWallSecPerSlice: number;
  slicesPerMinute: number;
  /** V2 End-to-End Pipeline Metrics (Part B Section 4) */
  attemptsPerMinute?: number;
  actualOrcaInvocationsPerMinute?: number;
  effectiveExperimentsPerMinute?: number;
  baselineCoveragePerMinute?: number;
  medianEndToEndSec?: number;
  p90EndToEndSec?: number;
  peakProcessRssMb: number;
  peakSystemRamUsedPct: number;
  cpuLoad1m: number;
  memorySafe: boolean;
  eligibleForSelection: boolean;
  rejectionReason: string | null;
}

export interface AutoPerfBenchmarkReport {
  schemaVersion: '1.0.0';
  generatedAt: string;
  engineVersion: string;
  benchmarkMode?: 'full_end_to_end_pipeline';
  orcaThreadControlMechanism?: 'linux_taskset_sched_getaffinity' | 'env_only_fallback';
  benchmarkModelUsed: {
    source: 'user_models_dir' | 'builtin_calibration_stl';
    filename: string;
    bytes: number;
    sha256: string;
    stratifiedModels?: Array<{
      tier: 'light' | 'medium' | 'heavy';
      filename: string;
      bytes: number;
      sha256: string;
    }>;
  };
  detectedHardware: RuntimeHardwareProfile;
  measuredOnCurrentMachineOnly: true;
  targetHardwareGuidance: {
    targetProfileLabel: string;
    gpuPassthroughRequired: false;
    recommendedWsl2Config: {
      processors: number;
      memory: string;
      swap: string;
    };
    expectedSafeConcurrencyBand: string;
    sustainedMultiDayThermalNote: string;
    verificationRequirement: string;
  };
  sweepResults: PerfSweepPointResult[];
  recommendedProfile: {
    concurrency: number;
    threadsPerJob: number;
    maxMemoryMb: number;
    estimatedSlicesPerMinute: number;
    estimatedHoursFor1000Slices: number | null;
    estimatedHoursFor2000Slices: number | null;
    selectionReason: string;
  };
}

function readLinuxCgroupCpuCores(): number | null {
  try {
    if (fs.existsSync('/sys/fs/cgroup/cpu.max')) {
      const [quotaStr, periodStr] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
      if (quotaStr && quotaStr !== 'max') {
        const q = Number(quotaStr);
        const p = Number(periodStr || '100000');
        if (Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0) {
          return Math.max(1, Math.round((q / p) * 10) / 10);
        }
      }
    }
    if (
      fs.existsSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us') &&
      fs.existsSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us')
    ) {
      const q = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
      const p = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
      if (Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0) {
        return Math.max(1, Math.round((q / p) * 10) / 10);
      }
    }
  } catch {
    /* non-Linux or restricted cgroup */
  }
  return null;
}

function readLinuxCgroupMemoryLimitMb(): number | null {
  try {
    for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const bytes = Number(raw);
      // Ignore kernel sentinel values (> 1 PB)
      if (Number.isFinite(bytes) && bytes > 64 * 1024 * 1024 && bytes < 1e15) {
        return Math.round(bytes / (1024 * 1024));
      }
    }
  } catch {
    /* non-Linux */
  }
  return null;
}

export function probeRuntimeHardware(): RuntimeHardwareProfile {
  const cpus = os.cpus();
  const osLogicalCores = Math.max(1, cpus.length);
  const cgroupCpuQuotaCores = readLinuxCgroupCpuCores();
  const effectiveCpuCores = Math.max(
    1,
    cgroupCpuQuotaCores ? Math.min(osLogicalCores, Math.floor(cgroupCpuQuotaCores)) : osLogicalCores,
  );
  const osTotalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const osFreeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const cgroupMemLimitMb = readLinuxCgroupMemoryLimitMb();
  const effectiveRamMb = cgroupMemLimitMb ? Math.min(osTotalRamMb, cgroupMemLimitMb) : osTotalRamMb;

  const ifaces = Object.keys(os.networkInterfaces()).filter((n) => n !== 'lo');
  return {
    detectedAt: new Date().toISOString(),
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    osLogicalCores,
    cgroupCpuQuotaCores,
    effectiveCpuCores,
    osTotalRamMb,
    osFreeRamMb,
    cgroupMemLimitMb,
    effectiveRamMb,
    gpuPassthroughRequired: false,
    cudaRequired: false,
    orcaExecutionMode: 'cpu_only_headless',
    networkModeNote:
      ifaces.length === 0
        ? 'Air-gapped (network_mode: none — loopback only)'
        : `Interfaces present: ${ifaces.join(', ')}`,
  };
}

/**
 * Generates safe (concurrency, threadsPerJob) benchmark candidates bounded by real CPU & RAM.
 * On multi-core CPUs like Ryzen 5 5600H (6C/12T), OrcaSlicer process-level concurrency with
 * threadsPerJob=1..2 typically scales significantly better than fewer high-thread jobs.
 */
export function buildSafeSweepProfiles(hw: RuntimeHardwareProfile): PerfSweepCandidate[] {
  // Reserve headroom for OS + Node runtime; budget ~1,024 MB per concurrent OrcaSlicer worker safely.
  const maxWorkersByRam = Math.max(1, Math.min(10, Math.floor((hw.effectiveRamMb * 0.78) / 950)));
  // Cap concurrency to effectiveCpuCores (for 6C/12T, up to 8 concurrent processes keeps laptop thermally sustainable)
  const maxWorkersByCpu = Math.max(1, Math.min(8, Math.floor(hw.effectiveCpuCores)));
  const maxSafeConcurrency = Math.max(1, Math.min(maxWorkersByRam, maxWorkersByCpu));

  const raw: PerfSweepCandidate[] = [
    {
      concurrency: 1,
      threadsPerJob: 2,
      label: 'c1_t2',
      rationale: 'Single-worker baseline (2 Orca threads)',
    },
    {
      concurrency: 2,
      threadsPerJob: 2,
      label: 'c2_t2',
      rationale: 'Conservative dual-worker (2 threads/job)',
    },
    { concurrency: 4, threadsPerJob: 2, label: 'c4_t2', rationale: 'Balanced quad-worker (2 threads/job)' },
    {
      concurrency: 4,
      threadsPerJob: 1,
      label: 'c4_t1',
      rationale: 'Low-contention quad-worker (1 thread/job)',
    },
    {
      concurrency: 6,
      threadsPerJob: 2,
      label: 'c6_t2',
      rationale: 'High-throughput 6-worker (2 threads/job, saturates 12T)',
    },
    {
      concurrency: 6,
      threadsPerJob: 1,
      label: 'c6_t1',
      rationale: 'Sustained 6-worker (1 thread/job, optimal 6C/12T thermal balance)',
    },
    {
      concurrency: 8,
      threadsPerJob: 1,
      label: 'c8_t1',
      rationale: 'Aggressive 8-worker (1 thread/job, max parallel I/O overlap)',
    },
  ];

  const filtered = raw.filter(
    (p) =>
      p.concurrency <= maxSafeConcurrency &&
      p.concurrency * p.threadsPerJob <= Math.max(2, hw.effectiveCpuCores + 2),
  );
  if (filtered.length === 0) {
    return [
      { concurrency: 1, threadsPerJob: 1, label: 'c1_t1', rationale: 'Minimal safe single-worker fallback' },
    ];
  }
  return filtered;
}

/**
 * Generates a compact, valid watertight binary/ASCII benchmark STL (a 36x28x24mm stepped overhang bracket)
 * so Auto Benchmark can run even before the user copies STLs into `models/`.
 */
export function buildBuiltinCalibrationBracketStl(): Buffer {
  const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const addBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
    const p: Array<[number, number, number]> = [
      [x0, y0, z0],
      [x1, y0, z0],
      [x1, y1, z0],
      [x0, y1, z0],
      [x0, y0, z1],
      [x1, y0, z1],
      [x1, y1, z1],
      [x0, y1, z1],
    ];
    const faces: Array<[number, number, number, number]> = [
      [0, 2, 1, 0],
      [0, 3, 2, 0], // bottom
      [4, 5, 6, 1],
      [4, 6, 7, 1], // top
      [0, 1, 5, 2],
      [0, 5, 4, 2], // front
      [2, 3, 7, 3],
      [2, 7, 6, 3], // back
      [0, 4, 7, 4],
      [0, 7, 3, 4], // left
      [1, 2, 6, 5],
      [1, 6, 5, 5], // right
    ];
    for (const [a, b, c] of faces) tris.push([p[a], p[b], p[c]]);
  };
  // Base flange + vertical riser + cantilevered overhang ledge
  addBox(0, 0, 0, 36, 28, 6);
  addBox(0, 0, 6, 12, 28, 24);
  addBox(12, 4, 18, 32, 24, 24);

  const lines = ['solid offline_lab_calibration_bracket'];
  for (const [a, b, c] of tris) {
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      uz = b[2] - a[2];
    const vx = c[0] - a[0],
      vy = c[1] - a[1],
      vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    lines.push(`  facet normal ${nx.toFixed(6)} ${ny.toFixed(6)} ${nz.toFixed(6)}`);
    lines.push('    outer loop');
    lines.push(`      vertex ${a[0].toFixed(3)} ${a[1].toFixed(3)} ${a[2].toFixed(3)}`);
    lines.push(`      vertex ${b[0].toFixed(3)} ${b[1].toFixed(3)} ${b[2].toFixed(3)}`);
    lines.push(`      vertex ${c[0].toFixed(3)} ${c[1].toFixed(3)} ${c[2].toFixed(3)}`);
    lines.push('    endloop');
    lines.push('  endfacet');
  }
  lines.push('endsolid offline_lab_calibration_bracket');
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function sampleStratifiedStlsFromDir(
  dirPath: string,
): Array<{ tier: 'light' | 'medium' | 'heavy'; filename: string; buffer: Buffer; sha256: string }> {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const found: Array<{ full: string; size: number }> = [];
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.stl')) {
        const size = fs.statSync(full).size;
        if (size >= 84 && size <= 20 * 1024 * 1024) found.push({ full, size });
      }
    }
  }
  if (found.length === 0) return [];
  found.sort((a, b) => a.size - b.size);
  const pickIndices =
    found.length >= 3
      ? [
          { tier: 'light' as const, idx: Math.floor(found.length * 0.15) },
          { tier: 'medium' as const, idx: Math.floor(found.length * 0.5) },
          { tier: 'heavy' as const, idx: Math.min(found.length - 1, Math.floor(found.length * 0.85)) },
        ]
      : found.map((_, i) => ({
          tier: (i === 0 ? 'light' : 'medium') as 'light' | 'medium' | 'heavy',
          idx: i,
        }));

  const seen = new Set<string>();
  const out: Array<{ tier: 'light' | 'medium' | 'heavy'; filename: string; buffer: Buffer; sha256: string }> =
    [];
  for (const p of pickIndices) {
    const item = found[p.idx];
    if (!item || seen.has(item.full)) continue;
    seen.add(item.full);
    const buf = fs.readFileSync(item.full);
    out.push({
      tier: p.tier,
      filename: path.basename(item.full),
      buffer: buf,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }
  return out;
}

export function selectBestPerfProfile(
  results: PerfSweepPointResult[],
  hw: RuntimeHardwareProfile,
): AutoPerfBenchmarkReport['recommendedProfile'] {
  const eligible = results.filter((r) => r.eligibleForSelection && r.slicesSucceeded > 0);
  if (eligible.length === 0) {
    return {
      concurrency: 1,
      threadsPerJob: 1,
      maxMemoryMb: Math.max(1024, Math.min(3584, Math.round(hw.effectiveRamMb * 0.65))),
      estimatedSlicesPerMinute: 0,
      estimatedHoursFor1000Slices: null,
      estimatedHoursFor2000Slices: null,
      selectionReason: 'Fallback to conservative c1_t1 because no sweep candidate completed cleanly.',
    };
  }

  // Sort by highest effective experiments/min (falling back to slices/min), then apply multi-day
  // sustainability tie-break: if a lower-concurrency config delivers >= 95% of peak effective throughput,
  // prefer it to reduce laptop thermals & RAM churn!
  const scoreOf = (r: PerfSweepPointResult) =>
    r.effectiveExperimentsPerMinute && r.effectiveExperimentsPerMinute > 0
      ? r.effectiveExperimentsPerMinute
      : r.slicesPerMinute;
  const sorted = [...eligible].sort((a, b) => scoreOf(b) - scoreOf(a));
  const peakSpm = scoreOf(sorted[0]);
  const nearPeak = eligible
    .filter((r) => scoreOf(r) >= peakSpm * 0.95)
    .sort((a, b) => a.concurrency - b.concurrency || a.peakSystemRamUsedPct - b.peakSystemRamUsedPct);
  const winner = nearPeak[0] ?? sorted[0];

  const estHrs1000 =
    winner.slicesPerMinute > 0 ? Math.round((1000 / winner.slicesPerMinute / 60) * 100) / 100 : null;
  const estHrs2000 =
    winner.slicesPerMinute > 0 ? Math.round((2000 / winner.slicesPerMinute / 60) * 100) / 100 : null;

  return {
    concurrency: winner.concurrency,
    threadsPerJob: winner.threadsPerJob,
    maxMemoryMb: Math.max(2048, Math.min(16384, Math.round(hw.effectiveRamMb * 0.75))),
    estimatedSlicesPerMinute: winner.slicesPerMinute,
    estimatedHoursFor1000Slices: estHrs1000,
    estimatedHoursFor2000Slices: estHrs2000,
    selectionReason:
      winner.label === sorted[0].label
        ? `Selected ${winner.label} (${winner.slicesPerMinute} slices/min, ${winner.avgWallSecPerSlice}s/slice, peak RAM ${winner.peakSystemRamUsedPct}%) as highest sustainable throughput within CPU/RAM limits.`
        : `Selected ${winner.label} (${winner.slicesPerMinute} slices/min, within 5% of peak ${peakSpm} slices/min from ${sorted[0].label}) to minimize sustained multi-day thermal & RAM pressure.`,
  };
}

export class AutoPerformanceTunerService {
  private readonly registry: AuthoritativeProfileRegistryService;
  private readonly geometry = new GeometryAnalysisService();

  constructor(registry?: AuthoritativeProfileRegistryService) {
    this.registry = registry ?? new AuthoritativeProfileRegistryService();
  }

  // Build stratified synthetic light/medium/heavy STLs if user models dir is empty so benchmark
  // always exercises uneven mesh complexity instead of a single tiny fixture!
  private buildStratifiedFallbackStls(): Array<{
    tier: 'light' | 'medium' | 'heavy';
    filename: string;
    buffer: Buffer;
    sha256: string;
  }> {
    const lightBuf = buildBuiltinCalibrationBracketStl();
    // Medium: multi-ribbed heatsink housing (~180 facets)
    const buildRibbedStl = (ribs: number, name: string): Buffer => {
      const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
      const addBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
        const p: Array<[number, number, number]> = [
          [x0, y0, z0],
          [x1, y0, z0],
          [x1, y1, z0],
          [x0, y1, z0],
          [x0, y0, z1],
          [x1, y0, z1],
          [x1, y1, z1],
          [x0, y1, z1],
        ];
        const faces = [
          [0, 2, 1],
          [0, 3, 2],
          [4, 5, 6],
          [4, 6, 7],
          [0, 1, 5],
          [0, 5, 4],
          [2, 3, 7],
          [2, 7, 6],
          [0, 4, 7],
          [0, 7, 3],
          [1, 2, 6],
          [1, 6, 5],
        ];
        for (const [a, b, c] of faces) tris.push([p[a], p[b], p[c]]);
      };
      addBox(0, 0, 0, 60, 48, 6);
      for (let i = 0; i < ribs; i++) {
        const x0 = 2 + i * (56 / ribs);
        const x1 = x0 + Math.max(1.2, 56 / ribs - 1.2);
        addBox(x0, 2, 6, x1, 46, 26 + (i % 3) * 6);
      }
      // Binary STL for compact, realistic complex mesh representation
      const buf = Buffer.alloc(84 + tris.length * 50);
      buf.write(`synthetic_${name}`, 0, 'ascii');
      buf.writeUInt32LE(tris.length, 80);
      let off = 84;
      for (const [a, b, c] of tris) {
        const ux = b[0] - a[0],
          uy = b[1] - a[1],
          uz = b[2] - a[2];
        const vx = c[0] - a[0],
          vy = c[1] - a[1],
          vz = c[2] - a[2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len;
        ny /= len;
        nz /= len;
        buf.writeFloatLE(nx, off);
        buf.writeFloatLE(ny, off + 4);
        buf.writeFloatLE(nz, off + 8);
        buf.writeFloatLE(a[0], off + 12);
        buf.writeFloatLE(a[1], off + 16);
        buf.writeFloatLE(a[2], off + 20);
        buf.writeFloatLE(b[0], off + 24);
        buf.writeFloatLE(b[1], off + 28);
        buf.writeFloatLE(b[2], off + 32);
        buf.writeFloatLE(c[0], off + 36);
        buf.writeFloatLE(c[1], off + 40);
        buf.writeFloatLE(c[2], off + 44);
        buf.writeUInt16LE(0, off + 48);
        off += 50;
      }
      return buf;
    };

    const medBuf = buildRibbedStl(14, 'medium_heatsink');
    const heavyBuf = buildRibbedStl(48, 'heavy_dense_array');
    return [
      {
        tier: 'light',
        filename: 'builtin-light-bracket.stl',
        buffer: lightBuf,
        sha256: createHash('sha256').update(lightBuf).digest('hex'),
      },
      {
        tier: 'medium',
        filename: 'builtin-medium-heatsink.stl',
        buffer: medBuf,
        sha256: createHash('sha256').update(medBuf).digest('hex'),
      },
      {
        tier: 'heavy',
        filename: 'builtin-heavy-dense-array.stl',
        buffer: heavyBuf,
        sha256: createHash('sha256').update(heavyBuf).digest('hex'),
      },
    ];
  }

  async runAutoBenchmark(opts: {
    workspaceDir: string;
    modelsDirectory?: string;
    slicerAdapterFactory?: () => SlicerExecutionAdapter;
    sweepOverride?: PerfSweepCandidate[];
    minSlicesPerLevel?: number;
    onProgress?: (msg: string) => void;
  }): Promise<AutoPerfBenchmarkReport> {
    const engineVersion = opts.slicerAdapterFactory ? 'OrcaSlicer 2.5.3' : (await verifyRuntimeEngine()).engineVersion;
    const hw = probeRuntimeHardware();
    const sweep = opts.sweepOverride ?? buildSafeSweepProfiles(hw);
    opts.onProgress?.(
      `Hardware detected: ${hw.cpuModel} | effectiveCores=${hw.effectiveCpuCores} (os=${hw.osLogicalCores}) | effectiveRAM=${hw.effectiveRamMb} MB | GPU required: false`,
    );

    const sampledUserStls = opts.modelsDirectory ? sampleStratifiedStlsFromDir(opts.modelsDirectory) : [];
    const benchmarkModels =
      sampledUserStls.length > 0 ? sampledUserStls : this.buildStratifiedFallbackStls();
    const primaryModel = benchmarkModels[Math.floor(benchmarkModels.length / 2)];
    const hasTaskset =
      process.platform === 'linux' && (fs.existsSync('/usr/bin/taskset') || fs.existsSync('/bin/taskset'));

    // Select diverse verified contexts across all 4 printers for realistic multi-printer load
    const preferredIds = [
      'bambu:a1:0.4:PLA',
      'elegoo:cc1:0.4:PLA',
      'anycubic:kobra-x:0.4:PLA',
      'flashforge:creator-5:0.4:PLA',
      'bambu:a1:0.6:PETG',
      'elegoo:cc1:0.6:PETG',
      'anycubic:kobra-x:0.6:PLA',
      'flashforge:creator-5:0.6:PLA',
    ];
    const contexts: AuthoritativeProfileContext[] = [];
    for (const id of preferredIds) {
      const c = this.registry.getByContextId(id);
      if (c && c.status === 'eligible_virtual_slicing') contexts.push(c);
    }
    if (contexts.length === 0) {
      throw new Error('No eligible authoritative contexts available for Auto Performance Benchmark.');
    }

    // Build stratified (model × context) end-to-end tasks running full Shared Core V2 pipeline:
    // Safety Gate Tier 1/2 -> OrcaSlicer (with Linux taskset affinity) -> Tier 3 -> Canonical Measurement -> Time Attribution -> Independent Eval!
    const core = createStandaloneIntelligenceCore();
    const preparedTasks = contexts.map((ctx, idx) => {
      const m = benchmarkModels[idx % benchmarkModels.length];
      const hwSpecs = resolvePrinterHardwareSpecs(ctx.brand, ctx.modelSlug);
      const geom = this.geometry.analyzeStl(m.filename, m.buffer, {
        buildVolumeMm: hwSpecs.buildVolumeMm,
      });
      const pCtx = buildPrintContext({
        printerBrand: ctx.brand,
        printerModel: ctx.modelSlug,
        materialCode: ctx.materialFamily,
        nozzleDiameterMm: ctx.nozzleDiameterMm,
        purpose: 'unknown',
        geometry: geom,
      });
      const factoryBundle = this.registry.buildFactoryConfigurationBundle(ctx);
      const resolved = resolveConfiguration({
        hardwareSpecs: hwSpecs,
        modelHash: m.sha256,
        sceneHash: `bench_${ctx.contextId}_${m.sha256.slice(0, 8)}`,
        purpose: 'unknown',
        factoryPreset: factoryBundle,
      });
      return { model: m, ctx, hwSpecs, geom, pCtx, resolved };
    });

    const prevEnvThreads = process.env.SLICER_THREADS_PER_JOB;
    const sweepResults: PerfSweepPointResult[] = [];
    const minSlices = Math.max(2, opts.minSlicesPerLevel ?? 4);

    try {
      for (const cand of sweep) {
        const totalTasks = Math.max(minSlices, cand.concurrency);
        process.env.SLICER_THREADS_PER_JOB = String(cand.threadsPerJob);
        opts.onProgress?.(
          `Benchmarking full pipeline ${cand.label} (workers=${cand.concurrency}, threads/job=${cand.threadsPerJob}, models=${benchmarkModels.length}, tasks=${totalTasks})...`,
        );

        let nextIdx = 0;
        let succeeded = 0;
        let failed = 0;
        let orcaInvoked = 0;
        let effectiveCount = 0;
        const latenciesMs: number[] = [];
        let peakRssMb = Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
        let peakSysPct = Math.round((1 - os.freemem() / os.totalmem()) * 100 * 10) / 10;

        const sampler = setInterval(() => {
          const rss = Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
          const sysPct = Math.round((1 - os.freemem() / os.totalmem()) * 100 * 10) / 10;
          if (rss > peakRssMb) peakRssMb = rss;
          if (sysPct > peakSysPct) peakSysPct = sysPct;
        }, 250);

        const t0 = Date.now();
        try {
          const workers = Array.from({ length: cand.concurrency }, async (_, slotIdx) => {
            const adapter = opts.slicerAdapterFactory
              ? opts.slicerAdapterFactory()
              : resolveOfflineSlicerAdapter({
                  preferDirectCli: true,
                  threadsPerJob: cand.threadsPerJob,
                });
            // Keep per-run cache clear so every benchmark attempt exercises the real end-to-end pipeline
            while (true) {
              const idx = nextIdx++;
              if (idx >= totalTasks) return;
              const t = preparedTasks[idx % preparedTasks.length];
              const jobStart = Date.now();
              try {
                const { record } = await core.headlessSlicing.sliceImmutableSnapshot({
                  modelArtifact: {
                    modelId: `bench_${cand.label}_${idx}`,
                    filename: t.model.filename,
                    modelFamily: `bench_fam_${t.model.sha256.slice(0, 8)}`,
                    stlBuffer: t.model.buffer,
                    stlSha256: t.model.sha256,
                  },
                  sceneSnapshot: { transforms: {}, layerRanges: [] },
                  resolvedConfiguration: t.resolved,
                  printContext: t.pCtx,
                  hardwareSpecs: t.hwSpecs,
                  engineVersion,
                  optimizerVersion: `bench_${cand.label}_${idx}`,
                  knowledgeSnapshotVersion: 'bench_snapshot',
                  randomSeed: idx + 1,
                  executionMode: 'validation_pilot',
                  precomputedGeometry: t.geom,
                  slicerAdapter: adapter,
                  artifactStorage: null,
                });
                void slotIdx;
                latenciesMs.push(Date.now() - jobStart);
                if (record.orcaInvoked) orcaInvoked++;
                if (!record.sliceFailureReason && record.measurementReport && record.evaluationReport) {
                  succeeded++;
                  if (record.validationResult.tier12Passed && record.validationResult.tier3Passed) {
                    effectiveCount++;
                  }
                } else {
                  failed++;
                }
              } catch {
                latenciesMs.push(Date.now() - jobStart);
                failed++;
              }
            }
          });
          await Promise.all(workers);
        } finally {
          clearInterval(sampler);
          core.headlessSlicing.clearCache();
        }

        const wallDurationSec = Math.max(0.05, Math.round(((Date.now() - t0) / 1000) * 100) / 100);
        const avgWallSecPerSlice =
          succeeded > 0 ? Math.round((wallDurationSec / succeeded) * 100) / 100 : wallDurationSec;
        const attemptsPerMinute = Math.round((totalTasks / wallDurationSec) * 60 * 10) / 10;
        const actualOrcaInvocationsPerMinute = Math.round((orcaInvoked / wallDurationSec) * 60 * 10) / 10;
        const effectiveExperimentsPerMinute = Math.round((effectiveCount / wallDurationSec) * 60 * 10) / 10;
        const slicesPerMinute = succeeded > 0 ? Math.round((succeeded / wallDurationSec) * 60 * 10) / 10 : 0;

        latenciesMs.sort((a, b) => a - b);
        const medMs = latenciesMs.length
          ? latenciesMs.length % 2 === 1
            ? latenciesMs[(latenciesMs.length - 1) / 2]
            : (latenciesMs[latenciesMs.length / 2 - 1] + latenciesMs[latenciesMs.length / 2]) / 2
          : wallDurationSec * 1000;
        const p90Ms = latenciesMs.length
          ? latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.9))]
          : wallDurationSec * 1000;

        const cpuLoad1m = Math.round((os.loadavg()[0] ?? 0) * 100) / 100;
        const memorySafe = peakSysPct <= 88;
        const eligibleForSelection = failed === 0 && memorySafe && succeeded > 0;
        const rejectionReason =
          failed > 0
            ? `${failed}/${totalTasks} benchmark attempt(s) failed`
            : !memorySafe
              ? `Peak system RAM usage (${peakSysPct}%) exceeded 88% safety guardrail`
              : null;

        const point: PerfSweepPointResult = {
          concurrency: cand.concurrency,
          threadsPerJob: cand.threadsPerJob,
          label: cand.label,
          slicesAttempted: totalTasks,
          slicesSucceeded: succeeded,
          slicesFailed: failed,
          wallDurationSec,
          avgWallSecPerSlice,
          slicesPerMinute,
          attemptsPerMinute,
          actualOrcaInvocationsPerMinute,
          effectiveExperimentsPerMinute,
          baselineCoveragePerMinute: effectiveExperimentsPerMinute,
          medianEndToEndSec: Math.round((medMs / 1000) * 100) / 100,
          p90EndToEndSec: Math.round((p90Ms / 1000) * 100) / 100,
          peakProcessRssMb: peakRssMb,
          peakSystemRamUsedPct: peakSysPct,
          cpuLoad1m,
          memorySafe,
          eligibleForSelection,
          rejectionReason,
        };
        sweepResults.push(point);
        opts.onProgress?.(
          `  -> ${cand.label}: ${point.effectiveExperimentsPerMinute} effective/min | ${point.attemptsPerMinute} attempts/min (med=${point.medianEndToEndSec}s, ok=${succeeded}/${totalTasks}, peakSysRAM=${peakSysPct}%)`,
        );
      }
    } finally {
      if (prevEnvThreads === undefined) delete process.env.SLICER_THREADS_PER_JOB;
      else process.env.SLICER_THREADS_PER_JOB = prevEnvThreads;
    }

    const recommendedProfile = selectBestPerfProfile(sweepResults, hw);
    const report: AutoPerfBenchmarkReport = {
      schemaVersion: '1.0.0',
      generatedAt: new Date().toISOString(),
      engineVersion,
      benchmarkMode: 'full_end_to_end_pipeline',
      orcaThreadControlMechanism: hasTaskset ? 'linux_taskset_sched_getaffinity' : 'env_only_fallback',
      benchmarkModelUsed: {
        source: sampledUserStls.length > 0 ? 'user_models_dir' : 'builtin_calibration_stl',
        filename: primaryModel.filename,
        bytes: primaryModel.buffer.length,
        sha256: primaryModel.sha256,
        stratifiedModels: benchmarkModels.map((m) => ({
          tier: m.tier,
          filename: m.filename,
          bytes: m.buffer.length,
          sha256: m.sha256,
        })),
      },
      detectedHardware: hw,
      measuredOnCurrentMachineOnly: true,
      targetHardwareGuidance: {
        targetProfileLabel: 'AMD Ryzen 5 5600H (6C/12T), 24 GB RAM, NVIDIA RTX 3060 Ti (Laptop)',
        gpuPassthroughRequired: false,
        recommendedWsl2Config: {
          processors: 10,
          memory: '16GB',
          swap: '4GB',
        },
        expectedSafeConcurrencyBand:
          'concurrency=4..6 with threadsPerJob=1..2 (leave >=2 threads & >=8GB RAM for Windows stability on multi-day runs)',
        sustainedMultiDayThermalNote:
          'Ryzen 5 5600H laptop TDP throttles under 100% all-core load over 24–72h runs; AUTO tuner automatically prefers lower concurrency if within 5% of peak throughput to preserve sustained clocks and avoid thermal throttling.',
        verificationRequirement:
          'Run "Auto Benchmark" directly on the target 24 GB / RTX 3060 Ti laptop via launch.bat Dashboard before launching a multi-day mass batch; results in this file reflect ONLY the machine listed under detectedHardware.',
      },
      sweepResults,
      recommendedProfile,
    };

    fs.mkdirSync(opts.workspaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(opts.workspaceDir, 'perf-benchmark-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    return report;
  }
}
