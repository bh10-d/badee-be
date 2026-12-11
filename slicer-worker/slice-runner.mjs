import { execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import {
  applyLayerGcodeInjections,
  parseGcodeStats,
  postProcessAnycubicGcode,
  stampTargetPrinterMetadata,
  translateGcodeForFirmwareDialect,
} from './gcode-templates.mjs';
import { buildOrcaProfiles, buildPrusaIni, translateStlToBedCenter } from './profile-builders.mjs';
import { buildPlate3mf } from './threemf-builder.mjs';

const execFileAsync = promisify(execFile);

let cachedVirtualDisplay = null;
let cachedHasTaskset = null;
let tasksetSlotCounter = 0;

function hasLinuxTaskset() {
  if (cachedHasTaskset !== null) return cachedHasTaskset;
  cachedHasTaskset =
    process.platform === 'linux' && (existsSync('/usr/bin/taskset') || existsSync('/bin/taskset'));
  return cachedHasTaskset;
}

/**
 * OrcaSlicer 2.3.0 uses oneTBB which ignores TBB_NUM_THREADS/OMP_NUM_THREADS and has no --threads
 * CLI flag, but strictly respects Linux `sched_getaffinity()` via `taskset -c <cpus>`.
 * Assigns a rotating disjoint CPU slice of width `threadsPerJob` so concurrent Orca processes
 * never oversubscribe TBB worker threads.
 */
function buildTasksetCpuList(threadsPerJob, workerSlot) {
  const totalCpus = Math.max(1, os.cpus().length);
  const width = Math.max(1, Math.min(totalCpus, Math.floor(threadsPerJob)));
  if (width >= totalCpus) return null;
  const slot = Number.isInteger(workerSlot) && workerSlot >= 0 ? workerSlot : tasksetSlotCounter++;
  const start = (slot * width) % totalCpus;
  const cpus = [];
  for (let i = 0; i < width; i++) {
    cpus.push((start + i) % totalCpus);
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

  try {
    await fs.mkdir(jobDir, { recursive: true });
    const iniPath = path.join(jobDir, 'profile.ini');
    const outPath = path.join(jobDir, 'plate.gcode');
    await fs.writeFile(iniPath, buildPrusaIni(payload), 'utf8');

    const stlPaths = [];
    for (let i = 0; i < payload.files.length; i++) {
      const f = payload.files[i];
      if (f.filePath && cfg.sharedDir) {
        const resolved = path.resolve(String(f.filePath));
        if (!resolved.startsWith(cfg.sharedDir + path.sep)) {
          throw new Error('Invalid shared filePath outside SLICER_SHARED_DIR');
        }
        stlPaths.push(resolved);
      } else if (f.stlBase64) {
        const safe = String(f.filename || `part_${i}.stl`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const p = path.join(jobDir, `${i}_${safe}`);
        await fs.writeFile(p, Buffer.from(f.stlBase64, 'base64'));
        stlPaths.push(p);
      } else {
        throw new Error('Each file must provide filePath or stlBase64');
      }
    }

    let args;
    let expectedGcodePath = outPath;
    if (cfg.slicerEngine === 'orca-slicer') {
      const orca = buildOrcaProfiles(payload);
      const machineJsonPath = path.join(jobDir, 'machine.json');
      const processJsonPath = path.join(jobDir, 'process.json');
      await fs.writeFile(machineJsonPath, JSON.stringify(orca.machine, null, 2));
      await fs.writeFile(processJsonPath, JSON.stringify(orca.process, null, 2));

      const filamentPaths = [];
      for (let fi = 0; fi < orca.filaments.length; fi++) {
        const fp = path.join(jobDir, `filament_${fi}.json`);
        const { filament_colour: _fc, default_filament_colour: _dfc, ...cliFilament } = orca.filaments[fi];
        await fs.writeFile(fp, JSON.stringify(cliFilament, null, 2));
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
          const rawBuf = await fs.readFile(stlPaths[i]);
          const fname = payload.files[i]?.filename || `part_${i}.stl`;
          const meta = sceneMeta.find((m) => m.filename === fname) || sceneMeta[i] || {};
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
        for (const k of filKeys) {
          mergedFilamentsCfg[k] = orca.filaments.map((f) =>
            Array.isArray(f[k]) && f[k].length > 0 ? f[k][0] : '',
          );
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
        const plate3mfBuf = buildPlate3mf({
          parts,
          buildVolumeMm: vol,
          plateName: 'Plate 1',
          preservePlacement: Boolean(s.preservePlacement),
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
        const centeredPath = path.join(jobDir, 'centered_0.stl');
        await translateStlToBedCenter(stlPaths[0], centeredPath, vol.x / 2, vol.y / 2);
        inputArgs = [centeredPath];
        useOrcaArrange = false;
      } else {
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
      args.push(...stlPaths);
    }

    try {
      const cpuList =
        cfg.slicerEngine === 'orca-slicer' && hasLinuxTaskset()
          ? buildTasksetCpuList(cfg.threadsPerJob, runtimeOverrides.workerSlot)
          : null;
      const execBin = cpuList ? 'taskset' : cfg.slicerBin;
      const execArgs = cpuList ? ['-c', cpuList, cfg.slicerBin, ...args] : args;

      await execFileAsync(execBin, execArgs, {
        timeout: cfg.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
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
      const detail =
        resultErr || err.stderr?.trim().slice(0, 300) || outErr.slice(0, 300) || signalDiag || err.message;
      throw new Error(`Slicer failed: ${detail}`);
    }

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
    return { filename, gcodeText, stats };
  } finally {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}
