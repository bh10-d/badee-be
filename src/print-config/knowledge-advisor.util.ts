import type { AnalyzableGcodeResult, ParamMap } from './gcode-analyzer.util';
import {
  clampPatchToMachineEnvelope,
  type HardwareSafetyAlert,
  type KnowledgeDiagnosisContext,
  type MachineEnvelope,
  type PrinterTunedProfileRecord,
  type PrintQualityReport,
  type QualityParamPatch,
  type ReferencePrintComparison,
  type RelatedKnowledgeReference,
} from './print-quality-analyzer';
import {
  getBrandSchemaFilter,
  getPrinterCapabilityProfile,
  type PrinterCapabilityProfile,
} from './printer-capabilities.util';

export interface KnowledgeEntryCandidate {
  id: string;
  entryType: string;
  title: string;
  summary: string;
  sourceUrl: string | null;
  authorCredit: string;
  appliesToBrands: string[];
  appliesToModels: string[];
  appliesToMaterials: string[];
  defectTags: string[];
  parameterPatchJson: Record<string, unknown> | null;
  trustLevel: 'unverified' | 'community' | 'factory_verified';
}

export interface ReferencePrintCandidate {
  similarityScore: number;
  matchReasons: string[];
  sample: {
    id: string;
    title: string;
    outcome: string;
    printerBrand: string;
    printerModel: string;
    materialCode: string;
    filamentBrand: string;
    nozzleMm: number;
    layerHeightMm: number | null;
    nozzleTempC: number | null;
    bedTempC: number | null;
    outerWallSpeedMmS: number | null;
    analyzerScore: number | null;
    reviewedAt?: string | null;
    defectTags: string[];
    photoCount: number;
    keyNotes: Array<{
      authorType: string;
      observations: string;
      recommendedChanges: string | null;
    }>;
  };
}

export interface DetailedMaterialInfo {
  detailedCode: string;
  baseFamily: string;
  isAbrasive: boolean;
  isHighTempEnclosed: boolean;
  isTpu: boolean;
}

interface TunableParamMeta {
  scope: 'process' | 'filament' | 'machine';
  labelVi: string;
  labelEn: string;
  unit?: string;
  valueType: 'number' | 'boolean' | 'string';
  /** 'cap_max' only lowers values above verified cap; 'target' aligns deviations */
  mode: 'cap_max' | 'target';
  /** Minimum numeric delta before proposing a 'target' change (avoids noisy micro-tweaks) */
  minDelta?: number;
}

const TUNABLE_PARAM_REGISTRY: Record<string, TunableParamMeta> = {
  filament_max_volumetric_speed: {
    scope: 'filament',
    labelVi: 'Lưu lượng tối đa',
    labelEn: 'Max volumetric speed',
    unit: 'mm³/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  fan_min_speed: {
    scope: 'filament',
    labelVi: 'Quạt làm mát (Min)',
    labelEn: 'Min cooling fan',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 10,
  },
  fan_max_speed: {
    scope: 'filament',
    labelVi: 'Quạt làm mát (Max)',
    labelEn: 'Max cooling fan',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 10,
  },
  additional_cooling_fan_speed: {
    scope: 'filament',
    labelVi: 'Quạt phụ (Aux Fan)',
    labelEn: 'Aux fan speed',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 10,
  },
  close_fan_the_first_x_layers: {
    scope: 'filament',
    labelVi: 'Tắt quạt lớp đầu',
    labelEn: 'No cooling first layers',
    valueType: 'number',
    mode: 'target',
    minDelta: 1,
  },
  slow_down_layer_time: {
    scope: 'filament',
    labelVi: 'Thời gian tối thiểu/lớp',
    labelEn: 'Min layer cool time',
    unit: 's',
    valueType: 'number',
    mode: 'target',
    minDelta: 2,
  },
  slow_down_min_speed: {
    scope: 'filament',
    labelVi: 'Tốc độ tối thiểu lớp nhỏ',
    labelEn: 'Min cooling speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  filament_retraction_length: {
    scope: 'filament',
    labelVi: 'Rút nhựa vật liệu',
    labelEn: 'Filament retraction length',
    unit: 'mm',
    valueType: 'number',
    mode: 'cap_max',
  },
  retraction_length: {
    scope: 'machine',
    labelVi: 'Quãng rút nhựa',
    labelEn: 'Retraction length',
    unit: 'mm',
    valueType: 'number',
    mode: 'cap_max',
  },
  retraction_speed: {
    scope: 'machine',
    labelVi: 'Tốc độ rút nhựa',
    labelEn: 'Retraction speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'target',
    minDelta: 5,
  },
  z_hop: {
    scope: 'machine',
    labelVi: 'Nhấc trục Z (Z-hop)',
    labelEn: 'Z-hop',
    unit: 'mm',
    valueType: 'number',
    mode: 'cap_max',
  },
  hot_plate_temp: {
    scope: 'filament',
    labelVi: 'Nhiệt bàn in',
    labelEn: 'Bed temperature',
    unit: '°C',
    valueType: 'number',
    mode: 'target',
    minDelta: 8,
  },
  nozzle_temperature: {
    scope: 'filament',
    labelVi: 'Nhiệt đầu phun',
    labelEn: 'Nozzle temperature',
    unit: '°C',
    valueType: 'number',
    mode: 'target',
    minDelta: 8,
  },
  filament_flow_ratio: {
    scope: 'filament',
    labelVi: 'Lưu lượng nhựa (Flow)',
    labelEn: 'Flow ratio',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.02,
  },
  outer_wall_speed: {
    scope: 'process',
    labelVi: 'Tốc độ vỏ ngoài',
    labelEn: 'Outer wall speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  inner_wall_speed: {
    scope: 'process',
    labelVi: 'Tốc độ vỏ trong',
    labelEn: 'Inner wall speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  sparse_infill_speed: {
    scope: 'process',
    labelVi: 'Tốc độ ruột (Infill)',
    labelEn: 'Sparse infill speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  default_acceleration: {
    scope: 'process',
    labelVi: 'Gia tốc in chuẩn',
    labelEn: 'Default acceleration',
    unit: 'mm/s²',
    valueType: 'number',
    mode: 'cap_max',
  },
  outer_wall_acceleration: {
    scope: 'process',
    labelVi: 'Gia tốc vỏ ngoài',
    labelEn: 'Outer wall acceleration',
    unit: 'mm/s²',
    valueType: 'number',
    mode: 'cap_max',
  },
  wall_loops: {
    scope: 'process',
    labelVi: 'Số lớp vỏ',
    labelEn: 'Wall loops',
    valueType: 'number',
    mode: 'target',
    minDelta: 1,
  },
  wall_sequence: {
    scope: 'process',
    labelVi: 'Thứ tự vỏ',
    labelEn: 'Wall sequence',
    valueType: 'string',
    mode: 'target',
  },
  brim_width: {
    scope: 'process',
    labelVi: 'Bề rộng viền Brim',
    labelEn: 'Brim width',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 2,
  },
  elefant_foot_compensation: {
    scope: 'process',
    labelVi: 'Bù chân voi',
    labelEn: 'Elephant foot compensation',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  support_top_z_distance: {
    scope: 'process',
    labelVi: 'Khoảng Z đỉnh Support',
    labelEn: 'Support Top Z',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.03,
  },
  support_interface_top_layers: {
    scope: 'process',
    labelVi: 'Số lớp tiếp xúc Support',
    labelEn: 'Support interface layers',
    valueType: 'number',
    mode: 'target',
    minDelta: 1,
  },
  support_interface_spacing: {
    scope: 'process',
    labelVi: 'Khoảng cách tiếp xúc Support',
    labelEn: 'Support interface spacing',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  support_object_xy_distance: {
    scope: 'process',
    labelVi: 'Khoảng cách XY Support',
    labelEn: 'Support XY distance',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  overhang_1_4_speed: {
    scope: 'process',
    labelVi: 'Overhang 10–25%',
    labelEn: 'Overhang 10–25%',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  overhang_2_4_speed: {
    scope: 'process',
    labelVi: 'Overhang 25–50%',
    labelEn: 'Overhang 25–50%',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  overhang_3_4_speed: {
    scope: 'process',
    labelVi: 'Overhang 50–75%',
    labelEn: 'Overhang 50–75%',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  initial_layer_speed: {
    scope: 'process',
    labelVi: 'Tốc độ lớp đầu tiên',
    labelEn: 'Initial layer speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  bridge_speed: {
    scope: 'process',
    labelVi: 'Tốc độ cầu nối (Bridge)',
    labelEn: 'Bridge speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  overhang_fan_speed: {
    scope: 'filament',
    labelVi: 'Quạt làm mát Overhang/Bridge',
    labelEn: 'Overhang cooling fan',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 10,
  },
  wall_generator: {
    scope: 'process',
    labelVi: 'Thuật toán tạo tường',
    labelEn: 'Wall generator',
    valueType: 'string',
    mode: 'target',
  },
  top_shell_layers: {
    scope: 'process',
    labelVi: 'Số lớp đỉnh (Top shells)',
    labelEn: 'Top shell layers',
    valueType: 'number',
    mode: 'target',
    minDelta: 1,
  },
  bottom_shell_layers: {
    scope: 'process',
    labelVi: 'Số lớp đáy (Bottom shells)',
    labelEn: 'Bottom shell layers',
    valueType: 'number',
    mode: 'target',
    minDelta: 1,
  },
  sparse_infill_density: {
    scope: 'process',
    labelVi: 'Mật độ ruột (Infill)',
    labelEn: 'Sparse infill density',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 5,
  },
  sparse_infill_pattern: {
    scope: 'process',
    labelVi: 'Kiểu ruột (Infill pattern)',
    labelEn: 'Sparse infill pattern',
    valueType: 'string',
    mode: 'target',
  },
  outer_wall_line_width: {
    scope: 'process',
    labelVi: 'Bề rộng nét vỏ ngoài',
    labelEn: 'Outer wall line width',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.02,
  },
  initial_layer_flow_ratio: {
    scope: 'process',
    labelVi: 'Hệ số đùn lớp đáy',
    labelEn: 'Initial layer flow ratio',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.03,
  },
  top_surface_flow_ratio: {
    scope: 'process',
    labelVi: 'Hệ số đùn mặt đỉnh',
    labelEn: 'Top surface flow ratio',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.03,
  },
  bridge_flow: {
    scope: 'process',
    labelVi: 'Hệ số đùn cầu nối',
    labelEn: 'Bridge flow ratio',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  xy_contour_compensation: {
    scope: 'process',
    labelVi: 'Bù biên dạng ngoài XY',
    labelEn: 'X-Y contour compensation',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  xy_hole_compensation: {
    scope: 'process',
    labelVi: 'Bù kích thước lỗ XY',
    labelEn: 'X-Y hole compensation',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  seam_position: {
    scope: 'process',
    labelVi: 'Vị trí đường nối Seam',
    labelEn: 'Seam position',
    valueType: 'string',
    mode: 'target',
  },
  scarf_seam_type: {
    scope: 'process',
    labelVi: 'Kiểu vuốt Seam (Scarf)',
    labelEn: 'Scarf seam type',
    valueType: 'string',
    mode: 'target',
  },
  only_one_wall_top: {
    scope: 'process',
    labelVi: 'Chỉ 1 tường ở mặt đỉnh',
    labelEn: 'Only one wall on top',
    valueType: 'boolean',
    mode: 'target',
  },
  interface_shells: {
    scope: 'process',
    labelVi: 'Lớp vỏ giao diện (Interface shells)',
    labelEn: 'Interface shells',
    valueType: 'boolean',
    mode: 'target',
  },
  ironing_type: {
    scope: 'process',
    labelVi: 'Chế độ là phẳng (Ironing)',
    labelEn: 'Ironing type',
    valueType: 'string',
    mode: 'target',
  },
  ironing_speed: {
    scope: 'process',
    labelVi: 'Tốc độ là phẳng (Ironing)',
    labelEn: 'Ironing speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'target',
    minDelta: 5,
  },
  ironing_flow: {
    scope: 'process',
    labelVi: 'Lưu lượng là phẳng (Ironing)',
    labelEn: 'Ironing flow',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 3,
  },
  ironing_spacing: {
    scope: 'process',
    labelVi: 'Bước dòng là phẳng',
    labelEn: 'Ironing line spacing',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.03,
  },
  brim_type: {
    scope: 'process',
    labelVi: 'Kiểu viền Brim',
    labelEn: 'Brim type',
    valueType: 'string',
    mode: 'target',
  },
  brim_object_gap: {
    scope: 'process',
    labelVi: 'Khe hở Brim – mẫu',
    labelEn: 'Brim-object gap',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.05,
  },
  support_type: {
    scope: 'process',
    labelVi: 'Loại Support',
    labelEn: 'Support type',
    valueType: 'string',
    mode: 'target',
  },
  support_style: {
    scope: 'process',
    labelVi: 'Kiểu nhánh Support',
    labelEn: 'Support style',
    valueType: 'string',
    mode: 'target',
  },
  support_threshold_angle: {
    scope: 'process',
    labelVi: 'Góc ngưỡng Support',
    labelEn: 'Support threshold angle',
    unit: '°',
    valueType: 'number',
    mode: 'target',
    minDelta: 5,
  },
  support_object_first_layer_gap: {
    scope: 'process',
    labelVi: 'Khe hở chân Support lớp 1',
    labelEn: 'Support first layer gap',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.1,
  },
  print_sequence: {
    scope: 'process',
    labelVi: 'Thứ tự in bàn nhiều mẫu',
    labelEn: 'Print sequence',
    valueType: 'string',
    mode: 'target',
  },
  nozzle_temperature_initial_layer: {
    scope: 'filament',
    labelVi: 'Nhiệt đầu phun lớp đầu',
    labelEn: 'First-layer nozzle temp',
    unit: '°C',
    valueType: 'number',
    mode: 'target',
    minDelta: 5,
  },
  overhang_fan_threshold: {
    scope: 'filament',
    labelVi: 'Ngưỡng bật quạt Overhang',
    labelEn: 'Cooling overhang threshold',
    unit: '%',
    valueType: 'number',
    mode: 'target',
    minDelta: 10,
  },
  top_surface_speed: {
    scope: 'process',
    labelVi: 'Tốc độ mặt đỉnh',
    labelEn: 'Top surface speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  support_speed: {
    scope: 'process',
    labelVi: 'Tốc độ in Support',
    labelEn: 'Support print speed',
    unit: 'mm/s',
    valueType: 'number',
    mode: 'cap_max',
  },
  top_surface_line_width: {
    scope: 'process',
    labelVi: 'Bề rộng nét mặt đỉnh',
    labelEn: 'Top surface line width',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.02,
  },
  inner_wall_line_width: {
    scope: 'process',
    labelVi: 'Bề rộng nét vỏ trong',
    labelEn: 'Inner wall line width',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.02,
  },
  internal_solid_infill_pattern: {
    scope: 'process',
    labelVi: 'Kiểu vân lớp đặc bên trong',
    labelEn: 'Internal solid infill pattern',
    valueType: 'string',
    mode: 'target',
  },
  slice_gap_closing_radius: {
    scope: 'process',
    labelVi: 'Bán kính đóng khe (Gap Closing)',
    labelEn: 'Slice gap closing radius',
    unit: 'mm',
    valueType: 'number',
    mode: 'target',
    minDelta: 0.01,
  },
};

const MATERIAL_SUFFIX_RE = /^(.+)_(pla|petg|abs|asa|tpu)$/i;

const CALIBRATED_PARAM_KEYS: Array<{
  field: keyof PrinterTunedProfileRecord;
  scopeKey: string;
}> = [
  { field: 'optimalNozzleTemp', scopeKey: 'filament:nozzle_temperature' },
  { field: 'optimalBedTemp', scopeKey: 'filament:hot_plate_temp' },
  { field: 'optimalFlowRatio', scopeKey: 'filament:filament_flow_ratio' },
  { field: 'optimalTopFlowRatio', scopeKey: 'process:top_surface_flow_ratio' },
  { field: 'optimalRetractLen', scopeKey: 'machine:retraction_length' },
  { field: 'optimalRetractSpeed', scopeKey: 'machine:retraction_speed' },
  { field: 'optimalOuterSpeed', scopeKey: 'process:outer_wall_speed' },
  { field: 'optimalOuterAccel', scopeKey: 'process:outer_wall_acceleration' },
  { field: 'optimalJerk', scopeKey: 'process:outer_wall_jerk' },
];

function numFromMap(map: ParamMap, key: string): number | null {
  const v = map[key];
  if (v === undefined || v === null || v === '' || typeof v === 'boolean') return null;
  const n = Number(String(v).replace(/%$/, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolves exact material classification preserving abrasive & high-temp distinctions
 * (e.g. PLA-CF / PLA-GLOW / ASA / ABS / TPU 95A vs standard PLA).
 */
export function resolveDetailedMaterialCode(opts: {
  explicitMaterialCode?: string | null;
  filament: ParamMap;
  metadataMaterialCode?: string | null;
}): DetailedMaterialInfo {
  const primaryParts = [
    opts.explicitMaterialCode ?? '',
    typeof opts.filament.filament_type === 'string' ? opts.filament.filament_type : '',
    typeof opts.filament.filament_settings_id === 'string' ? opts.filament.filament_settings_id : '',
  ]
    .map((s) => s.trim())
    .filter(Boolean);
  const combined =
    primaryParts.length > 0 ? primaryParts.join(' ') : (opts.metadataMaterialCode ?? '').trim();
  const upper = combined.toUpperCase();

  const hasGlow = /\bGLOW\b|DẠ\s*QUANG|DA\s*QUANG|\bLUMINOUS\b/.test(upper);
  const hasCf = /[-_\s]CF\b|\bCARBON\b/.test(upper);
  const hasGf = /[-_\s]GF\b|\bGLASS\b/.test(upper);
  const hasWood = /\bWOOD\b/.test(upper);
  const hasMetal = /\bMETAL\b/.test(upper);
  const hasSilk = /\bSILK\b/.test(upper);
  const hasMatte = /\bMATTE\b/.test(upper);
  const hasPlus = /\bPLA\s*\+|PLA\s*PRO\b/.test(upper);

  let detailedCode = 'PLA';
  let baseFamily = 'PLA';

  if (/\bTPU\b/.test(upper)) {
    baseFamily = 'TPU';
    detailedCode = /95A/.test(upper) ? 'TPU 95A' : 'TPU';
  } else if (/\bPAHT\b|\bPA-?CF\b|\bNYLON\b|\bPA\d/.test(upper)) {
    baseFamily = 'PA';
    detailedCode = hasCf ? 'PA-CF' : hasGf ? 'PA-GF' : 'PA';
  } else if (/\bASA\b/.test(upper)) {
    baseFamily = 'ASA';
    detailedCode = hasCf ? 'ASA-CF' : 'ASA';
  } else if (/\bABS\b/.test(upper)) {
    baseFamily = 'ABS';
    detailedCode = hasGf ? 'ABS-GF' : hasCf ? 'ABS-CF' : 'ABS';
  } else if (/\bPC\b/.test(upper)) {
    baseFamily = 'PC';
    detailedCode = hasCf ? 'PC-CF' : 'PC';
  } else if (/\bPETG\b|\bPET\b/.test(upper)) {
    baseFamily = 'PETG';
    detailedCode = hasCf ? 'PETG-CF' : hasGf ? 'PETG-GF' : 'PETG';
  } else {
    baseFamily = 'PLA';
    if (hasGlow) detailedCode = 'PLA-GLOW';
    else if (hasCf) detailedCode = 'PLA-CF';
    else if (hasGf) detailedCode = 'PLA-GF';
    else if (hasWood) detailedCode = 'PLA-WOOD';
    else if (hasMetal) detailedCode = 'PLA-METAL';
    else if (hasSilk) detailedCode = 'PLA SILK';
    else if (hasMatte) detailedCode = 'PLA MATTE';
    else if (hasPlus) detailedCode = 'PLA+';
    else detailedCode = 'PLA';
  }

  const isAbrasive = hasGlow || hasCf || hasGf || hasWood || hasMetal;
  const isHighTempEnclosed =
    baseFamily === 'ABS' || baseFamily === 'ASA' || baseFamily === 'PC' || baseFamily === 'PA';
  const isTpu = baseFamily === 'TPU';

  return { detailedCode, baseFamily, isAbrasive, isHighTempEnclosed, isTpu };
}

export function resolveEffectiveNozzleType(brand: string, model: string, machine: ParamMap): string {
  const raw = typeof machine.nozzle_type === 'string' ? machine.nozzle_type.trim().toLowerCase() : '';
  if (raw && raw !== 'undefine' && raw !== 'unknown') return raw;

  const b = brand.toLowerCase();
  const m = model.toLowerCase();
  if (b === 'bambu') {
    if (m === 'a1' || m === 'a1-mini' || m === 'a2l' || m === 'p1p' || m === 'p1s') {
      return 'stainless_steel';
    }
    return 'hardened_steel';
  }
  if (b === 'elegoo' && (m === 'cc1' || m === 'cc2')) {
    return 'hardened_steel';
  }
  // Phase 6: NEVER silently default unknown printers to hardened_steel (preserves abrasive wear alerts!)
  return 'unknown';
}

export function isOpenFramePrinter(brand: string, model: string, cap: PrinterCapabilityProfile): boolean {
  const b = brand.toLowerCase();
  const m = model.toLowerCase();
  if (b === 'bambu' && (m === 'a1' || m === 'a1-mini' || m === 'a2l' || m === 'p1p')) return true;
  if (b === 'anycubic' && m.includes('kobra')) return true;
  return cap.kinematics === 'i3' && !cap.hasChamberControl && !cap.hasAirFiltration;
}

function matchesBrand(entry: KnowledgeEntryCandidate, brand: string): boolean {
  if (entry.appliesToBrands.length === 0) return true;
  return entry.appliesToBrands.some((b) => b.toLowerCase() === brand);
}

function matchesModel(entry: KnowledgeEntryCandidate, model: string): boolean {
  if (entry.appliesToModels.length === 0) return true;
  return entry.appliesToModels.some((m) => m.toLowerCase() === model);
}

export function matchesMaterialStrict(entryMaterials: string[], material: DetailedMaterialInfo): boolean {
  if (entryMaterials.length === 0) return true;
  const targetDetail = material.detailedCode.toUpperCase();
  const targetFamily = material.baseFamily.toUpperCase();

  for (const raw of entryMaterials) {
    const token = raw.trim().toUpperCase();
    if (!token) continue;
    if (token === targetDetail) return true;
    // TPU 95A <-> TPU equivalence
    if (material.isTpu && (token === 'TPU' || token.startsWith('TPU'))) return true;
    // Glow variants match GLOW / PLA-GLOW / PLA GLOW
    if (targetDetail === 'PLA-GLOW' && (token.includes('GLOW') || token.includes('QUANG'))) return true;
    // Variant isolation (Phase 6 & 7): strictly prevent PLA SILK / PLA MATTE from leaking to plain PLA & vice versa!
    const targetIsSpecialVariant =
      targetDetail === 'PLA SILK' || targetDetail === 'PLA MATTE' || material.isAbrasive;
    const tokenIsSpecialVariant = /\b(SILK|MATTE)\b|[-_\s](CF|GF)\b|GLOW|QUANG|WOOD|METAL/.test(token);
    if (!targetIsSpecialVariant && !tokenIsSpecialVariant) {
      if (token === targetFamily || token === `${targetFamily}+`) {
        return true;
      }
    }
  }
  return false;
}

export function deriveActiveDefectTags(report: PrintQualityReport): string[] {
  const tags = new Set<string>();
  for (const iss of report.issues) {
    if (iss.category === 'speed_banding') {
      tags.add('gloss_matte_banding');
      tags.add('z_banding');
      tags.add('ringing_ghosting');
    } else if (iss.category === 'overhang_sag') {
      tags.add('overhang_sag');
    } else if (iss.category === 'stringing_crossing') {
      tags.add('stringing');
    } else if (iss.category === 'stair_stepping' || iss.category === 'shallow_slope_top_exposure') {
      tags.add('stair_stepping');
      tags.add('top_pillowing');
      tags.add('seam_pitting');
    } else if (iss.category === 'pinhole_flow' || iss.category === 'seam_pitting') {
      tags.add('seam_pitting');
      tags.add('under_extrusion');
    } else if (iss.category === 'heat_soak') {
      tags.add('overhang_sag');
    } else if (iss.category === 'bed_adhesion') {
      tags.add('bed_detachment');
      tags.add('warping');
    }
  }
  const f = report.features;
  if (f.outerWallSpeedSwingRatio >= 1.8) {
    tags.add('gloss_matte_banding');
  }
  if (f.supportRatio >= 0.015) {
    tags.add('support_scarring');
  }
  if (f.overhangSegCount >= 40) {
    tags.add('overhang_sag');
  }
  if (f.sizeMm.z >= 85 && f.slendernessRatio >= 2.0 && f.brimWidthMm < 4) {
    tags.add('bed_detachment');
    tags.add('warping');
  }
  return [...tags];
}

function findBestFactoryCitation(
  verifiedEntries: KnowledgeEntryCandidate[],
  brand: string,
  model: string,
  predicate?: (e: KnowledgeEntryCandidate) => boolean,
): KnowledgeEntryCandidate | null {
  const pool = predicate ? verifiedEntries.filter(predicate) : verifiedEntries;
  if (pool.length === 0) return null;
  const scored = pool.map((e) => {
    let score = 0;
    if (e.appliesToBrands.includes(brand)) score += 20;
    if (e.appliesToModels.includes(model)) score += 30;
    if (e.appliesToModels.length === 1 && e.appliesToModels[0] === model) score += 10;
    if (e.appliesToMaterials.length > 0) score += 25;
    if (e.entryType === 'community_preset') score += 5;
    return { e, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.e ?? null;
}

function getCalibratedScopeKeys(tunedProfile: PrinterTunedProfileRecord | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!tunedProfile) return out;
  for (const item of CALIBRATED_PARAM_KEYS) {
    const val = tunedProfile[item.field];
    if (val !== null && val !== undefined && Number.isFinite(val)) {
      out.add(item.scopeKey);
    }
  }
  return out;
}

function isHiddenByCapability(
  scope: 'process' | 'filament' | 'machine',
  key: string,
  hiddenFilter: { process: Set<string>; filament: Set<string>; printer: Set<string> },
): boolean {
  if (scope === 'process') return hiddenFilter.process.has(key);
  if (scope === 'filament') return hiddenFilter.filament.has(key);
  return hiddenFilter.printer.has(key);
}

function resolveCanonicalKeyFromPatch(rawKey: string, material: DetailedMaterialInfo): string | null {
  if (rawKey.startsWith('_')) return null;
  const m = MATERIAL_SUFFIX_RE.exec(rawKey);
  if (m) {
    const baseKey = m[1];
    const suffixMat = m[2].toUpperCase();
    if (suffixMat !== material.baseFamily) return null;
    return TUNABLE_PARAM_REGISTRY[baseKey] ? baseKey : null;
  }
  return TUNABLE_PARAM_REGISTRY[rawKey] ? rawKey : null;
}

function buildSafeTier2Patch(opts: {
  key: string;
  proposedValue: unknown;
  process: ParamMap;
  filament: ParamMap;
  machine: ParamMap;
  envelope: MachineEnvelope;
  hiddenFilter: { process: Set<string>; filament: Set<string>; printer: Set<string> };
  calibratedKeys: Set<string>;
  sourceKnowledgeId: string | null;
  sourceTitle: string;
  reason: string;
  isVi: boolean;
  forceTargetMode?: boolean;
  requireExistingValue?: boolean;
}): QualityParamPatch | null {
  const meta = TUNABLE_PARAM_REGISTRY[opts.key];
  if (!meta) return null;
  if (isHiddenByCapability(meta.scope, opts.key, opts.hiddenFilter)) return null;
  if (opts.calibratedKeys.has(`${meta.scope}:${opts.key}`)) return null;

  let coerced: string | number | boolean | null = null;
  if (meta.valueType === 'number') {
    if (typeof opts.proposedValue === 'number' && Number.isFinite(opts.proposedValue)) {
      coerced = opts.proposedValue;
    } else if (
      typeof opts.proposedValue === 'string' &&
      /^-?\d+(?:\.\d+)?%?$/.test(opts.proposedValue.trim())
    ) {
      const n = Number(opts.proposedValue.trim().replace(/%$/, ''));
      if (Number.isFinite(n)) coerced = n;
    }
  } else if (meta.valueType === 'boolean') {
    if (typeof opts.proposedValue === 'boolean') coerced = opts.proposedValue;
  } else if (meta.valueType === 'string') {
    if (
      typeof opts.proposedValue === 'string' &&
      opts.proposedValue.trim().length > 0 &&
      opts.proposedValue.length <= 64
    ) {
      coerced = opts.proposedValue.trim();
    }
  }
  if (coerced === null) return null;

  const src =
    meta.scope === 'process' ? opts.process : meta.scope === 'filament' ? opts.filament : opts.machine;
  const fromRaw = src[opts.key];

  const clamped = clampPatchToMachineEnvelope(
    {
      scope: meta.scope,
      key: opts.key,
      label: opts.isVi ? meta.labelVi : meta.labelEn,
      from: fromRaw ?? '',
      to: coerced,
      unit: meta.unit,
      reason: opts.reason,
      source: 'knowledge_verified',
      sourceKnowledgeId: opts.sourceKnowledgeId,
      sourceTitle: opts.sourceTitle,
      sourceTrustLevel: 'factory_verified',
    },
    opts.envelope,
  );

  // Direction & noise guard: prevent parameter churn or pushing speeds upward
  if (meta.valueType === 'number' && typeof clamped.to === 'number') {
    const curNum = numFromMap(src, opts.key);
    if (curNum !== null) {
      if (!opts.forceTargetMode && meta.mode === 'cap_max') {
        if (curNum <= clamped.to + 0.05) return null;
      } else {
        const minDelta = meta.minDelta ?? 0.01;
        if (Math.abs(curNum - clamped.to) < minDelta) return null;
      }
    } else if (opts.requireExistingValue || (!opts.forceTargetMode && meta.mode === 'cap_max')) {
      // Without a known violating current value, don't inject redundant baseline patches
      return null;
    }
  } else if (
    (opts.requireExistingValue && (fromRaw === undefined || fromRaw === '')) ||
    String(fromRaw ?? '').toLowerCase() === String(clamped.to).toLowerCase()
  ) {
    return null;
  }

  return clamped;
}

/**
 * Merges Tier 2 `factory_verified` knowledge patches into a synthesized goal patch plan
 * without overriding calibrated (`PrinterTunedProfile`) parameters or pushing slower/smoother
 * goal speeds upward.
 */
function mergeKnowledgeIntoPlan(
  plan: QualityParamPatch[],
  knowledgePatches: QualityParamPatch[],
  envelope: MachineEnvelope,
): QualityParamPatch[] {
  const map = new Map<string, QualityParamPatch>();
  for (const p of plan) {
    map.set(`${p.scope}:${p.key}`, p);
  }
  for (const kp of knowledgePatches) {
    const mapKey = `${kp.scope}:${kp.key}`;
    const existing = map.get(mapKey);
    if (existing?.source === 'calibrated') continue;

    const meta = TUNABLE_PARAM_REGISTRY[kp.key];
    if (
      existing &&
      meta?.mode === 'cap_max' &&
      typeof existing.to === 'number' &&
      typeof kp.to === 'number'
    ) {
      // Keep the stricter (lower) ceiling so Glossy 60mm/s is never raised to 200mm/s
      if (existing.to <= kp.to) continue;
    }

    const safe = clampPatchToMachineEnvelope(kp, envelope);
    if (String(safe.from) === String(safe.to)) continue;
    map.set(mapKey, safe);
  }
  return [...map.values()];
}

export function buildReferencePrintComparisons(opts: {
  matches: ReferencePrintCandidate[];
  currentNozzleTempC: number | null;
  currentBedTempC: number | null;
  currentOuterWallSpeedMmS: number | null;
  currentLayerHeightMm: number | null;
}): ReferencePrintComparison[] {
  return opts.matches
    .filter((m) => m.sample.outcome === 'pass')
    .slice(0, 2)
    .map((m) => {
      const s = m.sample;
      return {
        sampleId: s.id,
        title: s.title,
        outcome: 'pass',
        printerBrand: s.printerBrand,
        printerModel: s.printerModel,
        materialCode: s.materialCode,
        filamentBrand: s.filamentBrand,
        layerHeightMm: s.layerHeightMm,
        nozzleTempC: s.nozzleTempC,
        bedTempC: s.bedTempC,
        outerWallSpeedMmS: s.outerWallSpeedMmS,
        analyzerScore: s.analyzerScore,
        reviewedAt: s.reviewedAt ?? null,
        similarityScore: m.similarityScore,
        matchReasons: m.matchReasons,
        deltas: {
          nozzleTempDeltaC:
            opts.currentNozzleTempC !== null && s.nozzleTempC !== null
              ? Math.round(opts.currentNozzleTempC - s.nozzleTempC)
              : null,
          bedTempDeltaC:
            opts.currentBedTempC !== null && s.bedTempC !== null
              ? Math.round(opts.currentBedTempC - s.bedTempC)
              : null,
          outerWallSpeedDeltaMmS:
            opts.currentOuterWallSpeedMmS !== null && s.outerWallSpeedMmS !== null
              ? Math.round(opts.currentOuterWallSpeedMmS - s.outerWallSpeedMmS)
              : null,
          layerHeightDeltaMm:
            opts.currentLayerHeightMm !== null && s.layerHeightMm !== null
              ? Math.round((opts.currentLayerHeightMm - s.layerHeightMm) * 100) / 100
              : null,
        },
        keyNote: s.keyNotes[0]?.observations ?? null,
      };
    });
}

/**
 * 3-Tier Controlled Knowledge & Dataset Fusion Engine for `POST /api/print-config/analyze-gcode`:
 * - Tier 1: Hardware safety alerts from `factory_verified` knowledge (always enabled).
 * - Tier 2: Actionable parameter patches ONLY from `factory_verified` knowledge, passed through
 *   Brand Capability Filter + Hardware Safety Gate + Calibrated Profile precedence;
 *   `community` entries NEVER override parameters and are placed strictly in `relatedReferences`.
 * - Tier 3: Side-by-side comparison against top 1-2 latest QC-PASS `PrintDatasetSample` records
 *   for the exact same machine + material.
 */
export function enrichReportWithKnowledgeAndDataset(opts: {
  report: PrintQualityReport;
  gcode: AnalyzableGcodeResult;
  process: ParamMap;
  filament: ParamMap;
  machine: ParamMap;
  brand: string;
  model: string;
  explicitMaterialCode?: string | null;
  metadataMaterialCode?: string | null;
  lang: 'vi' | 'en';
  tunedProfile?: PrinterTunedProfileRecord | null;
  knowledgeEntries: KnowledgeEntryCandidate[];
  referenceMatches: ReferencePrintCandidate[];
}): PrintQualityReport {
  const isVi = opts.lang === 'vi';
  const brand = opts.brand.toLowerCase().trim();
  const model = opts.model.toLowerCase().trim();
  const capability = getPrinterCapabilityProfile(brand, model);
  const rawFilter = getBrandSchemaFilter(capability);
  const hiddenFilter = {
    process: new Set(rawFilter.process),
    filament: new Set(rawFilter.filament),
    printer: new Set(rawFilter.printer),
  };
  const calibratedKeys = getCalibratedScopeKeys(opts.tunedProfile);
  const material = resolveDetailedMaterialCode({
    explicitMaterialCode: opts.explicitMaterialCode,
    filament: opts.filament,
    metadataMaterialCode: opts.metadataMaterialCode,
  });
  const nozzleType = resolveEffectiveNozzleType(brand, model, opts.machine);
  const openFrame = isOpenFramePrinter(brand, model, capability);
  const activeDefectTags = deriveActiveDefectTags(opts.report);
  const activeDefectSet = new Set(activeDefectTags);

  const verifiedEntries = opts.knowledgeEntries.filter(
    (e) => e.trustLevel === 'factory_verified' && !e.parameterPatchJson?._archiveOnly,
  );
  const communityEntries = opts.knowledgeEntries.filter(
    (e) => e.trustLevel === 'community' && !e.parameterPatchJson?._archiveOnly,
  );

  // ==================== TIER 1: FACTORY-VERIFIED HARDWARE SAFETY ALERTS ====================
  const safetyAlerts: HardwareSafetyAlert[] = [];
  const knowledgePatchMap = new Map<string, QualityParamPatch>();

  const addKnowledgePatch = (patch: QualityParamPatch | null) => {
    if (!patch) return;
    const k = `${patch.scope}:${patch.key}`;
    if (!knowledgePatchMap.has(k)) {
      knowledgePatchMap.set(k, patch);
    }
  };

  // 1A. ABS / ASA / PC / PA on open-frame printers (Bambu A1 / A1 mini / P1P / Anycubic Kobra X)
  if (material.isHighTempEnclosed && openFrame) {
    const citeEntry =
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) =>
          matchesBrand(e, brand) &&
          matchesModel(e, model) &&
          (e.title.toLowerCase().includes('dòng a') ||
            e.title.toLowerCase().includes('đối chiếu') ||
            e.title.toLowerCase().includes('a1') ||
            e.title.toLowerCase().includes('kobra') ||
            e.summary.toLowerCase().includes('khung hở') ||
            e.summary.toLowerCase().includes('abs')),
      ) ??
      findBestFactoryCitation(verifiedEntries, brand, model, (e) =>
        e.appliesToMaterials.some((m) => m.toUpperCase() === 'ABS' || m.toUpperCase() === 'ASA'),
      ) ??
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) => matchesBrand(e, brand) && matchesModel(e, model),
      );

    const citeTitle = citeEntry?.title ?? `Factory Hardware Spec (${opts.report.envelope.machineLabel})`;
    safetyAlerts.push({
      id: 'hw_open_frame_high_temp',
      severity: 'critical',
      code: 'open_frame_high_temp_material',
      title: isVi
        ? `Cấm in ${material.detailedCode} trên máy khung hở (${opts.report.envelope.machineLabel})`
        : `Unsafe: ${material.detailedCode} on open-frame ${opts.report.envelope.machineLabel}`,
      detail: isVi
        ? `${opts.report.envelope.machineLabel} không có buồng kín và lọc khí. In ${material.detailedCode} dễ cong vênh nặng, tách lớp và phát sinh khí styrene độc hại — hãy chuyển sang máy buồng kín (Elegoo CC1/CC2, Bambu P1S/X1/H2) hoặc đổi sang PETG/PLA.`
        : `${opts.report.envelope.machineLabel} lacks an enclosure and air filtration. Printing ${material.detailedCode} causes severe warping, delamination, and toxic fumes.`,
      citation: {
        entryId: citeEntry?.id ?? null,
        title: citeTitle,
        trustLevel: 'factory_verified',
      },
      suggestedPatches: [],
    });
  }

  // 1B. Abrasive filaments (PLA-CF, PETG-CF, PA-CF, PLA-GLOW / Dạ Quang, GF) on stainless_steel / brass nozzle
  if (material.isAbrasive && (nozzleType === 'stainless_steel' || nozzleType === 'brass')) {
    const citeEntry =
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) =>
          matchesBrand(e, brand) &&
          matchesModel(e, model) &&
          (e.title.toLowerCase().includes('đối chiếu') ||
            e.title.toLowerCase().includes('dòng a') ||
            e.summary.toLowerCase().includes('thép không gỉ') ||
            e.summary.toLowerCase().includes('vòi') ||
            e.summary.toLowerCase().includes('cf')),
      ) ??
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) => matchesBrand(e, brand) && matchesModel(e, model),
      );

    const citeTitle = citeEntry?.title ?? `Factory Nozzle Spec (${opts.report.envelope.machineLabel})`;
    const nozzleVi = nozzleType === 'brass' ? 'vòi đồng thau' : 'vòi thép không gỉ zin';
    safetyAlerts.push({
      id: 'hw_abrasive_soft_nozzle',
      severity: 'critical',
      code: 'abrasive_on_soft_nozzle',
      title: isVi
        ? `Cấm in ${material.detailedCode} với ${nozzleVi} (${opts.report.envelope.machineLabel})`
        : `Abrasive ${material.detailedCode} prohibited on ${nozzleType} nozzle`,
      detail: isVi
        ? `Nhựa pha sợi/hạt cứng (${material.detailedCode}) mài mòn nhanh ${nozzleVi} (${nozzleType}), làm loe lỗ phun và hỏng đầu in. Cần nâng cấp vòi thép tôi cứng (hardened_steel) trước khi in.`
        : `Abrasive material (${material.detailedCode}) rapidly wears down a ${nozzleType} nozzle. Install a hardened_steel nozzle first.`,
      citation: {
        entryId: citeEntry?.id ?? null,
        title: citeTitle,
        trustLevel: 'factory_verified',
      },
      suggestedPatches: [],
    });
  }

  // 1C. TPU 95A volumetric speed & AMS/ACE compatibility check
  if (material.isTpu) {
    const tpuEntry =
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) =>
          matchesBrand(e, brand) &&
          matchesModel(e, model) &&
          matchesMaterialStrict(e.appliesToMaterials, material),
      ) ??
      findBestFactoryCitation(
        verifiedEntries,
        brand,
        model,
        (e) => matchesBrand(e, brand) && matchesModel(e, model),
      );

    const patchCapFromDb =
      typeof tpuEntry?.parameterPatchJson?.filament_max_volumetric_speed === 'number'
        ? tpuEntry.parameterPatchJson.filament_max_volumetric_speed
        : typeof tpuEntry?.parameterPatchJson?.filament_max_volumetric_speed_tpu === 'number'
          ? tpuEntry.parameterPatchJson.filament_max_volumetric_speed_tpu
          : null;

    const verifiedTpuCap =
      patchCapFromDb ??
      (brand === 'bambu' && (model === 'a1' || model === 'a1-mini') ? 3.6 : brand === 'anycubic' ? 4.5 : 3.6);

    const configuredVolumetric = numFromMap(opts.filament, 'filament_max_volumetric_speed');
    const observedMaxFlow = opts.gcode.metricRanges.flowMm3S.max;
    const violatesConfig = configuredVolumetric !== null && configuredVolumetric > verifiedTpuCap + 0.05;
    const violatesGcode = observedMaxFlow > verifiedTpuCap + 0.35;

    if (violatesConfig || violatesGcode) {
      const citeTitle = tpuEntry?.title ?? `[Bambu Dòng A] 02.07.00.08 · TPU 95A`;
      const alertPatches: QualityParamPatch[] = [];

      const volPatch = buildSafeTier2Patch({
        key: 'filament_max_volumetric_speed',
        proposedValue: verifiedTpuCap,
        process: opts.process,
        filament: opts.filament,
        machine: opts.machine,
        envelope: opts.report.envelope,
        hiddenFilter,
        calibratedKeys,
        sourceKnowledgeId: tpuEntry?.id ?? null,
        sourceTitle: citeTitle,
        reason: isVi
          ? `Khóa trần lưu lượng TPU ≤ ${verifiedTpuCap} mm³/s tránh trượt bánh răng đùn`
          : `Cap TPU volumetric speed at ${verifiedTpuCap} mm³/s to avoid extruder buckling`,
        isVi,
        forceTargetMode: true,
      });
      if (volPatch) {
        alertPatches.push(volPatch);
        addKnowledgePatch(volPatch);
      }

      const curRetract = numFromMap(opts.filament, 'filament_retraction_length');
      if (
        brand === 'bambu' &&
        (model === 'a1' || model === 'a1-mini') &&
        curRetract !== null &&
        curRetract > 0.6
      ) {
        const retPatch = buildSafeTier2Patch({
          key: 'filament_retraction_length',
          proposedValue: 0.4,
          process: opts.process,
          filament: opts.filament,
          machine: opts.machine,
          envelope: opts.report.envelope,
          hiddenFilter,
          calibratedKeys,
          sourceKnowledgeId: tpuEntry?.id ?? null,
          sourceTitle: citeTitle,
          reason: isVi
            ? 'Giảm rút nhựa TPU về 0.4 mm tránh kẹt bánh răng đùn'
            : 'Reduce TPU retraction to 0.4 mm to prevent filament tangling',
          isVi,
        });
        if (retPatch) {
          alertPatches.push(retPatch);
          addKnowledgePatch(retPatch);
        }
      }

      const actualVal = violatesConfig ? `${configuredVolumetric} mm³/s` : `${observedMaxFlow} mm³/s`;
      safetyAlerts.push({
        id: 'hw_tpu_volumetric_exceeded',
        severity: 'critical',
        code: 'tpu_volumetric_exceeded',
        title: isVi
          ? `Lưu lượng ${material.detailedCode} vượt ngưỡng an toàn (${actualVal} > ${verifiedTpuCap} mm³/s)`
          : `${material.detailedCode} volumetric speed exceeds safe limit (${actualVal} > ${verifiedTpuCap} mm³/s)`,
        detail: isVi
          ? `Đùn TPU quá ${verifiedTpuCap} mm³/s trên ${opts.report.envelope.machineLabel} dễ gây gập sợi, kẹt đầu đùn và thiếu nhựa. Khuyến nghị giới hạn lưu lượng tối đa ≤ ${verifiedTpuCap} mm³/s.`
          : `Pushing TPU above ${verifiedTpuCap} mm³/s on ${opts.report.envelope.machineLabel} causes filament buckling and under-extrusion.`,
        citation: {
          entryId: tpuEntry?.id ?? null,
          title: citeTitle,
          trustLevel: 'factory_verified',
        },
        suggestedPatches: alertPatches,
      });
    }

    // TPU must NOT be fed via AMS / AMS Lite / ACE Pro
    if (opts.gcode.filamentUsage.length > 1 || opts.machine.use_ams === true) {
      const citeTitle = tpuEntry?.title ?? `Factory TPU Feed Spec`;
      safetyAlerts.push({
        id: 'hw_tpu_ams_incompatible',
        severity: 'critical',
        code: 'tpu_ams_incompatible',
        title: isVi
          ? `Cấm nạp ${material.detailedCode} qua AMS / ACE Pro`
          : `Do not feed ${material.detailedCode} through AMS / ACE Pro`,
        detail: isVi
          ? `TPU mềm không tương thích hệ thống kéo đa màu AMS / AMS Lite / ACE Pro (dễ kẹt ống PTFE và bánh răng). Bắt buộc nạp trực tiếp từ cuộn ngoài (External Spool).`
          : `Flexible TPU jams PTFE tubes and AMS/ACE Pro feeders. Feed directly from the External Spool holder.`,
        citation: {
          entryId: tpuEntry?.id ?? null,
          title: citeTitle,
          trustLevel: 'factory_verified',
        },
        suggestedPatches: [],
      });
    }
  }

  // ==================== TIER 2: FACTORY_VERIFIED KNOWLEDGE PATCHES (SAFETY-GATED) ====================
  const matchedVerifiedEntries = verifiedEntries.filter(
    (e) =>
      matchesBrand(e, brand) &&
      matchesModel(e, model) &&
      matchesMaterialStrict(e.appliesToMaterials, material),
  );

  // Sort exact model+material entries ahead of broader entries so exact machine rules take precedence
  matchedVerifiedEntries.sort((a, b) => {
    const scoreOf = (e: KnowledgeEntryCandidate) => {
      let s = 0;
      if (e.appliesToBrands.includes(brand)) s += 15;
      if (e.appliesToModels.includes(model)) s += 25;
      if (e.appliesToMaterials.length > 0) s += 20;
      if (e.defectTags.some((t) => activeDefectSet.has(t))) s += 15;
      return s;
    };
    return scoreOf(b) - scoreOf(a);
  });

  // 2A. Extract safe scalar parameter patches from matched `factory_verified` DB entries
  for (const entry of matchedVerifiedEntries) {
    const rawPatch = entry.parameterPatchJson;
    if (!rawPatch || typeof rawPatch !== 'object') continue;

    // Optional explicit machine/material warning hook inside `parameterPatchJson`
    if (
      Array.isArray(rawPatch._forbiddenMaterials) &&
      rawPatch._forbiddenMaterials.some((fm) => matchesMaterialStrict([String(fm)], material)) &&
      !safetyAlerts.some((a) => a.citation.entryId === entry.id)
    ) {
      const warnMsg =
        typeof rawPatch._warning === 'string' && rawPatch._warning.trim()
          ? rawPatch._warning.trim()
          : entry.summary || entry.title;
      safetyAlerts.push({
        id: `hw_kb_${entry.id}`,
        severity: 'critical',
        code: 'knowledge_hardware_warning',
        title: isVi
          ? `Cảnh báo phần cứng (${material.detailedCode} · ${opts.report.envelope.machineLabel})`
          : `Hardware safety warning (${material.detailedCode} · ${opts.report.envelope.machineLabel})`,
        detail: warnMsg,
        citation: {
          entryId: entry.id,
          title: entry.title,
          trustLevel: 'factory_verified',
        },
        suggestedPatches: [],
      });
    }

    const entryMatchedDefects = entry.defectTags.filter((t) => activeDefectSet.has(t));
    const isTroubleshootingDoc = entry.entryType === 'troubleshooting' || entry.defectTags.length > 0;
    const isExactMachinePreset =
      entry.appliesToBrands.includes(brand) && entry.appliesToModels.includes(model);

    // If a troubleshooting doc defines defectTags, only apply its patches when at least one defect is active
    if (
      (entry.entryType === 'troubleshooting' &&
        entry.defectTags.length > 0 &&
        entryMatchedDefects.length === 0) ||
      (isTroubleshootingDoc && !isExactMachinePreset && entryMatchedDefects.length === 0)
    ) {
      continue;
    }

    for (const [rawKey, rawVal] of Object.entries(rawPatch)) {
      const canonicalKey = resolveCanonicalKeyFromPatch(rawKey, material);
      if (!canonicalKey) continue;

      // For generic multi-brand material charts without exact machine model scoping,
      // only apply safe hardware/flow/fan caps unless triggered by an active defect.
      const isMaterialSuffixedKey = MATERIAL_SUFFIX_RE.test(rawKey);
      if (
        !isExactMachinePreset &&
        !isMaterialSuffixedKey &&
        entryMatchedDefects.length === 0 &&
        canonicalKey !== 'filament_max_volumetric_speed'
      ) {
        continue;
      }

      const reason =
        entryMatchedDefects.length > 0
          ? isVi
            ? `Khắc phục ${entryMatchedDefects.join(', ')} — Theo: ${entry.title}`
            : `Fix ${entryMatchedDefects.join(', ')} — Source: ${entry.title}`
          : isVi
            ? `Chuẩn hóa theo cấu hình xác thực — Theo: ${entry.title}`
            : `Aligned with factory verified profile — Source: ${entry.title}`;

      const safePatch = buildSafeTier2Patch({
        key: canonicalKey,
        proposedValue: rawVal,
        process: opts.process,
        filament: opts.filament,
        machine: opts.machine,
        envelope: opts.report.envelope,
        hiddenFilter,
        calibratedKeys,
        sourceKnowledgeId: entry.id,
        sourceTitle: entry.title,
        reason,
        isVi,
        requireExistingValue: entryMatchedDefects.length === 0,
      });
      addKnowledgePatch(safePatch);
    }
  }

  // 2B. Factory-verified Bambu A1 / A1 mini PLA cooling normalization (02.07.00.08):
  // If user runs PLA with overly aggressive 100/100% fan on Bambu A1, propose verified 60/80% fan
  if (
    brand === 'bambu' &&
    (model === 'a1' || model === 'a1-mini') &&
    material.baseFamily === 'PLA' &&
    !material.isAbrasive
  ) {
    const curFanMin = numFromMap(opts.filament, 'fan_min_speed');
    const curFanMax = numFromMap(opts.filament, 'fan_max_speed');
    if ((curFanMin !== null && curFanMin >= 90) || (curFanMax !== null && curFanMax >= 95)) {
      const aSeriesDoc =
        findBestFactoryCitation(
          matchedVerifiedEntries,
          brand,
          model,
          (e) =>
            e.appliesToModels.includes(model) &&
            (e.title.toLowerCase().includes('dòng a') || e.title.toLowerCase().includes('a1')),
        ) ?? findBestFactoryCitation(matchedVerifiedEntries, brand, model);
      const citeTitle = aSeriesDoc?.title ?? '[Bambu Dòng A] 02.07.00.08';

      if (curFanMin !== null && curFanMin >= 90) {
        addKnowledgePatch(
          buildSafeTier2Patch({
            key: 'fan_min_speed',
            proposedValue: 60,
            process: opts.process,
            filament: opts.filament,
            machine: opts.machine,
            envelope: opts.report.envelope,
            hiddenFilter,
            calibratedKeys,
            sourceKnowledgeId: aSeriesDoc?.id ?? null,
            sourceTitle: citeTitle,
            reason: isVi
              ? `Giảm quạt PLA Min về 60% giảm cong mép & tiếng ồn — Theo: ${citeTitle}`
              : `Lower PLA min fan to 60% per Bambu A-series 02.07.00.08 — Source: ${citeTitle}`,
            isVi,
          }),
        );
      }
      if (curFanMax !== null && curFanMax >= 95) {
        addKnowledgePatch(
          buildSafeTier2Patch({
            key: 'fan_max_speed',
            proposedValue: 80,
            process: opts.process,
            filament: opts.filament,
            machine: opts.machine,
            envelope: opts.report.envelope,
            hiddenFilter,
            calibratedKeys,
            sourceKnowledgeId: aSeriesDoc?.id ?? null,
            sourceTitle: citeTitle,
            reason: isVi
              ? `Giảm quạt PLA Max về 80% tối ưu bám lớp — Theo: ${citeTitle}`
              : `Lower PLA max fan to 80% for stronger layer bonding — Source: ${citeTitle}`,
            isVi,
          }),
        );
      }
    }
  }

  // 2C. Defect-driven verified patches when support_scarring / overhang_sag / gloss_matte_banding detected
  if (activeDefectSet.has('support_scarring') && opts.report.features.supportRatio >= 0.015) {
    const supDoc =
      findBestFactoryCitation(matchedVerifiedEntries, brand, model, (e) =>
        e.defectTags.includes('support_scarring'),
      ) ?? findBestFactoryCitation(matchedVerifiedEntries, brand, model);
    if (supDoc) {
      const curTopZ = numFromMap(opts.process, 'support_top_z_distance');
      if (curTopZ !== null && curTopZ < 0.24) {
        addKnowledgePatch(
          buildSafeTier2Patch({
            key: 'support_top_z_distance',
            proposedValue: 0.24,
            process: opts.process,
            filament: opts.filament,
            machine: opts.machine,
            envelope: opts.report.envelope,
            hiddenFilter,
            calibratedKeys,
            sourceKnowledgeId: supDoc.id,
            sourceTitle: supDoc.title,
            reason: isVi
              ? `Giảm sẹo bóc support (support_scarring) — Theo: ${supDoc.title}`
              : `Reduce support scarring — Source: ${supDoc.title}`,
            isVi,
          }),
        );
      }
    }
  }

  const knowledgePatches = [...knowledgePatchMap.values()];

  // Merge Tier 2 verified knowledge patches into the 3 "Cải thiện tổng" patch plans cleanly
  const balancedPatches = mergeKnowledgeIntoPlan(
    opts.report.balancedPatches,
    knowledgePatches,
    opts.report.envelope,
  );
  const ultraFinePatches = mergeKnowledgeIntoPlan(
    opts.report.ultraFinePatches,
    knowledgePatches,
    opts.report.envelope,
  );
  const glossyPatches = mergeKnowledgeIntoPlan(
    opts.report.glossyPatches,
    knowledgePatches,
    opts.report.envelope,
  );

  // ==================== TIER 2 (READ-ONLY): COMMUNITY REFERENCES ====================
  const relatedReferences: RelatedKnowledgeReference[] = communityEntries
    .filter((e) => matchesBrand(e, brand) && matchesModel(e, model))
    .map((e) => {
      const matchedTags = e.defectTags.filter((t) => activeDefectSet.has(t));
      const matMatch =
        e.appliesToMaterials.length > 0 && matchesMaterialStrict(e.appliesToMaterials, material);
      const modelExact = e.appliesToModels.includes(model);
      let score = 0;
      if (matchedTags.length > 0) score += 35 + matchedTags.length * 15;
      if (matMatch) score += 20;
      if (modelExact) score += 15;
      if (e.entryType === 'troubleshooting' && matchedTags.length > 0) score += 10;
      // If entry has specific materials that DON'T match and zero defect tag overlap, exclude it
      if (e.appliesToMaterials.length > 0 && !matMatch && matchedTags.length === 0) {
        score = 0;
      }
      const matchReason =
        matchedTags.length > 0
          ? isVi
            ? `Khớp lỗi: ${matchedTags.join(', ')}`
            : `Matches defects: ${matchedTags.join(', ')}`
          : matMatch
            ? isVi
              ? `Tham khảo vật liệu ${material.detailedCode}`
              : `${material.detailedCode} guide`
            : isVi
              ? `Kinh nghiệm dòng máy ${opts.report.envelope.machineLabel}`
              : `${opts.report.envelope.machineLabel} reference`;
      return {
        score,
        ref: {
          id: e.id,
          title: e.title,
          summary: e.summary,
          entryType: e.entryType,
          trustLevel: 'community' as const,
          authorCredit: e.authorCredit,
          sourceUrl: e.sourceUrl,
          matchedTags,
          matchReason,
        },
      };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.ref);

  // ==================== TIER 3: QC-PASS REFERENCE PRINT COMPARISON ====================
  const currentNozzleTempC =
    numFromMap(opts.filament, 'nozzle_temperature') ?? opts.report.features.nozzleTempC;
  const currentBedTempC =
    numFromMap(opts.filament, 'textured_plate_temp') ??
    numFromMap(opts.filament, 'hot_plate_temp') ??
    numFromMap(opts.filament, 'bed_temperature');
  const currentOuterWallSpeedMmS =
    numFromMap(opts.process, 'outer_wall_speed') ?? opts.report.features.outerWallSpeedMax;
  const currentLayerHeightMm = numFromMap(opts.process, 'layer_height') ?? opts.report.features.layerHeightMm;

  const referencePrints = buildReferencePrintComparisons({
    matches: opts.referenceMatches,
    currentNozzleTempC,
    currentBedTempC,
    currentOuterWallSpeedMmS,
    currentLayerHeightMm,
  });

  // Penalize overall score slightly if critical hardware safety alerts are active (never > 59 when critical!)
  const hasCriticalAlert = safetyAlerts.some((a) => a.severity === 'critical');
  const adjustedScore = hasCriticalAlert ? Math.min(opts.report.score, 58) : opts.report.score;
  const adjustedGrade: PrintQualityReport['grade'] = hasCriticalAlert
    ? 'risk'
    : adjustedScore >= 90
      ? 'excellent'
      : adjustedScore >= 78
        ? 'good'
        : adjustedScore >= 65
          ? 'fair'
          : 'risk';
  const adjustedGradeLabel =
    adjustedGrade === 'excellent'
      ? isVi
        ? 'Rất mịn'
        : 'Excellent'
      : adjustedGrade === 'good'
        ? isVi
          ? 'Tốt'
          : 'Good'
        : adjustedGrade === 'fair'
          ? isVi
            ? 'Nên tối ưu'
            : 'Can improve'
          : isVi
            ? hasCriticalAlert
              ? 'Cảnh báo phần cứng'
              : 'Dễ rỗ / lỗi'
            : hasCriticalAlert
              ? 'Hardware risk'
              : 'High risk';

  const knowledgeContext: KnowledgeDiagnosisContext = {
    brand,
    model,
    materialCode: material.detailedCode,
    nozzleType,
    activeDefectTags,
    factoryVerifiedMatched: matchedVerifiedEntries.length,
    communityMatched: relatedReferences.length,
  };

  return {
    ...opts.report,
    score: adjustedScore,
    grade: adjustedGrade,
    gradeLabel: adjustedGradeLabel,
    balancedPatches,
    ultraFinePatches,
    glossyPatches,
    allPatches: balancedPatches,
    safetyAlerts,
    knowledgePatches,
    relatedReferences,
    referencePrints,
    knowledgeContext,
    agentSnapshot: {
      ...opts.report.agentSnapshot,
      overallScore: adjustedScore,
    },
  };
}
