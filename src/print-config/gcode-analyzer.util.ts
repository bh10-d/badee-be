import { parseGcodeTargetStamp } from './printer-capabilities.util';

export type ParamMap = Record<string, string | number | boolean | undefined>;

export interface GcodeFeatureStat {
  roleId: number;
  label: string;
  segments: number;
  lengthMm: number;
  filamentMeters: number;
  filamentGrams: number;
  estimatedSec: number;
  percent: number;
}

export interface AnalyzableGcodeResult {
  kind: 'gcode';
  layers: Float32Array[];
  layerZ: number[];
  /** Full-resolution estimated print time (seconds) per layer, computed BEFORE preview decimation */
  layerTimesSec?: number[];
  /** Full-resolution flag indicating whether each layer contains object extrusions (roleId <= 9) */
  layerHasObject?: boolean[];
  /** Full-resolution top-surface & exposed-slope stats per layer, computed BEFORE preview decimation */
  layerTopSurfaceFull?: Array<{
    segs: number;
    shortSegs: number;
    lenSum: number;
    outerSegs?: number;
    slopeFillSegs?: number;
  }>;
  objectLayerCount?: number;
  supportOnlyLayerCount?: number;
  filamentDensityGcm3?: number;
  filamentDiameterMm?: number;
  layerRoleIds: Uint8Array[];
  layerSpeeds: Float32Array[];
  featureStats: GcodeFeatureStat[];
  filamentUsage: Array<{ toolId: number; filamentMeters: number; filamentGrams: number }>;
  travelStat: { estimatedSec: number; percent: number };
  speedRangeMmS: { min: number; max: number };
  metricRanges: {
    flowMm3S: { min: number; max: number };
    tempC: { min: number; max: number };
  };
  totalSegments: number;
  sizeMm: { x: number; y: number; z: number };
  completeBoundsSizeMm?: { x: number; y: number; z: number };
}

export interface ParsedGcodeMetadata {
  slicerName: string | null;
  printerBrand: string | null;
  printerModel: string | null;
  materialCode: string | null;
  nozzleMm: number | null;
  bedType: string | null;
  layerHeightMm: number | null;
  nozzleTempC: number | null;
  bedTempC: number | null;
  outerWallSpeedMmS: number | null;
  estimatedSec: number | null;
  filamentGrams: number | null;
  layerCount: number | null;
  /** Extracted key=value config entries from Orca/Bambu/Elegoo/Prusa/Anycubic comment blocks */
  extractedConfig: ParamMap;
}

const FEATURE_LABELS = [
  'Outer wall',
  'Inner wall',
  'Overhang wall',
  'Sparse infill',
  'Internal solid infill',
  'Top surface',
  'Bottom surface',
  'Bridge',
  'Internal Bridge',
  'Gap infill',
  'Support',
  'Support interface',
  'Brim / Skirt',
  'Other',
];

function mapCommentToRoleId(rawType: string): number {
  const t = rawType.trim().toLowerCase();
  if (t.includes('outer wall') || t.includes('external perimeter')) return 0;
  if (t.includes('inner wall') || t.includes('perimeter')) return 1;
  if (t.includes('overhang')) return 2;
  if (t.includes('sparse infill') || t === 'infill' || t === 'fill') return 3;
  if (t.includes('internal solid')) return 4;
  if (t.includes('top surface') || t.includes('top solid')) return 5;
  if (t.includes('bottom surface')) return 6;
  if (t.includes('internal bridge')) return 8;
  if (t.includes('bridge')) return 7;
  if (t.includes('gap')) return 9;
  if (t.includes('support') && t.includes('interface')) return 11;
  if (t.includes('support')) return 10;
  if (t.includes('skirt') || t.includes('brim')) return 12;
  return 13;
}

function parseDurationTextToSec(raw: string): number | null {
  let total = 0;
  let matched = false;
  const d = /(\d+)\s*d/i.exec(raw);
  const h = /(\d+)\s*h/i.exec(raw);
  const m = /(\d+)\s*m(?!m)/i.exec(raw);
  const s = /(\d+)\s*s/i.exec(raw);
  if (d) {
    total += Number(d[1]) * 86400;
    matched = true;
  }
  if (h) {
    total += Number(h[1]) * 3600;
    matched = true;
  }
  if (m) {
    total += Number(m[1]) * 60;
    matched = true;
  }
  if (s) {
    total += Number(s[1]);
    matched = true;
  }
  return matched ? total : null;
}

function inferBrandAndModel(rawModel: string | null): { brand: string | null; model: string | null } {
  if (!rawModel) return { brand: null, model: null };
  const s = rawModel.toLowerCase();
  if (
    s.includes('bambu') ||
    /\ba1\b/.test(s) ||
    s.includes('a2l') ||
    s.includes('x1c') ||
    s.includes('x1e') ||
    s.includes('p1s') ||
    s.includes('p1p') ||
    s.includes('p2s') ||
    s.includes('h2d')
  ) {
    if (s.includes('a1 mini') || s.includes('a1-mini')) return { brand: 'bambu', model: 'a1-mini' };
    if (s.includes('a2l')) return { brand: 'bambu', model: 'a2l' };
    if (s.includes('a1')) return { brand: 'bambu', model: 'a1' };
    if (s.includes('x1e')) return { brand: 'bambu', model: 'x1e' };
    if (s.includes('x1')) return { brand: 'bambu', model: 'x1c' };
    if (s.includes('p2s')) return { brand: 'bambu', model: 'p2s' };
    if (s.includes('p1s')) return { brand: 'bambu', model: 'p1s' };
    if (s.includes('p1p')) return { brand: 'bambu', model: 'p1p' };
    if (s.includes('h2d')) return { brand: 'bambu', model: 'h2d' };
    return { brand: 'bambu', model: 'a1' };
  }
  if (s.includes('kobra') || s.includes('anycubic')) {
    return { brand: 'anycubic', model: 'kobra-x' };
  }
  if (
    s.includes('flashforge') ||
    s.includes('creator 5') ||
    s.includes('creator-5') ||
    s.includes('adventurer 5m') ||
    s.includes('ad5m')
  ) {
    if (s.includes('creator 5') || s.includes('creator-5')) {
      return { brand: 'flashforge', model: s.includes('pro') ? 'creator-5-pro' : 'creator-5' };
    }
    return { brand: 'flashforge', model: s.includes('pro') ? 'ad5m-pro' : 'ad5m' };
  }
  if (s.includes('elegoo') || s.includes('centauri') || s.includes('cc1') || s.includes('cc2')) {
    return { brand: 'elegoo', model: s.includes('cc2') || s.includes('carbon 2') ? 'cc2' : 'cc1' };
  }
  return { brand: null, model: rawModel.trim().slice(0, 48) };
}

function coerceConfigVal(raw: string): string | number | boolean {
  let clean = raw.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1);
  }
  // Take first element if comma/semicolon-separated extruder array for scalar lookup
  const firstToken = clean.includes(';')
    ? clean.split(';')[0].trim()
    : clean.includes(',') && !clean.includes(' ')
      ? clean.split(',')[0].trim()
      : clean;
  if (firstToken === 'true') return true;
  if (firstToken === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(firstToken)) return Number(firstToken);
  return firstToken;
}

const TRACKED_CONFIG_KEYS = new Set([
  'layer_height',
  'initial_layer_print_height',
  'wall_loops',
  'perimeters',
  'wall_generator',
  'wall_sequence',
  'only_one_wall_top',
  'min_width_top_surface',
  'top_shell_layers',
  'top_shell_thickness',
  'top_surface_pattern',
  'internal_solid_infill_pattern',
  'detect_thin_wall',
  'extra_perimeters_on_overhangs',
  'top_surface_line_width',
  'outer_wall_line_width',
  'inner_wall_line_width',
  'line_width',
  'top_surface_speed',
  'top_surface_acceleration',
  'top_surface_flow_ratio',
  'infill_wall_overlap',
  'outer_wall_speed',
  'external_perimeter_speed',
  'inner_wall_speed',
  'sparse_infill_speed',
  'sparse_infill_density',
  'fill_density',
  'sparse_infill_pattern',
  'infill_combination',
  'precise_outer_wall',
  'adaptive_layer_height',
  'reduce_crossing_wall',
  'outer_wall_acceleration',
  'default_acceleration',
  'outer_wall_jerk',
  'nozzle_temperature',
  'temperature',
  'nozzle_temperature_initial_layer',
  'hot_plate_temp',
  'hot_plate_temp_initial_layer',
  'textured_plate_temp',
  'textured_plate_temp_initial_layer',
  'bed_temperature',
  'filament_flow_ratio',
  'extrusion_multiplier',
  'filament_max_volumetric_speed',
  'filament_retraction_length',
  'fan_min_speed',
  'fan_max_speed',
  'overhang_fan_speed',
  'additional_cooling_fan_speed',
  'close_fan_the_first_x_layers',
  'filament_type',
  'filament_vendor',
  'filament_settings_id',
  'nozzle_diameter',
  'nozzle_type',
  'retraction_length',
  'retract_length',
  'retraction_speed',
  'retract_speed',
  'retraction_minimum_travel',
  'z_hop',
  'z_hop_types',
  'wipe',
  'seam_position',
  'seam_gap',
  'slow_down_layer_time',
  'slow_down_min_speed',
  'enable_support',
  'support_type',
  'support_style',
  'support_on_build_plate_only',
  'support_threshold_angle',
  'support_top_z_distance',
  'support_interface_top_layers',
  'support_interface_spacing',
  'support_object_xy_distance',
  'support_object_first_layer_gap',
  'bridge_counterbore_holes',
  'overhang_1_4_speed',
  'overhang_2_4_speed',
  'overhang_3_4_speed',
  'initial_layer_speed',
  'initial_layer_infill_speed',
  'bridge_speed',
  'bridge_flow',
  'initial_layer_flow_ratio',
  'pressure_advance',
  'bottom_shell_layers',
  'fill_multiline',
  'xy_contour_compensation',
  'xy_hole_compensation',
  'elefant_foot_compensation',
  'ironing_type',
  'ironing_pattern',
  'ironing_speed',
  'ironing_flow',
  'ironing_spacing',
  'scarf_seam_type',
  'scarf_length',
  'interface_shells',
  'enable_z_layer_anti_aliasing',
  'zaa_slice_plane_offset',
  'zaa_enabled',
  'zaa_min_z',
  'zaa_minimize_perimeter_height',
  'zaa_dont_alternate_fill_direction',
  'brim_type',
  'brim_width',
  'brim_object_gap',
  'print_sequence',
  'prime_tower_no_sparse_layers',
  'fuzzy_skin',
  'fuzzy_skin_point_distance',
  'fuzzy_skin_thickness',
  'timelapse_type',
  'curr_bed_type',
  'overhang_fan_threshold',
  'support_speed',
  'bottom_surface_pattern',
  'infill_direction',
  'slice_gap_closing_radius',
  'use_beam_interlocking',
  'interlocking_beam_width',
  'interlocking_beam_layer',
  'interlocking_direction',
  'printer_model',
  'printer_settings_id',
  'print_settings_id',
  'gcode_flavor',
  'filament_density',
  'filament_diameter',
]);

/**
 * Extracts structured slicer parameters from the header & footer comment blocks of any
 * OrcaSlicer / BambuStudio / ElegooSlicer / PrusaSlicer / AnycubicSlicerNext `.gcode` file.
 */
export function parseGcodeConfigMetadata(gcodeText: string): ParsedGcodeMetadata {
  const stamp = parseGcodeTargetStamp(gcodeText);
  const extractedConfig: ParamMap = {};
  let slicerName: string | null = null;
  let estimatedSec: number | null = null;
  let filamentGrams: number | null = null;
  let layerCount: number | null = null;
  let firstM104: number | null = null;
  let firstM140: number | null = null;

  // Scan first 256 KB (clears large embedded base64 thumbnails!) + last 128 KB (Orca/Bambu/Prusa CONFIG_BLOCK)
  const headCap = 256 * 1024;
  const tailCap = 128 * 1024;
  const headText = gcodeText.slice(0, headCap);
  const tailText =
    gcodeText.length > headCap ? gcodeText.slice(Math.max(headCap, gcodeText.length - tailCap)) : '';
  const combinedLines = [...headText.split(/\r?\n/), ...tailText.split(/\r?\n/)];

  for (const rawLine of combinedLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!line.startsWith(';')) {
      if (firstM104 === null && (line.startsWith('M104') || line.startsWith('M109'))) {
        const m = /S(\d+(?:\.\d+)?)/i.exec(line);
        if (m && Number(m[1]) >= 160) firstM104 = Math.round(Number(m[1]));
      } else if (firstM140 === null && (line.startsWith('M140') || line.startsWith('M190'))) {
        const m = /S(\d+(?:\.\d+)?)/i.exec(line);
        if (m && Number(m[1]) >= 25) firstM140 = Math.round(Number(m[1]));
      }
      continue;
    }

    const body = line.slice(1).trim();
    if (!slicerName && /^generated by\s+(.+)/i.test(body)) {
      slicerName = body
        .replace(/^generated by\s+/i, '')
        .trim()
        .slice(0, 80);
    }
    if (estimatedSec === null && /estimated printing time/i.test(body)) {
      const idx = body.indexOf('=');
      if (idx !== -1) estimatedSec = parseDurationTextToSec(body.slice(idx + 1));
    } else if (estimatedSec === null && /total estimated time\s*:/i.test(body)) {
      const m = /total estimated time\s*:\s*([^;]+)/i.exec(body);
      if (m) estimatedSec = parseDurationTextToSec(m[1]);
    } else if (estimatedSec === null && /model printing time\s*:/i.test(body)) {
      const m = /model printing time\s*:\s*([^;]+)/i.exec(body);
      if (m) estimatedSec = parseDurationTextToSec(m[1]);
    }
    if (filamentGrams === null && /(?:total\s+)?filament used \[g\]/i.test(body)) {
      const idx = body.indexOf('=');
      if (idx !== -1) {
        const nums = body
          .slice(idx + 1)
          .split(',')
          .map((x) => Number(x.trim()))
          .filter((x) => Number.isFinite(x) && x > 0);
        if (nums.length > 0) {
          filamentGrams = Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
        }
      }
    }
    if (layerCount === null && /total layer number\s*[:=]\s*(\d+)/i.test(body)) {
      const m = /total layer number\s*[:=]\s*(\d+)/i.exec(body);
      if (m) layerCount = Number(m[1]);
    }

    const eqIdx = body.indexOf('=');
    if (eqIdx > 0) {
      const key = body.slice(0, eqIdx).trim();
      if (TRACKED_CONFIG_KEYS.has(key)) {
        const rawVal = body.slice(eqIdx + 1).trim();
        if (rawVal.length > 0 && rawVal.length <= 240) {
          extractedConfig[key] = coerceConfigVal(rawVal);
        }
      }
    }
  }

  // Normalize PrusaSlicer aliases -> Orca/Elegoo canonical keys
  if (extractedConfig.wall_loops === undefined && extractedConfig.perimeters !== undefined) {
    extractedConfig.wall_loops = extractedConfig.perimeters;
  }
  if (
    extractedConfig.outer_wall_speed === undefined &&
    extractedConfig.external_perimeter_speed !== undefined
  ) {
    extractedConfig.outer_wall_speed = extractedConfig.external_perimeter_speed;
  }
  if (extractedConfig.nozzle_temperature === undefined && extractedConfig.temperature !== undefined) {
    extractedConfig.nozzle_temperature = extractedConfig.temperature;
  }
  if (
    extractedConfig.filament_flow_ratio === undefined &&
    extractedConfig.extrusion_multiplier !== undefined
  ) {
    extractedConfig.filament_flow_ratio = extractedConfig.extrusion_multiplier;
  }
  if (extractedConfig.retraction_length === undefined && extractedConfig.retract_length !== undefined) {
    extractedConfig.retraction_length = extractedConfig.retract_length;
  }
  if (extractedConfig.retraction_speed === undefined && extractedConfig.retract_speed !== undefined) {
    extractedConfig.retraction_speed = extractedConfig.retract_speed;
  }

  const rawModel =
    typeof extractedConfig.printer_model === 'string'
      ? extractedConfig.printer_model
      : typeof extractedConfig.printer_settings_id === 'string'
        ? extractedConfig.printer_settings_id
        : null;
  const inferred = inferBrandAndModel(rawModel);

  const numOrNull = (v: string | number | boolean | undefined): number | null => {
    if (v === undefined || v === null || typeof v === 'boolean') return null;
    const cleaned = String(v).trim().replace(/%$/, '').trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  };

  const nozzleTempC =
    numOrNull(extractedConfig.nozzle_temperature) ??
    numOrNull(extractedConfig.nozzle_temperature_initial_layer) ??
    firstM104;
  const bedTempC =
    numOrNull(extractedConfig.textured_plate_temp) ??
    numOrNull(extractedConfig.hot_plate_temp) ??
    numOrNull(extractedConfig.bed_temperature) ??
    firstM140;

  return {
    slicerName,
    printerBrand: stamp.brand ?? inferred.brand,
    printerModel: stamp.model ?? inferred.model,
    materialCode:
      typeof extractedConfig.filament_type === 'string'
        ? extractedConfig.filament_type.toUpperCase().slice(0, 24)
        : null,
    nozzleMm: numOrNull(extractedConfig.nozzle_diameter),
    bedType: typeof extractedConfig.curr_bed_type === 'string' ? extractedConfig.curr_bed_type : null,
    layerHeightMm: numOrNull(extractedConfig.layer_height),
    nozzleTempC: nozzleTempC !== null ? Math.round(nozzleTempC) : null,
    bedTempC: bedTempC !== null ? Math.round(bedTempC) : null,
    outerWallSpeedMmS: (() => {
      const sp = numOrNull(extractedConfig.outer_wall_speed);
      return sp !== null ? Math.round(sp) : null;
    })(),
    estimatedSec,
    filamentGrams,
    layerCount,
    extractedConfig,
  };
}

/**
 * Fast server-side G-code toolpath parser producing all geometric & kinematic arrays
 * required by `analyzePrintQuality()` without any browser/DOM dependencies.
 */
export function parseGcodeForAnalysis(gcodeText: string, maxSegments = 800_000): AnalyzableGcodeResult {
  const lines = gcodeText.split(/\r?\n/);

  // Pre-count extrusion moves so very large files downsample uniformly across ALL layers
  // instead of starving upper layers after `maxSegments` is reached.
  let estimatedExtrudeMoves = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (
      (l.startsWith('G1 ') || l.startsWith('G0 ')) &&
      l.includes(' E') &&
      (l.includes(' X') || l.includes(' Y'))
    ) {
      estimatedExtrudeMoves++;
    }
  }
  const safeMaxSegments = Math.max(100, maxSegments);
  const sampleStride =
    estimatedExtrudeMoves > safeMaxSegments ? Math.ceil(estimatedExtrudeMoves / safeMaxSegments) : 1;

  const layerBuckets: number[][] = [];
  const layerRoles: number[][] = [];
  const layerSpeedsRaw: number[][] = [];
  const layerZ: number[] = [];
  const layerTimesSec: number[] = [];
  const layerHasObject: boolean[] = [];
  const layerTopSurfaceFull: Array<{
    segs: number;
    shortSegs: number;
    lenSum: number;
    outerSegs: number;
    slopeFillSegs: number;
  }> = [];

  let currentBucket: number[] = [];
  let currentRoles: number[] = [];
  let currentSpeeds: number[] = [];
  let currentLayerSec = 0;
  let currentLayerHasObj = false;
  let currentLayerHasSup = false;
  let currentLayerTopSegs = 0;
  let currentLayerTopShortSegs = 0;
  let currentLayerTopLenSum = 0;
  let currentLayerOuterSegs = 0;
  let currentLayerSlopeFillSegs = 0;
  let seenLayerChangeMarker = false;
  let pendingMarkerZ: number | null = null;
  let objectLayerCount = 0;
  let supportOnlyLayerCount = 0;

  // Resolve effective filament density & diameter from G-code metadata (fallback 1.24 / 1.75)
  const metaCfg = parseGcodeConfigMetadata(gcodeText);
  const parsedDensity = Number(metaCfg.extractedConfig.filament_density);
  const filamentDensityGcm3 =
    Number.isFinite(parsedDensity) && parsedDensity > 0.5 && parsedDensity < 5 ? parsedDensity : 1.24;
  const parsedDia = Number(metaCfg.extractedConfig.filament_diameter);
  const filamentDiameterMm =
    Number.isFinite(parsedDia) && parsedDia > 0.5 && parsedDia < 4 ? parsedDia : 1.75;

  let x = 0;
  let y = 0;
  let z = 0;
  let e = 0;
  let feedMmS = 60;
  let currentRoleId = 13; // Default untyped = Other/Purge (NEVER Gap infill!)
  let currentToolId = 0;
  let currentTempC = 210;
  let absPos = true;
  let absE = true;
  let lastLayerZ = -1;
  let totalSegments = 0;
  let seenExtrudeIndex = 0;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxZ = 0;
  // Separate object-only bounding box (excludes purge, brim/skirt, and support!)
  let objMinX = Infinity;
  let objMaxX = -Infinity;
  let objMinY = Infinity;
  let objMaxY = -Infinity;
  let objMaxZ = 0;
  let minSpeed = Infinity;
  let maxSpeed = 0;
  let minFlow = Infinity;
  let maxFlow = 0;
  let minTemp = Infinity;
  let maxTemp = 0;

  const FILAMENT_AREA_MM2 = Math.PI * (filamentDiameterMm / 2) * (filamentDiameterMm / 2);
  const FILAMENT_G_PER_MM = FILAMENT_AREA_MM2 * (filamentDensityGcm3 / 1000);
  const toolFilamentMm = new Map<number, number>();
  const roleAcc = FEATURE_LABELS.map((label, roleId) => ({
    roleId,
    label,
    segments: 0,
    lengthMm: 0,
    filamentMm: 0,
    estimatedSec: 0,
  }));
  let travelSec = 0;

  const flushLayer = () => {
    if (currentBucket.length > 0 || currentLayerHasObj || currentLayerHasSup) {
      layerBuckets.push(currentBucket);
      layerRoles.push(currentRoles);
      layerSpeedsRaw.push(currentSpeeds);
      layerZ.push(Math.round(Math.max(0, lastLayerZ) * 100) / 100);
      layerTimesSec.push(Math.round(currentLayerSec * 100) / 100);
      layerHasObject.push(currentLayerHasObj);
      layerTopSurfaceFull.push({
        segs: currentLayerTopSegs,
        shortSegs: currentLayerTopShortSegs,
        lenSum: Math.round(currentLayerTopLenSum * 100) / 100,
        outerSegs: currentLayerOuterSegs,
        slopeFillSegs: currentLayerSlopeFillSegs,
      });
      if (currentLayerHasObj) objectLayerCount++;
      else if (currentLayerHasSup) supportOnlyLayerCount++;
    }
  };

  const resetCurrentLayer = (nextZ: number) => {
    currentBucket = [];
    currentRoles = [];
    currentSpeeds = [];
    currentLayerSec = 0;
    currentLayerHasObj = false;
    currentLayerHasSup = false;
    currentLayerTopSegs = 0;
    currentLayerTopShortSegs = 0;
    currentLayerTopLenSum = 0;
    currentLayerOuterSegs = 0;
    currentLayerSlopeFillSegs = 0;
    lastLayerZ = nextZ;
  };

  for (let i = 0; i < lines.length; i++) {
    const fullLine = lines[i];
    const semiIdx = fullLine.indexOf(';');
    if (semiIdx !== -1) {
      const comment = fullLine.slice(semiIdx + 1).trim();
      if (comment.startsWith('LAYER_CHANGE')) {
        seenLayerChangeMarker = true;
        pendingMarkerZ = null;
        flushLayer();
        resetCurrentLayer(Math.max(0, z));
      } else if (comment.startsWith('Z:') && seenLayerChangeMarker && pendingMarkerZ === null) {
        const mz = Number(comment.slice(2).trim());
        if (Number.isFinite(mz) && mz >= 0) {
          pendingMarkerZ = mz;
          lastLayerZ = mz;
        }
      } else if (comment.startsWith('TYPE:')) {
        currentRoleId = mapCommentToRoleId(comment.slice(5));
      } else if (comment.startsWith('FEATURE:')) {
        currentRoleId = mapCommentToRoleId(comment.slice(8));
      }
    }

    const raw = (semiIdx === -1 ? fullLine : fullLine.slice(0, semiIdx)).trim();
    if (!raw) continue;

    if (/^T(\d+)$/i.test(raw)) {
      const tIdx = Number.parseInt(raw.slice(1), 10);
      if (tIdx >= 0 && tIdx < 16) currentToolId = tIdx;
      continue;
    }
    if (raw.startsWith('M104') || raw.startsWith('M109')) {
      const mS = /S(\d+(?:\.\d+)?)/i.exec(raw);
      if (mS) {
        const t = Math.round(Number(mS[1]));
        if (t >= 150 && t <= 350) currentTempC = t;
      }
      continue;
    }
    if (raw.startsWith('G90')) {
      absPos = true;
      continue;
    }
    if (raw.startsWith('G91')) {
      absPos = false;
      continue;
    }
    if (raw.startsWith('M82')) {
      absE = true;
      continue;
    }
    if (raw.startsWith('M83')) {
      absE = false;
      continue;
    }
    if (raw.startsWith('G92')) {
      const mE = /E([-+]?\d*\.?\d+)/i.exec(raw);
      if (mE) e = Number(mE[1]);
      continue;
    }
    const isLinear =
      raw.startsWith('G0 ') || raw.startsWith('G1 ') || raw.startsWith('G0\t') || raw.startsWith('G1\t');
    const isArc =
      raw.startsWith('G2 ') || raw.startsWith('G3 ') || raw.startsWith('G2\t') || raw.startsWith('G3\t');
    if (!isLinear && !isArc) {
      continue;
    }

    let nx = x;
    let ny = y;
    let nz = z;
    let ne = e;
    let hasE = false;
    let iOff = 0;
    let jOff = 0;

    const parts = raw.split(/\s+/);
    for (let k = 1; k < parts.length; k++) {
      const tok = parts[k];
      const code = tok.charCodeAt(0);
      const val = Number(tok.slice(1));
      if (!Number.isFinite(val)) continue;
      if (code === 88 || code === 120) nx = absPos ? val : x + val;
      else if (code === 89 || code === 121) ny = absPos ? val : y + val;
      else if (code === 90 || code === 122) nz = absPos ? val : z + val;
      else if (code === 69 || code === 101) {
        ne = absE ? val : e + val;
        hasE = true;
      } else if (code === 70 || code === 102) {
        if (val > 0) feedMmS = Math.min(800, val / 60);
      } else if (code === 73 || code === 105) {
        iOff = val;
      } else if (code === 74 || code === 106) {
        jOff = val;
      }
    }

    const dE = hasE ? ne - e : 0;
    const movedXY = nx !== x || ny !== y;
    const movedXYZ = movedXY || nz !== z;
    const extruding = hasE && dE > 1e-6 && movedXYZ;

    if (extruding) {
      if (!seenLayerChangeMarker && nz > lastLayerZ + 0.01) {
        flushLayer();
        resetCurrentLayer(nz);
      } else if (lastLayerZ < 0) {
        lastLayerZ = nz;
      }

      let dist = Math.hypot(nx - x, ny - y, nz - z);
      if (isArc) {
        const radius = Math.hypot(iOff, jOff);
        if (radius > 1e-6) {
          const cx = x + iOff;
          const cy = y + jOff;
          const a0 = Math.atan2(y - cy, x - cx);
          const a1 = Math.atan2(ny - cy, nx - cx);
          let da = raw.startsWith('G2') ? a0 - a1 : a1 - a0;
          if (da <= 1e-6) da += Math.PI * 2;
          dist = Math.hypot(radius * da, nz - z);
        }
      }
      const dtSec = dist / Math.max(5, feedMmS);
      const flowMm3S = Math.min(45, (dE * FILAMENT_AREA_MM2) / Math.max(0.0005, dtSec));

      // Full-resolution per-layer metrics accumulated BEFORE preview decimation!
      currentLayerSec += dtSec;
      if (currentRoleId <= 9) {
        currentLayerHasObj = true;
        if (currentRoleId === 0) {
          currentLayerOuterSegs++;
        } else if (currentRoleId === 4) {
          currentLayerSlopeFillSegs++;
        } else if (currentRoleId === 5) {
          currentLayerSlopeFillSegs++;
          currentLayerTopSegs++;
          currentLayerTopLenSum += dist;
          if (dist > 0.01 && dist < 2.5) currentLayerTopShortSegs++;
        }
      } else if (currentRoleId === 10 || currentRoleId === 11) {
        currentLayerHasSup = true;
      }

      // Keep every layer represented even when uniformly strided for huge files
      const keepSeg =
        sampleStride === 1 || currentBucket.length === 0 || seenExtrudeIndex % sampleStride === 0;
      seenExtrudeIndex++;
      if (keepSeg && totalSegments < safeMaxSegments * 1.25) {
        currentBucket.push(x, y, z, nx, ny, nz);
        currentRoles.push(currentRoleId);
        currentSpeeds.push(feedMmS);
        totalSegments++;
      }

      const acc = roleAcc[currentRoleId] ?? roleAcc[13];
      acc.segments++;
      acc.lengthMm += dist;
      acc.filamentMm += dE;
      acc.estimatedSec += dtSec;
      toolFilamentMm.set(currentToolId, (toolFilamentMm.get(currentToolId) ?? 0) + dE);

      if (feedMmS < minSpeed) minSpeed = feedMmS;
      if (feedMmS > maxSpeed) maxSpeed = feedMmS;
      if (flowMm3S < minFlow) minFlow = flowMm3S;
      if (flowMm3S > maxFlow) maxFlow = flowMm3S;
      if (currentTempC < minTemp) minTemp = currentTempC;
      if (currentTempC > maxTemp) maxTemp = currentTempC;

      if (x < minX) minX = x;
      if (nx < minX) minX = nx;
      if (x > maxX) maxX = x;
      if (nx > maxX) maxX = nx;
      if (y < minY) minY = y;
      if (ny < minY) minY = ny;
      if (y > maxY) maxY = y;
      if (ny > maxY) maxY = ny;
      maxZ = Math.max(maxZ, z, nz);

      if (currentRoleId <= 9) {
        if (x < objMinX) objMinX = x;
        if (nx < objMinX) objMinX = nx;
        if (x > objMaxX) objMaxX = x;
        if (nx > objMaxX) objMaxX = nx;
        if (y < objMinY) objMinY = y;
        if (ny < objMinY) objMinY = ny;
        if (y > objMaxY) objMaxY = y;
        if (ny > objMaxY) objMaxY = ny;
        objMaxZ = Math.max(objMaxZ, z, nz);
      }
    } else if (movedXYZ && lastLayerZ >= 0) {
      const dist = Math.hypot(nx - x, ny - y, nz - z);
      const dtTravel = dist / Math.max(20, feedMmS);
      travelSec += dtTravel;
      if (currentLayerHasObj || currentLayerHasSup) {
        currentLayerSec += dtTravel;
      }
    }

    x = nx;
    y = ny;
    z = nz;
    if (hasE) e = ne;
  }

  flushLayer();

  const totalSec = roleAcc.reduce((s, r) => s + r.estimatedSec, 0) + travelSec || 1;
  const featureStats: GcodeFeatureStat[] = roleAcc
    .filter((r) => r.segments > 0)
    .map((r) => ({
      roleId: r.roleId,
      label: r.label,
      segments: r.segments,
      lengthMm: Math.round(r.lengthMm * 10) / 10,
      filamentMeters: Math.round((r.filamentMm / 1000) * 100) / 100,
      filamentGrams: Math.round(r.filamentMm * FILAMENT_G_PER_MM * 100) / 100,
      estimatedSec: Math.round(r.estimatedSec),
      percent: Math.round((r.estimatedSec / totalSec) * 1000) / 10,
    }));

  const filamentUsage = Array.from(toolFilamentMm.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([toolId, mm]) => ({
      toolId,
      filamentMeters: Math.round((mm / 1000) * 100) / 100,
      filamentGrams: Math.round(mm * FILAMENT_G_PER_MM * 100) / 100,
    }));

  const validObjBounds = Number.isFinite(objMinX) && Number.isFinite(objMaxX);
  const validBounds = Number.isFinite(minX) && Number.isFinite(maxX);
  const completeBoundsSizeMm = validBounds
    ? {
        x: Math.round((maxX - minX) * 10) / 10,
        y: Math.round((maxY - minY) * 10) / 10,
        z: Math.round(maxZ * 10) / 10,
      }
    : { x: 0, y: 0, z: 0 };

  return {
    kind: 'gcode',
    layers: layerBuckets.map((b) => new Float32Array(b)),
    layerZ,
    layerTimesSec,
    layerHasObject,
    layerTopSurfaceFull,
    objectLayerCount,
    supportOnlyLayerCount,
    filamentDensityGcm3,
    filamentDiameterMm,
    layerRoleIds: layerRoles.map((b) => new Uint8Array(b)),
    layerSpeeds: layerSpeedsRaw.map((b) => new Float32Array(b)),
    featureStats,
    filamentUsage,
    travelStat: {
      estimatedSec: Math.round(travelSec),
      percent: Math.round((travelSec / totalSec) * 1000) / 10,
    },
    speedRangeMmS: {
      min: Number.isFinite(minSpeed) ? Math.round(minSpeed) : 30,
      max: maxSpeed > 0 ? Math.round(maxSpeed) : 200,
    },
    metricRanges: {
      flowMm3S: {
        min: Number.isFinite(minFlow) ? Math.round(minFlow * 10) / 10 : 1,
        max: maxFlow > 0 ? Math.round(maxFlow * 10) / 10 : 20,
      },
      tempC: {
        min: Number.isFinite(minTemp) ? minTemp : 190,
        max: maxTemp > 0 ? maxTemp : 230,
      },
    },
    totalSegments,
    // Object bounds strictly exclude purge, brim/skirt, and support!
    sizeMm: validObjBounds
      ? {
          x: Math.round((objMaxX - objMinX) * 10) / 10,
          y: Math.round((objMaxY - objMinY) * 10) / 10,
          z: Math.round(objMaxZ * 10) / 10,
        }
      : completeBoundsSizeMm,
    completeBoundsSizeMm,
  };
}
