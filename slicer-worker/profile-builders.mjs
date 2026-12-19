import * as fs from 'fs/promises';
import { getMachineStartEndGcode } from './gcode-templates.mjs';

export function buildPrusaIni(payload) {
  const s = payload.settings || {};
  const vol = payload.buildVolumeMm || { x: 250, y: 250, z: 250 };
  const brandLower = String(payload.printerBrand || '').toLowerCase();
  const isAnycubic =
    brandLower === 'anycubic' ||
    String(payload.printerModel || '')
      .toLowerCase()
      .includes('kobra');
  const layerH = Math.max(0.06, Math.min(0.32, Number(s.layerHeightMm) || 0.2));
  const firstLayerH = Math.max(0.12, Math.min(0.32, Number(s.firstLayerHeightMm) || 0.2));
  const walls = Math.max(1, Math.min(8, Math.round(Number(s.wallLoops) || 2)));
  const topLayers = Math.max(2, Math.min(10, Math.round(Number(s.topShellLayers) || 4)));
  const bottomLayers = Math.max(2, Math.min(10, Math.round(Number(s.bottomShellLayers) || 3)));
  const infillPct = Math.max(0, Math.min(100, Math.round(Number(s.infillPercent ?? 15) || 0)));
  const patternMap = {
    gyroid: 'gyroid',
    grid: 'grid',
    cubic: 'cubic',
    triangles: 'triangles',
    rectilinear: 'rectilinear',
  };
  const infillPattern = patternMap[s.infillPattern] || 'gyroid';
  const nozzleTemp = Math.max(
    170,
    Math.min(320, Math.round(Number(s.nozzleTemp) || (isAnycubic ? 205 : 210))),
  );
  const bedTemp = Math.max(0, Math.min(120, Math.round(Number(s.bedTemp ?? 60) || 0)));
  const speed = Math.max(30, Math.min(350, Math.round(Number(s.printSpeedMmS) || (isAnycubic ? 200 : 150))));
  const fanPct = Math.max(0, Math.min(100, Math.round(Number(s.fanSpeedPercent ?? 100) || 0)));
  const supportOn = Boolean(s.supportEnabled);
  const supportStyle = s.supportType === 'normal' ? 'grid' : 'organic';
  const overhangDeg = Math.max(25, Math.min(70, Math.round(Number(s.overhangThresholdDeg) || 45)));
  const supportBuildPlateOnly = s.supportOnBuildPlateOnly !== false;
  const brimWidth = s.brimType === 'none' ? 0 : Math.max(0, Math.min(15, Number(s.brimWidthMm) || 5));
  const seamMap = { aligned: 'aligned', rear: 'rear', random: 'random', nearest: 'nearest' };
  const seam = seamMap[s.seamPosition] || 'aligned';
  const densityMap = { PLA: 1.24, PETG: 1.27, ABS: 1.04, TPU: 1.21 };
  const density = densityMap[String(s.materialCode || 'PLA').toUpperCase()] || 1.24;

  // Map 90+ extended slicer profile overrides into PrusaSlicer CLI INI
  // Apply per-object override cascade (Global -> Object) when plate has 1 object with overrides
  const rawProcess = s.elegooProfiles?.process || {};
  const objOvMap = s.elegooProfiles?.objectOverrides || {};
  const singleFileOv =
    Array.isArray(payload.files) && payload.files.length === 1
      ? objOvMap[payload.files[0]?.filename] || {}
      : {};
  const ep = { ...rawProcess, ...singleFileOv };
  const ef = s.elegooProfiles?.filament || {};
  const em = s.elegooProfiles?.machine || {};
  const nVal = (obj, k, fb) => {
    const v = obj[k];
    if (v === undefined || v === null || v === '') return fb;
    const num = Number(String(v).replace(/%$/, ''));
    return Number.isFinite(num) ? num : fb;
  };
  const bVal = (obj, k, fb) => {
    const v = obj[k];
    if (v === undefined || v === null) return fb;
    return v === true || v === 'true' || v === '1' || v === 1;
  };

  const nozzleDia = Math.max(0.2, Math.min(1.0, nVal(em, 'nozzle_diameter', 0.4)));
  const firstNozzleTemp = Math.max(
    170,
    Math.min(
      320,
      Math.round(nVal(ef, 'nozzle_temperature_initial_layer', nozzleTemp + (isAnycubic ? 15 : 5))),
    ),
  );
  const firstBedTemp = Math.max(
    0,
    Math.min(120, Math.round(nVal(ef, 'hot_plate_temp_initial_layer', bedTemp))),
  );
  const flowRatio = Math.max(0.7, Math.min(1.25, nVal(ef, 'filament_flow_ratio', isAnycubic ? 0.96 : 0.98)));
  const maxVolSpeed = Math.max(
    2,
    Math.min(isAnycubic ? 15 : 40, nVal(ef, 'filament_max_volumetric_speed', isAnycubic ? 13 : 20)),
  );
  const paVal = Math.max(0, Math.min(0.2, nVal(ef, 'pressure_advance', isAnycubic ? 0.036 : 0.02)));

  const outerWallSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 220 : 350, Math.round(nVal(ep, 'outer_wall_speed', speed * 0.65))),
  );
  const innerWallSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 300 : 350, Math.round(nVal(ep, 'inner_wall_speed', speed))),
  );
  const infillSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 320 : 400, Math.round(nVal(ep, 'sparse_infill_speed', speed * 1.2))),
  );
  const travelSpeed = Math.max(
    50,
    Math.min(isAnycubic ? 350 : 600, Math.round(nVal(ep, 'travel_speed', isAnycubic ? 300 : 400))),
  );
  const firstLayerSpeed = Math.max(
    15,
    Math.min(120, Math.round(nVal(ep, 'initial_layer_speed', isAnycubic ? 45 : 40))),
  );
  const bridgeSpeed = Math.max(15, Math.min(150, Math.round(nVal(ep, 'bridge_speed', 50))));
  const supportSpeed = Math.max(20, Math.min(250, Math.round(nVal(ep, 'support_speed', 120))));
  const retractLen = Math.max(
    0,
    Math.min(
      10,
      nVal(ef, 'filament_retraction_length', nVal(em, 'retraction_length', isAnycubic ? 1.3 : 0.8)),
    ),
  );
  const retractSpd = Math.max(
    10,
    Math.min(100, Math.round(nVal(ef, 'filament_retraction_speed', nVal(em, 'retraction_speed', 30)))),
  );
  const deretractSpd = Math.max(
    10,
    Math.min(
      100,
      Math.round(nVal(ef, 'filament_deretraction_speed', nVal(em, 'deretraction_speed', retractSpd))),
    ),
  );
  const retractMinTravel = Math.max(
    0,
    Math.min(10, nVal(em, 'retraction_minimum_travel', isAnycubic ? 1.0 : 0.8)),
  );
  const retractLayerChange = bVal(em, 'retract_when_changing_layer', true);
  const wipeOn = bVal(em, 'wipe', true);
  const zHop = Math.max(0, Math.min(5, nVal(em, 'z_hop', 0.4)));
  const elefantFoot = Math.max(0, Math.min(1.0, nVal(ep, 'elefant_foot_compensation', 0.15)));
  const xyContour = Math.max(-1, Math.min(1, nVal(ep, 'xy_contour_compensation', 0)));
  const resolution = Math.max(0.005, Math.min(0.2, nVal(ep, 'resolution', 0.012)));
  const wallGen = String(ep.wall_generator || 'classic').toLowerCase() === 'arachne' ? 'arachne' : 'classic';
  const ironingTypeRaw = String(ep.ironing_type || 'no ironing').toLowerCase();
  const ironingOn = ironingTypeRaw !== 'no ironing' && ironingTypeRaw !== '0' && ironingTypeRaw !== '';
  const ironingMode = ironingTypeRaw.includes('all')
    ? 'top'
    : ironingTypeRaw.includes('topmost')
      ? 'topmost'
      : 'top';
  const ironingFlow = Math.max(5, Math.min(50, Math.round(nVal(ep, 'ironing_flow', 10))));
  const ironingSpacing = Math.max(0.05, Math.min(1.0, nVal(ep, 'ironing_spacing', 0.15)));
  const ironingSpeed = Math.max(5, Math.min(120, Math.round(nVal(ep, 'ironing_speed', 30))));
  const fuzzyRaw = String(ep.fuzzy_skin || 'none').toLowerCase();
  const fuzzyMode = fuzzyRaw.includes('all') ? 'all' : fuzzyRaw.includes('contour') ? 'external' : 'none';
  const fuzzyThick = Math.max(0.05, Math.min(2.0, nVal(ep, 'fuzzy_skin_thickness', 0.3)));
  const fuzzyDist = Math.max(0.1, Math.min(5.0, nVal(ep, 'fuzzy_skin_point_distance', 0.8)));
  const raftLayers = Math.max(0, Math.min(10, Math.round(nVal(ep, 'raft_layers', 0))));
  const skirtLoops = Math.max(0, Math.min(10, Math.round(nVal(ep, 'skirt_loops', brimWidth > 0 ? 0 : 1))));
  const skirtDist = Math.max(1, Math.min(20, nVal(ep, 'skirt_distance', 2)));
  const skirtHeight = Math.max(1, Math.min(50, Math.round(nVal(ep, 'skirt_height', 1))));
  const minSkirtLen = Math.max(0, Math.min(500, nVal(ep, 'min_skirt_length', 0)));
  const brimGap = Math.max(0, Math.min(2, nVal(ep, 'brim_object_gap', 0.1)));
  const draftShieldRaw = String(ep.draft_shield || 'disabled').toLowerCase();
  const draftShield =
    draftShieldRaw === 'enabled' ? 'enabled' : draftShieldRaw === 'limited' ? 'limited' : 'disabled';
  const lineWidth = Math.max(0.2, Math.min(1.2, nVal(ep, 'line_width', nozzleDia * 1.05)));
  const outerLineWidth = Math.max(0.2, Math.min(1.2, nVal(ep, 'outer_wall_line_width', lineWidth)));
  const infillLineWidth = Math.max(
    0.2,
    Math.min(1.2, nVal(ep, 'sparse_infill_line_width', lineWidth * 1.05)),
  );
  const solidInfillLineWidth = Math.max(
    0.2,
    Math.min(1.2, nVal(ep, 'internal_solid_infill_line_width', lineWidth)),
  );
  const topInfillLineWidth = Math.max(0.2, Math.min(1.2, nVal(ep, 'top_surface_line_width', lineWidth)));
  const firstLayerLineWidth = Math.max(
    0.2,
    Math.min(1.5, nVal(ep, 'initial_layer_line_width', nozzleDia * 1.25)),
  );
  const supportLineWidth = Math.max(0.2, Math.min(1.2, nVal(ep, 'support_line_width', lineWidth)));
  const spiralVase = bVal(ep, 'spiral_mode', false);
  const adaptiveLayerHeight = bVal(ep, 'adaptive_layer_height', false);
  const topShellThick = Math.max(0, Math.min(5, nVal(ep, 'top_shell_thickness', 0.8)));
  const bottomShellThick = Math.max(0, Math.min(5, nVal(ep, 'bottom_shell_thickness', 0.6)));
  const infillOverlap = Math.max(0, Math.min(50, Math.round(nVal(ep, 'infill_wall_overlap', 15))));
  const fillAngle = Math.max(0, Math.min(180, Math.round(nVal(ep, 'infill_direction', 45))));
  const solidInfillSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 300 : 350, Math.round(nVal(ep, 'internal_solid_infill_speed', innerWallSpeed))),
  );
  const topSurfaceSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 220 : 250, Math.round(nVal(ep, 'top_surface_speed', outerWallSpeed))),
  );
  const gapInfillSpeed = Math.max(
    20,
    Math.min(isAnycubic ? 250 : 300, Math.round(nVal(ep, 'gap_infill_speed', innerWallSpeed))),
  );
  const bridgeFlow = Math.max(0.5, Math.min(1.5, nVal(ep, 'bridge_flow', 1.0)));
  const detectThinWall = bVal(ep, 'detect_thin_wall', false);
  const detectOverhang = bVal(ep, 'detect_overhang_wall', true);
  const avoidCrossing = bVal(ep, 'reduce_crossing_wall', false);
  const ensureVertical = String(ep.ensure_vertical_shell_thickness || 'ensure_all').toLowerCase() !== 'none';
  const wallOrder = String(ep.wall_sequence || 'inner wall/outer wall').toLowerCase();
  const externalFirst = wallOrder.startsWith('outer');
  const supportTopZ = Math.max(0, Math.min(0.6, nVal(ep, 'support_top_z_distance', 0.2)));
  const supportBottomZ = Math.max(0, Math.min(0.6, nVal(ep, 'support_bottom_z_distance', supportTopZ)));
  const supportXyDist = Math.max(0.1, Math.min(2.0, nVal(ep, 'support_object_xy_distance', 0.35)));
  const supportInterfaceLayers = Math.max(
    0,
    Math.min(6, Math.round(nVal(ep, 'support_interface_top_layers', 2))),
  );
  const supportInterfaceSpacing = Math.max(0, Math.min(2.0, nVal(ep, 'support_interface_spacing', 0.5)));
  const supportInterfaceSpeed = Math.max(
    20,
    Math.min(200, Math.round(nVal(ep, 'support_interface_speed', 80))),
  );
  const treeBranchAngle = Math.max(
    15,
    Math.min(75, Math.round(nVal(ep, 'tree_support_branch_angle_organic', 45))),
  );
  const treeTipDia = Math.max(0.4, Math.min(5.0, nVal(ep, 'tree_support_tip_diameter', 0.8)));
  const disableFanFirst = Math.max(0, Math.min(10, Math.round(nVal(ef, 'close_fan_the_first_x_layers', 1))));
  const fullFanLayer = Math.max(
    disableFanFirst,
    Math.min(15, Math.round(nVal(ef, 'full_fan_speed_layer', 3))),
  );
  const minFanPct = Math.max(0, Math.min(100, Math.round(nVal(ef, 'fan_min_speed', fanPct))));
  const maxFanPct = Math.max(minFanPct, Math.min(100, Math.round(nVal(ef, 'fan_max_speed', fanPct))));
  const bridgeFanPct = Math.max(0, Math.min(100, Math.round(nVal(ef, 'overhang_fan_speed', 100))));
  const slowdownLayerTime = Math.max(0, Math.min(60, Math.round(nVal(ef, 'slow_down_layer_time', 6))));
  const minPrintSpeed = Math.max(5, Math.min(100, Math.round(nVal(ef, 'slow_down_min_speed', 20))));
  const enablePA = bVal(ef, 'enable_pressure_advance', true);
  const outerWallAccel = Math.max(
    500,
    Math.min(
      isAnycubic ? 5000 : 20000,
      Math.round(nVal(ep, 'outer_wall_acceleration', isAnycubic ? 3500 : 5000)),
    ),
  );
  const topPatternMap = {
    monotonic: 'monotonic',
    monotonicline: 'monotoniclines',
    rectilinear: 'rectilinear',
    concentric: 'concentric',
    hilbertcurve: 'hilbertcurve',
    archimedeanchords: 'archimedeanchords',
  };
  const topPattern =
    topPatternMap[String(ep.top_surface_pattern || 'monotonic').toLowerCase()] || 'monotonic';
  const bottomPattern =
    topPatternMap[String(ep.bottom_surface_pattern || 'monotonic').toLowerCase()] || 'monotonic';

  // Kinematic & acceleration limits matched per machine architecture (Cartesian bedslinger vs CoreXY)
  // For Anycubic Kobra X, enforce strict hardware caps so Elegoo CoreXY profiles can never shake loose the toolhead cover.
  const defaultAccelVal = Math.max(
    500,
    Math.min(
      isAnycubic ? 6500 : 20000,
      Math.round(nVal(ep, 'default_acceleration', isAnycubic ? 5000 : 8000)),
    ),
  );
  const innerWallAccel = Math.max(
    500,
    Math.min(
      isAnycubic ? 5000 : 20000,
      Math.round(nVal(ep, 'inner_wall_acceleration', isAnycubic ? 4000 : 6000)),
    ),
  );
  const infillAccel = Math.max(
    500,
    Math.min(
      isAnycubic ? 6500 : 20000,
      Math.round(nVal(ep, 'sparse_infill_acceleration', isAnycubic ? 5000 : 8000)),
    ),
  );
  const bridgeAccel = Math.max(
    500,
    Math.min(
      isAnycubic ? 3500 : 20000,
      Math.round(nVal(ep, 'bridge_acceleration', isAnycubic ? 2500 : 4000)),
    ),
  );
  const firstLayerAccel = Math.max(
    300,
    Math.min(
      isAnycubic ? 1500 : 10000,
      Math.round(nVal(ep, 'initial_layer_acceleration', isAnycubic ? 1000 : 3000)),
    ),
  );
  const maxAccelX = Math.max(
    1000,
    Math.min(
      isAnycubic ? 10000 : 20000,
      Math.round(nVal(em, 'machine_max_acceleration_x', isAnycubic ? 10000 : 20000)),
    ),
  );
  const maxAccelY = Math.max(
    1000,
    Math.min(
      isAnycubic ? 10000 : 20000,
      Math.round(nVal(em, 'machine_max_acceleration_y', isAnycubic ? 10000 : 20000)),
    ),
  );
  const maxAccelZ = Math.max(
    200,
    Math.min(
      isAnycubic ? 1000 : 5000,
      Math.round(nVal(em, 'machine_max_acceleration_z', isAnycubic ? 1000 : 500)),
    ),
  );
  const maxAccelE = Math.max(
    1000,
    Math.min(
      isAnycubic ? 6500 : 20000,
      Math.round(nVal(em, 'machine_max_acceleration_e', isAnycubic ? 6500 : 10000)),
    ),
  );
  const maxAccelExt = Math.max(
    1000,
    Math.min(
      isAnycubic ? 6500 : 20000,
      Math.round(nVal(em, 'machine_max_acceleration_extruding', isAnycubic ? 6500 : 20000)),
    ),
  );
  const maxAccelRet = Math.max(
    1000,
    Math.min(
      isAnycubic ? 6500 : 20000,
      Math.round(nVal(em, 'machine_max_acceleration_retracting', isAnycubic ? 6500 : 10000)),
    ),
  );
  const maxSpeedX = Math.max(
    100,
    Math.min(isAnycubic ? 450 : 600, Math.round(nVal(em, 'machine_max_speed_x', isAnycubic ? 450 : 500))),
  );
  const maxSpeedY = Math.max(
    100,
    Math.min(isAnycubic ? 450 : 600, Math.round(nVal(em, 'machine_max_speed_y', isAnycubic ? 450 : 500))),
  );
  const maxSpeedZ = Math.max(
    5,
    Math.min(isAnycubic ? 12 : 50, Math.round(nVal(em, 'machine_max_speed_z', isAnycubic ? 12 : 20))),
  );
  const maxSpeedE = Math.max(
    30,
    Math.min(300, Math.round(nVal(em, 'machine_max_speed_e', isAnycubic ? 250 : 120))),
  );
  const maxJerkX = Math.max(
    3,
    Math.min(30, Math.round(nVal(em, 'machine_max_jerk_x', isAnycubic ? 20 : 10))),
  );
  const maxJerkY = Math.max(
    3,
    Math.min(30, Math.round(nVal(em, 'machine_max_jerk_y', isAnycubic ? 20 : 10))),
  );
  const maxJerkZ = Math.max(1, Math.min(30, Math.round(nVal(em, 'machine_max_jerk_z', isAnycubic ? 20 : 3))));
  const maxJerkE = Math.max(0.5, Math.min(10, nVal(em, 'machine_max_jerk_e', isAnycubic ? 1 : 2.5)));

  const { start, end } = getMachineStartEndGcode(
    payload.printerBrand,
    payload.printerModel,
    nozzleTemp,
    bedTemp,
    {
      buildVolumeMm: vol,
      firstNozzleTemp,
      firstBedTemp,
      materialCode: s.materialCode || 'PLA',
      enablePressureAdvance: enablePA,
      outerWallAccel,
      maxVolSpeed,
      slotIndex: payload.slotIndex ?? 0,
      totalSlots: payload.totalSlots ?? 1,
      maxAccelX,
      maxAccelY,
      maxAccelZ,
      maxAccelE,
      maxSpeedX,
      maxSpeedY,
      maxSpeedZ,
      maxSpeedE,
      printAccel: maxAccelExt,
      travelAccel: Math.max(maxAccelX, maxAccelY),
      jerkX: maxJerkX,
      jerkY: maxJerkY,
      jerkZ: maxJerkZ,
      jerkE: maxJerkE,
      pressureAdvance: paVal,
    },
  );

  return [
    `gcode_flavor = ${isAnycubic ? 'marlin2' : 'klipper'}`,
    `bed_shape = 0x0,${vol.x}x0,${vol.x}x${vol.y},0x${vol.y}`,
    `max_print_height = ${vol.z}`,
    `nozzle_diameter = ${nozzleDia}`,
    `filament_diameter = 1.75`,
    `filament_density = ${density}`,
    `extrusion_multiplier = ${flowRatio}`,
    `max_volumetric_speed = ${maxVolSpeed}`,
    `use_relative_e_distances = 1`,
    `layer_height = ${layerH}`,
    `first_layer_height = ${firstLayerH}`,
    `variable_layer_height = ${adaptiveLayerHeight ? 1 : 0}`,
    `extrusion_width = ${lineWidth}`,
    `external_perimeter_extrusion_width = ${outerLineWidth}`,
    `infill_extrusion_width = ${infillLineWidth}`,
    `solid_infill_extrusion_width = ${solidInfillLineWidth}`,
    `top_infill_extrusion_width = ${topInfillLineWidth}`,
    `first_layer_extrusion_width = ${firstLayerLineWidth}`,
    `support_material_extrusion_width = ${supportLineWidth}`,
    `perimeter_generator = ${wallGen}`,
    `perimeters = ${walls}`,
    `spiral_vase = ${spiralVase ? 1 : 0}`,
    `top_solid_layers = ${topLayers}`,
    `bottom_solid_layers = ${bottomLayers}`,
    `top_solid_min_thickness = ${topShellThick}`,
    `bottom_solid_min_thickness = ${bottomShellThick}`,
    `top_fill_pattern = ${topPattern}`,
    `bottom_fill_pattern = ${bottomPattern}`,
    `fill_density = ${infillPct}%`,
    `fill_pattern = ${infillPattern}`,
    `fill_angle = ${fillAngle}`,
    `infill_overlap = ${infillOverlap}%`,
    `seam_position = ${seam}`,
    `elefant_foot_compensation = ${elefantFoot}`,
    `xy_size_compensation = ${xyContour}`,
    `resolution = ${resolution}`,
    `thin_walls = ${detectThinWall ? 1 : 0}`,
    `overhangs = ${detectOverhang ? 1 : 0}`,
    `avoid_crossing_perimeters = ${avoidCrossing ? 1 : 0}`,
    `ensure_vertical_shell_thickness = ${ensureVertical ? 1 : 0}`,
    `external_perimeters_first = ${externalFirst ? 1 : 0}`,
    `bridge_flow_ratio = ${bridgeFlow}`,
    `ironing = ${ironingOn ? 1 : 0}`,
    `ironing_type = ${ironingMode}`,
    `ironing_flowrate = ${ironingFlow}%`,
    `ironing_spacing = ${ironingSpacing}`,
    `ironing_speed = ${ironingSpeed}`,
    `fuzzy_skin = ${fuzzyMode}`,
    `fuzzy_skin_thickness = ${fuzzyThick}`,
    `fuzzy_skin_point_dist = ${fuzzyDist}`,
    `temperature = ${nozzleTemp}`,
    `first_layer_temperature = ${firstNozzleTemp}`,
    `bed_temperature = ${bedTemp}`,
    `first_layer_bed_temperature = ${firstBedTemp}`,
    `perimeter_speed = ${innerWallSpeed}`,
    `external_perimeter_speed = ${outerWallSpeed}`,
    `infill_speed = ${infillSpeed}`,
    `solid_infill_speed = ${solidInfillSpeed}`,
    `top_solid_infill_speed = ${topSurfaceSpeed}`,
    `gap_fill_speed = ${gapInfillSpeed}`,
    `travel_speed = ${travelSpeed}`,
    `first_layer_speed = ${firstLayerSpeed}`,
    `bridge_speed = ${bridgeSpeed}`,
    `support_material_speed = ${supportSpeed}`,
    `support_material_interface_speed = ${supportInterfaceSpeed}`,
    `default_acceleration = ${defaultAccelVal}`,
    `perimeter_acceleration = ${innerWallAccel}`,
    `external_perimeter_acceleration = ${outerWallAccel}`,
    `infill_acceleration = ${infillAccel}`,
    `bridge_acceleration = ${bridgeAccel}`,
    `first_layer_acceleration = ${firstLayerAccel}`,
    `machine_max_acceleration_x = ${maxAccelX}`,
    `machine_max_acceleration_y = ${maxAccelY}`,
    `machine_max_acceleration_z = ${maxAccelZ}`,
    `machine_max_acceleration_e = ${maxAccelE}`,
    `machine_max_acceleration_extruding = ${maxAccelExt}`,
    `machine_max_acceleration_retracting = ${maxAccelRet}`,
    `machine_max_feedrate_x = ${maxSpeedX}`,
    `machine_max_feedrate_y = ${maxSpeedY}`,
    `machine_max_feedrate_z = ${maxSpeedZ}`,
    `machine_max_feedrate_e = ${maxSpeedE}`,
    `machine_max_jerk_x = ${maxJerkX}`,
    `machine_max_jerk_y = ${maxJerkY}`,
    `machine_max_jerk_z = ${maxJerkZ}`,
    `machine_max_jerk_e = ${maxJerkE}`,
    `cooling = 1`,
    `fan_always_on = ${minFanPct > 0 ? 1 : 0}`,
    `min_fan_speed = ${minFanPct}`,
    `max_fan_speed = ${maxFanPct}`,
    `bridge_fan_speed = ${bridgeFanPct}`,
    `disable_fan_first_layers = ${disableFanFirst}`,
    `full_fan_speed_layer = ${fullFanLayer}`,
    `slowdown_below_layer_time = ${slowdownLayerTime}`,
    `min_print_speed = ${minPrintSpeed}`,
    `retract_length = ${retractLen}`,
    `retract_speed = ${retractSpd}`,
    `deretract_speed = ${deretractSpd}`,
    `retract_before_travel = ${retractMinTravel}`,
    `retract_layer_change = ${retractLayerChange ? 1 : 0}`,
    `wipe = ${wipeOn ? 1 : 0}`,
    `retract_lift = ${zHop}`,
    `support_material = ${supportOn ? 1 : 0}`,
    `support_material_auto = ${supportOn ? 1 : 0}`,
    `support_material_style = ${supportStyle}`,
    `support_material_threshold = ${overhangDeg}`,
    `support_material_buildplate_only = ${supportBuildPlateOnly ? 1 : 0}`,
    `support_material_contact_distance = ${supportTopZ}`,
    `support_material_bottom_contact_distance = ${supportBottomZ}`,
    `support_material_xy_spacing = ${supportXyDist}`,
    `support_material_interface_layers = ${supportInterfaceLayers}`,
    `support_material_interface_spacing = ${supportInterfaceSpacing}`,
    `support_tree_angle = ${treeBranchAngle}`,
    `support_tree_tip_diameter = ${treeTipDia}`,
    `raft_layers = ${raftLayers}`,
    `brim_width = ${brimWidth}`,
    `brim_separation = ${brimGap}`,
    `skirts = ${skirtLoops}`,
    `skirt_distance = ${skirtDist}`,
    `skirt_height = ${skirtHeight}`,
    `min_skirt_length = ${minSkirtLen}`,
    `draft_shield = ${draftShield}`,
    `remaining_times = 1`,
    `thumbnails = ${isAnycubic ? '260x260' : '144x144,260x260'}`,
    `thumbnails_format = PNG`,
    `before_layer_gcode = ;BEFORE_LAYER_CHANGE\\n;[layer_z]\\nG92 E0`,
    `layer_gcode = ${
      isAnycubic
        ? ';AFTER_LAYER_CHANGE'
        : 'SET_PRINT_STATS_INFO TOTAL_LAYER=[total_layer_count] CURRENT_LAYER={layer_num+1}'
    }`,
    `pause_print_gcode = M600`,
    `start_gcode = ${start}`,
    `end_gcode = ${end}`,
    '',
  ].join('\n');
}

/**
 * Formats full 531-parameter OrcaSlicer / ElegooSlicer CLI JSON profiles (`machine.json`, `process.json`, `filament.json`)
 * with proper array coercion and brand-isolated hardware safety caps.
 */
const ORCA_ARRAY_KEYS = new Set([
  // Machine per-extruder / kinematic array keys
  'nozzle_diameter',
  'min_layer_height',
  'max_layer_height',
  'extruder_offset',
  'extruder_colour',
  'default_filament_colour',
  'machine_max_acceleration_x',
  'machine_max_acceleration_y',
  'machine_max_acceleration_z',
  'machine_max_acceleration_e',
  'machine_max_acceleration_extruding',
  'machine_max_acceleration_retracting',
  'machine_max_acceleration_travel',
  'machine_max_speed_x',
  'machine_max_speed_y',
  'machine_max_speed_z',
  'machine_max_speed_e',
  'machine_max_jerk_x',
  'machine_max_jerk_y',
  'machine_max_jerk_z',
  'machine_max_jerk_e',
  'machine_min_extruding_rate',
  'machine_min_travel_rate',
  'retraction_length',
  'retraction_speed',
  'deretraction_speed',
  'retraction_minimum_travel',
  'retract_before_wipe',
  'retract_when_changing_layer',
  'retract_length_toolchange',
  'retract_restart_extra',
  'retract_lift_above',
  'retract_lift_below',
  'retract_lift_enforce',
  'wipe',
  'wipe_distance',
  'z_hop',
  'z_hop_types',
  // Process wipe/prime tower array keys
  'wipe_tower_x',
  'wipe_tower_y',
  'flush_volumes_matrix',
  'flush_volumes_vector',
  // Filament per-spool array keys (complete OrcaSlicer 2.3.0 parity)
  'filament_settings_id',
  'filament_vendor',
  'filament_colour',
  'filament_ids',
  'filament_type',
  'filament_density',
  'filament_diameter',
  'filament_cost',
  'filament_shrink',
  'filament_is_support',
  'filament_soluble',
  'filament_flow_ratio',
  'filament_max_volumetric_speed',
  'filament_retraction_length',
  'filament_retraction_speed',
  'filament_deretraction_speed',
  'filament_retraction_minimum_travel',
  'filament_retract_before_wipe',
  'filament_retract_when_changing_layer',
  'filament_retract_restart_extra',
  'filament_wipe',
  'filament_wipe_distance',
  'filament_z_hop',
  'filament_z_hop_types',
  'filament_start_gcode',
  'filament_end_gcode',
  'filament_long_retractions_when_cut',
  'filament_retraction_distances_when_cut',
  'filament_retract_lift_above',
  'filament_retract_lift_below',
  'filament_retract_lift_enforce',
  'filament_ironing_flow',
  'filament_ironing_spacing',
  'filament_ironing_inset',
  'filament_ironing_speed',
  'nozzle_temperature',
  'nozzle_temperature_initial_layer',
  'nozzle_temperature_range_low',
  'nozzle_temperature_range_high',
  'hot_plate_temp',
  'hot_plate_temp_initial_layer',
  'textured_plate_temp',
  'textured_plate_temp_initial_layer',
  'cool_plate_temp',
  'cool_plate_temp_initial_layer',
  'eng_plate_temp',
  'eng_plate_temp_initial_layer',
  'supertack_plate_temp',
  'supertack_plate_temp_initial_layer',
  'chamber_temperature',
  'chamber_minimal_temperature',
  'activate_chamber_temp_control',
  'activate_air_filtration',
  'during_print_exhaust_fan_speed',
  'complete_print_exhaust_fan_speed',
  'temperature_vitrification',
  'pressure_advance',
  'enable_pressure_advance',
  'fan_min_speed',
  'fan_max_speed',
  'fan_cooling_layer_time',
  'overhang_fan_speed',
  'overhang_fan_threshold',
  'additional_cooling_fan_speed',
  'close_fan_the_first_x_layers',
  'full_fan_speed_layer',
  'slow_down_for_layer_cooling',
  'slow_down_layer_time',
  'slow_down_min_speed',
]);

function normalizeOrcaMap(rawMap, extra = {}) {
  const out = { from: 'system', instantiation: 'true', version: '1.10.0.0', ...extra };
  for (const [k, v] of Object.entries(rawMap || {})) {
    if (v === undefined || v === null) continue;
    // Skip metadata keys controlled by our CLI profile builder
    if (
      k === 'from' ||
      k === 'inherits' ||
      k === 'post_process' ||
      k === 'compatible_printers' ||
      k === 'compatible_printers_condition' ||
      k === 'compatible_prints' ||
      k === 'compatible_prints_condition' ||
      k === 'authoritative_context_id' ||
      k === 'authoritative_registry_digest'
    ) {
      continue;
    }
    // Skip empty strings for non-gcode/non-notes keys so OrcaSlicer CLI validate(true) never rejects "" for numeric/enum fields
    if (v === '' && !k.includes('gcode') && k !== 'notes' && k !== 'printer_notes') {
      continue;
    }
    if (Array.isArray(v)) {
      out[k] = v.map((x) => (typeof x === 'boolean' ? (x ? '1' : '0') : String(x)));
    } else {
      const strVal = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
      if (ORCA_ARRAY_KEYS.has(k)) {
        // Defense-in-depth: if a multi-element Orca array key arrived comma-joined (e.g. "12000,12000"),
        // restore it as a proper JSON array instead of wrapping ["12000,12000"] (which Orca falls back on!).
        out[k] =
          strVal.includes(',') && !/[\s\n]/.test(strVal)
            ? strVal
                .split(',')
                .map((part) => part.trim())
                .filter(Boolean)
            : [strVal];
      } else {
        out[k] = strVal;
      }
    }
  }
  return out;
}

export function buildOrcaProfiles(payload) {
  const s = payload.settings || {};
  const ep = s.elegooProfiles || {};
  const vol = payload.buildVolumeMm || { x: 250, y: 250, z: 250 };
  const brandLower = String(payload.printerBrand || '').toLowerCase();
  const modelLower = String(payload.printerModel || '').toLowerCase();
  const isBambu = brandLower === 'bambu';
  const isFlashForge = brandLower === 'flashforge' || modelLower.includes('creator-5');
  const isAnycubic = !isBambu && !isFlashForge && (brandLower === 'anycubic' || modelLower.includes('kobra'));
  const isCc1Single = brandLower === 'elegoo' && modelLower === 'cc1' && Number(payload.totalSlots || 1) <= 1;
  const isBambuASeries = isBambu && (modelLower === 'a1' || modelLower === 'a1-mini' || modelLower === 'a2l');
  const isBambuCoreXyCutZone =
    isBambu && (modelLower.startsWith('p1') || modelLower.startsWith('p2') || modelLower.startsWith('x1'));
  const machineName = isBambu
    ? `web_bambu_${modelLower.replace(/[^a-z0-9_]/g, '_') || 'a1'}`
    : isFlashForge
      ? `web_flashforge_${modelLower.replace(/[^a-z0-9_]/g, '_') || 'creator_5'}`
      : isAnycubic
        ? 'web_anycubic_kobra_x'
        : 'web_elegoo_cc';

  const objOvMap = ep.objectOverrides || {};
  const singleFileOv =
    Array.isArray(payload.files) && payload.files.length === 1
      ? objOvMap[payload.files[0]?.filename] || {}
      : {};

  // Multi-filament project spools (Phase 1): up to 16 distinct spools for AMS / AMS Lite / ACE Pro / Canvas
  const rawProjectFilaments =
    Array.isArray(s.projectFilaments) && s.projectFilaments.length > 0
      ? s.projectFilaments.slice(0, 16)
      : [
          {
            id: 1,
            name: s.materialCode || 'PLA',
            materialCode: s.materialCode || 'PLA',
            colorHex: '#00AE42',
            nozzleTemp: s.nozzleTemp,
            bedTemp: s.bedTemp,
          },
        ];
  const filamentCount = rawProjectFilaments.length;

  const defaultModelDisplay = isBambu
    ? `Bambu Lab ${String(payload.printerModel || 'A1').toUpperCase()}`
    : isFlashForge
      ? modelLower === 'creator-5' || modelLower === 'creator5'
        ? 'Flashforge Creator 5'
        : `FlashForge ${String(payload.printerModel || 'Creator 5')}`
      : isAnycubic
        ? 'Anycubic Kobra X'
        : 'Elegoo Centauri Carbon';
  const machine = normalizeOrcaMap(ep.machine, {
    type: 'machine',
    name: machineName,
    printer_settings_id: machineName,
  });
  if (!machine.printer_model) machine.printer_model = defaultModelDisplay;
  machine.printable_area = [`0x0`, `${vol.x}x0`, `${vol.x}x${vol.y}`, `0x${vol.y}`];
  machine.printable_height = String(vol.z);
  if (!machine.bed_exclude_area) {
    machine.bed_exclude_area =
      isAnycubic || isFlashForge
        ? []
        : isBambu
          ? isBambuCoreXyCutZone
            ? ['0x0', '18x0', '18x28', '0x28']
            : []
          : ['246x0', '256x0', '256x20', '246x20'];
  }
  // Phase 1.2: Respect Firmware Capability Profile — preserve explicit flavor or default Kobra X to Klipper
  // (matching OEM AnycubicSlicerNext 2.0.0.7: M204 S + EXCLUDE_OBJECT_*; PA translated to M900 K in post-processor).
  if (!machine.gcode_flavor) {
    machine.gcode_flavor = isBambu ? 'marlin' : 'klipper';
  } else if (isBambu && machine.gcode_flavor === 'klipper') {
    machine.gcode_flavor = 'marlin';
  }
  machine.thumbnails = isAnycubic || isBambu ? '260x260' : '144x144';
  if (isBambu || ((isAnycubic || isFlashForge) && filamentCount > 1) || filamentCount > 1) {
    machine.single_extruder_multi_material = '1';
    machine.purge_in_prime_tower = '1';
    machine.enable_filament_ramming = '0';
  } else if (isFlashForge) {
    machine.single_extruder_multi_material = '1';
  }
  if (!machine.before_layer_change_gcode || !/G92\s+E0/i.test(String(machine.before_layer_change_gcode))) {
    machine.before_layer_change_gcode = ';BEFORE_LAYER_CHANGE\n;[layer_z]\nG92 E0\n';
  }
  if (
    !machine.layer_change_gcode ||
    (isBambu && /SET_PRINT_STATS_INFO/i.test(String(machine.layer_change_gcode)))
  ) {
    machine.layer_change_gcode = isBambu
      ? ';AFTER_LAYER_CHANGE\n;[layer_z]\nM73 L{layer_num+1}'
      : isAnycubic
        ? ';AFTER_LAYER_CHANGE\nG92 E0'
        : isFlashForge
          ? ';AFTER_LAYER_CHANGE\n;[layer_z]\nG92 E0'
          : 'SET_PRINT_STATS_INFO TOTAL_LAYER=[total_layer_count] CURRENT_LAYER={layer_num+1}';
  } else if (isAnycubic && !/G92\s+E0/i.test(String(machine.layer_change_gcode))) {
    machine.layer_change_gcode = `${machine.layer_change_gcode}\nG92 E0`;
  }

  // Genuine Bambu Lab AMS / AMS Lite filament change macro for multi-color prints
  if (isBambu && filamentCount > 1 && !machine.change_filament_gcode) {
    const cutX = isBambuASeries ? Math.min(267, Math.round((vol.x || 256) + 11)) : 20;
    const wipeX1 = isBambuASeries ? -38.2 : 70;
    const wipeX2 = isBambuASeries ? -48.2 : 100;
    machine.change_filament_gcode = [
      `;===== BAMBU AMS TOOLCHANGE (${modelLower.toUpperCase()}) =====`,
      'M620 S[next_extruder]A',
      'M204 S9000',
      'G1 Z{max_layer_z + 3.0} F1200',
      'M400',
      'M106 P1 S0',
      `G1 X${cutX} F18000 ; filament cutter`,
      'M400',
      'T[next_extruder]',
      'M400',
      'G92 E0',
      'M109 S[new_filament_temp]',
      '{if flush_length > 1}',
      '; FLUSH_START',
      'G1 E{min(flush_length, 90)} F300',
      '; FLUSH_END',
      '{endif}',
      'G92 E0',
      'G1 E-1.2 F1800',
      'M400',
      `G1 X${wipeX1} F18000`,
      `G1 X${wipeX2} F4000`,
      `G1 X${wipeX1} F18000`,
      `G1 X${wipeX2} F4000 ; nozzle wipe`,
      'M400',
      'M621 S[next_extruder]A',
    ].join('\n');
  } else if (isFlashForge && filamentCount > 1 && !machine.change_filament_gcode) {
    machine.change_filament_gcode = [
      ';===== FLASHFORGE IFS TOOLCHANGE =====',
      'M400',
      'G92 E0',
      'T[next_extruder]',
      'M109 S[new_filament_temp]',
      '{if flush_length > 1}',
      '; FLUSH_START',
      'G1 E{min(flush_length, 90)} F300',
      '; FLUSH_END',
      '{endif}',
      'G92 E0',
    ].join('\n');
  } else if (isAnycubic && filamentCount > 1 && !machine.change_filament_gcode) {
    machine.change_filament_gcode = [
      ';===== ANYCUBIC ACE PRO TOOLCHANGE =====',
      'M400',
      'G92 E0',
      'T[next_extruder]',
      'M109 S[new_filament_temp]',
      'G92 E0',
    ].join('\n');
  }

  // Ensure brand-verified Start/End G-code is always present & block cross-brand G-code leaks across all 4 brands
  const startGcodeStr = String(machine.machine_start_gcode || '');
  const endGcodeStr = String(machine.machine_end_gcode || '');
  const hasForeignStartGcode =
    (isBambu && /CC_START_GCODE|G9111|M6211/i.test(startGcodeStr)) ||
    (isAnycubic && /CC_START_GCODE|M620\b|M6211/i.test(startGcodeStr)) ||
    (isFlashForge && /CC_START_GCODE|G9111|M620\b|M6211/i.test(startGcodeStr)) ||
    (!isBambu && !isAnycubic && !isFlashForge && /G9111|M620\b/i.test(startGcodeStr));
  const hasForeignEndGcode =
    (isBambu && /CC_END_GCODE/i.test(endGcodeStr)) ||
    (isAnycubic && /CC_END_GCODE|M620\b/i.test(endGcodeStr)) ||
    (isFlashForge && /CC_END_GCODE|M620\b/i.test(endGcodeStr));

  if (!machine.machine_start_gcode || !machine.machine_end_gcode || hasForeignStartGcode || hasForeignEndGcode) {
    const nozzleTemp = Math.round(Number(s.nozzleTemp) || (isAnycubic ? 205 : 210));
    const bedTemp = Math.round(Number(s.bedTemp ?? 60));
    const fallbackGcode = getMachineStartEndGcode(
      payload.printerBrand,
      payload.printerModel,
      nozzleTemp,
      bedTemp,
      {
        buildVolumeMm: vol,
        materialCode: s.materialCode || 'PLA',
        slotIndex: payload.slotIndex ?? 0,
        totalSlots: payload.totalSlots ?? filamentCount,
      },
    );
    if (!machine.machine_start_gcode || hasForeignStartGcode) {
      machine.machine_start_gcode = fallbackGcode.start.replace(/\\n/g, '\n');
    }
    if (!machine.machine_end_gcode || hasForeignEndGcode) {
      machine.machine_end_gcode = fallbackGcode.end.replace(/\\n/g, '\n');
    }
  }
  if (isCc1Single && typeof machine.machine_start_gcode === 'string') {
    machine.machine_start_gcode = machine.machine_start_gcode
      .split('\n')
      .filter((line) => !/^\s*M6211\b/i.test(line))
      .join('\n');
  }

  const bedTypeLabelMap = {
    textured_pei: 'Textured PEI Plate',
    'Textured PEI Plate': 'Textured PEI Plate',
    smooth_pei: 'High Temp Plate',
    'High Temp Plate': 'High Temp Plate',
    cool_plate: 'Cool Plate',
    'Cool Plate': 'Cool Plate',
    supertack: 'Supertack Plate',
    'SuperTack Plate': 'Supertack Plate',
    'Supertack Plate': 'Supertack Plate',
    engineering: 'Engineering Plate',
    'Engineering Plate': 'Engineering Plate',
  };

  const processMap = normalizeOrcaMap(
    { ...(ep.process || {}), ...singleFileOv },
    {
      type: 'process',
      name: 'web_process',
      print_settings_id: 'web_process',
      compatible_printers: [machineName],
    },
  );
  if (processMap.fuzzy_skin === 'outside') processMap.fuzzy_skin = 'external';
  if (!machine.nozzle_diameter) machine.nozzle_diameter = ['0.4'];
  // OrcaSlicer CLI validate(true) strictly requires retraction_distances_when_cut in [10, 18]
  // (Anycubic Kobra X / non-cutter OEM presets sometimes ship "0", causing CLI_INVALID_VALUES_IN_3MF)
  if (machine.retraction_distances_when_cut !== undefined) {
    const arr = Array.isArray(machine.retraction_distances_when_cut)
      ? machine.retraction_distances_when_cut
      : [machine.retraction_distances_when_cut];
    machine.retraction_distances_when_cut = arr.map((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 10 && n <= 18 ? String(n) : '18';
    });
  }
  const activeNozzleDia = Math.max(
    0.15,
    Math.min(
      1.2,
      Number(Array.isArray(machine.nozzle_diameter) ? machine.nozzle_diameter[0] : machine.nozzle_diameter) ||
        0.4,
    ),
  );
  machine.nozzle_diameter = [String(activeNozzleDia)];
  const scaledWidth = (factor) => String(Math.round(activeNozzleDia * factor * 100) / 100);
  if (!processMap.layer_height) processMap.layer_height = String(Number(s.layerHeightMm) || 0.2);
  if (!processMap.initial_layer_print_height) {
    processMap.initial_layer_print_height = String(
      Number(s.firstLayerHeightMm) || Number(s.layerHeightMm) || 0.2,
    );
  }
  // Scale line widths proportionally from active nozzle diameter (also guard against 0.4mm hardcoded widths on 0.2/0.6/0.8mm nozzles)
  const ensureNozzleWidth = (key, factor) => {
    const cur = Number(processMap[key]);
    const outOfRange =
      !Number.isFinite(cur) ||
      cur <= 0 ||
      cur < activeNozzleDia * 0.7 ||
      cur > activeNozzleDia * 1.8;
    if (outOfRange) processMap[key] = scaledWidth(factor);
  };
  ensureNozzleWidth('line_width', 1.05);
  ensureNozzleWidth('initial_layer_line_width', 1.25);
  ensureNozzleWidth('outer_wall_line_width', 1.05);
  ensureNozzleWidth('inner_wall_line_width', 1.125);
  ensureNozzleWidth('top_surface_line_width', 1.05);
  ensureNozzleWidth('sparse_infill_line_width', 1.125);
  ensureNozzleWidth('internal_solid_infill_line_width', 1.05);
  ensureNozzleWidth('support_line_width', 1.05);
  // Clamp layer_height safely inside [0.2*d, 0.8*d]
  const curLh = Number(processMap.layer_height);
  if (Number.isFinite(curLh) && curLh > activeNozzleDia * 0.8) {
    processMap.layer_height = String(Math.round(activeNozzleDia * 0.75 * 100) / 100);
  }
  const curInitLh = Number(processMap.initial_layer_print_height);
  if (Number.isFinite(curInitLh) && curInitLh > activeNozzleDia * 0.8) {
    processMap.initial_layer_print_height = String(Math.round(activeNozzleDia * 0.75 * 100) / 100);
  }
  if (!processMap.wall_loops) processMap.wall_loops = String(Math.max(1, Number(s.wallLoops) || 2));
  if (!processMap.sparse_infill_density) {
    processMap.sparse_infill_density = `${Math.max(0, Math.min(100, Number(s.infillPercent ?? 15)))}%`;
  }
  if (!processMap.sparse_infill_pattern) processMap.sparse_infill_pattern = s.infillPattern || 'gyroid';
  if (!processMap.top_shell_layers) processMap.top_shell_layers = String(Number(s.topShellLayers) || 4);
  if (!processMap.bottom_shell_layers)
    processMap.bottom_shell_layers = String(Number(s.bottomShellLayers) || 3);
  if (s.supportEnabled === false) {
    processMap.enable_support = '0';
  } else if (s.supportEnabled && !processMap.enable_support) {
    processMap.enable_support = '1';
    processMap.support_type = s.supportType === 'normal' ? 'normal(auto)' : 'tree(auto)';
  }
  if (!processMap.exclude_object) processMap.exclude_object = '1';
  if (!processMap.gcode_label_objects) processMap.gcode_label_objects = '1';
  processMap.curr_bed_type =
    bedTypeLabelMap[String(s.bedType || '')] || processMap.curr_bed_type || 'Textured PEI Plate';

  if (s.printSequence === 'by_object' || s.printSequence === 'by object') {
    processMap.print_sequence = 'by object';
  } else if (s.printSequence === 'by_layer' || s.printSequence === 'by layer') {
    processMap.print_sequence = 'by layer';
  }

  // Prime / Wipe tower + Flush options for multi-color plates
  if (filamentCount > 1) {
    processMap.enable_prime_tower = s.enablePrimeTower === false ? '0' : '1';
    processMap.prime_tower_width = String(Math.max(15, Math.min(80, Number(s.primeTowerWidthMm || 35))));
    processMap.prime_volume = String(Math.max(5, Math.min(100, Number(s.primeVolumeMm3 || 45))));
    processMap.wipe_tower_no_sparse_layers = '0';
    processMap.prime_tower_brim_width = '3';
    processMap.wipe_tower_rotation_angle = '0';
    if (s.primeTowerPos && Number.isFinite(Number(s.primeTowerPos.x)) && Number.isFinite(Number(s.primeTowerPos.y))) {
      const towerBedX = Math.max(10, Math.min(vol.x - 10, vol.x / 2 + Number(s.primeTowerPos.x)));
      const towerBedY = Math.max(10, Math.min(vol.y - 10, vol.y / 2 + Number(s.primeTowerPos.y)));
      processMap.wipe_tower_x = [towerBedX.toFixed(2)];
      processMap.wipe_tower_y = [towerBedY.toFixed(2)];
    }
    if (s.flushIntoInfill) processMap.flush_into_infill = '1';
    if (s.flushIntoSupport !== false) processMap.flush_into_support = '1';
    if (
      Array.isArray(s.flushVolumesMatrix) &&
      s.flushVolumesMatrix.length === filamentCount * filamentCount
    ) {
      processMap.flush_volumes_matrix = s.flushVolumesMatrix.map((n) =>
        String(Math.max(0, Math.round(Number(n) || 0))),
      );
    }
  }

  // Build 1..N filament profile JSON objects for OrcaSlicer `--load-filaments f0.json;f1.json;...`
  const pickFirstNum = (v) => {
    const raw = Array.isArray(v) ? v[0] : v;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.round(n) : null;
  };
  const baseFilament = normalizeOrcaMap(ep.filament, {
    type: 'filament',
    name: 'web_filament_1',
    filament_settings_id: ['web_filament_1'],
    compatible_printers: [],
  });
  const targetBedTemp =
    pickFirstNum(baseFilament.textured_plate_temp) ??
    pickFirstNum(baseFilament.hot_plate_temp) ??
    Math.round(Number(s.bedTemp ?? 60));
  const targetFirstBedTemp =
    pickFirstNum(baseFilament.textured_plate_temp_initial_layer) ??
    pickFirstNum(baseFilament.hot_plate_temp_initial_layer) ??
    targetBedTemp;
  // Preserve distinct per-plate temperatures when already set in the preset; only fill missing keys
  for (const k of [
    'hot_plate_temp',
    'textured_plate_temp',
    'cool_plate_temp',
    'eng_plate_temp',
    'supertack_plate_temp',
  ]) {
    if (pickFirstNum(baseFilament[k]) === null) {
      baseFilament[k] = [String(k === 'supertack_plate_temp' ? Math.min(45, targetBedTemp) : targetBedTemp)];
    }
  }
  for (const k of [
    'hot_plate_temp_initial_layer',
    'textured_plate_temp_initial_layer',
    'cool_plate_temp_initial_layer',
    'eng_plate_temp_initial_layer',
    'supertack_plate_temp_initial_layer',
  ]) {
    if (pickFirstNum(baseFilament[k]) === null) {
      const baseKey = k.replace(/_initial_layer$/, '');
      const fallbackVal = pickFirstNum(baseFilament[baseKey]) ?? targetFirstBedTemp;
      baseFilament[k] = [String(fallbackVal)];
    }
  }

  const epFil = ep.filament || {};
  const hasExplicitEpNozzle = epFil.nozzle_temperature !== undefined && epFil.nozzle_temperature !== null;
  const hasExplicitEpFirstNozzle =
    epFil.nozzle_temperature_initial_layer !== undefined && epFil.nozzle_temperature_initial_layer !== null;
  const hasExplicitEpBed =
    epFil.textured_plate_temp !== undefined ||
    epFil.hot_plate_temp !== undefined ||
    epFil.cool_plate_temp !== undefined ||
    epFil.eng_plate_temp !== undefined;
  const hasExplicitEpFlow = epFil.filament_flow_ratio !== undefined && epFil.filament_flow_ratio !== null;
  const hasExplicitEpMaxVol =
    epFil.filament_max_volumetric_speed !== undefined && epFil.filament_max_volumetric_speed !== null;
  const hasExplicitEpPa = epFil.pressure_advance !== undefined && epFil.pressure_advance !== null;

  const baseNozNum = pickFirstNum(baseFilament.nozzle_temperature) ?? Math.round(Number(s.nozzleTemp ?? 210));
  const baseFirstNozNum = pickFirstNum(baseFilament.nozzle_temperature_initial_layer) ?? baseNozNum;
  const baseFirstNozDelta = baseFirstNozNum - baseNozNum;
  if (!baseFilament.nozzle_temperature) baseFilament.nozzle_temperature = [String(baseNozNum)];
  if (!baseFilament.nozzle_temperature_initial_layer) {
    baseFilament.nozzle_temperature_initial_layer = [String(baseFirstNozNum)];
  }
  const baseFirstBedDelta = targetFirstBedTemp - targetBedTemp;

  const filaments = rawProjectFilaments.map((pf, idx) => {
    const name = `web_filament_${idx + 1}`;
    const isSlotZero = idx === 0;
    const allowSlotZeroOverride = Boolean(pf.explicitOverride);
    const slotProfile =
      pf.profileValues && typeof pf.profileValues === 'object'
        ? normalizeOrcaMap(pf.profileValues, {})
        : null;
    const slotFilMap = pf.profileValues && typeof pf.profileValues === 'object' ? pf.profileValues : {};
    const matName = String(
      (isSlotZero && !allowSlotZeroOverride && epFil.filament_type) ||
        slotFilMap.filament_type ||
        pf.materialCode ||
        pf.material ||
        s.materialCode ||
        'PLA',
    ).toUpperCase();
    const f = {
      ...baseFilament,
      ...(slotProfile || {}),
      name,
      filament_settings_id: [pf.presetName ? String(pf.presetName) : name],
      filament_colour: [String(pf.colorHex || '#1677ff')],
      filament_type: [matName],
    };

    // Phase 1.1: Never let stale default projectFilaments[0] clobber explicit filamentValues (ep.filament)!
    const applyNozzleFromPf =
      Number.isFinite(Number(pf.nozzleTemp)) &&
      (!isSlotZero || !hasExplicitEpNozzle || allowSlotZeroOverride);
    if (applyNozzleFromPf) {
      const nt = Math.round(Number(pf.nozzleTemp));
      f.nozzle_temperature = [String(nt)];
      if (Number.isFinite(Number(pf.firstNozzleTemp))) {
        f.nozzle_temperature_initial_layer = [String(Math.round(Number(pf.firstNozzleTemp)))];
      } else if (!isSlotZero || !hasExplicitEpFirstNozzle || allowSlotZeroOverride) {
        // Preserve initial-layer thermal delta instead of squashing nozzle_temperature_initial_layer = nt
        f.nozzle_temperature_initial_layer = [String(nt + baseFirstNozDelta)];
      }
    } else if (
      Number.isFinite(Number(pf.firstNozzleTemp)) &&
      (!isSlotZero || !hasExplicitEpFirstNozzle || allowSlotZeroOverride)
    ) {
      f.nozzle_temperature_initial_layer = [String(Math.round(Number(pf.firstNozzleTemp)))];
    }

    const applyBedFromPf =
      Number.isFinite(Number(pf.bedTemp)) && (!isSlotZero || !hasExplicitEpBed || allowSlotZeroOverride);
    if (applyBedFromPf) {
      const bt = Math.round(Number(pf.bedTemp));
      const fbt = Number.isFinite(Number(pf.firstBedTemp))
        ? Math.round(Number(pf.firstBedTemp))
        : bt + baseFirstBedDelta;
      for (const k of [
        'hot_plate_temp',
        'textured_plate_temp',
        'cool_plate_temp',
        'eng_plate_temp',
        'supertack_plate_temp',
      ]) {
        f[k] = [String(bt)];
      }
      for (const k of [
        'hot_plate_temp_initial_layer',
        'textured_plate_temp_initial_layer',
        'cool_plate_temp_initial_layer',
        'eng_plate_temp_initial_layer',
        'supertack_plate_temp_initial_layer',
      ]) {
        f[k] = [String(fbt)];
      }
    }

    if (
      Number.isFinite(Number(pf.flowRatio)) &&
      (!isSlotZero || !hasExplicitEpFlow || allowSlotZeroOverride)
    ) {
      f.filament_flow_ratio = [String(Number(pf.flowRatio))];
    }
    if (
      Number.isFinite(Number(pf.maxVolSpeed)) &&
      (!isSlotZero || !hasExplicitEpMaxVol || allowSlotZeroOverride)
    ) {
      f.filament_max_volumetric_speed = [String(Number(pf.maxVolSpeed))];
    }
    // Phase 11.2 Priority 2 #1: NEVER globally force enable_pressure_advance = '1' just because
    // pressure_advance > 0! Resolve strictly from explicit override, OEM filament profile, or calibration.
    const rawSlotEnablePa = slotFilMap.enable_pressure_advance ?? epFil.enable_pressure_advance;
    const explicitEnablePa =
      pf.enablePressureAdvance !== undefined
        ? Boolean(pf.enablePressureAdvance)
        : rawSlotEnablePa !== undefined
          ? rawSlotEnablePa === true ||
            rawSlotEnablePa === 1 ||
            rawSlotEnablePa === '1' ||
            String(rawSlotEnablePa).toLowerCase() === 'true'
          : null;

    if (
      Number.isFinite(Number(pf.pressureAdvance)) &&
      (!isSlotZero || !hasExplicitEpPa || allowSlotZeroOverride)
    ) {
      f.pressure_advance = [String(Number(pf.pressureAdvance))];
      if (explicitEnablePa !== null) {
        f.enable_pressure_advance = [explicitEnablePa ? '1' : '0'];
      } else if (allowSlotZeroOverride) {
        f.enable_pressure_advance = ['1'];
      } else {
        f.enable_pressure_advance = ['0'];
      }
    } else if (explicitEnablePa !== null) {
      f.enable_pressure_advance = [explicitEnablePa ? '1' : '0'];
    } else {
      f.enable_pressure_advance = ['0'];
    }
    return f;
  });
  const filament = filaments[0];

  // Populate machine kinematics ONLY when omitted by legacy callers (authoritative registry callers
  // always supply complete OEM kinematics; never cross-contaminate brands!).
  const defaultArr = (obj, k, val) => {
    if (obj[k] === undefined || obj[k] === null || obj[k] === '') {
      obj[k] = ORCA_ARRAY_KEYS.has(k) ? [String(val)] : String(val);
    }
  };
  if (isAnycubic) {
    defaultArr(machine, 'machine_max_acceleration_x', 10000);
    defaultArr(machine, 'machine_max_acceleration_y', 10000);
    defaultArr(machine, 'machine_max_acceleration_z', 1000);
    defaultArr(machine, 'machine_max_acceleration_e', 6500);
    defaultArr(machine, 'machine_max_acceleration_extruding', 6500);
    defaultArr(machine, 'machine_max_acceleration_retracting', 6500);
    defaultArr(machine, 'machine_max_acceleration_travel', 10000);
    defaultArr(machine, 'machine_max_speed_x', 450);
    defaultArr(machine, 'machine_max_speed_y', 450);
    defaultArr(machine, 'machine_max_speed_z', 12);
    defaultArr(machine, 'machine_max_speed_e', 250);
    defaultArr(machine, 'machine_max_jerk_x', 20);
    defaultArr(machine, 'machine_max_jerk_y', 20);
    defaultArr(machine, 'machine_max_jerk_z', 20);
    defaultArr(machine, 'machine_max_jerk_e', 1);
    defaultArr(machine, 'deretraction_speed', 30);
  } else if (isBambu) {
    const xyAccel = isBambuASeries ? (modelLower === 'a1-mini' ? 20000 : 12000) : 20000;
    const zAccel = isBambuASeries ? 1500 : 500;
    const zSpd = isBambuASeries ? 30 : 20;
    defaultArr(machine, 'machine_max_acceleration_x', xyAccel);
    defaultArr(machine, 'machine_max_acceleration_y', xyAccel);
    defaultArr(machine, 'machine_max_acceleration_z', zAccel);
    defaultArr(machine, 'machine_max_acceleration_e', 5000);
    defaultArr(machine, 'machine_max_acceleration_extruding', xyAccel);
    defaultArr(machine, 'machine_max_acceleration_retracting', 5000);
    defaultArr(machine, 'machine_max_acceleration_travel', 9000);
    defaultArr(machine, 'machine_max_speed_x', 500);
    defaultArr(machine, 'machine_max_speed_y', 500);
    defaultArr(machine, 'machine_max_speed_z', zSpd);
    defaultArr(machine, 'machine_max_speed_e', 30);
    defaultArr(machine, 'machine_max_jerk_x', 9);
    defaultArr(machine, 'machine_max_jerk_y', 9);
    defaultArr(machine, 'machine_max_jerk_z', 3);
    defaultArr(machine, 'machine_max_jerk_e', 3);
  } else if (isFlashForge) {
    defaultArr(machine, 'machine_max_acceleration_x', 30000);
    defaultArr(machine, 'machine_max_acceleration_y', 30000);
    defaultArr(machine, 'machine_max_acceleration_z', 300);
    defaultArr(machine, 'machine_max_acceleration_e', 5000);
    defaultArr(machine, 'machine_max_acceleration_extruding', 30000);
    defaultArr(machine, 'machine_max_acceleration_retracting', 5000);
    defaultArr(machine, 'machine_max_acceleration_travel', 20000);
    defaultArr(machine, 'machine_max_speed_x', 600);
    defaultArr(machine, 'machine_max_speed_y', 600);
    defaultArr(machine, 'machine_max_speed_z', 20);
    defaultArr(machine, 'machine_max_speed_e', 30);
    defaultArr(machine, 'machine_max_jerk_x', 9);
    defaultArr(machine, 'machine_max_jerk_y', 9);
    defaultArr(machine, 'machine_max_jerk_z', 3);
    defaultArr(machine, 'machine_max_jerk_e', 2.5);
  } else {
    // Elegoo Centauri Carbon CoreXY OEM defaults
    defaultArr(machine, 'machine_max_acceleration_x', 20000);
    defaultArr(machine, 'machine_max_acceleration_y', 20000);
    defaultArr(machine, 'machine_max_acceleration_z', 500);
    defaultArr(machine, 'machine_max_acceleration_e', 5000);
    defaultArr(machine, 'machine_max_acceleration_extruding', 20000);
    defaultArr(machine, 'machine_max_acceleration_retracting', 5000);
    defaultArr(machine, 'machine_max_acceleration_travel', 20000);
    defaultArr(machine, 'machine_max_speed_x', 500);
    defaultArr(machine, 'machine_max_speed_y', 500);
    defaultArr(machine, 'machine_max_speed_z', 20);
    defaultArr(machine, 'machine_max_speed_e', 30);
    defaultArr(machine, 'machine_max_jerk_x', 9);
    defaultArr(machine, 'machine_max_jerk_y', 9);
    defaultArr(machine, 'machine_max_jerk_z', 3);
    defaultArr(machine, 'machine_max_jerk_e', 2.5);
  }

  // Enforce hard Anycubic Kobra X hardware caps & strip Elegoo-only flags even in native Orca CLI mode
  if (isAnycubic) {
    const capArr = (obj, k, max) => {
      if (obj[k]) {
        const cur = Number(Array.isArray(obj[k]) ? obj[k][0] : obj[k]);
        if (Number.isFinite(cur) && cur > max) obj[k] = Array.isArray(obj[k]) ? [String(max)] : String(max);
      }
    };
    capArr(machine, 'machine_max_acceleration_x', 10000);
    capArr(machine, 'machine_max_acceleration_y', 10000);
    capArr(machine, 'machine_max_acceleration_z', 1000);
    capArr(machine, 'machine_max_acceleration_e', 6500);
    capArr(machine, 'machine_max_speed_x', 450);
    capArr(machine, 'machine_max_speed_y', 450);
    capArr(machine, 'machine_max_speed_z', 12);
    capArr(processMap, 'default_acceleration', 6500);
    capArr(processMap, 'inner_wall_acceleration', 5000);
    capArr(processMap, 'outer_wall_acceleration', 5000);
    capArr(processMap, 'initial_layer_acceleration', 1500);
    // Cap volumetric speed across ALL spools (not just filament[0])
    for (const fItem of filaments) {
      capArr(fItem, 'filament_max_volumetric_speed', 15);
    }
    delete machine.auxiliary_fan;
    delete machine.support_air_filtration;
    delete machine.support_chamber_temp_control;
    delete machine.scan_first_layer;
    // Ensure M75 (first extruder ready) is present in Kobra X start gcode, matching Anycubic Slicer Next
    if (typeof machine.machine_start_gcode === 'string' && !/\bM75\b/.test(machine.machine_start_gcode)) {
      machine.machine_start_gcode = `${machine.machine_start_gcode.trimEnd()}\nM75 ; The first extruder is ready.`;
    }
    // Ensure clean anti-ooze retract + quick Z-lift + fast sideways snap in Kobra X End G-code
    // so stretchy Silk/PLA never leaves a vertical filament tail on pointed tops/chimneys.
    if (typeof machine.machine_end_gcode === 'string' && !/G1\s+E-/i.test(machine.machine_end_gcode)) {
      const safeParkY = Math.max(10, Math.min(245, Math.round((vol.y || 260) - 15)));
      const tipLift = [
        'G91 ; relative positioning',
        'G1 E-2.0 F2700 ; quick anti-ooze retract',
        'G90 ; absolute positioning',
        'G1 Z{min(max_layer_z+2, printable_height)} F3000 ; tiny lift off top tip',
        `G1 X10 Y${safeParkY} F9000 ; fast sideways snap to shear off Silk/PLA tail`,
        'G1 Z{min(max_layer_z+10, printable_height)} F3000 ; final clearance lift',
      ].join('\n');
      machine.machine_end_gcode = `${tipLift}\n${machine.machine_end_gcode}`;
    }
  }

  // Strip unsupported hardware flags on Bambu A-series/P1P, FlashForge C5 non-Pro, and Elegoo CC1
  if (isBambu && (isBambuASeries || modelLower === 'p1p')) {
    delete machine.auxiliary_fan;
    delete machine.support_air_filtration;
    delete machine.support_chamber_temp_control;
    delete machine.scan_first_layer;
    for (const fItem of filaments) {
      delete fItem.activate_chamber_temp_control;
      delete fItem.chamber_temperature;
      delete fItem.additional_cooling_fan_speed;
    }
  } else if (isFlashForge && modelLower === 'creator-5') {
    delete machine.support_air_filtration;
    delete machine.support_chamber_temp_control;
    for (const fItem of filaments) {
      delete fItem.activate_chamber_temp_control;
      delete fItem.chamber_temperature;
    }
  } else if (!isBambu && !isAnycubic && !isFlashForge && isCc1Single) {
    // Elegoo CC1 has passive enclosure (maxChamberTemp = 0)
    delete machine.support_chamber_temp_control;
    for (const fItem of filaments) {
      delete fItem.activate_chamber_temp_control;
      delete fItem.chamber_temperature;
    }
  }

  return { machine, process: processMap, filament, filaments };
}

/**
 * Translates a Binary or ASCII STL file so its XY bounding-box center sits at (targetX, targetY)
 * and its bottom rests at Z = 0, preserving exact user orientation (0° rotation drift).
 * Allows OrcaSlicer CLI to run with `--arrange 0 --orient 0` so libnest2d never rotates the model.
 */
export async function translateStlToBedCenter(srcPath, dstPath, targetX, targetY) {
  const buf = await fs.readFile(srcPath);
  const isBinary = buf.length >= 84 && 84 + buf.readUInt32LE(80) * 50 === buf.length;

  if (isBinary) {
    const out = Buffer.from(buf);
    const triCount = out.readUInt32LE(80);
    let minX = Infinity,
      maxX = -Infinity;
    let minY = Infinity,
      maxY = -Infinity;
    let minZ = Infinity;
    for (let i = 0; i < triCount; i++) {
      const base = 84 + i * 50;
      for (let v = 0; v < 3; v++) {
        const off = base + 12 + v * 12;
        const x = out.readFloatLE(off);
        const y = out.readFloatLE(off + 4);
        const z = out.readFloatLE(off + 8);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
      }
    }
    if (!Number.isFinite(minX)) {
      await fs.writeFile(dstPath, buf);
      return;
    }
    const dx = targetX - (minX + maxX) / 2;
    const dy = targetY - (minY + maxY) / 2;
    const dz = -minZ;
    for (let i = 0; i < triCount; i++) {
      const base = 84 + i * 50;
      for (let v = 0; v < 3; v++) {
        const off = base + 12 + v * 12;
        out.writeFloatLE(out.readFloatLE(off) + dx, off);
        out.writeFloatLE(out.readFloatLE(off + 4) + dy, off + 4);
        out.writeFloatLE(out.readFloatLE(off + 8) + dz, off + 8);
      }
    }
    await fs.writeFile(dstPath, out);
    return;
  }

  // ASCII STL fallback
  const text = buf.toString('utf8');
  let minX = Infinity,
    maxX = -Infinity;
  let minY = Infinity,
    maxY = -Infinity;
  let minZ = Infinity;
  const re =
    /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/gi;
  for (const m of text.matchAll(re)) {
    const x = Number(m[1]),
      y = Number(m[2]),
      z = Number(m[3]);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
  }
  if (!Number.isFinite(minX)) {
    await fs.writeFile(dstPath, buf);
    return;
  }
  const dx = targetX - (minX + maxX) / 2;
  const dy = targetY - (minY + maxY) / 2;
  const dz = -minZ;
  const shifted = text.replace(re, (_full, sx, sy, sz) => {
    return `vertex ${(Number(sx) + dx).toFixed(5)} ${(Number(sy) + dy).toFixed(5)} ${(Number(sz) + dz).toFixed(5)}`;
  });
  await fs.writeFile(dstPath, shifted, 'utf8');
}
