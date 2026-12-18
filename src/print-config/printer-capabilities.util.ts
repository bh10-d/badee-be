export interface PrinterCapabilityProfile {
  brand: string;
  model: string;
  tag: string;
  kinematics: 'corexy' | 'i3';
  maxAccelMmS2: number;
  maxVolumetricMm3S: number;
  hasChamberControl: boolean;
  hasAuxFan: boolean;
  hasAirFiltration: boolean;
  hasBedExcludeArea: boolean;
  hasFirstLayerScan: boolean;
  hasFilamentCutter: boolean;
}

export interface BrandSchemaFilter {
  process: string[];
  filament: string[];
  printer: string[];
  totalHidden: number;
}

/**
 * Single Source of Truth hardware capability matrix across brands/models.
 */
export function getPrinterCapabilityProfile(
  brand?: string | null,
  model?: string | null,
): PrinterCapabilityProfile {
  const b = (brand ?? 'elegoo').toLowerCase().trim();
  const m = (model ?? '').toLowerCase().trim();

  if (b === 'anycubic' || m.includes('kobra')) {
    return {
      brand: 'anycubic',
      model: m || 'kobra-x',
      tag: 'KOBRA-X',
      kinematics: 'i3',
      maxAccelMmS2: 10000,
      maxVolumetricMm3S: 13,
      hasChamberControl: false,
      hasAuxFan: false,
      hasAirFiltration: false,
      hasBedExcludeArea: false,
      hasFirstLayerScan: false,
      hasFilamentCutter: true,
    };
  }
  if (b === 'bambu' || m === 'a1' || m === 'a1-mini') {
    const isASeries = m === 'a1' || m === 'a1-mini' || m === 'a2l';
    const isHeatedChamber = m === 'x1e' || m === 'x2d' || m.startsWith('h2') || m.startsWith('h3');
    return {
      brand: 'bambu',
      model: m || 'a1',
      tag: `BAMBU-${(m || 'a1').toUpperCase()}`,
      kinematics: isASeries ? 'i3' : 'corexy',
      maxAccelMmS2: m === 'a1' || m === 'a2l' ? 12000 : 20000,
      maxVolumetricMm3S: m.startsWith('h') ? 32 : 22,
      hasChamberControl: isHeatedChamber,
      hasAuxFan: !isASeries && m !== 'p1p',
      hasAirFiltration: !isASeries && m !== 'p1p',
      hasBedExcludeArea: !isASeries,
      hasFirstLayerScan: m === 'x1' || m === 'x1c' || m === 'x1e',
      hasFilamentCutter: true,
    };
  }
  if (b === 'elegoo') {
    const isCc2 = m === 'cc2';
    const modelTag = isCc2 ? 'ELEGOO-CC2' : 'ELEGOO-CC1';
    return {
      brand: 'elegoo',
      model: m || 'cc1',
      tag: modelTag,
      kinematics: 'corexy',
      maxAccelMmS2: 20000,
      maxVolumetricMm3S: 28,
      hasChamberControl: isCc2,
      hasAuxFan: true,
      hasAirFiltration: true,
      hasBedExcludeArea: true,
      hasFirstLayerScan: true,
      hasFilamentCutter: false,
    };
  }
  if (b === 'flashforge' || m.includes('creator-5')) {
    const isPro = m !== 'creator-5';
    return {
      brand: 'flashforge',
      model: m || 'creator-5-pro',
      tag: isPro ? 'FLASHFORGE-CREATOR-5-PRO' : 'FLASHFORGE-CREATOR-5',
      kinematics: 'corexy',
      maxAccelMmS2: 30000,
      maxVolumetricMm3S: 32,
      hasChamberControl: isPro,
      hasAuxFan: true,
      hasAirFiltration: isPro,
      hasBedExcludeArea: false,
      hasFirstLayerScan: false,
      hasFilamentCutter: false,
    };
  }
  return {
    brand: b,
    model: m || 'generic',
    tag: `${b}-${m || 'generic'}`.toUpperCase(),
    kinematics: 'i3',
    maxAccelMmS2: 10000,
    maxVolumetricMm3S: 18,
    hasChamberControl: false,
    hasAuxFan: false,
    hasAirFiltration: false,
    hasBedExcludeArea: false,
    hasFirstLayerScan: false,
    hasFilamentCutter: false,
  };
}

export function getBrandSchemaFilter(cap: PrinterCapabilityProfile): BrandSchemaFilter {
  const process = new Set<string>();
  const filament = new Set<string>();
  const printer = new Set<string>();

  if (!cap.hasChamberControl) {
    printer.add('support_chamber_temp_control');
    printer.add('extruder_clearance_height_to_lid');
    filament.add('activate_chamber_temp_control');
    filament.add('chamber_temperature');
    filament.add('chamber_minimal_temperature');
  }
  if (!cap.hasAuxFan) {
    printer.add('auxiliary_fan');
    filament.add('additional_cooling_fan_speed');
  }
  if (!cap.hasAirFiltration) {
    printer.add('support_air_filtration');
    filament.add('activate_air_filtration');
    filament.add('activate_air_filtration_during_print');
    filament.add('during_print_exhaust_fan_speed');
    filament.add('activate_air_filtration_on_completion');
    filament.add('complete_print_exhaust_fan_speed');
  }
  if (!cap.hasBedExcludeArea) {
    for (const k of [
      'bed_exclude_area',
      'bed_mesh_min',
      'bed_mesh_max',
      'bed_mesh_probe_distance',
      'adaptive_bed_mesh_margin',
      'input_shaping_emit',
      'input_shaping_type',
      'input_shaping_freq_x',
      'input_shaping_freq_y',
      'input_shaping_damp_x',
      'input_shaping_damp_y',
    ]) {
      printer.add(k);
    }
  }
  if (!cap.hasFirstLayerScan) {
    printer.add('scan_first_layer');
    printer.add('wrapping_detection_gcode');
    process.add('enable_wrapping_detection');
  }
  if (!cap.hasFilamentCutter) {
    printer.add('long_retractions_when_cut');
    printer.add('retraction_distances_when_cut');
    filament.add('filament_long_retractions_when_cut');
    filament.add('filament_retraction_distances_when_cut');
    filament.add('long_retractions_when_ec');
    filament.add('retraction_distances_when_ec');
  }

  return {
    process: Array.from(process),
    filament: Array.from(filament),
    printer: Array.from(printer),
    totalHidden: process.size + filament.size + printer.size,
  };
}

export function parseGcodeTargetStamp(gcodeText: string): {
  brand: string | null;
  model: string | null;
} {
  let brand: string | null = null;
  let model: string | null = null;
  const head = gcodeText.slice(0, 6144).split(/\r?\n/);
  for (const line of head) {
    if (!line.startsWith(';')) continue;
    const bMatch = /^;\s*badee_target_brand\s*=\s*([a-z0-9_-]+)/i.exec(line);
    if (bMatch) brand = bMatch[1].toLowerCase();
    const mMatch = /^;\s*badee_target_model\s*=\s*([a-z0-9_-]+)/i.exec(line);
    if (mMatch) model = mMatch[1].toLowerCase();
    if (brand && model) break;
  }
  return { brand, model };
}
