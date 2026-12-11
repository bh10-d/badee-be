import { z } from 'zod';

/**
 * PrintFarm Knowledge Standard v1 — Single Source of Truth
 *
 * Unifies:
 * 1. Controlled Vocabulary (brands, models, materials, parameters, hardware safety flags)
 * 2. 4 Task-Specific Knowledge Templates (filament_spec, machine_profile, troubleshooting, quick_note)
 * 3. Alias Normalization & Safety/Vocabulary Linting (zero silent typos)
 * 4. Spec v1 Import Parser supporting both JSON bundles & Markdown + YAML Frontmatter
 *
 * Pure module (0 Prisma / NestJS dependencies) — safe for Backend, Agent Tools, and unit tests.
 */

export const KNOWLEDGE_SPEC_VERSION = '1.0' as const;

export type KnowledgeTemplateId = 'filament_spec' | 'machine_profile' | 'troubleshooting' | 'quick_note';

export type KnowledgeEntryTypeValue = 'community_preset' | 'video_guide' | 'tip_advice' | 'troubleshooting';

export type KnowledgeTrustLevelValue = 'unverified' | 'community' | 'factory_verified';

export type KnowledgeSourceKind =
  | 'pdf'
  | 'datasheet_image'
  | 'video'
  | 'gcode'
  | 'qc_sample'
  | 'manual'
  | 'ai_agent';

export type KnowledgeParamGroup =
  | 'temperature'
  | 'cooling'
  | 'speed'
  | 'extrusion'
  | 'quality'
  | 'support'
  | 'hardware';

export interface KnowledgeTemplateDefinition {
  id: KnowledgeTemplateId;
  defaultEntryType: KnowledgeEntryTypeValue;
  labelVi: string;
  labelEn: string;
  descriptionVi: string;
  descriptionEn: string;
  recommendedParams: string[];
  showHardwareFlags: boolean;
  showParamsBuilder: boolean;
  showDefectTags: boolean;
  markdownSkeletonVi: string;
  markdownSkeletonEn: string;
}

export interface KnowledgeBrandOption {
  slug: string;
  label: string;
}

export interface KnowledgeModelOption {
  slug: string;
  brand: string;
  label: string;
  enclosed: boolean;
  hasAuxFan: boolean;
  heatedChamber: boolean;
  stockNozzle: 'stainless_steel' | 'hardened_steel';
}

export interface KnowledgeMaterialOption {
  code: string;
  family: string;
  label: string;
  abrasive: boolean;
  enclosedOnly: boolean;
  forbidAms: boolean;
}

export interface KnowledgeParamSpec {
  key: string;
  scope: 'process' | 'filament' | 'machine';
  group: KnowledgeParamGroup;
  labelVi: string;
  labelEn: string;
  unit?: string;
  valueType: 'number' | 'boolean' | 'string';
  engineActive: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  hintVi?: string;
  hintEn?: string;
}

export const KNOWLEDGE_BRANDS: readonly KnowledgeBrandOption[] = [
  { slug: 'bambu', label: 'Bambu Lab' },
  { slug: 'elegoo', label: 'Elegoo' },
  { slug: 'anycubic', label: 'Anycubic' },
] as const;

export const KNOWLEDGE_MODELS: readonly KnowledgeModelOption[] = [
  // Bambu Lab
  {
    slug: 'a1',
    brand: 'bambu',
    label: 'Bambu A1',
    enclosed: false,
    hasAuxFan: false,
    heatedChamber: false,
    stockNozzle: 'stainless_steel',
  },
  {
    slug: 'a1-mini',
    brand: 'bambu',
    label: 'Bambu A1 mini',
    enclosed: false,
    hasAuxFan: false,
    heatedChamber: false,
    stockNozzle: 'stainless_steel',
  },
  {
    slug: 'a2l',
    brand: 'bambu',
    label: 'Bambu A2L',
    enclosed: false,
    hasAuxFan: false,
    heatedChamber: false,
    stockNozzle: 'stainless_steel',
  },
  {
    slug: 'p1p',
    brand: 'bambu',
    label: 'Bambu P1P',
    enclosed: false,
    hasAuxFan: false,
    heatedChamber: false,
    stockNozzle: 'stainless_steel',
  },
  {
    slug: 'p1s',
    brand: 'bambu',
    label: 'Bambu P1S',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: false,
    stockNozzle: 'stainless_steel',
  },
  {
    slug: 'p2s',
    brand: 'bambu',
    label: 'Bambu P2S',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: false,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'x1c',
    brand: 'bambu',
    label: 'Bambu X1C',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: false,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'x1e',
    brand: 'bambu',
    label: 'Bambu X1E',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: true,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'h2s',
    brand: 'bambu',
    label: 'Bambu H2S',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: true,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'h2d',
    brand: 'bambu',
    label: 'Bambu H2D',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: true,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'h2c',
    brand: 'bambu',
    label: 'Bambu H2C',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: true,
    stockNozzle: 'hardened_steel',
  },
  // Elegoo
  {
    slug: 'cc1',
    brand: 'elegoo',
    label: 'Elegoo CC1',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: false,
    stockNozzle: 'hardened_steel',
  },
  {
    slug: 'cc2',
    brand: 'elegoo',
    label: 'Elegoo CC2',
    enclosed: true,
    hasAuxFan: true,
    heatedChamber: false,
    stockNozzle: 'hardened_steel',
  },
  // Anycubic
  {
    slug: 'kobra-x',
    brand: 'anycubic',
    label: 'Anycubic Kobra X',
    enclosed: false,
    hasAuxFan: false,
    heatedChamber: false,
    stockNozzle: 'hardened_steel',
  },
] as const;

export const KNOWLEDGE_MATERIALS: readonly KnowledgeMaterialOption[] = [
  { code: 'PLA', family: 'PLA', label: 'PLA', abrasive: false, enclosedOnly: false, forbidAms: false },
  { code: 'PLA+', family: 'PLA', label: 'PLA+', abrasive: false, enclosedOnly: false, forbidAms: false },
  {
    code: 'PLA MATTE',
    family: 'PLA',
    label: 'PLA Matte',
    abrasive: false,
    enclosedOnly: false,
    forbidAms: false,
  },
  {
    code: 'PLA SILK',
    family: 'PLA',
    label: 'PLA Silk',
    abrasive: false,
    enclosedOnly: false,
    forbidAms: false,
  },
  { code: 'PLA-CF', family: 'PLA', label: 'PLA-CF', abrasive: true, enclosedOnly: false, forbidAms: false },
  {
    code: 'PLA-GLOW',
    family: 'PLA',
    label: 'PLA Glow',
    abrasive: true,
    enclosedOnly: false,
    forbidAms: false,
  },
  { code: 'PETG', family: 'PETG', label: 'PETG', abrasive: false, enclosedOnly: false, forbidAms: false },
  {
    code: 'PETG-CF',
    family: 'PETG',
    label: 'PETG-CF',
    abrasive: true,
    enclosedOnly: false,
    forbidAms: false,
  },
  { code: 'ABS', family: 'ABS', label: 'ABS', abrasive: false, enclosedOnly: true, forbidAms: false },
  { code: 'ASA', family: 'ASA', label: 'ASA', abrasive: false, enclosedOnly: true, forbidAms: false },
  { code: 'TPU', family: 'TPU', label: 'TPU', abrasive: false, enclosedOnly: false, forbidAms: true },
  { code: 'TPU 95A', family: 'TPU', label: 'TPU 95A', abrasive: false, enclosedOnly: false, forbidAms: true },
  { code: 'PA-CF', family: 'PA', label: 'PA-CF', abrasive: true, enclosedOnly: true, forbidAms: false },
  { code: 'PC', family: 'PC', label: 'PC', abrasive: false, enclosedOnly: true, forbidAms: false },
] as const;

/**
 * Canonical parameter catalog synchronized 1:1 with `TUNABLE_PARAM_REGISTRY` in
 * `print-config/knowledge-advisor.util.ts`, plus curated datasheet & hardware spec keys.
 */
export const KNOWLEDGE_PARAM_CATALOG: readonly KnowledgeParamSpec[] = [
  // Temperature & Drying
  {
    key: 'nozzle_temperature',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Nhiệt đầu phun',
    labelEn: 'Nozzle temperature',
    unit: '°C',
    valueType: 'number',
    engineActive: true,
    min: 170,
    max: 350,
    step: 5,
  },
  {
    key: 'nozzle_temperature_initial_layer',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Nhiệt đầu phun lớp đầu',
    labelEn: 'First-layer nozzle temp',
    unit: '°C',
    valueType: 'number',
    engineActive: true,
    min: 170,
    max: 350,
    step: 5,
  },
  {
    key: 'hot_plate_temp',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Nhiệt bàn in',
    labelEn: 'Bed temperature',
    unit: '°C',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 120,
    step: 5,
  },
  {
    key: 'drying_temp_c',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Nhiệt sấy nhựa',
    labelEn: 'Filament drying temp',
    unit: '°C',
    valueType: 'number',
    engineActive: false,
    min: 35,
    max: 100,
    step: 5,
  },
  {
    key: 'drying_hours',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Thời gian sấy',
    labelEn: 'Filament drying duration',
    unit: 'h',
    valueType: 'number',
    engineActive: false,
    min: 1,
    max: 24,
    step: 1,
  },
  {
    key: 'hdt_temp_c',
    scope: 'filament',
    group: 'temperature',
    labelVi: 'Nhiệt biến dạng (HDT)',
    labelEn: 'Heat deflection temp (HDT)',
    unit: '°C',
    valueType: 'number',
    engineActive: false,
    min: 40,
    max: 250,
    step: 5,
  },

  // Cooling & Fans
  {
    key: 'fan_min_speed',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Quạt làm mát (Min)',
    labelEn: 'Min cooling fan',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'fan_max_speed',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Quạt làm mát (Max)',
    labelEn: 'Max cooling fan',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'additional_cooling_fan_speed',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Quạt phụ (Aux Fan)',
    labelEn: 'Aux fan speed',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
    hintVi: 'Tự bỏ qua trên máy không có quạt Aux (A1, P1P, Kobra X)',
    hintEn: 'Ignored automatically on printers without an Aux fan',
  },
  {
    key: 'close_fan_the_first_x_layers',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Tắt quạt các lớp đầu',
    labelEn: 'No cooling first layers',
    unit: 'lớp',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 10,
    step: 1,
  },
  {
    key: 'slow_down_layer_time',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Thời gian tối thiểu/lớp',
    labelEn: 'Min layer cool time',
    unit: 's',
    valueType: 'number',
    engineActive: true,
    min: 2,
    max: 30,
    step: 1,
  },
  {
    key: 'slow_down_min_speed',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Tốc độ tối thiểu lớp nhỏ',
    labelEn: 'Min cooling speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 5,
    max: 100,
    step: 5,
  },
  {
    key: 'overhang_fan_speed',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Quạt làm mát Overhang/Bridge',
    labelEn: 'Overhang cooling fan',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'overhang_fan_threshold',
    scope: 'filament',
    group: 'cooling',
    labelVi: 'Ngưỡng bật quạt Overhang',
    labelEn: 'Cooling overhang threshold',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
  },

  // Extrusion & Retraction
  {
    key: 'filament_max_volumetric_speed',
    scope: 'filament',
    group: 'extrusion',
    labelVi: 'Lưu lượng tối đa',
    labelEn: 'Max volumetric speed',
    unit: 'mm³/s',
    valueType: 'number',
    engineActive: true,
    min: 1,
    max: 35,
    step: 0.5,
  },
  {
    key: 'filament_flow_ratio',
    scope: 'filament',
    group: 'extrusion',
    labelVi: 'Hệ số đùn nhựa (Flow)',
    labelEn: 'Flow ratio',
    valueType: 'number',
    engineActive: true,
    min: 0.85,
    max: 1.15,
    step: 0.01,
  },
  {
    key: 'filament_retraction_length',
    scope: 'filament',
    group: 'extrusion',
    labelVi: 'Rút nhựa theo vật liệu',
    labelEn: 'Filament retraction length',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 5,
    step: 0.1,
  },
  {
    key: 'retraction_length',
    scope: 'machine',
    group: 'extrusion',
    labelVi: 'Quãng rút nhựa máy',
    labelEn: 'Machine retraction length',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 5,
    step: 0.1,
  },
  {
    key: 'retraction_speed',
    scope: 'machine',
    group: 'extrusion',
    labelVi: 'Tốc độ rút nhựa',
    labelEn: 'Retraction speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 80,
    step: 5,
  },
  {
    key: 'z_hop',
    scope: 'machine',
    group: 'extrusion',
    labelVi: 'Nhấc trục Z (Z-hop)',
    labelEn: 'Z-hop',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 1.2,
    step: 0.1,
  },
  {
    key: 'pressure_advance',
    scope: 'filament',
    group: 'extrusion',
    labelVi: 'Hệ số Pressure Advance (PA)',
    labelEn: 'Pressure advance (K)',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 0.2,
    step: 0.005,
  },
  {
    key: 'initial_layer_flow_ratio',
    scope: 'process',
    group: 'extrusion',
    labelVi: 'Hệ số đùn lớp đáy',
    labelEn: 'Initial layer flow ratio',
    valueType: 'number',
    engineActive: true,
    min: 0.6,
    max: 1.25,
    step: 0.05,
  },
  {
    key: 'top_surface_flow_ratio',
    scope: 'process',
    group: 'extrusion',
    labelVi: 'Hệ số đùn mặt đỉnh',
    labelEn: 'Top surface flow ratio',
    valueType: 'number',
    engineActive: true,
    min: 0.7,
    max: 1.25,
    step: 0.05,
  },
  {
    key: 'bridge_flow',
    scope: 'process',
    group: 'extrusion',
    labelVi: 'Hệ số đùn cầu nối',
    labelEn: 'Bridge flow ratio',
    valueType: 'number',
    engineActive: true,
    min: 0.6,
    max: 2.0,
    step: 0.1,
  },

  // Speed & Acceleration
  {
    key: 'outer_wall_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ vỏ ngoài',
    labelEn: 'Outer wall speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 20,
    max: 300,
    step: 10,
  },
  {
    key: 'inner_wall_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ vỏ trong',
    labelEn: 'Inner wall speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 15,
    max: 350,
    step: 10,
  },
  {
    key: 'sparse_infill_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ ruột (Infill)',
    labelEn: 'Sparse infill speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 15,
    max: 450,
    step: 10,
  },
  {
    key: 'default_acceleration',
    scope: 'process',
    group: 'speed',
    labelVi: 'Gia tốc in chuẩn',
    labelEn: 'Default acceleration',
    unit: 'mm/s²',
    valueType: 'number',
    engineActive: true,
    min: 500,
    max: 20000,
    step: 500,
  },
  {
    key: 'outer_wall_acceleration',
    scope: 'process',
    group: 'speed',
    labelVi: 'Gia tốc vỏ ngoài',
    labelEn: 'Outer wall acceleration',
    unit: 'mm/s²',
    valueType: 'number',
    engineActive: true,
    min: 500,
    max: 12000,
    step: 500,
  },
  {
    key: 'overhang_1_4_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ Overhang 10–25%',
    labelEn: 'Overhang 10–25% speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 120,
    step: 5,
  },
  {
    key: 'overhang_2_4_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ Overhang 25–50%',
    labelEn: 'Overhang 25–50% speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 100,
    step: 5,
  },
  {
    key: 'overhang_3_4_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ Overhang 50–75%',
    labelEn: 'Overhang 50–75% speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 5,
    max: 80,
    step: 5,
  },
  {
    key: 'initial_layer_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ lớp đầu tiên',
    labelEn: 'Initial layer speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 120,
    step: 5,
  },
  {
    key: 'initial_layer_infill_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ ruột lớp đầu',
    labelEn: 'Initial layer infill speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: false,
    min: 15,
    max: 180,
    step: 5,
  },
  {
    key: 'bridge_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ cầu nối (Bridge)',
    labelEn: 'Bridge speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 100,
    step: 5,
  },
  {
    key: 'top_surface_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ mặt đỉnh',
    labelEn: 'Top surface speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 250,
    step: 5,
  },
  {
    key: 'support_speed',
    scope: 'process',
    group: 'speed',
    labelVi: 'Tốc độ in Support',
    labelEn: 'Support print speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 20,
    max: 250,
    step: 10,
  },

  // Quality, Walls & Adhesion
  {
    key: 'wall_loops',
    scope: 'process',
    group: 'quality',
    labelVi: 'Số lớp vỏ (Walls)',
    labelEn: 'Wall loops',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 12,
    step: 1,
  },
  {
    key: 'wall_generator',
    scope: 'process',
    group: 'quality',
    labelVi: 'Thuật toán tạo tường',
    labelEn: 'Wall generator',
    valueType: 'string',
    engineActive: true,
    options: ['classic', 'arachne'],
  },
  {
    key: 'wall_sequence',
    scope: 'process',
    group: 'quality',
    labelVi: 'Thứ tự vỏ',
    labelEn: 'Wall sequence',
    valueType: 'string',
    engineActive: true,
    options: ['inner wall/outer wall', 'outer wall/inner wall', 'inner/outer/inner wall'],
  },
  {
    key: 'top_shell_layers',
    scope: 'process',
    group: 'quality',
    labelVi: 'Số lớp đỉnh (Top shells)',
    labelEn: 'Top shell layers',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 15,
    step: 1,
  },
  {
    key: 'bottom_shell_layers',
    scope: 'process',
    group: 'quality',
    labelVi: 'Số lớp đáy (Bottom shells)',
    labelEn: 'Bottom shell layers',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 15,
    step: 1,
  },
  {
    key: 'top_surface_pattern',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu vân mặt đỉnh',
    labelEn: 'Top surface pattern',
    valueType: 'string',
    engineActive: false,
    options: [
      'monotonic',
      'monotonicline',
      'rectilinear',
      'alignedrectilinear',
      'concentric',
      'hilbertcurve',
      'archimedeanchords',
      'octagramspiral',
    ],
  },
  {
    key: 'bottom_surface_pattern',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu vân mặt đáy',
    labelEn: 'Bottom surface pattern',
    valueType: 'string',
    engineActive: false,
    options: [
      'monotonic',
      'monotonicline',
      'rectilinear',
      'alignedrectilinear',
      'concentric',
      'hilbertcurve',
      'archimedeanchords',
      'octagramspiral',
    ],
  },
  {
    key: 'internal_solid_infill_pattern',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu vân lớp đặc bên trong',
    labelEn: 'Internal solid infill pattern',
    valueType: 'string',
    engineActive: true,
    options: [
      'monotonic',
      'monotonicline',
      'rectilinear',
      'alignedrectilinear',
      'concentric',
      'hilbertcurve',
      'archimedeanchords',
      'octagramspiral',
    ],
  },
  {
    key: 'infill_direction',
    scope: 'process',
    group: 'quality',
    labelVi: 'Góc hướng ruột (Infill angle)',
    labelEn: 'Infill direction',
    unit: '°',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 180,
    step: 5,
  },
  {
    key: 'sparse_infill_density',
    scope: 'process',
    group: 'quality',
    labelVi: 'Mật độ ruột (Infill)',
    labelEn: 'Sparse infill density',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'sparse_infill_pattern',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu ruột (Infill pattern)',
    labelEn: 'Sparse infill pattern',
    valueType: 'string',
    engineActive: true,
    options: [
      'gyroid',
      'grid',
      'cubic',
      'adaptivecubic',
      'lightning',
      'concentric',
      'honeycomb',
      '3dhoneycomb',
      'rectilinear',
      'archimedeanchords',
    ],
  },
  {
    key: 'fill_multiline',
    scope: 'process',
    group: 'quality',
    labelVi: 'Gộp đa đường ruột (Fill multiline)',
    labelEn: 'Fill multiline',
    valueType: 'number',
    engineActive: false,
    min: 1,
    max: 6,
    step: 1,
  },
  {
    key: 'outer_wall_line_width',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bề rộng nét vỏ ngoài',
    labelEn: 'Outer wall line width',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0.2,
    max: 1.0,
    step: 0.02,
  },
  {
    key: 'inner_wall_line_width',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bề rộng nét vỏ trong',
    labelEn: 'Inner wall line width',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0.2,
    max: 1.0,
    step: 0.02,
  },
  {
    key: 'top_surface_line_width',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bề rộng nét mặt đỉnh',
    labelEn: 'Top surface line width',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0.2,
    max: 1.0,
    step: 0.02,
  },
  {
    key: 'brim_type',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu viền Brim',
    labelEn: 'Brim type',
    valueType: 'string',
    engineActive: true,
    options: ['no_brim', 'auto_brim', 'outer_only', 'inner_only', 'outer_and_inner', 'painted'],
  },
  {
    key: 'brim_width',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bề rộng viền Brim',
    labelEn: 'Brim width',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 20,
    step: 1,
  },
  {
    key: 'brim_object_gap',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khe hở Brim – mẫu',
    labelEn: 'Brim-object gap',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 0.8,
    step: 0.05,
  },
  {
    key: 'elefant_foot_compensation',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bù chân voi',
    labelEn: 'Elephant foot compensation',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 0.5,
    step: 0.05,
  },
  {
    key: 'xy_contour_compensation',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bù biên dạng ngoài XY',
    labelEn: 'X-Y contour compensation',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: -0.5,
    max: 0.5,
    step: 0.05,
  },
  {
    key: 'xy_hole_compensation',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bù kích thước lỗ XY',
    labelEn: 'X-Y hole compensation',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: -0.5,
    max: 0.5,
    step: 0.05,
  },
  {
    key: 'slice_gap_closing_radius',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bán kính đóng khe (Gap Closing)',
    labelEn: 'Slice gap closing radius',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 0.2,
    step: 0.005,
  },
  {
    key: 'use_beam_interlocking',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khóa cơ học đa vật liệu (Beam Interlocking)',
    labelEn: 'Use beam interlocking',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'interlocking_beam_width',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bề rộng thanh khóa Interlocking',
    labelEn: 'Interlocking beam width',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0.2,
    max: 3.0,
    step: 0.1,
  },
  {
    key: 'interlocking_beam_layer',
    scope: 'process',
    group: 'quality',
    labelVi: 'Số lớp thanh khóa Interlocking',
    labelEn: 'Interlocking beam layers',
    valueType: 'number',
    engineActive: false,
    min: 1,
    max: 10,
    step: 1,
  },
  {
    key: 'interlocking_direction',
    scope: 'process',
    group: 'quality',
    labelVi: 'Góc thanh khóa Interlocking',
    labelEn: 'Interlocking direction',
    unit: '°',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 180,
    step: 0.5,
  },
  {
    key: 'seam_position',
    scope: 'process',
    group: 'quality',
    labelVi: 'Vị trí đường nối Seam',
    labelEn: 'Seam position',
    valueType: 'string',
    engineActive: true,
    options: ['aligned', 'nearest', 'back', 'random'],
  },
  {
    key: 'seam_gap',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khoảng hở Seam',
    labelEn: 'Seam gap',
    unit: '%',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 30,
    step: 1,
  },
  {
    key: 'scarf_seam_type',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu vuốt Seam (Scarf)',
    labelEn: 'Scarf seam type',
    valueType: 'string',
    engineActive: true,
    options: ['none', 'contour', 'contour_and_hole'],
  },
  {
    key: 'scarf_length',
    scope: 'process',
    group: 'quality',
    labelVi: 'Chiều dài vuốt Scarf Seam',
    labelEn: 'Scarf seam length',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 100,
    step: 5,
  },
  {
    key: 'only_one_wall_top',
    scope: 'process',
    group: 'quality',
    labelVi: 'Chỉ 1 tường ở mặt đỉnh',
    labelEn: 'Only one wall on top',
    valueType: 'boolean',
    engineActive: true,
  },
  {
    key: 'interface_shells',
    scope: 'process',
    group: 'quality',
    labelVi: 'Lớp vỏ giao diện (Interface shells)',
    labelEn: 'Interface shells',
    valueType: 'boolean',
    engineActive: true,
  },
  {
    key: 'adaptive_layer_height',
    scope: 'process',
    group: 'quality',
    labelVi: 'Chiều cao lớp biến thiên',
    labelEn: 'Variable layer height',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'enable_z_layer_anti_aliasing',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khử răng cưa trục Z (Z-AA)',
    labelEn: 'Z-layer anti-aliasing',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'zaa_slice_plane_offset',
    scope: 'process',
    group: 'quality',
    labelVi: 'Độ lệch mặt cắt Z-AA',
    labelEn: 'ZAA slice-plane offset',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 0.2,
    step: 0.01,
  },
  {
    key: 'ironing_type',
    scope: 'process',
    group: 'quality',
    labelVi: 'Chế độ là phẳng (Ironing)',
    labelEn: 'Ironing type',
    valueType: 'string',
    engineActive: true,
    options: ['no ironing', 'top', 'topmost', 'all solid'],
  },
  {
    key: 'ironing_pattern',
    scope: 'process',
    group: 'quality',
    labelVi: 'Kiểu đường là phẳng',
    labelEn: 'Ironing pattern',
    valueType: 'string',
    engineActive: false,
    options: ['rectilinear', 'concentric'],
  },
  {
    key: 'ironing_speed',
    scope: 'process',
    group: 'quality',
    labelVi: 'Tốc độ là phẳng (Ironing)',
    labelEn: 'Ironing speed',
    unit: 'mm/s',
    valueType: 'number',
    engineActive: true,
    min: 10,
    max: 100,
    step: 5,
  },
  {
    key: 'ironing_flow',
    scope: 'process',
    group: 'quality',
    labelVi: 'Lưu lượng là phẳng (Ironing)',
    labelEn: 'Ironing flow',
    unit: '%',
    valueType: 'number',
    engineActive: true,
    min: 5,
    max: 40,
    step: 1,
  },
  {
    key: 'ironing_spacing',
    scope: 'process',
    group: 'quality',
    labelVi: 'Bước dòng là phẳng',
    labelEn: 'Ironing line spacing',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0.05,
    max: 0.5,
    step: 0.01,
  },
  {
    key: 'fuzzy_skin',
    scope: 'process',
    group: 'quality',
    labelVi: 'Vân nhám Fuzzy Skin',
    labelEn: 'Fuzzy skin mode',
    valueType: 'string',
    engineActive: false,
    options: ['none', 'contour', 'all', 'allwalls'],
  },
  {
    key: 'fuzzy_skin_point_distance',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khoảng cách điểm Fuzzy Skin',
    labelEn: 'Fuzzy skin point distance',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0.1,
    max: 2.0,
    step: 0.1,
  },
  {
    key: 'fuzzy_skin_thickness',
    scope: 'process',
    group: 'quality',
    labelVi: 'Độ dày vân Fuzzy Skin',
    labelEn: 'Fuzzy skin thickness',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0.05,
    max: 1.5,
    step: 0.05,
  },
  {
    key: 'print_sequence',
    scope: 'process',
    group: 'quality',
    labelVi: 'Thứ tự in bàn nhiều mẫu',
    labelEn: 'Print sequence',
    valueType: 'string',
    engineActive: true,
    options: ['by layer', 'by object'],
  },
  {
    key: 'prime_tower_no_sparse_layers',
    scope: 'process',
    group: 'quality',
    labelVi: 'Tháp mồi bỏ lớp rỗng',
    labelEn: 'Prime tower no sparse layers',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'cut_connector_tolerance',
    scope: 'process',
    group: 'quality',
    labelVi: 'Khe hở khớp cắt Cut [C]',
    labelEn: 'Cut connector tolerance',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0,
    max: 0.5,
    step: 0.05,
  },
  {
    key: 'layer_height',
    scope: 'process',
    group: 'quality',
    labelVi: 'Độ dày lớp (tham khảo)',
    labelEn: 'Layer height (reference)',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0.06,
    max: 0.4,
    step: 0.02,
  },

  // Support
  {
    key: 'support_type',
    scope: 'process',
    group: 'support',
    labelVi: 'Loại Support',
    labelEn: 'Support type',
    valueType: 'string',
    engineActive: true,
    options: ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)'],
  },
  {
    key: 'support_style',
    scope: 'process',
    group: 'support',
    labelVi: 'Kiểu nhánh Support',
    labelEn: 'Support style',
    valueType: 'string',
    engineActive: true,
    options: ['default', 'grid', 'snug', 'tree_slim', 'tree_strong', 'tree_hybrid', 'tree_organic'],
  },
  {
    key: 'support_threshold_angle',
    scope: 'process',
    group: 'support',
    labelVi: 'Góc ngưỡng Support',
    labelEn: 'Support threshold angle',
    unit: '°',
    valueType: 'number',
    engineActive: true,
    min: 5,
    max: 60,
    step: 5,
  },
  {
    key: 'support_top_z_distance',
    scope: 'process',
    group: 'support',
    labelVi: 'Khoảng Z đỉnh Support',
    labelEn: 'Support Top Z distance',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 0.4,
    step: 0.02,
  },
  {
    key: 'support_interface_top_layers',
    scope: 'process',
    group: 'support',
    labelVi: 'Số lớp tiếp xúc Support',
    labelEn: 'Support interface layers',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 5,
    step: 1,
  },
  {
    key: 'support_interface_spacing',
    scope: 'process',
    group: 'support',
    labelVi: 'Khoảng cách tiếp xúc Support',
    labelEn: 'Support interface spacing',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 0.6,
    step: 0.05,
  },
  {
    key: 'support_object_xy_distance',
    scope: 'process',
    group: 'support',
    labelVi: 'Khoảng cách XY Support',
    labelEn: 'Support XY distance',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0.15,
    max: 1.0,
    step: 0.05,
  },
  {
    key: 'support_object_first_layer_gap',
    scope: 'process',
    group: 'support',
    labelVi: 'Khe hở chân Support lớp 1',
    labelEn: 'Support first layer gap',
    unit: 'mm',
    valueType: 'number',
    engineActive: true,
    min: 0,
    max: 1.0,
    step: 0.05,
  },
  {
    key: 'support_interface_filament',
    scope: 'process',
    group: 'support',
    labelVi: 'Nhựa lớp tiếp xúc Support',
    labelEn: 'Support interface filament',
    valueType: 'string',
    engineActive: false,
    options: ['PETG', 'PLA', 'PVA', 'Default'],
  },
  {
    key: 'bridge_counterbore_holes',
    scope: 'process',
    group: 'support',
    labelVi: 'Cầu nối lỗ bậc ốc (Counterbore)',
    labelEn: 'Bridge counterbore holes',
    valueType: 'string',
    engineActive: false,
    options: ['none', 'partially_bridged', 'sacrificial_layer'],
  },

  // Hardware & Reference
  {
    key: 'nozzle_type',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Loại đầu phun',
    labelEn: 'Nozzle type',
    valueType: 'string',
    engineActive: false,
    options: ['stainless_steel', 'hardened_steel', 'brass'],
  },
  {
    key: 'nozzle_diameter',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Cỡ đầu phun',
    labelEn: 'Nozzle diameter',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: 0.2,
    max: 1.0,
    step: 0.2,
  },
  {
    key: 'curr_bed_type',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Loại tấm bàn nhiệt',
    labelEn: 'Build plate type',
    valueType: 'string',
    engineActive: false,
    options: [
      'Textured PEI Plate',
      'Smooth PEI Plate / High Temp Plate',
      'Cool Plate SuperTack',
      'Cool Plate',
    ],
  },
  {
    key: 'timelapse_type',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Chế độ quay Timelapse',
    labelEn: 'Timelapse mode',
    valueType: 'string',
    engineActive: false,
    options: ['traditional', 'smooth'],
  },
  {
    key: 'heat_set_hole_offset',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Độ thu lỗ ren đồng (OD offset)',
    labelEn: 'Heat-set insert hole offset',
    unit: 'mm',
    valueType: 'number',
    engineActive: false,
    min: -1.0,
    max: 0,
    step: 0.05,
  },
  {
    key: 'heat_set_iron_temp_c',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Nhiệt mỏ hàn đóng ren đồng',
    labelEn: 'Heat-set soldering iron temp',
    unit: '°C',
    valueType: 'number',
    engineActive: false,
    min: 160,
    max: 320,
    step: 5,
  },
  {
    key: 'auxiliary_fan',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Có quạt phụ Aux',
    labelEn: 'Has Aux Fan',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'support_chamber_temp_control',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Sưởi buồng chủ động',
    labelEn: 'Active chamber heater',
    valueType: 'boolean',
    engineActive: false,
  },
  {
    key: 'activate_air_filtration',
    scope: 'machine',
    group: 'hardware',
    labelVi: 'Có lọc khí & hút mùi',
    labelEn: 'Has air filtration',
    valueType: 'boolean',
    engineActive: false,
  },
] as const;

export const KNOWLEDGE_TEMPLATES: readonly KnowledgeTemplateDefinition[] = [
  {
    id: 'quick_note',
    defaultEntryType: 'tip_advice',
    labelVi: 'Ghi chú / Video nhanh',
    labelEn: 'Quick Note / Video',
    descriptionVi: 'Lưu nhanh mẹo thực chiến, link YouTube/FB hoặc video quay lỗi — chỉ cần 2–3 trường.',
    descriptionEn: 'Fast capture for field tips, video links, or short recordings with minimal fields.',
    recommendedParams: [],
    showHardwareFlags: false,
    showParamsBuilder: false,
    showDefectTags: true,
    markdownSkeletonVi: `## Tóm tắt điểm quan trọng\n- \n\n## Áp dụng thực tế tại xưởng\n- `,
    markdownSkeletonEn: `## Key Takeaways\n- \n\n## Shop Floor Application\n- `,
  },
  {
    id: 'filament_spec',
    defaultEntryType: 'community_preset',
    labelVi: 'Công thức nhựa',
    labelEn: 'Filament Spec',
    descriptionVi: 'Bảng thông số hãng nhựa (CAILAB, RMERME, eSUN…): nhiệt, quạt, lưu lượng, sấy & cảnh báo.',
    descriptionEn:
      'Filament datasheet profile: temperatures, cooling, max volumetric flow, drying & safety flags.',
    recommendedParams: [
      'nozzle_temperature',
      'hot_plate_temp',
      'fan_min_speed',
      'fan_max_speed',
      'filament_max_volumetric_speed',
      'drying_temp_c',
      'drying_hours',
    ],
    showHardwareFlags: true,
    showParamsBuilder: true,
    showDefectTags: true,
    markdownSkeletonVi: `## Bảng thông số chuẩn (vòi 0.4 mm)\n| Dòng nhựa | Đầu phun | Bàn nhiệt | Quạt | Tốc độ | Sấy nhựa |\n| --- | --- | --- | --- | --- | --- |\n| Tiêu chuẩn | 205–220°C | 55–60°C | 100% (tắt lớp 1) | 40–200 mm/s | 50°C · 4–6h |\n\n## Lưu ý thực tế\n- `,
    markdownSkeletonEn: `## Recommended Settings (0.4 mm nozzle)\n| Variant | Nozzle | Bed | Fan | Speed | Drying |\n| --- | --- | --- | --- | --- | --- |\n| Standard | 205–220°C | 55–60°C | 100% (off L1) | 40–200 mm/s | 50°C · 4–6h |\n\n## Practical Notes\n- `,
  },
  {
    id: 'machine_profile',
    defaultEntryType: 'community_preset',
    labelVi: 'Hồ sơ & Giới hạn máy',
    labelEn: 'Machine Profile',
    descriptionVi: 'Đặc tính phần cứng dòng máy (loại vòi, buồng kín, quạt phụ, danh sách vật liệu cấm).',
    descriptionEn:
      'Printer hardware limits, stock nozzle, enclosure/Aux fan capabilities, and forbidden materials.',
    recommendedParams: [
      'nozzle_type',
      'auxiliary_fan',
      'support_chamber_temp_control',
      'activate_air_filtration',
      'default_acceleration',
      'outer_wall_speed',
    ],
    showHardwareFlags: true,
    showParamsBuilder: true,
    showDefectTags: false,
    markdownSkeletonVi: `## Đặc tính phần cứng chính\n- Kiểu khung / Buồng in: \n- Đầu phun mặc định: \n- Quạt phụ (Aux) & Lọc khí: \n\n## Quy tắc an toàn tại xưởng\n> CẢNH BÁO: `,
    markdownSkeletonEn: `## Hardware Specifications\n- Frame / Enclosure: \n- Stock Nozzle: \n- Aux Fan & Filtration: \n\n## Shop Floor Safety Rules\n> WARNING: `,
  },
  {
    id: 'troubleshooting',
    defaultEntryType: 'troubleshooting',
    labelVi: 'Xử lý lỗi & Quy trình',
    labelEn: 'Troubleshooting',
    descriptionVi: 'Playbook trị lỗi in (kéo tơ, sẹo support, sọc Z, bung đế…) kèm thông số khắc phục chuẩn.',
    descriptionEn:
      'Defect playbook (stringing, support scarring, Z-banding…) with validated parameter fixes.',
    recommendedParams: [
      'outer_wall_speed',
      'retraction_length',
      'support_top_z_distance',
      'brim_width',
      'wall_loops',
    ],
    showHardwareFlags: false,
    showParamsBuilder: true,
    showDefectTags: true,
    markdownSkeletonVi: `## 1. Dấu hiệu nhận biết\n- \n\n## 2. Nguyên nhân chính\n- \n\n## 3. Các bước khắc phục theo thứ tự\n1. \n2. `,
    markdownSkeletonEn: `## 1. Symptoms\n- \n\n## 2. Root Causes\n- \n\n## 3. Step-by-Step Fixes\n1. \n2. `,
  },
] as const;

const PARAM_BY_KEY = new Map<string, KnowledgeParamSpec>(KNOWLEDGE_PARAM_CATALOG.map((p) => [p.key, p]));
const MODEL_BY_SLUG = new Map<string, KnowledgeModelOption>(KNOWLEDGE_MODELS.map((m) => [m.slug, m]));
const MATERIAL_BY_CODE = new Map<string, KnowledgeMaterialOption>(
  KNOWLEDGE_MATERIALS.map((m) => [m.code, m]),
);
const BRAND_SET = new Set<string>(KNOWLEDGE_BRANDS.map((b) => b.slug));

const BRAND_ALIASES: Record<string, string> = {
  bambu: 'bambu',
  'bambu lab': 'bambu',
  bambulab: 'bambu',
  bbl: 'bambu',
  elegoo: 'elegoo',
  anycubic: 'anycubic',
};

const MODEL_ALIASES: Record<string, string> = {
  a1: 'a1',
  'bambu a1': 'a1',
  'a1 mini': 'a1-mini',
  a1mini: 'a1-mini',
  'a1-mini': 'a1-mini',
  a2l: 'a2l',
  p1p: 'p1p',
  p1s: 'p1s',
  p2s: 'p2s',
  x1c: 'x1c',
  'x1 carbon': 'x1c',
  'x1-carbon': 'x1c',
  x1e: 'x1e',
  h2s: 'h2s',
  h2d: 'h2d',
  h2c: 'h2c',
  cc1: 'cc1',
  'centauri carbon': 'cc1',
  'centauri carbon 1': 'cc1',
  'elegoo cc1': 'cc1',
  cc2: 'cc2',
  'centauri carbon 2': 'cc2',
  'elegoo cc2': 'cc2',
  'kobra-x': 'kobra-x',
  'kobra x': 'kobra-x',
  kobrax: 'kobra-x',
  'anycubic kobra x': 'kobra-x',
};

const MATERIAL_ALIASES: Record<string, string> = {
  PLA: 'PLA',
  'PLA+': 'PLA+',
  'PLA PLUS': 'PLA+',
  'PLA MATTE': 'PLA MATTE',
  'PLA SILK': 'PLA SILK',
  'PLA-CF': 'PLA-CF',
  'PLA CF': 'PLA-CF',
  'PLA-GLOW': 'PLA-GLOW',
  'PLA GLOW': 'PLA-GLOW',
  GLOW: 'PLA-GLOW',
  'PLA DẠ QUANG': 'PLA-GLOW',
  'PLA DA QUANG': 'PLA-GLOW',
  PETG: 'PETG',
  'PETG-CF': 'PETG-CF',
  'PETG CF': 'PETG-CF',
  ABS: 'ABS',
  ASA: 'ASA',
  TPU: 'TPU',
  'TPU 95A': 'TPU 95A',
  TPU95A: 'TPU 95A',
  'TPU-95A': 'TPU 95A',
  'PA-CF': 'PA-CF',
  'PA CF': 'PA-CF',
  NYLON: 'PA-CF',
  PC: 'PC',
};

const PARAM_KEY_ALIASES: Record<string, string> = {
  nozzle_temp: 'nozzle_temperature',
  temp_nozzle: 'nozzle_temperature',
  hotend_temp: 'nozzle_temperature',
  bed_temp: 'hot_plate_temp',
  plate_temp: 'hot_plate_temp',
  bed_temperature: 'hot_plate_temp',
  max_volumetric_speed: 'filament_max_volumetric_speed',
  volumetric_speed: 'filament_max_volumetric_speed',
  flow_ratio: 'filament_flow_ratio',
  retract_length: 'retraction_length',
  retract_speed: 'retraction_speed',
  aux_fan: 'additional_cooling_fan_speed',
  aux_fan_speed: 'additional_cooling_fan_speed',
  min_fan: 'fan_min_speed',
  max_fan: 'fan_max_speed',
  min_layer_time: 'slow_down_layer_time',
  elephant_foot_compensation: 'elefant_foot_compensation',
  walls: 'wall_loops',
  infill_pattern: 'sparse_infill_pattern',
  infill_density: 'sparse_infill_density',
  top_z_distance: 'support_top_z_distance',
  threshold_angle: 'support_threshold_angle',
  xy_contour: 'xy_contour_compensation',
  xy_hole: 'xy_hole_compensation',
  first_layer_speed: 'initial_layer_speed',
  ironing_line_spacing: 'ironing_spacing',
  plate_type: 'curr_bed_type',
  initial_nozzle_temp: 'nozzle_temperature_initial_layer',
  gap_closing_radius: 'slice_gap_closing_radius',
  beam_interlocking: 'use_beam_interlocking',
  top_surface_width: 'top_surface_line_width',
};

const DEFECT_TAG_ALIASES: Record<string, string> = {
  be_mat_dep: 'clean_surface',
  keo_to: 'stringing',
  cong_venh: 'warping',
  bung_de: 'bed_detachment',
  lech_lop: 'layer_shift',
  soc_z: 'z_banding',
  xe_gam: 'overhang_sag',
  ro_seam: 'seam_pitting',
  thieu_nhua: 'under_extrusion',
  du_nhua: 'over_extrusion',
  chan_voi: 'elephant_foot',
  seo_support: 'support_scarring',
  roi_soi: 'spaghetti',
  lem_mau: 'color_bleed',
  loi_khop_ghep: 'joint_fit_issue',
  print_in_place: 'joint_fit_issue',
};

const MATERIAL_SUFFIX_RE = /^(.+)_(pla|petg|abs|asa|tpu)$/i;

export interface KnowledgeSpecWarning {
  code:
    | 'alias_normalized'
    | 'unknown_brand'
    | 'unknown_model'
    | 'unknown_param_key'
    | 'param_out_of_range'
    | 'open_frame_high_temp_conflict'
    | 'missing_summary'
    | 'duplicate_title';
  severity: 'info' | 'warning';
  field: string;
  message: string;
}

export interface NormalizedKnowledgeDraft {
  template: KnowledgeTemplateId;
  entryType: KnowledgeEntryTypeValue;
  title: string;
  summary: string;
  content: string;
  sourceUrl: string | null;
  authorCredit: string;
  appliesToBrands: string[];
  appliesToModels: string[];
  appliesToMaterials: string[];
  defectTags: string[];
  parameterPatchJson: Record<string, unknown> | null;
  trustLevel: KnowledgeTrustLevelValue;
  warnings: KnowledgeSpecWarning[];
}

export const knowledgeImportItemSchema = z.object({
  template: z.enum(['filament_spec', 'machine_profile', 'troubleshooting', 'quick_note']).optional(),
  entryType: z.enum(['community_preset', 'video_guide', 'tip_advice', 'troubleshooting']).optional(),
  kicker: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(500).optional().default(''),
  content: z.string().trim().min(1).max(20000),
  sourceUrl: z
    .string()
    .trim()
    .max(512)
    .refine((v) => !v || /^https?:\/\//i.test(v), 'sourceUrl must start with http:// or https://')
    .optional()
    .nullable(),
  authorCredit: z.string().trim().max(120).optional().default(''),
  sourceKind: z
    .enum(['pdf', 'datasheet_image', 'video', 'gcode', 'qc_sample', 'manual', 'ai_agent'])
    .optional(),
  sourceRef: z.string().trim().max(240).optional(),
  appliesToBrands: z.array(z.string().trim().min(1).max(48)).max(16).optional().default([]),
  appliesToModels: z.array(z.string().trim().min(1).max(48)).max(32).optional().default([]),
  appliesToMaterials: z.array(z.string().trim().min(1).max(48)).max(24).optional().default([]),
  defectTags: z.array(z.string().trim().min(1).max(64)).max(40).optional().default([]),
  parameterPatchJson: z.record(z.string(), z.unknown()).optional().nullable(),
  hardwareFlags: z
    .object({
      requiresEnclosure: z.boolean().optional(),
      requiresHardenedNozzle: z.boolean().optional(),
      forbidAms: z.boolean().optional(),
      forbiddenMaterials: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
      warning: z.string().trim().max(400).optional(),
      machineScope: z.string().trim().max(200).optional(),
    })
    .optional(),
  trustLevel: z.enum(['unverified', 'community', 'factory_verified']).optional(),
});

export type KnowledgeImportItemInput = z.infer<typeof knowledgeImportItemSchema>;

function dedupeStrings(arr: string[]): string[] {
  return Array.from(new Set(arr.filter(Boolean)));
}

function normalizeTagToken(raw: string): string {
  const token = raw.trim().toLowerCase().replace(/\s+/g, '_').slice(0, 64);
  return DEFECT_TAG_ALIASES[token] ?? token;
}

/**
 * Infers the most accurate KnowledgeTemplateId from an existing DB record
 * (supports legacy entries imported before Knowledge Standard v1).
 */
export function inferKnowledgeTemplate(entry: {
  entryType: string;
  parameterPatchJson?: Record<string, unknown> | null;
  appliesToMaterials?: string[];
  appliesToModels?: string[];
}): KnowledgeTemplateId {
  const metaTemplate = entry.parameterPatchJson?._template;
  if (
    metaTemplate === 'filament_spec' ||
    metaTemplate === 'machine_profile' ||
    metaTemplate === 'troubleshooting' ||
    metaTemplate === 'quick_note'
  ) {
    return metaTemplate;
  }
  if (entry.entryType === 'troubleshooting') return 'troubleshooting';
  if (entry.entryType === 'video_guide' || entry.entryType === 'tip_advice') return 'quick_note';
  const patch = entry.parameterPatchJson ?? {};
  if (
    typeof patch.nozzle_type === 'string' ||
    typeof patch.auxiliary_fan === 'boolean' ||
    typeof patch.support_chamber_temp_control === 'boolean' ||
    Array.isArray(patch._forbiddenMaterials)
  ) {
    return 'machine_profile';
  }
  return 'filament_spec';
}

function resolveTemplateEntryType(
  template: KnowledgeTemplateId,
  explicitEntryType: KnowledgeEntryTypeValue | undefined,
  sourceUrl: string | null,
): KnowledgeEntryTypeValue {
  if (explicitEntryType) return explicitEntryType;
  if (template === 'quick_note') {
    if (
      sourceUrl &&
      /(youtube\.com|youtu\.be|facebook\.com|fb\.watch|tiktok\.com|bilibili\.com)/i.test(sourceUrl)
    ) {
      return 'video_guide';
    }
    return 'tip_advice';
  }
  const tpl = KNOWLEDGE_TEMPLATES.find((t) => t.id === template);
  return tpl?.defaultEntryType ?? 'tip_advice';
}

/**
 * Normalizes, standardizes aliases, validates parameter keys & hardware safety coherence
 * for any Knowledge entry (manual UI, bulk JSON/MD import, or AI Agent proposal).
 */
export function normalizeKnowledgeDraft(
  input: KnowledgeImportItemInput,
  opts?: {
    forceTrustLevel?: KnowledgeTrustLevelValue;
    defaultTrustLevel?: KnowledgeTrustLevelValue;
    aiGenerated?: boolean;
  },
): NormalizedKnowledgeDraft {
  const warnings: KnowledgeSpecWarning[] = [];

  // 1. Compose title cleanly with optional kicker
  let title = input.title.trim();
  if (input.kicker?.trim() && !title.startsWith('[')) {
    title = `[${input.kicker.trim()}] ${title}`;
  }
  if (title.length > 200) {
    title = title.slice(0, 200).trim();
  }

  // 2. Normalize models & auto-infer brands from models
  const models: string[] = [];
  const inferredBrands = new Set<string>();
  for (const rawModel of input.appliesToModels) {
    const clean = rawModel.trim().toLowerCase();
    if (!clean) continue;
    const mapped = MODEL_ALIASES[clean] ?? clean;
    if (mapped !== clean) {
      warnings.push({
        code: 'alias_normalized',
        severity: 'info',
        field: 'appliesToModels',
        message: `Chuẩn hóa dòng máy "${rawModel}" -> "${mapped}"`,
      });
    }
    models.push(mapped);
    const modelDef = MODEL_BY_SLUG.get(mapped);
    if (modelDef) {
      inferredBrands.add(modelDef.brand);
    } else {
      warnings.push({
        code: 'unknown_model',
        severity: 'warning',
        field: 'appliesToModels',
        message: `Dòng máy "${mapped}" chưa có trong danh mục chuẩn xưởng.`,
      });
    }
  }

  // 3. Normalize brands
  const brands: string[] = [];
  for (const rawBrand of input.appliesToBrands) {
    const clean = rawBrand.trim().toLowerCase();
    if (!clean) continue;
    const mapped = BRAND_ALIASES[clean] ?? clean;
    if (mapped !== clean) {
      warnings.push({
        code: 'alias_normalized',
        severity: 'info',
        field: 'appliesToBrands',
        message: `Chuẩn hóa hãng "${rawBrand}" -> "${mapped}"`,
      });
    }
    if (!BRAND_SET.has(mapped)) {
      warnings.push({
        code: 'unknown_brand',
        severity: 'warning',
        field: 'appliesToBrands',
        message: `Hãng "${mapped}" chưa thuộc nhóm chuẩn (bambu, elegoo, anycubic).`,
      });
    }
    brands.push(mapped);
  }
  for (const b of inferredBrands) {
    brands.push(b);
  }

  // 4. Normalize materials
  const materials: string[] = [];
  for (const rawMat of input.appliesToMaterials) {
    const upper = rawMat.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!upper) continue;
    const mapped = MATERIAL_ALIASES[upper] ?? upper;
    if (mapped !== upper) {
      warnings.push({
        code: 'alias_normalized',
        severity: 'info',
        field: 'appliesToMaterials',
        message: `Chuẩn hóa vật liệu "${rawMat}" -> "${mapped}"`,
      });
    }
    materials.push(mapped);
  }

  const finalBrands = dedupeStrings(brands);
  const finalModels = dedupeStrings(models);
  const finalMaterials = dedupeStrings(materials);
  const finalTags = dedupeStrings(input.defectTags.map(normalizeTagToken));

  // 5. Normalize & lint parameterPatchJson + Spec v1 metadata
  const rawPatch = input.parameterPatchJson ?? {};
  const normalizedPatch: Record<string, unknown> = {};

  for (const [rawKey, rawVal] of Object.entries(rawPatch)) {
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    if (rawKey.startsWith('_')) {
      normalizedPatch[rawKey] = rawVal;
      continue;
    }

    const lowerKey = rawKey.trim().toLowerCase();
    const mappedKey = PARAM_KEY_ALIASES[lowerKey] ?? lowerKey;
    if (mappedKey !== rawKey) {
      warnings.push({
        code: 'alias_normalized',
        severity: 'info',
        field: 'parameterPatchJson',
        message: `Chuẩn hóa khóa thông số "${rawKey}" -> "${mappedKey}"`,
      });
    }

    // Validate against catalog (supporting material-suffixed keys like fan_min_speed_pla)
    const suffixMatch = MATERIAL_SUFFIX_RE.exec(mappedKey);
    const baseKey = suffixMatch ? suffixMatch[1] : mappedKey;
    const paramMeta = PARAM_BY_KEY.get(baseKey);

    if (!paramMeta) {
      warnings.push({
        code: 'unknown_param_key',
        severity: 'warning',
        field: 'parameterPatchJson',
        message: `Khóa "${mappedKey}" không thuộc từ điển chuẩn 3-Tier Engine — chỉ hiển thị tham khảo.`,
      });
      normalizedPatch[mappedKey] = rawVal;
      continue;
    }

    // Coerce numeric strings cleanly when valueType is number
    let coercedVal: unknown = rawVal;
    if (paramMeta.valueType === 'number' && typeof rawVal === 'string') {
      const stripped = rawVal.trim().replace(/%$/, '');
      if (/^-?\d+(?:\.\d+)?$/.test(stripped)) {
        coercedVal = Number(stripped);
      }
    }
    if (paramMeta.valueType === 'number' && typeof coercedVal === 'number' && Number.isFinite(coercedVal)) {
      if (
        (paramMeta.min !== undefined && coercedVal < paramMeta.min) ||
        (paramMeta.max !== undefined && coercedVal > paramMeta.max)
      ) {
        warnings.push({
          code: 'param_out_of_range',
          severity: 'warning',
          field: 'parameterPatchJson',
          message: `${paramMeta.labelVi} (${coercedVal}${paramMeta.unit ? ` ${paramMeta.unit}` : ''}) nằm ngoài khoảng khuyến nghị [${paramMeta.min ?? '…'}..${paramMeta.max ?? '…'}].`,
        });
      }
    }
    normalizedPatch[mappedKey] = coercedVal;
  }

  // Merge structured hardwareFlags into underscore spec metadata (supporting clean removal on edit)
  const hf = input.hardwareFlags;
  if (hf) {
    if (hf.requiresEnclosure !== undefined) {
      if (hf.requiresEnclosure) normalizedPatch._requiresEnclosure = true;
      else delete normalizedPatch._requiresEnclosure;
    }
    if (hf.requiresHardenedNozzle !== undefined) {
      if (hf.requiresHardenedNozzle) normalizedPatch._requiresHardenedNozzle = true;
      else delete normalizedPatch._requiresHardenedNozzle;
    }
    if (hf.forbidAms !== undefined) {
      if (hf.forbidAms) normalizedPatch._forbidAms = true;
      else delete normalizedPatch._forbidAms;
    }
    if (hf.forbiddenMaterials !== undefined) {
      if (hf.forbiddenMaterials.length > 0) {
        normalizedPatch._forbiddenMaterials = dedupeStrings(
          hf.forbiddenMaterials.map(
            (m) => MATERIAL_ALIASES[m.trim().toUpperCase()] ?? m.trim().toUpperCase(),
          ),
        );
      } else {
        delete normalizedPatch._forbiddenMaterials;
      }
    }
    if (hf.warning !== undefined) {
      if (hf.warning.trim()) normalizedPatch._warning = hf.warning.trim();
      else delete normalizedPatch._warning;
    }
    if (hf.machineScope !== undefined) {
      if (hf.machineScope.trim()) normalizedPatch._machineScope = hf.machineScope.trim();
      else delete normalizedPatch._machineScope;
    }
  }

  // Determine template & entryType
  const template: KnowledgeTemplateId =
    input.template ??
    inferKnowledgeTemplate({
      entryType: input.entryType ?? 'tip_advice',
      parameterPatchJson: normalizedPatch,
      appliesToMaterials: finalMaterials,
      appliesToModels: finalModels,
    });
  const sourceUrl = input.sourceUrl?.trim() ? input.sourceUrl.trim() : null;
  const entryType = resolveTemplateEntryType(template, input.entryType, sourceUrl);

  // Stamp Spec v1 envelope metadata cleanly
  normalizedPatch._specVersion = KNOWLEDGE_SPEC_VERSION;
  normalizedPatch._template = template;
  if (input.sourceKind) normalizedPatch._sourceKind = input.sourceKind;
  if (input.sourceRef?.trim()) normalizedPatch._sourceRef = input.sourceRef.trim();
  if (opts?.aiGenerated) normalizedPatch._aiGenerated = true;

  // 6. Hardware coherence safety check: ABS/ASA/PC/PA-CF listed alongside open-frame models
  const hasHighTempOnlyMat = finalMaterials.some((code) => {
    const m = MATERIAL_BY_CODE.get(code);
    return m?.enclosedOnly === true;
  });
  const hasOnlyHighTempMats =
    finalMaterials.length > 0 &&
    finalMaterials.every((code) => MATERIAL_BY_CODE.get(code)?.enclosedOnly === true);
  const openFrameSelected = finalModels.filter((m) => MODEL_BY_SLUG.get(m)?.enclosed === false);
  if (
    hasHighTempOnlyMat &&
    hasOnlyHighTempMats &&
    openFrameSelected.length > 0 &&
    template === 'filament_spec'
  ) {
    warnings.push({
      code: 'open_frame_high_temp_conflict',
      severity: 'warning',
      field: 'appliesToModels',
      message: `Vật liệu buồng kín (${finalMaterials.join(', ')}) đang gắn cùng máy khung hở (${openFrameSelected.join(', ')}). Nên bỏ máy khung hở khỏi phạm vi áp dụng.`,
    });
  }

  // Auto-generate crisp 1-line summary if omitted
  let summary = input.summary.trim();
  if (!summary) {
    const firstNonHeading = input.content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('---'));
    if (firstNonHeading) {
      summary = firstNonHeading
        .replace(/^[-*>\d.]+\s*/, '')
        .replace(/\*\*/g, '')
        .slice(0, 220);
    }
  }

  const trustLevel: KnowledgeTrustLevelValue =
    opts?.forceTrustLevel ?? input.trustLevel ?? opts?.defaultTrustLevel ?? 'unverified';

  return {
    template,
    entryType,
    title,
    summary,
    content: input.content.trim(),
    sourceUrl,
    authorCredit: input.authorCredit.trim(),
    appliesToBrands: finalBrands,
    appliesToModels: finalModels,
    appliesToMaterials: finalMaterials,
    defectTags: finalTags,
    parameterPatchJson: Object.keys(normalizedPatch).length > 0 ? normalizedPatch : null,
    trustLevel,
    warnings,
  };
}

// ==================== MARKDOWN FRONTMATTER & JSON BUNDLE PARSER ====================

function parseInlineYamlValue(raw: string): unknown {
  const s = raw.trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((part) => {
        const p = part.trim();
        if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
          return p.slice(1, -1);
        }
        return p;
      })
      .filter(Boolean);
  }
  return s;
}

function parseSimpleYamlFrontmatter(yamlBlock: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = yamlBlock.replace(/\r\n/g, '\n').split('\n');
  let currentParent: string | null = null;
  let currentMode: 'object' | 'array' | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const isIndented = /^\s{2,}/.test(rawLine);
    if (isIndented && currentParent) {
      if (trimmed.startsWith('- ')) {
        const arr = Array.isArray(out[currentParent]) ? (out[currentParent] as unknown[]) : [];
        arr.push(parseInlineYamlValue(trimmed.slice(2)));
        out[currentParent] = arr;
        currentMode = 'array';
        continue;
      }
      const subColon = trimmed.indexOf(':');
      if (subColon > 0) {
        const subKey = trimmed.slice(0, subColon).trim();
        const subVal = parseInlineYamlValue(trimmed.slice(subColon + 1));
        const obj =
          currentMode === 'object' && out[currentParent] && typeof out[currentParent] === 'object'
            ? (out[currentParent] as Record<string, unknown>)
            : {};
        obj[subKey] = subVal;
        out[currentParent] = obj;
        currentMode = 'object';
        continue;
      }
    }

    currentParent = null;
    currentMode = null;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    if (!rest) {
      currentParent = key;
      out[key] = {};
      currentMode = 'object';
    } else {
      out[key] = parseInlineYamlValue(rest);
    }
  }
  return out;
}

function toStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function coerceRawObjectToImportItem(raw: Record<string, unknown>): Record<string, unknown> {
  const paramsRaw =
    (raw.parameterPatchJson as Record<string, unknown> | undefined) ??
    (raw.params as Record<string, unknown> | undefined) ??
    (raw.parameters as Record<string, unknown> | undefined) ??
    null;

  const hardwareFlags: Record<string, unknown> = {
    ...((raw.hardwareFlags as Record<string, unknown> | undefined) ?? {}),
  };
  if (typeof raw.requiresEnclosure === 'boolean') hardwareFlags.requiresEnclosure = raw.requiresEnclosure;
  if (typeof raw.requiresHardenedNozzle === 'boolean') {
    hardwareFlags.requiresHardenedNozzle = raw.requiresHardenedNozzle;
  }
  if (typeof raw.forbidAms === 'boolean') hardwareFlags.forbidAms = raw.forbidAms;
  if (raw.forbiddenMaterials !== undefined) {
    hardwareFlags.forbiddenMaterials = toStringArray(raw.forbiddenMaterials);
  }
  if (typeof raw.warning === 'string' && raw.warning.trim()) hardwareFlags.warning = raw.warning.trim();
  if (typeof raw.machineScope === 'string' && raw.machineScope.trim()) {
    hardwareFlags.machineScope = raw.machineScope.trim();
  }

  return {
    template: raw.template,
    entryType: raw.entryType ?? raw.type,
    kicker: raw.kicker,
    title: raw.title,
    summary: raw.summary ?? '',
    content: raw.content,
    sourceUrl: raw.sourceUrl ?? raw.url ?? null,
    authorCredit: raw.authorCredit ?? raw.author ?? raw.source ?? '',
    sourceKind: raw.sourceKind,
    sourceRef: raw.sourceRef,
    appliesToBrands: toStringArray(raw.appliesToBrands ?? raw.brands),
    appliesToModels: toStringArray(raw.appliesToModels ?? raw.models),
    appliesToMaterials: toStringArray(raw.appliesToMaterials ?? raw.materials),
    defectTags: toStringArray(raw.defectTags ?? raw.tags),
    parameterPatchJson: paramsRaw,
    hardwareFlags: Object.keys(hardwareFlags).length > 0 ? hardwareFlags : undefined,
    trustLevel: raw.trustLevel ?? raw.trust,
  };
}

/**
 * Parses a Spec v1 Markdown Frontmatter document (or multi-document stream separated by `===`
 * or consecutive `---` frontmatter blocks) into raw item objects ready for Zod validation.
 */
export function parseMarkdownKnowledgeBundle(rawMarkdown: string): Array<Record<string, unknown>> {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // Split multi-doc bundles separated by an explicit `===` divider line, or handle single frontmatter doc
  const chunks = normalized
    .split(/\n===\n/)
    .map((c) => c.trim())
    .filter(Boolean);
  const results: Array<Record<string, unknown>> = [];

  for (const chunk of chunks) {
    const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(chunk);
    if (fmMatch) {
      const meta = parseSimpleYamlFrontmatter(fmMatch[1]);
      const body = fmMatch[2].trim();
      results.push(
        coerceRawObjectToImportItem({
          ...meta,
          content: body || (typeof meta.summary === 'string' ? meta.summary : ''),
        }),
      );
    } else {
      // Fallback: plain Markdown starting with `# Title`
      const lines = chunk.split('\n');
      const heading = /^#\s+(.+)$/.exec(lines[0]?.trim() ?? '');
      const title = heading ? heading[1].trim() : lines[0]?.trim().slice(0, 120) || 'Tài liệu nhập nhanh';
      const body = heading ? lines.slice(1).join('\n').trim() : chunk;
      results.push(
        coerceRawObjectToImportItem({
          template: 'quick_note',
          title,
          content: body || title,
        }),
      );
    }
  }

  return results;
}

export function parseKnowledgeImportPayload(opts: {
  format?: 'auto' | 'json' | 'markdown';
  rawText?: string;
  entries?: unknown[];
}): {
  detectedFormat: 'json' | 'markdown';
  items: Array<Record<string, unknown>>;
} {
  if (Array.isArray(opts.entries) && opts.entries.length > 0) {
    return {
      detectedFormat: 'json',
      items: opts.entries
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
        .map(coerceRawObjectToImportItem),
    };
  }

  const text = (opts.rawText ?? '').trim();
  if (!text) return { detectedFormat: 'json', items: [] };

  const tryJson =
    opts.format === 'json' || (opts.format !== 'markdown' && (text.startsWith('{') || text.startsWith('[')));

  if (tryJson) {
    const parsed = JSON.parse(text) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : parsed && typeof parsed === 'object'
          ? [parsed]
          : [];
    return {
      detectedFormat: 'json',
      items: rawList
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
        .map(coerceRawObjectToImportItem),
    };
  }

  return {
    detectedFormat: 'markdown',
    items: parseMarkdownKnowledgeBundle(text),
  };
}

/**
 * Generates the complete Knowledge Spec v1 Schema payload served by
 * `GET /api/dataset/knowledge/schema` and `get_knowledge_spec` Agent Tool.
 */
export function buildKnowledgeSpecCatalog(suggestedDefectTags: readonly string[]) {
  const exampleMarkdown = `---
template: filament_spec
kicker: CAILAB PETG
title: Thông số in CAILAB PETG tiêu chuẩn 0.4mm
summary: Vòi 235°C, bàn 75°C, quạt 30–60%, sấy 60–65°C trong 6–8h.
author: CAILAB Datasheet
sourceKind: datasheet_image
brands: [bambu, elegoo, anycubic]
models: [a1, cc1, kobra-x]
materials: [PETG]
tags: [stringing]
trust: unverified
params:
  nozzle_temperature: 235
  hot_plate_temp: 75
  fan_min_speed: 30
  fan_max_speed: 60
  drying_temp_c: 65
  drying_hours: 6
---
## Bảng thông số khuyến nghị (vòi 0.4 mm)
| Mục | Giá trị khuyến nghị | Ghi chú |
| --- | --- | --- |
| Đầu phun | 230–240°C (chuẩn 235°C) | Hạ 5°C nếu kéo tơ |
| Bàn nhiệt | 70–80°C (chuẩn 75°C) | Dùng keo thỏi trên Smooth PEI |
| Quạt làm mát | 30–60% | Tắt lớp đầu |
| Sấy nhựa | 60–65°C · 6–8 giờ | Bắt buộc nếu nghe tiếng nổ lách tách |`;

  const exampleJson = {
    specVersion: KNOWLEDGE_SPEC_VERSION,
    entries: [
      {
        template: 'filament_spec',
        kicker: 'CAILAB PETG',
        title: 'Thông số in CAILAB PETG tiêu chuẩn 0.4mm',
        summary: 'Vòi 235°C, bàn 75°C, quạt 30–60%, sấy 60–65°C trong 6–8h.',
        authorCredit: 'CAILAB Datasheet',
        sourceKind: 'datasheet_image',
        appliesToBrands: ['bambu', 'elegoo', 'anycubic'],
        appliesToModels: ['a1', 'cc1', 'kobra-x'],
        appliesToMaterials: ['PETG'],
        defectTags: ['stringing'],
        parameterPatchJson: {
          nozzle_temperature: 235,
          hot_plate_temp: 75,
          fan_min_speed: 30,
          fan_max_speed: 60,
          drying_temp_c: 65,
          drying_hours: 6,
        },
        content:
          '## Bảng thông số khuyến nghị (vòi 0.4 mm)\n- Nhiệt đầu phun: `235°C`\n- Nhiệt bàn: `75°C`\n- Quạt làm mát: `30–60%`\n- Sấy nhựa: `60–65°C` trong `6–8h` trước khi in.',
      },
    ],
  };

  return {
    specVersion: KNOWLEDGE_SPEC_VERSION,
    trustLevels: [
      {
        value: 'unverified',
        labelVi: 'Chờ duyệt (Nháp)',
        labelEn: 'Pending Review (Draft)',
        engineEffectVi: 'Chưa dùng trong bộ chẩn đoán G-code. Chờ chủ xưởng kiểm tra & duyệt.',
        engineEffectEn: 'Inactive in G-code analyzer until reviewed and approved by operator.',
      },
      {
        value: 'community',
        labelVi: 'Tham khảo',
        labelEn: 'Reference / Community',
        engineEffectVi: 'Hiển thị gợi ý đọc thêm & cho AI tra cứu, KHÔNG tự sửa thông số in.',
        engineEffectEn: 'Shown as read-only reference and AI context; never overrides print parameters.',
      },
      {
        value: 'factory_verified',
        labelVi: 'Chuẩn xưởng',
        labelEn: 'Factory Verified',
        engineEffectVi: 'Kích hoạt Tầng 1–2: tự phát cảnh báo phần cứng & đề xuất patch thông số an toàn.',
        engineEffectEn:
          'Active in Tier 1–2 engine: triggers hardware safety alerts & safe parameter patches.',
      },
    ],
    templates: KNOWLEDGE_TEMPLATES,
    brands: KNOWLEDGE_BRANDS,
    models: KNOWLEDGE_MODELS,
    materials: KNOWLEDGE_MATERIALS,
    parameters: KNOWLEDGE_PARAM_CATALOG,
    suggestedDefectTags: [...suggestedDefectTags],
    examples: {
      markdown: exampleMarkdown,
      json: exampleJson,
    },
  };
}
