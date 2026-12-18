export function getMachineStartEndGcode(brand, model, nozzleTemp, bedTemp, opts = {}) {
  const key = `${String(brand || '').toLowerCase()}:${String(model || '').toLowerCase()}`;
  const vol = opts.buildVolumeMm || { x: 256, y: 256, z: 256 };
  if (key === 'elegoo:cc1' || key === 'elegoo:cc2') {
    const isCc2Multi = key === 'elegoo:cc2' || Number(opts.totalSlots || 1) > 1;
    const slotIdx = Math.max(0, Math.min(7, Math.round(Number(opts.slotIndex || 0))));
    const firstNozzleTemp = Math.max(
      170,
      Math.min(320, Math.round(Number(opts.firstNozzleTemp || nozzleTemp))),
    );
    const firstBedTemp = Math.max(0, Math.min(115, Math.round(Number(opts.firstBedTemp ?? bedTemp))));
    const mat = String(opts.materialCode || 'PLA').toUpperCase();
    const enablePa = opts.enablePressureAdvance !== false && Number(opts.pressureAdvance) > 0;
    const pa = Math.max(0, Math.min(0.2, Number(opts.pressureAdvance ?? 0.02)));
    const outerAccel = Math.min(20000, Math.max(1000, Math.round(Number(opts.outerWallAccel) || 5000)));
    const maxVol = Math.max(4, Math.min(40, Number(opts.maxVolSpeed) || 20));
    const purgeFeed = Math.round(Math.min(6000, Math.max(900, (maxVol / 0.5 / 0.3) * 60)));
    const midX = Number((vol.x * 0.5).toFixed(1));

    const startLines = [
      ';===== CC_START_GCODE (ElegooSlicer Genuine) ================',
      'M400 ; wait for buffer to clear',
      'M220 S100 ;Set the feed speed to 100%',
      'M221 S100 ;Set the flow rate to 100%',
      'M104 S140',
      `M140 S${firstBedTemp}`,
      'G90',
      'M83',
      'G28 ;home',
      'M729 ;Clean Nozzle',
      `M190 S${firstBedTemp}`,
      `M109 S${firstNozzleTemp}`,
    ];

    if (isCc2Multi) {
      startLines.push(
        `M6211 A1 L200 T${slotIdx} Q${firstNozzleTemp} R${firstNozzleTemp} S${firstNozzleTemp}`,
        `T${slotIdx}`,
      );
    }

    // Genuine ElegooSlicer PLA chamber cooling fan to prevent heat-creep jamming in enclosed CC chamber
    if (mat === 'PLA') {
      const peakBed = Math.max(bedTemp, firstBedTemp);
      if (peakBed > 50) {
        startLines.push('M106 P3 S255 ;Prevent PLA jamming in enclosed chamber');
      } else if (peakBed > 45) {
        startLines.push('M106 P3 S180 ;Prevent PLA jamming in enclosed chamber');
      }
    }

    if (enablePa) {
      startLines.push(`SET_PRESSURE_ADVANCE ADVANCE=${pa}`, 'M400');
    }

    startLines.push(
      `M204 S${outerAccel} ;Exterior wall print acceleration`,
      `G1 X${midX} Y-1.2 F20000`,
      'G1 Z0.3 F900',
      'G90',
      'M83',
      'G92 E0 ;Reset Extruder',
      `G1 F${purgeFeed}`,
      'G1 X0 E10.156 ;Draw front purge line',
      'G1 Y98.8 E7.934',
      'G1 X0.9 Y100 E0.1',
      'G1 Y-0.3 E7.934',
      `G1 X${Number((midX - 50).toFixed(1))} E6.284`,
      'G3 I-1 J0 Z0.6 F1200.0 ;Move away cleanly',
      'G1 F20000',
      'G92 E0 ;Reset Extruder',
      'SET_PRINT_STATS_INFO TOTAL_LAYER=[total_layer_count] CURRENT_LAYER=0',
    );

    const endLines = [
      ';===== CC_END_GCODE (ElegooSlicer Genuine) ================',
      'M400 ; wait for buffer to clear',
      'M140 S0 ;Turn-off bed',
      'M106 S255 ;Cooling nozzle',
      'M83',
      'G92 E0 ; zero the extruder',
      'G1 E-0.8 F1800',
      'G91',
      'G1 Z0.5 F3000 ; lower z a little',
      'G90',
      `{if max_layer_z > 100}G1 Z{min(max_layer_z+50, ${vol.z}+0.5)} F20000{else}G1 Z100 F20000{endif}`,
      'M204 S5000',
      'M749',
      'M204 S5000',
      'M400',
      'M83',
      'G1 X202 F20000',
      'M400',
      'G1 Y250 F20000',
      'G1 Y264.5 F1200',
      'M400',
      'G92 E0',
      'M104 S0 ;Turn-off hotend',
      'M140 S0 ;Turn-off bed',
      'M106 S0 ; turn off part fan',
      'M106 P2 S0 ; turn off auxiliary fan',
      'M106 P3 S0 ; turn off chamber cooling fan',
      'M84 ;Disable all steppers',
    ];

    return {
      start: startLines.join('\\n'),
      end: endLines.join('\\n'),
    };
  }
  if (key.startsWith('bambu:')) {
    const slotIdx = Math.max(0, Math.min(15, Math.round(Number(opts.slotIndex || 0))));
    const firstNozzleTemp = Math.max(
      170,
      Math.min(350, Math.round(Number(opts.firstNozzleTemp || nozzleTemp))),
    );
    const firstBedTemp = Math.max(0, Math.min(120, Math.round(Number(opts.firstBedTemp ?? bedTemp))));
    const mat = String(opts.materialCode || 'PLA').toUpperCase();
    const isASeries = key === 'bambu:a1' || key === 'bambu:a1-mini' || key === 'bambu:a2l';
    const parkX = isASeries ? -48 : 5;
    const parkY = Math.min(vol.y - 10, Math.round(vol.y * 0.85));

    const startLines = [
      `;===== BAMBU_START_GCODE (${key.toUpperCase()}) =====`,
      'G90',
      'M83',
      'M220 S100 ; Reset Feedrate',
      'M221 S100 ; Reset Flowrate',
      'M104 S140',
      `M140 S${firstBedTemp}`,
      'G28 ; Home all axes',
      `M190 S${firstBedTemp}`,
      'M975 S1 ; Turn on vibration suppression',
      'M620 M ; Enable AMS remap',
      `M620 S${slotIdx}A ; Switch AMS slot if present`,
      `M109 S${firstNozzleTemp}`,
      `T${slotIdx}`,
      `M1002 set_filament_type:${mat}`,
      `M621 S${slotIdx}A`,
      'G29.1 Z-0.02 ; Textured PEI Plate offset',
      'G92 E0',
      'G1 Z2.0 F3000',
      'G1 X18 Y2.0 Z0.28 F12000',
      `G1 X${Math.min(vol.x - 20, 148)} Y2.0 Z0.28 E12 F1800`,
      'G92 E0',
    ];

    const endLines = [
      `;===== BAMBU_END_GCODE (${key.toUpperCase()}) =====`,
      'M400 ; Wait for buffer to clear',
      'G92 E0',
      'G1 E-0.8 F1800',
      `{if (max_layer_z + 40.0) < ${vol.z}}G1 Z{max_layer_z + 40.0} F1200{else}G1 Z${vol.z} F1200{endif}`,
      'G90',
      `G1 X${parkX} Y${parkY} F9000`,
      'M140 S0 ; Turn off bed',
      'M106 S0 ; Turn off part fan',
      'M106 P2 S0 ; Turn off aux fan',
      'M106 P3 S0 ; Turn off chamber fan',
      'M104 S0 ; Turn off hotend',
      'M220 S100',
      'M400',
      'M18 X Y Z',
    ];

    return {
      start: startLines.join('\\n'),
      end: endLines.join('\\n'),
    };
  }
  if (key.startsWith('flashforge:')) {
    const firstNozzleTemp = Math.max(
      170,
      Math.min(320, Math.round(Number(opts.firstNozzleTemp || nozzleTemp))),
    );
    const firstBedTemp = Math.max(0, Math.min(120, Math.round(Number(opts.firstBedTemp ?? bedTemp))));
    const slotIdx = Math.max(0, Math.min(3, Math.round(Number(opts.slotIndex || 0))));
    const parkX = Math.max(10, Math.round(vol.x * 0.5));
    const parkY = Math.max(20, Math.round(vol.y - 10));
    const startLines = [
      `;===== FLASHFORGE_START_GCODE (${key.toUpperCase()}) =====`,
      'G90',
      'M83',
      'M220 S100',
      'M221 S100',
      `M140 S${firstBedTemp}`,
      `M104 T${slotIdx} S140`,
      'G28 ; Home all axes',
      `T${slotIdx}`,
      `M190 S${firstBedTemp}`,
      `M109 T${slotIdx} S${firstNozzleTemp}`,
      'G92 E0',
      'G1 Z2.0 F3000',
      'G1 X16 Y3 Z0.28 F12000',
      `G1 X${Math.min(vol.x - 20, 146)} Y3 Z0.28 E12 F1800`,
      'G92 E0',
    ];
    const endLines = [
      `;===== FLASHFORGE_END_GCODE (${key.toUpperCase()}) =====`,
      'M400',
      'G92 E0',
      'G1 E-1.0 F2400',
      'G91',
      'G1 Z5 F3000',
      'G90',
      `G1 X${parkX} Y${parkY} F9000`,
      'M104 S0',
      'M140 S0',
      'M107',
      'M84',
    ];
    return {
      start: startLines.join('\\n'),
      end: endLines.join('\\n'),
    };
  }
  if (key.startsWith('anycubic:') || key.includes('kobra')) {
    const maxAccelX = Math.max(1000, Math.min(10000, Math.round(Number(opts.maxAccelX) || 10000)));
    const maxAccelY = Math.max(1000, Math.min(10000, Math.round(Number(opts.maxAccelY) || 10000)));
    const maxAccelZ = Math.max(200, Math.min(1000, Math.round(Number(opts.maxAccelZ) || 1000)));
    const maxAccelE = Math.max(1000, Math.min(6500, Math.round(Number(opts.maxAccelE) || 6500)));
    const maxSpeedX = Math.max(100, Math.min(450, Math.round(Number(opts.maxSpeedX) || 450)));
    const maxSpeedY = Math.max(100, Math.min(450, Math.round(Number(opts.maxSpeedY) || 450)));
    const maxSpeedZ = Math.max(5, Math.min(12, Math.round(Number(opts.maxSpeedZ) || 12)));
    const maxSpeedE = Math.max(30, Math.min(250, Math.round(Number(opts.maxSpeedE) || 250)));
    const printAccel = Math.max(1000, Math.min(6500, Math.round(Number(opts.printAccel) || 6500)));
    const travelAccel = Math.max(1000, Math.min(10000, Math.round(Number(opts.travelAccel) || 10000)));
    const jerkX = Math.max(3, Math.min(20, Math.round(Number(opts.jerkX) || 20)));
    const jerkY = Math.max(3, Math.min(20, Math.round(Number(opts.jerkY) || 20)));
    const jerkZ = Math.max(1, Math.min(20, Math.round(Number(opts.jerkZ) || 20)));
    const jerkE = Math.max(0.5, Math.min(5, Number(opts.jerkE ?? 1)));
    const pa = Math.max(0, Math.min(0.2, Number(opts.pressureAdvance ?? 0.036)));
    return {
      start: [
        `M201 X${maxAccelX} Y${maxAccelY} Z${maxAccelZ} E${maxAccelE}`,
        `M203 X${maxSpeedX} Y${maxSpeedY} Z${maxSpeedZ} E${maxSpeedE}`,
        `M204 P${printAccel} R${printAccel} T${travelAccel}`,
        `M205 X${jerkX} Y${jerkY} Z${jerkZ} E${jerkE}`,
        'M107',
        'M140 S[first_layer_bed_temperature]',
        'M104 S140',
        'G9111 bedTemp=[first_layer_bed_temperature] extruderTemp=[first_layer_temperature]',
        'M109 S[first_layer_temperature]',
        'M117',
        'G90',
        'G21',
        'M83',
        'G92 E0',
        `M900 K${pa}`,
        'M75',
        'M106 S0',
      ].join('\\n'),
      end: ['M400', 'M140 S0', 'M104 S0', 'M107', 'M84'].join('\\n'),
    };
  }
  // Generic Marlin/Klipper safe fallback
  return {
    start: [
      'G90',
      'M83',
      `M140 S${bedTemp}`,
      `M104 S${Math.max(150, nozzleTemp - 40)}`,
      'G28',
      `M190 S${bedTemp}`,
      `M109 S${nozzleTemp}`,
      'G1 Z2.0 F3000',
      'G1 X15 Y4 Z0.28 F5000',
      'G1 X115 Y4 Z0.28 E12 F1500',
      'G92 E0',
    ].join('\\n'),
    end: [
      'G91',
      'G1 E-2 F2400',
      'G1 Z10 F3000',
      'G90',
      'G1 X10 Y235 F6000',
      'M104 S0',
      'M140 S0',
      'M107',
      'M84',
    ].join('\\n'),
  };
}

/**
 * Post-processes OrcaSlicer CLI output for Anycubic Kobra X to match official Anycubic Slicer Next:
 *  1. Strips redundant OrcaSlicer auto-prepended M190/M104 lines immediately before G9111 (G9111 handles heating + leveling).
 *  2. Ensures `M75 ; The first extruder is ready.` is present after start gcode.
 *  3. Injects `HEADER_BLOCK_START`, `paint_info`, and `project_info` if missing.
 */
export function postProcessAnycubicGcode(gcodeText, payload, stats) {
  let out = gcodeText;
  const g9111Idx = out.indexOf('G9111 ');
  if (g9111Idx > 0 && g9111Idx < 8000) {
    const prefix = out.slice(0, g9111Idx);
    const cleanedPrefix = prefix
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:M190|M104|M109|M140)\s+S\d+/i.test(line))
      .join('\n');
    out = cleanedPrefix + out.slice(g9111Idx);
  }
  if (!/^\s*M75\b/m.test(out.slice(0, 8000))) {
    out = out.replace(/(M900\s+K[^\r\n]*\r?\n)/, '$1M75 ; The first extruder is ready.\n');
  }
  const mat = String(payload.settings?.materialCode || 'PLA').toUpperCase();
  const densityMap = { PLA: 1.24, PETG: 1.27, ABS: 1.04, TPU: 1.21 };
  const density = densityMap[mat] || 1.24;
  const slotIdx = Math.max(0, Math.min(7, Math.round(Number(payload.slotIndex || 0))));
  const paintInfoLine = `; paint_info = [{"material_type":"${mat}","paint_color":[22,119,255],"paint_index":${slotIdx}}]`;
  const projectInfoLine =
    '; project_info = {"flush_multiplier":0.7,"flush_volumes_chan_multipliers":[1.0,1.0,1.0,1.0],"flush_volumes_matrix":[0.0],"flush_volumes_vector":[140.0,140.0]}';

  if (/;\s*HEADER_BLOCK_START/i.test(out)) {
    // OrcaSlicer already emitted HEADER_BLOCK_START..END — inject paint_info & project_info before HEADER_BLOCK_END if missing
    if (!/;\s*paint_info\s*=/i.test(out.slice(0, 4096))) {
      out = out.replace(
        /(;\s*HEADER_BLOCK_END)/i,
        `${paintInfoLine}\n${projectInfoLine}\n$1`,
      );
    }
    return out;
  }
  const header = [
    '; HEADER_BLOCK_START',
    '; generated by Badee Slicer Studio (OrcaSlicer Headless CLI for Anycubic Kobra X)',
    `; total layer number: ${stats.layerCount || 0}`,
    `; filament_density: ${density}`,
    '; filament_diameter: 1.75',
    paintInfoLine,
    projectInfoLine,
    '; HEADER_BLOCK_END',
    '',
  ].join('\n');
  return header + out;
}

/**
 * Embeds a standards-compliant `; THUMBNAIL_BLOCK_START` PNG block (78-char Base64 lines)
 * matching each manufacturer's LCD dimensions:
 * - Anycubic Kobra X: 260x260 PNG
 * - Elegoo Centauri Carbon: 144x144 PNG
 * - FlashForge Creator 5 Pro: 140x110 PNG
 * - Bambu Lab A1: 260x260 PNG (extracted by bambu-3mf.util.ts into Metadata/plate_1.png)
 */
export function injectGcodeThumbnailBlock(gcodeText, payload) {
  if (/;\s*thumbnail begin\s+\d+x\d+/i.test(gcodeText.slice(0, 32768))) {
    return gcodeText;
  }
  const rawThumb = payload?.settings?.thumbnailPngBase64;
  if (typeof rawThumb !== 'string' || rawThumb.length < 64) return gcodeText;
  const cleanB64 = rawThumb.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').replace(/\s+/g, '');
  if (cleanB64.length < 64) return gcodeText;

  const brand = String(payload.printerBrand || '').toLowerCase();
  const dims =
    brand === 'elegoo'
      ? '144x144'
      : brand === 'flashforge'
        ? '140x110'
        : '260x260';

  const lines = [];
  for (let i = 0; i < cleanB64.length; i += 78) {
    lines.push(`; ${cleanB64.slice(i, i + 78)}`);
  }
  const block = [
    '; THUMBNAIL_BLOCK_START',
    ';',
    `; thumbnail begin ${dims} ${cleanB64.length}`,
    ...lines,
    '; thumbnail end',
    '; THUMBNAIL_BLOCK_END',
    '',
  ].join('\n');

  // Insert right after HEADER_BLOCK_END (matching AnycubicSlicerNext & ElegooSlicer), else at top
  if (/;\s*HEADER_BLOCK_END\r?\n/i.test(gcodeText.slice(0, 8192))) {
    return gcodeText.replace(/(;\s*HEADER_BLOCK_END\r?\n)/i, `$1${block}`);
  }
  return block + gcodeText;
}

/**
 * Stamps target printer brand & model inside the G-code header without pushing
 * `; HEADER_BLOCK_START` off line 1 (critical for Anycubic Kobra X firmware parsers).
 */
export function stampTargetPrinterMetadata(gcodeText, payload) {
  const brand = String(payload.printerBrand || 'generic')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  const model = String(payload.printerModel || 'generic')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  const stamp = `; badee_target_brand = ${brand}\n; badee_target_model = ${model}\n`;
  if (/;\s*badee_target_brand\s*=/i.test(gcodeText.slice(0, 2048))) return gcodeText;
  if (/^\s*;\s*HEADER_BLOCK_START\r?\n/i.test(gcodeText)) {
    return gcodeText.replace(/^(\s*;\s*HEADER_BLOCK_START\r?\n)/i, `$1${stamp}`);
  }
  return stamp + gcodeText;
}

const FORBIDDEN_CUSTOM_GCODE_RE =
  /\b(M500|M502|M301|M303|M304|M997|M112|M906|M907|M92|M206|M428|G29|FIRMWARE_RESTART|RESTART|SAVE_CONFIG|PID_CALIBRATE|SHUTDOWN|SET_TMC_CURRENT|STEPPER_BUZZ|SDCARD_RESET_FILE)\b/i;

/**
 * Translates empirically verified firmware dialect commands for target printers.
 * For Anycubic Kobra X (OEM AnycubicSlicerNext 2.0.0.7 verified):
 *   - SET_PRESSURE_ADVANCE ADVANCE=<k> -> M900 K<k>
 *   - Marlin2 M204 P<v> (without S) -> M204 S<v>
 */
export function translateGcodeForFirmwareDialect(gcodeText, payload) {
  const brand = String(payload?.printerBrand || '').toLowerCase();
  const model = String(payload?.printerModel || '').toLowerCase();
  const isAnycubicKobra = brand === 'anycubic' || model.includes('kobra');
  if (!isAnycubicKobra) return gcodeText;

  return gcodeText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(';')) return line;
      const codeOnly = trimmed.split(';')[0].trim();
      if (/^SET_PRESSURE_ADVANCE\b/i.test(codeOnly)) {
        const m = /\bADVANCE=([-+]?\d*\.?\d+)/i.exec(codeOnly);
        if (m) {
          const val = Number(m[1]);
          if (Number.isFinite(val) && val >= 0) {
            return `M900 K${val} ; translated from SET_PRESSURE_ADVANCE for Kobra X`;
          }
        }
      }
      if (/^M204\b/i.test(codeOnly) && !/\bS\d/i.test(codeOnly)) {
        const pMatch = /\bP(\d+(?:\.\d+)?)/i.exec(codeOnly);
        if (pMatch) {
          return `M204 S${pMatch[1]} ; translated from M204 P for Kobra X`;
        }
      }
      return line;
    })
    .join('\n');
}

/**
 * Injects Z-stepped M104 temperature tower changes AND/OR user Pause (`M400 U1`/`M600`) / Custom G-code
 * at exact target layers or Z heights cleanly after `;LAYER_CHANGE` markers.
 * Supports canonical `tempC` (with `nozzleTemp` fallback) and `type` (with `kind` fallback).
 */
export function applyLayerGcodeInjections(gcodeText, payload) {
  const s = payload.settings || {};
  const tempSteps = Array.isArray(s.tempTowerSteps)
    ? [...s.tempTowerSteps].sort((a, b) => a.zMm - b.zMm)
    : [];
  const layerActions = Array.isArray(s.layerActions) ? s.layerActions : [];
  if (tempSteps.length === 0 && layerActions.length === 0) return gcodeText;

  const isBambu = String(payload.printerBrand || '').toLowerCase() === 'bambu';
  const actionsByLayer = new Map();
  for (const act of layerActions) {
    const ln = Math.max(1, Math.round(Number(act.layer) || 0));
    if (!actionsByLayer.has(ln)) actionsByLayer.set(ln, []);
    actionsByLayer.get(ln).push(act);
  }

  let nextTempIdx = 0;
  let curLayer = 0;
  let curZ = 0;
  const lines = gcodeText.split(/\r?\n/);
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);

    if (line.startsWith(';LAYER_CHANGE')) {
      curLayer++;
      const nextZLine = lines[i + 1] || '';
      const zm = /^;Z:([\d.]+)/.exec(nextZLine) || /^;([\d.]+)$/.exec(nextZLine);
      if (zm) curZ = Number(zm[1]);

      while (nextTempIdx < tempSteps.length && curZ >= Number(tempSteps[nextTempIdx].zMm) - 0.05) {
        const rawTemp = Number(tempSteps[nextTempIdx].tempC ?? tempSteps[nextTempIdx].nozzleTemp);
        if (Number.isFinite(rawTemp)) {
          const t = Math.max(160, Math.min(350, Math.round(rawTemp)));
          out.push(`; TEMP_TOWER_STEP Z=${curZ.toFixed(2)} -> ${t}C`);
          out.push(`M104 S${t}`);
        }
        nextTempIdx++;
      }

      const acts = actionsByLayer.get(curLayer);
      if (acts) {
        for (const a of acts) {
          const actionType = a.type ?? a.kind;
          if (actionType === 'pause') {
            out.push(`; USER_PAUSE_AT_LAYER ${curLayer}`);
            out.push(isBambu ? 'M400 U1 ; Bambu pause' : 'M600 ; Pause / Filament change');
          } else if (actionType === 'filament_change') {
            const ext = Math.max(0, Math.min(15, Math.round(Number(a.extruder ?? 0))));
            out.push(`; USER_FILAMENT_CHANGE_AT_LAYER ${curLayer} -> T${ext}`);
            out.push(isBambu ? `M620 S${ext}A\nT${ext}\nM621 S${ext}A` : `T${ext}`);
          } else if (actionType === 'custom' && typeof a.gcode === 'string' && a.gcode.trim()) {
            const cleanedLines = a.gcode
              .split(/\r?\n/)
              .map((gl) => gl.trim())
              .filter((gl) => gl && !FORBIDDEN_CUSTOM_GCODE_RE.test(gl));
            if (cleanedLines.length > 0) {
              out.push(`; USER_CUSTOM_GCODE_AT_LAYER ${curLayer}`);
              out.push(...cleanedLines);
            }
          }
        }
      }
    }
  }
  return out.join('\n');
}

function parseDurationTextToSec(rhs) {
  if (!rhs) return null;
  let sec = 0;
  const d = /(\d+)\s*d/i.exec(rhs);
  const h = /(\d+)\s*h/i.exec(rhs);
  const m = /(\d+)\s*m(?!m)/i.exec(rhs);
  const s = /(\d+)\s*s/i.exec(rhs);
  if (d) sec += Number(d[1]) * 86400;
  if (h) sec += Number(h[1]) * 3600;
  if (m) sec += Number(m[1]) * 60;
  if (s) sec += Number(s[1]);
  return sec > 0 ? sec : null;
}

export function parseGcodeStats(gcodeText) {
  let estimatedSec = null;
  let filamentGrams = null;
  let filamentMm = null;
  let perFilamentGrams = [];
  let layerChangeCount = 0;
  let afterLayerChangeCount = 0;
  let toolchangeCount = 0;

  let start = 0;
  const len = gcodeText.length;
  while (start < len) {
    let end = gcodeText.indexOf('\n', start);
    if (end === -1) end = len;
    const l = gcodeText.slice(start, end).trimEnd();
    start = end + 1;

    if (l.startsWith(';LAYER_CHANGE')) {
      layerChangeCount++;
    } else if (l.startsWith('; AFTER_LAYER_CHANGE') || l.startsWith(';AFTER_LAYER_CHANGE')) {
      afterLayerChangeCount++;
    } else if (/^T(\d+)\b/.test(l)) {
      toolchangeCount++;
    } else if (estimatedSec === null && /estimated printing time/i.test(l)) {
      estimatedSec = parseDurationTextToSec(l.split('=')[1] || l.split(':')[1] || '');
    } else if (estimatedSec === null && /total estimated time\s*:/i.test(l)) {
      const m = /total estimated time\s*:\s*([^;]+)/i.exec(l);
      if (m) estimatedSec = parseDurationTextToSec(m[1]);
    } else if (estimatedSec === null && /model printing time\s*:/i.test(l)) {
      const m = /model printing time\s*:\s*([^;]+)/i.exec(l);
      if (m) estimatedSec = parseDurationTextToSec(m[1]);
    } else if (filamentGrams === null && /filament used \[g\]/i.test(l)) {
      const parts = (l.split('=')[1] || '')
        .split(',')
        .map((x) => Number.parseFloat(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      if (parts.length > 0) {
        perFilamentGrams = parts.map((n) => Math.round(n * 100) / 100);
        const sum = parts.reduce((acc, n) => acc + n, 0);
        if (sum > 0) filamentGrams = Math.round(sum * 10) / 10;
      }
    } else if (filamentMm === null && /filament used \[mm\]/i.test(l)) {
      const parts = (l.split('=')[1] || '')
        .split(',')
        .map((x) => Number.parseFloat(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      const sum = parts.reduce((acc, n) => acc + n, 0);
      if (sum > 0) filamentMm = sum;
    }
  }

  const layerCount = layerChangeCount > 0 ? layerChangeCount : afterLayerChangeCount;

  return {
    estimatedSec,
    filamentGrams: filamentGrams ?? 0,
    filamentMeters: filamentMm ? Math.round((filamentMm / 1000) * 100) / 100 : 0,
    perFilamentGrams,
    toolchangeCount: Math.max(0, toolchangeCount - 1),
    layerCount,
  };
}
