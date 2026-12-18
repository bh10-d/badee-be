import type { PrinterWorkState, UnifiedPrinterState } from '../../core/printer-driver.interface';
import type { FlashForgeModelDefinition } from '../flashforge-catalog';
import { extractFlashForgeSerialFromJson } from './flashforge-discovery.util';

const DEFAULT_TOOL_COLORS = ['#1677ff', '#F97316', '#10B981', '#EAB308'];

export interface FlashForgeDetailResult {
  ok: boolean;
  authRejected: boolean;
  snMismatch: boolean;
  lanModeDisabled: boolean;
  errorCode?: number;
  errorMessage?: string;
  detail?: Record<string, unknown>;
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function numOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Unwraps FlashForge HTTP `:8898/detail` JSON envelope:
 * - `{ code: 0, msg: "ok", detail: { ... } }`
 * - `{ code: 0, data: { ... } }`
 * - flat `{ status: ..., rightTemp: ..., platTemp: ... }`
 */
export function extractFlashForgeDetailPayload(raw: unknown): FlashForgeDetailResult {
  const root = asObj(raw);
  if (!root) {
    return {
      ok: false,
      authRejected: false,
      snMismatch: false,
      lanModeDisabled: false,
      errorMessage: 'Empty or invalid JSON response',
    };
  }

  const code = numOrNull(root.code);
  const msg = strOrNull(root.msg) ?? strOrNull(root.message) ?? '';
  if (code !== null && code !== 0) {
    const snMismatch = /\bsn\b|serial/i.test(msg);
    const lanModeDisabled = code === -2 || /lan\s*mode/i.test(msg);
    const authRejected =
      snMismatch ||
      lanModeDisabled ||
      code === 1 ||
      /check\s*code|access\s*code|auth|token|unauthorized|forbid|refuse/i.test(msg);
    return {
      ok: false,
      authRejected,
      snMismatch,
      lanModeDisabled,
      errorCode: code,
      errorMessage: msg || `FlashForge API error code ${code}`,
    };
  }

  const nested = asObj(root.detail) ?? asObj(root.data) ?? asObj(root.product) ?? root;
  return {
    ok: true,
    authRejected: false,
    snMismatch: false,
    lanModeDisabled: false,
    errorCode: code ?? 0,
    detail: nested,
  };
}

export function mapFlashForgeStatus(rawStatus: unknown): {
  workState: PrinterWorkState;
  statusText: string;
} {
  const s = String(rawStatus ?? '')
    .trim()
    .toLowerCase();
  if (!s) return { workState: 'idle', statusText: 'Ready' };
  if (s === 'ready' || s === 'idle' || s === 'standby' || s === 'free') {
    return { workState: 'idle', statusText: 'Ready' };
  }
  if (s === 'completed' || s === 'complete' || s === 'finished' || s === 'done') {
    return { workState: 'idle', statusText: 'Complete' };
  }
  if (s === 'printing' || s === 'building' || s === 'running') {
    return { workState: 'printing', statusText: 'Printing' };
  }
  if (s === 'paused' || s === 'pause') {
    return { workState: 'paused', statusText: 'Paused' };
  }
  if (s === 'pausing') {
    return { workState: 'paused', statusText: 'Pausing' };
  }
  if (s === 'heating' || s === 'preheating') {
    return { workState: 'busy', statusText: 'Heating' };
  }
  if (s === 'leveling' || s === 'auto_leveling') {
    return { workState: 'busy', statusText: 'Leveling' };
  }
  if (s === 'calibrating' || s === 'homing' || s === 'busy' || s === 'preparing' || s === 'transferring') {
    return { workState: 'busy', statusText: s.charAt(0).toUpperCase() + s.slice(1) };
  }
  if (s === 'estop' || s === 'emergency_stop') {
    return { workState: 'estop', statusText: 'Emergency Stop' };
  }
  if (s === 'error' || s === 'fault' || s === 'alarm') {
    return { workState: 'error', statusText: 'Error' };
  }
  return { workState: 'idle', statusText: s.charAt(0).toUpperCase() + s.slice(1) };
}

export function resolveFlashForgeCameraUrl(
  ip: string,
  rawUrl?: unknown,
  overrideUrl?: string | null,
  defaultPort = 8080,
): string {
  if (overrideUrl && overrideUrl.trim()) return overrideUrl.trim();
  const s = strOrNull(rawUrl);
  if (s) {
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return `http://${ip}:${defaultPort}${s}`;
  }
  return `http://${ip}:${defaultPort}/?action=stream`;
}

function normalizeColorHex(raw: unknown, fallback: string): string {
  const s = strOrNull(raw);
  if (!s) return fallback;
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`;
  return fallback;
}

function parseBoolFlag(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'open' || low === 'on' || low === 'true' || low === '1') return true;
    if (low === 'close' || low === 'off' || low === 'false' || low === '0') return false;
  }
  return null;
}

function extractToolheadSlots(
  detail: Record<string, unknown>,
  extruderCount: number,
  previousSlots?: UnifiedPrinterState['filamentSlots'],
): {
  slots: NonNullable<UnifiedPrinterState['filamentSlots']>;
  activeNozzleActual: number | null;
  activeNozzleTarget: number | null;
  fromTelemetry: boolean;
} {
  const nozzleTemps = Array.isArray(detail.nozzleTemps) ? detail.nozzleTemps.map(numOrNull) : null;
  const nozzleTargetTemps = Array.isArray(detail.nozzleTargetTemps)
    ? detail.nozzleTargetTemps.map(numOrNull)
    : null;

  const matlStation = asObj(detail.matlStationInfo);
  const matlSlotInfos = Array.isArray(matlStation?.slotInfos) ? matlStation!.slotInfos : null;
  const currentSlot1Based =
    numOrNull(matlStation?.currentSlot) ?? numOrNull(matlStation?.currentLoadSlot);

  const rawTools =
    (Array.isArray(detail.toolheads) ? detail.toolheads : null) ??
    (Array.isArray(detail.extruders) ? detail.extruders : null) ??
    (Array.isArray(detail.indepMatlInfo) ? detail.indepMatlInfo : null) ??
    (Array.isArray(asObj(detail.materialStation)?.slots)
      ? (asObj(detail.materialStation)!.slots as unknown[])
      : null);

  const explicitToolIdx =
    numOrNull(detail.currentTool) ?? numOrNull(detail.activeTool) ?? numOrNull(detail.extruderIdx);
  const heatingToolIdx = nozzleTargetTemps ? nozzleTargetTemps.findIndex((t) => t !== null && t > 0) : -1;
  const activeToolIdx =
    currentSlot1Based !== null && currentSlot1Based > 0
      ? currentSlot1Based - 1
      : explicitToolIdx !== null
        ? explicitToolIdx
        : Math.max(heatingToolIdx, 0);

  const arrayNozzleActual =
    nozzleTemps && nozzleTemps.length > 0
      ? (nozzleTemps[activeToolIdx] ?? nozzleTemps.find((v) => v !== null) ?? null)
      : null;
  const arrayNozzleTarget =
    nozzleTargetTemps && nozzleTargetTemps.length > 0
      ? (nozzleTargetTemps[activeToolIdx] ?? nozzleTargetTemps.find((v) => v !== null) ?? null)
      : null;

  // Creator 5 / Creator 5 Pro: `matlStationInfo.slotInfos` + `nozzleTemps[]` / `nozzleTargetTemps[]`
  if (matlSlotInfos && matlSlotInfos.length > 0) {
    const bySlotId = new Map<number, Record<string, unknown>>();
    for (let i = 0; i < matlSlotInfos.length; i++) {
      const obj = asObj(matlSlotInfos[i]);
      if (!obj) continue;
      const slotId = numOrNull(obj.slotId ?? obj.slot) ?? i + 1;
      bySlotId.set(slotId, obj);
    }

    const total = Math.max(extruderCount, numOrNull(matlStation?.slotCnt) ?? 0, matlSlotInfos.length);
    const slots: NonNullable<UnifiedPrinterState['filamentSlots']> = [];

    for (let i = 0; i < total; i++) {
      const slotNum = i + 1;
      const item = bySlotId.get(slotNum) ?? asObj(matlSlotInfos[i]);
      const prev = previousSlots?.[i];
      if (!item) {
        slots.push(
          prev ?? {
            slot: slotNum,
            label: `T${slotNum}`,
            boxId: 1,
            material: 'Empty',
            colorHex: '#475569',
            status: 'empty',
          },
        );
        continue;
      }

      const hasFilament = typeof item.hasFilament === 'boolean' ? item.hasFilament : undefined;
      const rawMat = strOrNull(item.materialName ?? item.material ?? item.filamentType);
      const isEmpty =
        hasFilament === false ||
        (rawMat !== null && /^(empty|none)$/i.test(rawMat)) ||
        (rawMat === null && hasFilament !== true);
      const mat = isEmpty ? 'Empty' : (rawMat ?? prev?.material ?? 'PLA');
      const colorHex = normalizeColorHex(
        item.materialColor ?? item.color ?? item.colorHex,
        prev?.colorHex ?? DEFAULT_TOOL_COLORS[i % DEFAULT_TOOL_COLORS.length],
      );
      const isActive =
        currentSlot1Based !== null && currentSlot1Based > 0
          ? slotNum === currentSlot1Based
          : i === activeToolIdx && !isEmpty && Boolean(arrayNozzleTarget && arrayNozzleTarget > 0);

      slots.push({
        slot: slotNum,
        label: `T${slotNum}`,
        boxId: 1,
        material: mat,
        colorHex: isEmpty ? '#475569' : colorHex,
        status: isEmpty ? 'empty' : isActive ? 'active' : 'loaded',
      });
    }

    return {
      slots: slots.slice(0, extruderCount),
      activeNozzleActual: arrayNozzleActual,
      activeNozzleTarget: arrayNozzleTarget,
      fromTelemetry: true,
    };
  }

  if (rawTools && rawTools.length > 0) {
    let activeActual: number | null = null;
    let activeTarget: number | null = null;
    const slots: NonNullable<UnifiedPrinterState['filamentSlots']> = [];

    for (let i = 0; i < Math.max(extruderCount, rawTools.length); i++) {
      const item = asObj(rawTools[i]);
      const prev = previousSlots?.[i];
      const slotNum = i + 1;
      if (!item) {
        slots.push(
          prev ?? {
            slot: slotNum,
            label: `T${slotNum}`,
            boxId: 1,
            material: 'Empty',
            colorHex: DEFAULT_TOOL_COLORS[i % DEFAULT_TOOL_COLORS.length],
            status: 'empty',
          },
        );
        continue;
      }

      const tempActual = numOrNull(item.temp ?? item.actualTemp ?? item.nozzleTemp) ?? nozzleTemps?.[i] ?? null;
      const tempTarget =
        numOrNull(item.targetTemp ?? item.setTemp ?? item.nozzleTargetTemp) ?? nozzleTargetTemps?.[i] ?? null;
      const isActive =
        Boolean(item.active) || i === activeToolIdx || numOrNull(item.toolId ?? item.index) === activeToolIdx;

      if (isActive && tempActual !== null) activeActual = tempActual;
      if (isActive && tempTarget !== null) activeTarget = tempTarget;

      const mat =
        strOrNull(item.material ?? item.materialName ?? item.filamentType) ?? prev?.material ?? 'PLA';
      const isEmpty = mat.toLowerCase() === 'empty' || mat.toLowerCase() === 'none' || item.loaded === false;
      const colorHex = normalizeColorHex(
        item.color ?? item.colorHex ?? item.rgb,
        prev?.colorHex ?? DEFAULT_TOOL_COLORS[i % DEFAULT_TOOL_COLORS.length],
      );

      slots.push({
        slot: slotNum,
        label: `T${slotNum}`,
        boxId: 1,
        material: isEmpty ? 'Empty' : mat,
        colorHex: isEmpty ? '#475569' : colorHex,
        status: isEmpty ? 'empty' : isActive ? 'active' : 'loaded',
      });
    }

    return {
      slots: slots.slice(0, extruderCount),
      activeNozzleActual: activeActual ?? arrayNozzleActual,
      activeNozzleTarget: activeTarget ?? arrayNozzleTarget,
      fromTelemetry: true,
    };
  }

  // Fallback when `/detail` reports scalar rightTemp / nozzleTemps[] without toolhead array
  const slots: NonNullable<UnifiedPrinterState['filamentSlots']> = Array.from(
    { length: extruderCount },
    (_, i) => {
      const prev = previousSlots?.[i];
      const slotNum = i + 1;
      const isActive = i === activeToolIdx;
      if (prev) {
        return {
          ...prev,
          label: `T${slotNum}`,
          status: prev.material.toLowerCase() === 'empty' ? 'empty' : isActive ? 'active' : 'loaded',
        };
      }
      return {
        slot: slotNum,
        label: `T${slotNum}`,
        boxId: 1,
        material: i === 0 ? 'PLA' : 'Empty',
        colorHex: i === 0 ? DEFAULT_TOOL_COLORS[0] : '#475569',
        status: i === 0 ? 'active' : 'empty',
      };
    },
  );

  return {
    slots,
    activeNozzleActual: arrayNozzleActual,
    activeNozzleTarget: arrayNozzleTarget,
    fromTelemetry: false,
  };
}

/**
 * Merges a FlashForge `:8898/detail` JSON object into a fresh `UnifiedPrinterState`.
 */
export function parseFlashForgeDetailToPatch(
  detail: Record<string, unknown>,
  ip: string,
  modelDef: FlashForgeModelDefinition,
  currentState: UnifiedPrinterState,
  cameraOverride?: string | null,
): { nextState: UnifiedPrinterState; discoveredSn: string | null } {
  const { workState, statusText } = mapFlashForgeStatus(
    detail.status ?? detail.machineStatus ?? detail.state,
  );

  const discoveredSn = extractFlashForgeSerialFromJson(detail) ?? currentState.serialNumber;

  const toolExtraction = extractToolheadSlots(detail, modelDef.extruderCount, currentState.filamentSlots);

  const scalarNozzleActual =
    toolExtraction.activeNozzleActual ??
    numOrNull(detail.rightTemp ?? detail.nozzleTemp ?? detail.extruderTemp ?? detail.leftTemp) ??
    currentState.temperatures.nozzle.actual;
  const scalarNozzleTarget =
    toolExtraction.activeNozzleTarget ??
    numOrNull(
      detail.rightTargetTemp ?? detail.nozzleTargetTemp ?? detail.targetNozzleTemp ?? detail.leftTargetTemp,
    ) ??
    currentState.temperatures.nozzle.target;

  const bedActual =
    numOrNull(detail.platTemp ?? detail.bedTemp ?? detail.platformTemp) ??
    currentState.temperatures.bed.actual;
  const bedTarget =
    numOrNull(detail.platTargetTemp ?? detail.bedTargetTemp ?? detail.targetBedTemp) ??
    currentState.temperatures.bed.target;

  // Base Creator 5 has no chamber sensor and reports sentinel `-108`; ignore values <= -50
  const rawChamberActual = numOrNull(detail.chamberTemp ?? detail.cabinetTemp);
  const validChamberActual =
    rawChamberActual !== null && rawChamberActual > -50 ? rawChamberActual : null;
  const rawChamberTarget = numOrNull(detail.chamberTargetTemp ?? detail.targetChamberTemp);
  const validChamberTarget = rawChamberTarget !== null && rawChamberTarget >= 0 ? rawChamberTarget : null;

  const chamberActual = modelDef.capabilities.chamberSensor
    ? (validChamberActual ?? currentState.temperatures.chamber.actual)
    : null;
  const chamberTarget = modelDef.capabilities.chamberSensor
    ? (validChamberTarget ?? currentState.temperatures.chamber.target ?? null)
    : null;

  const printFile = strOrNull(detail.printFileName ?? detail.fileName ?? detail.gcodeFileName);
  const rawProgress = numOrNull(detail.printProgress ?? detail.progress);
  const progress =
    rawProgress !== null
      ? rawProgress > 0 && rawProgress <= 1
        ? Math.round(rawProgress * 100)
        : Math.max(0, Math.min(100, Math.round(rawProgress)))
      : (currentState.print?.progress ?? 0);

  const currentLayer =
    numOrNull(detail.printLayer ?? detail.currentLayer) ?? currentState.print?.currentLayer ?? null;
  const totalLayers =
    numOrNull(detail.targetPrintLayer ?? detail.totalLayers ?? detail.totalPrintLayer) ??
    currentState.print?.totalLayers ??
    null;
  const elapsedSec =
    numOrNull(detail.printDuration ?? detail.elapsedSec) ?? currentState.print?.elapsedSec ?? null;
  const remainingSec =
    numOrNull(detail.estimatedLeftTime ?? detail.estimatedTime ?? detail.remainingSec) ??
    currentState.print?.remainingSec ??
    null;

  const isJobActive =
    workState === 'printing' ||
    workState === 'paused' ||
    Boolean(printFile && (workState === 'busy' || progress > 0));

  const print = isJobActive
    ? {
        filename: printFile || currentState.print?.filename || 'active_job.gcode',
        progress,
        currentLayer,
        totalLayers,
        elapsedSec,
        remainingSec,
      }
    : null;

  const modelFan =
    numOrNull(detail.coolingFanSpeed ?? detail.modelFanSpeed ?? detail.partFanSpeed) ??
    currentState.fans.model;
  const auxFan = numOrNull(detail.auxFanSpeed ?? detail.chamberFanSpeed) ?? currentState.fans.aux;
  const caseFan =
    numOrNull(detail.exhaustFanSpeed ?? detail.filtrationFanSpeed ?? detail.externalFanStatus) ??
    currentState.fans.case;

  const lightOn =
    parseBoolFlag(detail.lightStatus ?? detail.ledStatus ?? detail.lightOn) ?? currentState.lightOn;

  const streamUrl = resolveFlashForgeCameraUrl(
    ip,
    detail.cameraStreamUrl ?? detail.cameraUrl,
    cameraOverride,
    modelDef.defaultCameraPort,
  );

  const errorCode = strOrNull(detail.errorCode);
  const errorMsg = strOrNull(detail.errorMsg ?? detail.errorMessage);
  const hmsAlerts: UnifiedPrinterState['hmsAlerts'] =
    errorCode && errorCode !== '0' && errorCode.toLowerCase() !== 'none'
      ? [
          {
            code: errorCode,
            severity: 'error',
            message: errorMsg || `FlashForge fault (${errorCode})`,
          },
        ]
      : errorMsg
        ? [{ code: 'FF_WARN', severity: 'warn', message: errorMsg }]
        : [];

  const nextState: UnifiedPrinterState = {
    ...currentState,
    serialNumber: discoveredSn,
    connectionState: 'connected',
    workState,
    statusText,
    temperatures: {
      nozzle: {
        actual: Math.round(scalarNozzleActual * 10) / 10,
        target: Math.round(scalarNozzleTarget * 10) / 10,
      },
      bed: {
        actual: Math.round(bedActual * 10) / 10,
        target: Math.round(bedTarget * 10) / 10,
      },
      chamber: {
        actual: chamberActual !== null ? Math.round(chamberActual * 10) / 10 : null,
        target: chamberTarget !== null ? Math.round(chamberTarget * 10) / 10 : null,
      },
    },
    print,
    fans: {
      model: modelFan !== null ? Math.max(0, Math.min(100, Math.round(modelFan))) : null,
      aux: auxFan !== null ? Math.max(0, Math.min(100, Math.round(auxFan))) : null,
      case: caseFan !== null ? Math.max(0, Math.min(100, Math.round(caseFan))) : null,
    },
    lightOn,
    camera: {
      available: Boolean(streamUrl),
      streamUrl,
      protocol: 'mjpeg',
    },
    filamentSlots: toolExtraction.slots,
    filamentRack: {
      detectedBoxes: 1,
      totalSlots: modelDef.extruderCount,
      supportsSlotEdit: true,
      source: toolExtraction.fromTelemetry ? 'telemetry' : 'unknown',
      note: '4 đầu in độc lập (Creator 5 Toolchanger)',
      tempC: chamberActual,
    },
    hmsAlerts,
    updatedAt: Date.now(),
  };

  return { nextState, discoveredSn };
}

export function buildFlashForgeControlBody(
  serialNumber: string,
  checkCode: string,
  cmd: string,
  args: Record<string, unknown>,
): {
  serialNumber: string;
  checkCode: string;
  payload: {
    cmd: string;
    args: Record<string, unknown>;
  };
} {
  return {
    serialNumber,
    checkCode,
    payload: {
      cmd,
      args,
    },
  };
}

export interface FlashForgeUploadMaterialSlot {
  material?: string;
  colorHex?: string;
}

export function buildFlashForgeUploadHeaders(opts: {
  serialNumber: string;
  checkCode: string;
  filename: string;
  fileSize: number;
  printNow: boolean;
  levelingBeforePrint: boolean;
  flowCalibration?: boolean;
  timeLapseVideo?: boolean;
  amsMapping?: number[];
  slotDetails?: FlashForgeUploadMaterialSlot[];
}): Record<string, string> {
  const headers: Record<string, string> = {
    serialNumber: opts.serialNumber,
    checkCode: opts.checkCode,
    fileSize: String(opts.fileSize),
    fileName: opts.filename,
    printNow: opts.printNow ? 'true' : 'false',
    levelingBeforePrint: opts.levelingBeforePrint ? 'true' : 'false',
    flowCalibration: opts.flowCalibration ? 'true' : 'false',
    timeLapseVideo: opts.timeLapseVideo ? 'true' : 'false',
    useMatlStation: opts.amsMapping && opts.amsMapping.length > 0 ? 'true' : 'false',
  };
  // Per Creator 5 spec, materialMappings header is Base64-encoded JSON and must only be sent when printNow is true
  if (opts.printNow && opts.amsMapping && opts.amsMapping.length > 0) {
    const mappings = opts.amsMapping.map((slot, toolId) => {
      // Standardize 0-based slotIndex (0->T1, 1->T2, 2->T3, 3->T4) matching all other drivers
      const slotId = Math.max(1, Math.round(slot) + 1);
      const slotMeta = opts.slotDetails?.[slotId - 1];
      const mat = slotMeta?.material && slotMeta.material !== 'Empty' ? slotMeta.material : 'PLA';
      const color = slotMeta?.colorHex || '#FFFFFF';
      return {
        toolId,
        slotId: Math.max(1, slotId),
        materialName: mat,
        toolMaterialColor: color,
        slotMaterialColor: color,
      };
    });
    headers.materialMappings = Buffer.from(JSON.stringify(mappings), 'utf8').toString('base64');
  }
  return headers;
}

export function parseFlashForgeGcodeList(raw: unknown): Array<{
  name: string;
  path: string;
  sizeBytes: number;
  kind: 'model' | 'timelapse' | 'other';
}> {
  const root = asObj(raw);
  if (!root) return [];
  const data = asObj(root.data) ?? asObj(root.detail) ?? root;
  const rawList =
    (Array.isArray(data.gcodeListDetail) ? data.gcodeListDetail : null) ??
    (Array.isArray(data.gcodeList) ? data.gcodeList : null) ??
    (Array.isArray(data.list) ? data.list : null) ??
    [];

  const files: Array<{
    name: string;
    path: string;
    sizeBytes: number;
    kind: 'model' | 'timelapse' | 'other';
  }> = [];

  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name) continue;
      files.push({
        name,
        path: name,
        sizeBytes: 0,
        kind: /\.(gcode|gco|gx|3mf)$/i.test(name) ? 'model' : 'other',
      });
      continue;
    }
    const obj = asObj(entry);
    if (!obj) continue;
    const name = strOrNull(obj.gcodeName ?? obj.fileName ?? obj.name);
    if (!name) continue;
    const sizeBytes = Math.max(0, Math.round(numOrNull(obj.fileSize ?? obj.size) ?? 0));
    files.push({
      name,
      path: strOrNull(obj.path) ?? name,
      sizeBytes,
      kind: /\.(gcode|gco|gx|3mf)$/i.test(name)
        ? 'model'
        : /\.(mp4|avi|mkv)$/i.test(name)
          ? 'timelapse'
          : 'other',
    });
  }

  return files;
}
