import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  applyLayerGcodeInjections,
  injectGcodeThumbnailBlock,
  parseGcodeStats,
  postProcessAnycubicGcode,
  stampTargetPrinterMetadata,
  translateGcodeForFirmwareDialect,
} from './gcode-templates.mjs';
import { buildOrcaProfiles, buildPrusaIni, translateStlToBedCenter } from './profile-builders.mjs';
import { buildPlate3mf } from './threemf-builder.mjs';

const activeChildProcesses = new Set();
const MAX_CENTERED_CACHE_FILES = 64;

/**
 * Terminates a child process and its entire Linux process group (`-pid`) so `taskset` + `orca-slicer`
 * grandchildren NEVER survive a timeout or Force Stop as orphans holding pipes/RAM!
 */
function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === 'linux' && child.pid) {
      process.kill(-child.pid, 'SIGKILL');
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }
}

/**
 * Immediately terminates all active OrcaSlicer subprocess trees (used by Force Stop).
 * Returns the number of active subprocesses signalled.
 */
export function forceStopActiveSliceJobs() {
  let count = 0;
  for (const entry of activeChildProcesses) {
    entry.forceStopped = true;
    killProcessTree(entry.child);
    count++;
  }
  return count;
}

export function getActiveSliceProcessCount() {
  return activeChildProcesses.size;
}

/**
 * Returns active OrcaSlicer child PIDs and worker slots so the daemon can measure
 * per-worker OrcaSlicer RSS independently of shared Node.js daemon RSS (Phase 11.5).
 */
export function getActiveSliceProcesses() {
  const list = [];
  for (const entry of activeChildProcesses) {
    if (entry.child?.pid) {
      list.push({
        pid: entry.child.pid,
        workerSlot: entry.workerSlot ?? null,
        startedAtMs: entry.startedAtMs ?? Date.now(),
      });
    }
  }
  return list;
}

async function pruneCenteredStlCacheIfNeeded(cacheDir) {
  try {
    const entries = await fs.readdir(cacheDir, { withFileTypes: true });
    const stlFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.stl'));
    if (stlFiles.length <= MAX_CENTERED_CACHE_FILES) return;
    const withStats = await Promise.all(
      stlFiles.map(async (e) => {
        const full = path.join(cacheDir, e.name);
        try {
          const st = await fs.stat(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const valid = withStats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toDelete = valid.slice(0, Math.max(0, valid.length - MAX_CENTERED_CACHE_FILES));
    for (const item of toDelete) {
      await fs.rm(item.full, { force: true }).catch(() => {});
    }
  } catch {
    /* ignore cache prune errors */
  }
}

function spawnWithProcessGroupTimeout(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform === 'linux',
    });
    const entry = {
      child,
      forceStopped: false,
      timedOut: false,
      workerSlot: Number.isInteger(opts.workerSlot) ? opts.workerSlot : null,
      startedAtMs: Date.now(),
    };
    activeChildProcesses.add(entry);

    let stdout = '';
    let stderr = '';
    const maxBuf = opts.maxBuffer || 8 * 1024 * 1024;
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBuf) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBuf) stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      entry.timedOut = true;
      killProcessTree(child);
    }, opts.timeout);

    child.on('error', (err) => {
      clearTimeout(timer);
      activeChildProcesses.delete(entry);
      reject(err);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      activeChildProcesses.delete(entry);
      if (entry.forceStopped) {
        const err = new Error('FORCE_STOPPED: OrcaSlicer job interrupted by user Force Stop');
        err.code = 'FORCE_STOPPED';
        err.forceStopped = true;
        err.signal = signal || 'SIGKILL';
        reject(err);
        return;
      }
      if (entry.timedOut) {
        const err = new Error(`OrcaSlicer timed out after ${opts.timeout}ms`);
        err.killed = true;
        err.signal = signal || 'SIGKILL';
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(`Process exited with code ${code ?? 'null'} (signal=${signal ?? 'none'})`);
        err.code = code;
        err.signal = signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

let cachedVirtualDisplay = null;
let cachedHasTaskset = null;
let cachedAllowedCpus = null;
let tasksetSlotCounter = 0;

function hasLinuxTaskset() {
  if (cachedHasTaskset !== null) return cachedHasTaskset;
  cachedHasTaskset =
    process.platform === 'linux' && (existsSync('/usr/bin/taskset') || existsSync('/bin/taskset'));
  return cachedHasTaskset;
}

function parseCpuListSpec(spec) {
  const cpus = new Set();
  for (const part of String(spec || '').trim().split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.split('-');
    if (range.length === 2) {
      const s = Number(range[0]);
      const e = Number(range[1]);
      if (Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e >= s) {
        for (let c = s; c <= e && cpus.size < 256; c++) cpus.add(c);
      }
    } else {
      const single = Number(trimmed);
      if (Number.isInteger(single) && single >= 0) cpus.add(single);
    }
  }
  return [...cpus].sort((a, b) => a - b);
}

function getAllowedCpus() {
  if (cachedAllowedCpus !== null) return cachedAllowedCpus;
  if (process.platform === 'linux') {
    for (const p of [
      '/sys/fs/cgroup/cpuset.cpus.effective',
      '/sys/fs/cgroup/cpuset/cpuset.effective_cpus',
    ]) {
      try {
        if (existsSync(p)) {
          const parsed = parseCpuListSpec(readFileSync(p, 'utf8'));
          if (parsed.length > 0) {
            cachedAllowedCpus = parsed;
            return cachedAllowedCpus;
          }
        }
      } catch {
        /* ignore restricted cgroup */
      }
    }
    try {
      const status = readFileSync('/proc/self/status', 'utf8');
      const m = /^Cpus_allowed_list:\s*(.+)$/m.exec(status);
      if (m?.[1]) {
        const parsed = parseCpuListSpec(m[1]);
        if (parsed.length > 0) {
          cachedAllowedCpus = parsed;
          return cachedAllowedCpus;
        }
      }
    } catch {
      /* ignore */
    }
  }
  cachedAllowedCpus = Array.from({ length: Math.max(1, os.cpus().length) }, (_, i) => i);
  return cachedAllowedCpus;
}

/**
 * OrcaSlicer 2.3.0 uses oneTBB which ignores TBB_NUM_THREADS/OMP_NUM_THREADS and has no --threads
 * CLI flag, but strictly respects Linux `sched_getaffinity()` via `taskset -c <cpus>`.
 * Prefers an explicit lease-allocated `cpuAffinityList` from the scheduler's `CpuAffinityAllocator`;
 * falls back to rotating disjoint slices over the actual cgroup-allowed CPU set.
 */
function buildTasksetCpuList(threadsPerJob, workerSlot, explicitCpuAffinityList) {
  if (typeof explicitCpuAffinityList === 'string' && explicitCpuAffinityList.trim().length > 0) {
    return explicitCpuAffinityList.trim();
  }
  const allowed = getAllowedCpus();
  const totalCpus = Math.max(1, allowed.length);
  const width = Math.max(1, Math.min(totalCpus, Math.floor(threadsPerJob)));
  if (width >= totalCpus) return null;
  const slot = Number.isInteger(workerSlot) && workerSlot >= 0 ? workerSlot : tasksetSlotCounter++;
  const start = (slot * width) % totalCpus;
  const cpus = [];
  for (let i = 0; i < width; i++) {
    cpus.push(allowed[(start + i) % totalCpus]);
  }
  return [...new Set(cpus)].sort((a, b) => a - b).join(',');
}

function ensureVirtualDisplay() {
  if (cachedVirtualDisplay !== null) return cachedVirtualDisplay;
  let disp = process.env.DISPLAY || '';
  if (!disp && existsSync('/usr/bin/Xvfb')) {
    try {
      const xvfb = spawn('/usr/bin/Xvfb', [':99', '-screen', '0', '640x480x24', '-nolisten', 'tcp'], {
        stdio: 'ignore',
        detached: false,
      });
      xvfb.unref();
      disp = ':99';
    } catch {
      /* fallback to empty DISPLAY */
    }
  }
  cachedVirtualDisplay = disp;
  return cachedVirtualDisplay;
}

export function getSlicerRuntimeConfig(overrides = {}) {
  const slicerBin =
    overrides.slicerBin ||
    process.env.SLICER_BIN ||
    (existsSync('/opt/orcaslicer/squashfs-root/bin/orca-slicer')
      ? '/opt/orcaslicer/squashfs-root/bin/orca-slicer'
      : '/usr/bin/prusa-slicer');
  const slicerEngine =
    overrides.slicerEngine ||
    process.env.SLICER_ENGINE ||
    (/orca|elegoo/i.test(slicerBin) ? 'orca-slicer' : 'prusa-slicer');
  const maxConcurrency = Math.max(
    1,
    Math.min(16, Number(overrides.maxConcurrency || process.env.SLICER_CONCURRENCY || 2)),
  );
  const threadsPerJob = Math.max(
    1,
    Math.min(
      8,
      Number(overrides.threadsPerJob || process.env.SLICER_THREADS_PER_JOB || (maxConcurrency >= 4 ? 1 : 2)),
    ),
  );
  const timeoutMs = Math.max(
    10_000,
    Math.min(600_000, Number(overrides.timeoutMs || process.env.SLICER_TIMEOUT_MS || 180_000)),
  );
  const workRoot = overrides.workRoot || process.env.SLICER_WORK_DIR || path.join(os.tmpdir(), 'slicer-jobs');
  const sharedDir =
    overrides.sharedDir || (process.env.SLICER_SHARED_DIR ? path.resolve(process.env.SLICER_SHARED_DIR) : '');

  return {
    slicerBin,
    slicerEngine,
    maxConcurrency,
    threadsPerJob,
    timeoutMs,
    workRoot,
    sharedDir,
  };
}

/**
 * Pure headless OrcaSlicer / PrusaSlicer CLI executor shared identically by:
 *  - `slicer-worker/server.mjs` (Print Farm HTTP Worker)
 *  - `DirectOrcaCliAdapter` (Portable Offline Virtual Slicing Lab with `--network none`)
 */
export async function runSliceJob(payload, runtimeOverrides = {}) {
  const cfg = getSlicerRuntimeConfig(runtimeOverrides);
  if (!existsSync(cfg.slicerBin)) {
    throw new Error(`Slicer binary not found at ${cfg.slicerBin}`);
  }
  const virtualDisplay = ensureVirtualDisplay();
  const jobDir = path.join(cfg.workRoot, `job_${Date.now()}_${randomBytes(4).toString('hex')}`);

  const tPrep0 = Date.now();
  let centeredStlCacheHit = false;

  try {
    await fs.mkdir(jobDir, { recursive: true });
    const iniPath = path.join(jobDir, 'profile.ini');
    const outPath = path.join(jobDir, 'plate.gcode');
    // Skip PrusaSlicer INI generation & disk write when running OrcaSlicer!
    if (cfg.slicerEngine !== 'orca-slicer') {
      await fs.writeFile(iniPath, buildPrusaIni(payload), 'utf8');
    }

    const stlPaths = [];
    const stlMeta = [];
    for (let i = 0; i < payload.files.length; i++) {
      const f = payload.files[i];
      if (f.filePath && cfg.sharedDir) {
        const resolved = path.resolve(String(f.filePath));
        if (!resolved.startsWith(cfg.sharedDir + path.sep)) {
          throw new Error('Invalid shared filePath outside SLICER_SHARED_DIR');
        }
        stlPaths.push(resolved);
        stlMeta.push({ buffer: null, sha256: f.stlSha256 || null });
      } else if (Buffer.isBuffer(f.stlBuffer)) {
        const sha = f.stlSha256 || createHash('sha256').update(f.stlBuffer).digest('hex');
        stlPaths.push(null);
        stlMeta.push({ buffer: f.stlBuffer, sha256: sha, filename: f.filename || `part_${i}.stl` });
      } else if (f.stlBase64) {
        const buf = Buffer.from(f.stlBase64, 'base64');
        const safe = String(f.filename || `part_${i}.stl`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const p = path.join(jobDir, `${i}_${safe}`);
        await fs.writeFile(p, buf);
        stlPaths.push(p);
        stlMeta.push({ buffer: buf, sha256: f.stlSha256 || null, filename: f.filename || `part_${i}.stl` });
      } else {
        throw new Error('Each file must provide filePath, stlBuffer, or stlBase64');
      }
    }

    const materializeStlPath = async (idx) => {
      if (stlPaths[idx]) return stlPaths[idx];
      const m = stlMeta[idx];
      const safe = String(m.filename || `part_${idx}.stl`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const p = path.join(jobDir, `${idx}_${safe}`);
      await fs.writeFile(p, m.buffer);
      stlPaths[idx] = p;
      return p;
    };

    let args;
    let expectedGcodePath = outPath;
    if (cfg.slicerEngine === 'orca-slicer') {
      const orca = buildOrcaProfiles(payload);
      const machineJsonPath = path.join(jobDir, 'machine.json');
      const processJsonPath = path.join(jobDir, 'process.json');
      await fs.writeFile(machineJsonPath, JSON.stringify(orca.machine));
      await fs.writeFile(processJsonPath, JSON.stringify(orca.process));

      const filamentPaths = [];
      for (let fi = 0; fi < orca.filaments.length; fi++) {
        const fp = path.join(jobDir, `filament_${fi}.json`);
        const { filament_colour: _fc, default_filament_colour: _dfc, ...cliFilament } = orca.filaments[fi];
        await fs.writeFile(fp, JSON.stringify(cliFilament));
        filamentPaths.push(fp);
      }

      const vol = payload.buildVolumeMm || { x: 250, y: 250, z: 250 };
      const s = payload.settings || {};
      const sceneMeta = Array.isArray(s.sceneParts) ? s.sceneParts : [];
      const objOvMap = s.elegooProfiles?.objectOverrides || {};
      const hasMultiObjectOverrides =
        stlPaths.length > 1 && Object.keys(objOvMap).some((k) => Object.keys(objOvMap[k] || {}).length > 0);
      const hasRichScene =
        orca.filaments.length > 1 ||
        hasMultiObjectOverrides ||
        Boolean(s.preservePlacement) ||
        sceneMeta.some(
          (m) =>
            (m.extruder && m.extruder > 1) ||
            m.objectGroupId ||
            m.role === 'negative' ||
            m.role === 'modifier' ||
            (m.paintColor && Object.keys(m.paintColor).length > 0) ||
            (m.paintSupport && Object.keys(m.paintSupport).length > 0) ||
            (m.paintSeam && Object.keys(m.paintSeam).length > 0) ||
            (Array.isArray(m.layerRanges) && m.layerRanges.length > 0),
        );

      let inputArgs = [];
      let useOrcaArrange = s.autoArrange !== false && stlPaths.length > 1 && !s.preservePlacement;

      if (hasRichScene) {
        const parts = [];
        for (let i = 0; i < stlPaths.length; i++) {
          const rawBuf = stlMeta[i]?.buffer ?? (await fs.readFile(await materializeStlPath(i)));
          const fname = payload.files[i]?.filename || `part_${i}.stl`;
          const meta =
            (sceneMeta.length === stlPaths.length && sceneMeta[i]?.filename === fname
              ? sceneMeta[i]
              : sceneMeta.find((m) => m.filename === fname)) ||
            sceneMeta[i] ||
            {};
          const fileOv = { ...(objOvMap[fname] || {}), ...(meta.overrides || {}) };
          parts.push({
            filename: fname,
            buffer: rawBuf,
            objectGroupId: meta.objectGroupId || null,
            groupName: meta.groupName || fname,
            role: meta.role || 'normal',
            extruder: meta.extruder || 1,
            placement: meta.placement || null,
            localOffsetMm: meta.localOffsetMm || null,
            overrides: fileOv,
            layerRanges: meta.layerRanges || [],
            paintColor: meta.paintColor || null,
            paintSupport: meta.paintSupport || null,
            paintSeam: meta.paintSeam || null,
          });
        }
        const EXCLUDED_FILAMENT_MERGE_KEYS = new Set([
          'compatible_printers',
          'compatible_printers_condition',
          'compatible_prints',
          'compatible_prints_condition',
          'type',
          'name',
          'from',
          'instantiation',
          'version',
          'inherits',
        ]);
        const mergedFilamentsCfg = {};
        const filKeys = new Set();
        for (const f of orca.filaments) {
          for (const [k, v] of Object.entries(f)) {
            if (EXCLUDED_FILAMENT_MERGE_KEYS.has(k)) continue;
            if (Array.isArray(v)) filKeys.add(k);
          }
        }
        // Orca "Setting Overrides" keys use 'nil' = not overridden (inherit printer/process value)
        const isFilamentOverrideKey = (k) =>
          /^filament_(retraction_|retract_|deretraction_|z_hop|wipe|long_retractions_|ironing_)/.test(k);
        for (const k of filKeys) {
          mergedFilamentsCfg[k] = orca.filaments.map((f) => {
            const v = Array.isArray(f[k]) && f[k].length > 0 ? f[k][0] : '';
            if (isFilamentOverrideKey(k) && (v === '' || v === undefined || v === null)) return 'nil';
            return v;
          });
        }
        const nFil = orca.filaments.length;
        if (!mergedFilamentsCfg.filament_diameter) {
          mergedFilamentsCfg.filament_diameter = Array(nFil).fill('1.75');
        }
        if (!mergedFilamentsCfg.filament_density) {
          mergedFilamentsCfg.filament_density = Array(nFil).fill('1.24');
        }
        if (!mergedFilamentsCfg.filament_is_support) {
          mergedFilamentsCfg.filament_is_support = Array(nFil).fill('0');
        }
        if (!mergedFilamentsCfg.filament_ids) {
          mergedFilamentsCfg.filament_ids = Array(nFil).fill('GFL99');
        }

        const fallbackPrinterModel =
          orca.machine.printer_model ||
          `${String(payload.printerBrand || 'Generic')} ${String(payload.printerModel || 'Printer')}`.trim();
        const towerBedX =
          s.primeTowerPos && Number.isFinite(Number(s.primeTowerPos.x))
            ? Math.max(10, Math.min(vol.x - 10, vol.x / 2 + Number(s.primeTowerPos.x)))
            : null;
        const towerBedY =
          s.primeTowerPos && Number.isFinite(Number(s.primeTowerPos.y))
            ? Math.max(10, Math.min(vol.y - 10, vol.y / 2 + Number(s.primeTowerPos.y)))
            : null;
        const plate3mfBuf = buildPlate3mf({
          parts,
          buildVolumeMm: vol,
          plateName: 'Plate 1',
          preservePlacement: Boolean(s.preservePlacement),
          wipeTowerX: towerBedX,
          wipeTowerY: towerBedY,
          projectSettings: {
            ...orca.machine,
            ...orca.process,
            ...mergedFilamentsCfg,
            version: '01.10.01.50',
            printer_settings_id: orca.machine.name || 'BadeePrinter',
            print_settings_id: orca.process.name || 'BadeeProcess',
            printer_model: fallbackPrinterModel,
            filament_settings_id: orca.filaments.map((f, idx) => f.name || `BadeeFilament_${idx + 1}`),
            nozzle_diameter: orca.machine.nozzle_diameter || ['0.4'],
            different_settings_to_system: ['', ...orca.filaments.map(() => ''), ''],
          },
        });
        const plate3mfPath = path.join(jobDir, 'plate.3mf');
        await fs.writeFile(plate3mfPath, plate3mfBuf);
        inputArgs = [plate3mfPath];
      } else if (stlPaths.length === 1) {
        const cx = Math.round((vol.x / 2) * 100) / 100;
        const cy = Math.round((vol.y / 2) * 100) / 100;
        const sha = stlMeta[0]?.sha256;
        // Include autoOrient flag in cache key; rich scenes (transforms/layerRanges) never enter this branch!
        const orientFlag = s.autoOrient ? 'o1' : 'o0';
        if (sha) {
          const cacheDir = path.join(cfg.workRoot, '_centered_cache');
          const cachedPath = path.join(cacheDir, `${sha}_${cx}x${cy}_${orientFlag}.stl`);
          if (existsSync(cachedPath)) {
            centeredStlCacheHit = true;
            inputArgs = [cachedPath];
          } else {
            await fs.mkdir(cacheDir, { recursive: true });
            const srcPath = await materializeStlPath(0);
            const tmpCentered = path.join(
              cacheDir,
              `${sha}_${cx}x${cy}_${orientFlag}.tmp.${process.pid}.${randomBytes(3).toString('hex')}.stl`,
            );
            await translateStlToBedCenter(srcPath, tmpCentered, vol.x / 2, vol.y / 2);
            try {
              await fs.rename(tmpCentered, cachedPath);
            } catch {
              await fs.rm(tmpCentered, { force: true }).catch(() => {});
            }
            void pruneCenteredStlCacheIfNeeded(cacheDir);
            inputArgs = [existsSync(cachedPath) ? cachedPath : srcPath];
          }
        } else {
          const srcPath = await materializeStlPath(0);
          const centeredPath = path.join(jobDir, 'centered_0.stl');
          await translateStlToBedCenter(srcPath, centeredPath, vol.x / 2, vol.y / 2);
          inputArgs = [centeredPath];
        }
        useOrcaArrange = false;
      } else {
        for (let i = 0; i < stlPaths.length; i++) await materializeStlPath(i);
        inputArgs = stlPaths;
      }

      args = [
        '--allow-newer-file',
        '--load-settings',
        `${machineJsonPath};${processJsonPath}`,
        '--load-filaments',
        filamentPaths.join(';'),
        ...(orca.filaments.length > 1 ? ['--allow-multicolor-oneplate'] : []),
        ...(s.enableTimelapse ? ['--enable-timelapse'] : []),
        '--orient',
        s.autoOrient ? '1' : '0',
        '--ensure-on-bed',
        '--arrange',
        useOrcaArrange ? '1' : '0',
        '--slice',
        '0',
        '--outputdir',
        jobDir,
        ...inputArgs,
      ];
    } else {
      args = ['--export-gcode', '--load', iniPath, '--output', outPath];
      if (payload.settings?.autoArrange !== false && stlPaths.length > 1) {
        args.push('--merge');
      }
      args.push(
        '--center',
        `${Math.round((payload.buildVolumeMm?.x || 250) / 2)},${Math.round((payload.buildVolumeMm?.y || 250) / 2)}`,
      );
      for (let i = 0; i < stlPaths.length; i++) await materializeStlPath(i);
      args.push(...stlPaths);
    }

    const orcaPrepMs = Date.now() - tPrep0;
    const tExec0 = Date.now();
    try {
      const cpuList =
        cfg.slicerEngine === 'orca-slicer' && hasLinuxTaskset()
          ? buildTasksetCpuList(cfg.threadsPerJob, runtimeOverrides.workerSlot, runtimeOverrides.cpuAffinityList)
          : null;
      const execBin = cpuList ? 'taskset' : cfg.slicerBin;
      const execArgs = cpuList ? ['-c', cpuList, cfg.slicerBin, ...args] : args;

      await spawnWithProcessGroupTimeout(execBin, execArgs, {
        timeout: cfg.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        workerSlot: runtimeOverrides.workerSlot,
        env: {
          ...process.env,
          DISPLAY: virtualDisplay,
          WAYLAND_DISPLAY: '',
          QT_QPA_PLATFORM: 'offscreen',
          LC_ALL: 'C.UTF-8',
          OMP_NUM_THREADS: String(cfg.threadsPerJob),
          TBB_NUM_THREADS: String(cfg.threadsPerJob),
        },
      });
    } catch (err) {
      if (err?.forceStopped || err?.code === 'FORCE_STOPPED') {
        throw err;
      }
      let resultErr = '';
      try {
        const resultRaw = await fs.readFile(path.join(jobDir, 'result.json'), 'utf8');
        const resultJson = JSON.parse(resultRaw);
        if (resultJson?.error_string) resultErr = String(resultJson.error_string);
      } catch {
        /* ignore missing result.json */
      }
      const outErr = String(err.stdout || '')
        .split(/\r?\n/)
        .filter((l) => /\[error\]|error|failed|outside|empty|nothing to be sliced|return -/i.test(l))
        .slice(-3)
        .join(' | ');
      const signalDiag = err.signal
        ? `OrcaSlicer terminated (signal=${err.signal})`
        : err.killed
          ? 'OrcaSlicer timeout/killed'
          : '';
      const stderrStr = String(err.stderr || '').trim();
      const stderrLines = stderrStr.split(/\r?\n/);
      const paramIdx = stderrLines.findIndex((l) => /param values in 3mf\/config error/i.test(l));
      const stderrParamLines =
        paramIdx >= 0
          ? stderrLines
              .slice(paramIdx, paramIdx + 10)
              .map((l) => l.trim())
              .filter(Boolean)
              .join(' | ')
          : stderrLines
              .filter((l) => /param values|invalid|out of range|error|failed|incompatible/i.test(l))
              .slice(0, 6)
              .join(' | ');
      const detail = resultErr
        ? stderrParamLines
          ? `${resultErr} (${stderrParamLines.slice(0, 420)})`
          : resultErr
        : stderrStr.slice(0, 360) || outErr.slice(0, 300) || signalDiag || err.message;
      throw new Error(`Slicer failed: ${detail}`);
    }

    const orcaExecMs = Date.now() - tExec0;
    const tPost0 = Date.now();
    if (cfg.slicerEngine === 'orca-slicer' && !existsSync(expectedGcodePath)) {
      const entries = await fs.readdir(jobDir);
      const found = entries.find((e) => e.endsWith('.gcode'));
      if (found) expectedGcodePath = path.join(jobDir, found);
    }
    let gcodeText = await fs.readFile(expectedGcodePath, 'utf8');
    gcodeText = translateGcodeForFirmwareDialect(gcodeText, payload);
    gcodeText = applyLayerGcodeInjections(gcodeText, payload);
    const stats = parseGcodeStats(gcodeText);
    const isAnycubic =
      String(payload.printerBrand || '').toLowerCase() === 'anycubic' ||
      String(payload.printerModel || '')
        .toLowerCase()
        .includes('kobra');
    if (isAnycubic) {
      gcodeText = postProcessAnycubicGcode(gcodeText, payload, stats);
    }
    gcodeText = injectGcodeThumbnailBlock(gcodeText, payload);
    gcodeText = stampTargetPrinterMetadata(gcodeText, payload);
    const baseName =
      payload.files.length === 1
        ? String(payload.files[0].filename).replace(/\.stl$/i, '')
        : `plate_${payload.files.length}parts`;
    const mat = String(payload.settings?.materialCode || 'PLA').toUpperCase();
    const lh = Number(payload.settings?.layerHeightMm || 0.2);
    const brandTag = isAnycubic
      ? 'KOBRA-X'
      : `${String(payload.printerBrand || 'PRINTER')}-${String(payload.printerModel || '')}`
          .toUpperCase()
          .replace(/[^A-Z0-9-]/g, '')
          .replace(/-+$/, '');
    const filename = `${brandTag}_${baseName.replace(/[^a-zA-Z0-9._-]/g, '_')}_${mat}_${lh}mm.gcode`;
    const gcodePostMs = Date.now() - tPost0;
    return {
      filename,
      gcodeText,
      stats,
      timings: {
        orcaPrepMs,
        orcaExecMs,
        gcodePostMs,
        centeredStlCacheHit,
      },
    };
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}
