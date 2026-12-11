import type { PrinterWorkState, UnifiedPrinterState } from '../../core/printer-driver.interface';
import { decodeBambuHmsList } from './bambu-hms.util';

export interface BambuTrayPayload {
  id?: string | number;
  tray_type?: string;
  tray_sub_brands?: string;
  tray_color?: string;
  tray_info_idx?: string;
  nozzle_temp_min?: string | number;
  nozzle_temp_max?: string | number;
}

export interface BambuAmsUnitPayload {
  id?: string | number;
  humidity?: string | number;
  temp?: string | number;
  tray?: BambuTrayPayload[];
}

export interface BambuPrintReportPayload {
  gcode_state?: string;
  mc_percent?: number;
  mc_remaining_time?: number;
  layer_num?: number;
  total_layer_num?: number;
  subtask_name?: string;
  gcode_file?: string;
  nozzle_temper?: number;
  nozzle_target_temper?: number;
  bed_temper?: number;
  bed_target_temper?: number;
  chamber_temper?: number;
  chamber_target_temper?: number;
  cooling_fan_speed?: string | number;
  big_fan1_speed?: string | number;
  big_fan2_speed?: string | number;
  spd_lvl?: number;
  lights_report?: Array<{ node?: string; mode?: string }>;
  ams?: {
    ams?: BambuAmsUnitPayload[];
    tray_now?: string | number;
    tray_tar?: string | number;
  };
  vt_tray?: BambuTrayPayload;
  print_error?: number;
  hms?: Array<{ attr?: number | string; code?: number | string }>;
  s_obj?: number[];
}

/** Converts Bambu `gcode_state` string into unified `PrinterWorkState` + display label. */
export function mapBambuGcodeState(raw?: string): {
  workState: PrinterWorkState;
  statusText: string;
} {
  const s = (raw ?? '').toUpperCase();
  switch (s) {
    case 'RUNNING':
      return { workState: 'printing', statusText: 'Printing' };
    case 'PAUSE':
      return { workState: 'paused', statusText: 'Paused' };
    case 'PREPARE':
      return { workState: 'busy', statusText: 'Preparing' };
    case 'FAILED':
      return { workState: 'error', statusText: 'Print Failed' };
    case 'FINISH':
      return { workState: 'idle', statusText: 'Finished' };
    case 'IDLE':
    case 'SLICING':
      return { workState: 'idle', statusText: 'Idle' };
    default:
      return { workState: 'idle', statusText: s || 'Idle' };
  }
}

/** Converts Bambu 0..15 fan scale (string or number) to 0..100%. */
export function parseBambuFanPercent(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // Bambu reports 0..15 (sometimes 0..100 on newer firmware)
  const pct = n <= 15 ? Math.round((n / 15) * 100) : Math.round(n);
  return Math.max(0, Math.min(100, pct));
}

/** Normalizes Bambu 8-char RGBA hex (e.g. "FF5500FF") into CSS "#FF5500". */
export function normalizeBambuColorHex(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '#64748b';
  const clean = raw.replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6,8}$/.test(clean)) {
    return `#${clean.slice(0, 6).toUpperCase()}`;
  }
  return '#64748b';
}

/** Maps unified speed modes (50/100/130/160) to Bambu `print_speed` param ("1".."4"). */
export function mapSpeedModeToBambuLevel(mode: 50 | 100 | 130 | 160): '1' | '2' | '3' | '4' {
  switch (mode) {
    case 50:
      return '1'; // Silent (50%)
    case 100:
      return '2'; // Standard (100%)
    case 130:
      return '3'; // Sport (124%)
    case 160:
      return '4'; // Ludicrous (166%)
  }
}

/**
 * Pure reducer that merges an incremental Bambu Lab MQTT `print` report into `UnifiedPrinterState`.
 * Supports Bambu A1 + AMS Lite (4 trays) as well as multi-AMS daisy-chains (up to 16 trays).
 */
export function mergeBambuTelemetry(
  prev: UnifiedPrinterState,
  report: BambuPrintReportPayload,
  now = Date.now(),
): UnifiedPrinterState {
  const next: UnifiedPrinterState = {
    ...prev,
    connectionState: 'connected',
    temperatures: {
      nozzle: { ...prev.temperatures.nozzle },
      bed: { ...prev.temperatures.bed },
      chamber: { ...prev.temperatures.chamber },
    },
    fans: { ...prev.fans },
    updatedAt: now,
  };

  if (typeof report.nozzle_temper === 'number') {
    next.temperatures.nozzle.actual = Math.round(report.nozzle_temper * 10) / 10;
  }
  if (typeof report.nozzle_target_temper === 'number') {
    next.temperatures.nozzle.target = Math.round(report.nozzle_target_temper);
  }
  if (typeof report.bed_temper === 'number') {
    next.temperatures.bed.actual = Math.round(report.bed_temper * 10) / 10;
  }
  if (typeof report.bed_target_temper === 'number') {
    next.temperatures.bed.target = Math.round(report.bed_target_temper);
  }
  if (typeof report.chamber_temper === 'number' && report.chamber_temper > 0) {
    next.temperatures.chamber.actual = Math.round(report.chamber_temper * 10) / 10;
  }
  if (typeof report.chamber_target_temper === 'number') {
    next.temperatures.chamber.target = Math.round(report.chamber_target_temper);
  }
  if (Array.isArray(report.s_obj)) {
    next.skippedObjectIds = report.s_obj.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0);
  }
  if (Array.isArray(report.hms) || report.print_error !== undefined) {
    const normalizedHms = Array.isArray(report.hms)
      ? report.hms.map((h) => ({
          attr: h?.attr !== undefined ? Number(h.attr) : undefined,
          code: h?.code !== undefined ? Number(h.code) : undefined,
        }))
      : undefined;
    next.hmsAlerts = decodeBambuHmsList(normalizedHms, report.print_error);
  }

  if (report.gcode_state !== undefined) {
    const mapped = mapBambuGcodeState(report.gcode_state);
    next.workState = mapped.workState;
    next.statusText = mapped.statusText;
  }

  const fanModel = parseBambuFanPercent(report.cooling_fan_speed);
  if (fanModel !== null) next.fans.model = fanModel;
  const fanAux = parseBambuFanPercent(report.big_fan1_speed);
  if (fanAux !== null) next.fans.aux = fanAux;
  const fanCase = parseBambuFanPercent(report.big_fan2_speed);
  if (fanCase !== null) next.fans.case = fanCase;

  if (Array.isArray(report.lights_report)) {
    const chamber = report.lights_report.find((l) => l.node === 'chamber_light');
    if (chamber) {
      next.lightOn = chamber.mode === 'on';
    }
  }

  // Active print progress
  const isPrintingLike =
    next.workState === 'printing' || next.workState === 'paused' || next.workState === 'busy';
  const hasPrintFields =
    report.mc_percent !== undefined ||
    report.layer_num !== undefined ||
    report.subtask_name !== undefined ||
    report.gcode_file !== undefined;

  if (isPrintingLike) {
    const prevPrint = prev.print ?? {
      filename: '',
      progress: 0,
      currentLayer: null,
      totalLayers: null,
      elapsedSec: null,
      remainingSec: null,
    };
    const rawName = report.subtask_name || report.gcode_file || prevPrint.filename;
    const cleanFilename = rawName.split('/').pop() || rawName;
    const remainingSec =
      typeof report.mc_remaining_time === 'number'
        ? Math.max(0, Math.round(report.mc_remaining_time * 60))
        : prevPrint.remainingSec;

    next.print = {
      filename: cleanFilename,
      progress:
        typeof report.mc_percent === 'number'
          ? Math.max(0, Math.min(100, Math.round(report.mc_percent)))
          : prevPrint.progress,
      currentLayer: typeof report.layer_num === 'number' ? report.layer_num : prevPrint.currentLayer,
      totalLayers:
        typeof report.total_layer_num === 'number' ? report.total_layer_num : prevPrint.totalLayers,
      elapsedSec: prevPrint.elapsedSec,
      remainingSec,
    };
  } else if (report.gcode_state === 'IDLE' || report.gcode_state === 'FINISH') {
    next.print = null;
  } else if (!hasPrintFields) {
    next.print = prev.print;
  }

  // AMS Lite / AMS 4-slot telemetry
  if (report.ams && Array.isArray(report.ams.ams) && report.ams.ams.length > 0) {
    const trayNow =
      report.ams.tray_now !== undefined && report.ams.tray_now !== '' ? Number(report.ams.tray_now) : -1;
    const slots: NonNullable<UnifiedPrinterState['filamentSlots']> = [];

    for (const unit of report.ams.ams) {
      const boxIdx = Number(unit.id ?? 0);
      const trays = Array.isArray(unit.tray) ? unit.tray : [];
      for (const tray of trays) {
        const localIdx = Number(tray.id ?? 0);
        const globalIdx = boxIdx * 4 + localIdx;
        const material = (tray.tray_type || '').trim();
        const isEmpty = !material;
        const isActive = Number.isFinite(trayNow) && trayNow === globalIdx && !isEmpty;

        slots.push({
          slot: globalIdx + 1,
          label: `A${globalIdx + 1}`,
          boxId: boxIdx + 1,
          material: isEmpty ? 'Empty' : material,
          colorHex: isEmpty ? '#475569' : normalizeBambuColorHex(tray.tray_color),
          status: isEmpty ? 'empty' : isActive ? 'active' : 'loaded',
        });
      }
    }

    if (slots.length > 0) {
      slots.sort((a, b) => a.slot - b.slot);
      next.filamentSlots = slots;
      const firstUnit = report.ams.ams[0];
      const rawHum = firstUnit?.humidity !== undefined ? Number(firstUnit.humidity) : NaN;
      const rawTemp = firstUnit?.temp !== undefined ? Number(firstUnit.temp) : NaN;
      // Bambu AMS reports humidity as index 1..5 (1=very wet, 5=very dry) or raw % if >5
      const humidityPct = Number.isFinite(rawHum)
        ? rawHum <= 5
          ? Math.max(10, Math.min(90, (6 - rawHum) * 18))
          : Math.max(0, Math.min(100, Math.round(rawHum)))
        : (prev.filamentRack?.humidityPct ?? null);
      const tempC =
        Number.isFinite(rawTemp) && rawTemp > -20 && rawTemp < 90
          ? Math.round(rawTemp * 10) / 10
          : (prev.filamentRack?.tempC ?? null);
      next.filamentRack = {
        detectedBoxes: report.ams.ams.length,
        totalSlots: slots.length,
        supportsSlotEdit: true,
        source: 'telemetry',
        note: report.ams.ams.length === 1 ? 'AMS Lite (4 slots)' : `${report.ams.ams.length}× AMS`,
        humidityPct,
        tempC,
      };
    }
  } else if (report.vt_tray && (!prev.filamentSlots || prev.filamentSlots.length <= 1)) {
    const mat = (report.vt_tray.tray_type || '').trim() || 'PLA';
    next.filamentSlots = [
      {
        slot: 1,
        label: 'Ext',
        material: mat,
        colorHex: normalizeBambuColorHex(report.vt_tray.tray_color),
        status: 'loaded',
      },
    ];
    next.filamentRack = {
      detectedBoxes: 0,
      totalSlots: 1,
      supportsSlotEdit: false,
      source: 'single',
      note: 'External Spool',
    };
  }

  return next;
}
