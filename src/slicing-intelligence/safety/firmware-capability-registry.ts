/**
 * Firmware Capability Registry (Master Plan V2 — Phase 1.2).
 *
 * Explicitly models verified, translated, unverified, unsupported, and forbidden
 * G-code commands per printer/firmware family. Never claims full support for
 * commands without empirical verification evidence.
 */

export type CommandSupportStatus =
  | 'supported_verified'
  | 'supported_unverified'
  | 'needs_translation'
  | 'unsupported'
  | 'dangerous_forbidden';

export interface FirmwareCommandSpec {
  command: string;
  status: CommandSupportStatus;
  canonicalEquivalent?: string;
  translateTo?: string;
  notes: string;
  verifiedSource?: string;
}

export interface FirmwareCapabilityProfile {
  id: string;
  brand: string;
  models: string[];
  displayName: string;
  recommendedOrcaFlavor: 'klipper' | 'marlin' | 'marlin2';
  verifiedFirmwareVersions: string[];
  verificationStatus: 'empirically_verified' | 'partially_verified' | 'unverified';
  commands: Record<string, FirmwareCommandSpec>;
}

export interface FirmwareCompatibilityAudit {
  profileId: string;
  brand: string;
  model: string;
  recommendedOrcaFlavor: 'klipper' | 'marlin' | 'marlin2';
  verificationStatus: FirmwareCapabilityProfile['verificationStatus'];
  verifiedFirmwareVersions: string[];
  supportedCommands: string[];
  translatedCommands: Array<{ from: string; to: string; count: number }>;
  unverifiedCommands: string[];
  unsupportedCommands: Array<{ command: string; reason: string }>;
  forbiddenCommands: Array<{ command: string; reason: string }>;
}

const COMMON_FORBIDDEN_KLIPPER: Record<string, FirmwareCommandSpec> = {
  FIRMWARE_RESTART: {
    command: 'FIRMWARE_RESTART',
    status: 'dangerous_forbidden',
    notes: 'Reboots printer MCU/host mid-print',
  },
  RESTART: {
    command: 'RESTART',
    status: 'dangerous_forbidden',
    notes: 'Restarts Klipper host software',
  },
  SAVE_CONFIG: {
    command: 'SAVE_CONFIG',
    status: 'dangerous_forbidden',
    notes: 'Overwrites persistent printer.cfg and restarts firmware',
  },
  PID_CALIBRATE: {
    command: 'PID_CALIBRATE',
    status: 'dangerous_forbidden',
    notes: 'Uncontrolled heater PID tuning routine',
  },
  SHUTDOWN: {
    command: 'SHUTDOWN',
    status: 'dangerous_forbidden',
    notes: 'Halts printer controller',
  },
  SET_TMC_CURRENT: {
    command: 'SET_TMC_CURRENT',
    status: 'dangerous_forbidden',
    notes: 'Arbitrary stepper motor current override',
  },
  STEPPER_BUZZ: {
    command: 'STEPPER_BUZZ',
    status: 'dangerous_forbidden',
    notes: 'Diagnostic stepper oscillation unsafe during print',
  },
  SDCARD_RESET_FILE: {
    command: 'SDCARD_RESET_FILE',
    status: 'dangerous_forbidden',
    notes: 'Resets active SD print state',
  },
};

export const FIRMWARE_CAPABILITY_PROFILES: Record<string, FirmwareCapabilityProfile> = {
  anycubic_kobra_x_hybrid: {
    id: 'anycubic_kobra_x_hybrid',
    brand: 'anycubic',
    models: ['kobra-x', 'kobra_x', 'kobra'],
    displayName: 'Anycubic Kobra X (Klipper-hybrid OEM dialect)',
    recommendedOrcaFlavor: 'klipper',
    verifiedFirmwareVersions: ['OEM AnycubicSlicerNext 2.0.0.7 golden output (2026-12-03, Bishop 495L)'],
    verificationStatus: 'partially_verified',
    commands: {
      ...COMMON_FORBIDDEN_KLIPPER,
      G9111: {
        command: 'G9111',
        status: 'supported_verified',
        notes: 'OEM startup macro: G9111 bedTemp=<C> extruderTemp=<C>',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      M900: {
        command: 'M900',
        status: 'supported_verified',
        notes: 'Pressure Advance via M900 K<value> (OEM standard on Kobra X)',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      SET_PRESSURE_ADVANCE: {
        command: 'SET_PRESSURE_ADVANCE',
        status: 'needs_translation',
        translateTo: 'M900',
        notes:
          'OrcaSlicer Klipper flavor emits SET_PRESSURE_ADVANCE ADVANCE=<k>; OEM Kobra X uses M900 K<k>. Translate for guaranteed compatibility.',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      M204: {
        command: 'M204',
        status: 'supported_verified',
        notes: 'OEM Kobra X emits M204 S<accel> (15,938× observed). Prefer S over P/T.',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      SET_VELOCITY_LIMIT: {
        command: 'SET_VELOCITY_LIMIT',
        status: 'supported_verified',
        notes: 'Observed in OEM Kobra X G-code (1×); enforce ACCEL ceiling.',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      EXCLUDE_OBJECT_DEFINE: {
        command: 'EXCLUDE_OBJECT_DEFINE',
        status: 'supported_verified',
        notes: 'Skip Object metadata (observed in OEM Kobra X output)',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      EXCLUDE_OBJECT_START: {
        command: 'EXCLUDE_OBJECT_START',
        status: 'supported_verified',
        notes: 'Skip Object active start marker (991× observed in OEM Kobra X output)',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      EXCLUDE_OBJECT_END: {
        command: 'EXCLUDE_OBJECT_END',
        status: 'supported_verified',
        notes: 'Skip Object active end marker (observed in OEM Kobra X output)',
        verifiedSource: '1203-1218-obj_13_bishop_v5_plate(01)_PLA_0.2_1h30m56s.gcode',
      },
      M486: {
        command: 'M486',
        status: 'supported_unverified',
        notes:
          'Marlin2 object-cancel command; NOT used in OEM Kobra X G-code (which uses EXCLUDE_OBJECT_*). Mark unverified until tested on firmware.',
      },
      G2: {
        command: 'G2',
        status: 'supported_unverified',
        notes:
          'Clockwise arc move — unverified on stock Kobra X firmware; verify before enabling arc fitting.',
      },
      G3: {
        command: 'G3',
        status: 'supported_unverified',
        notes:
          'Counter-clockwise arc move — unverified on stock Kobra X firmware; verify before enabling arc fitting.',
      },
      M6211: {
        command: 'M6211',
        status: 'unsupported',
        notes: 'Elegoo CC2 Canvas AMS macro — forbidden on Anycubic Kobra X',
      },
      M729: {
        command: 'M729',
        status: 'unsupported',
        notes: 'Elegoo nozzle wipe macro — forbidden on Anycubic Kobra X',
      },
      M749: {
        command: 'M749',
        status: 'unsupported',
        notes: 'Elegoo bed mesh macro — forbidden on Anycubic Kobra X',
      },
      M141: {
        command: 'M141',
        status: 'unsupported',
        notes: 'Chamber heating not present on open-frame Anycubic Kobra X',
      },
      M191: {
        command: 'M191',
        status: 'unsupported',
        notes: 'Chamber heating wait not present on open-frame Anycubic Kobra X',
      },
      M620: {
        command: 'M620',
        status: 'unsupported',
        notes: 'Bambu Lab AMS filament switch macro — unsupported on Anycubic',
      },
      M621: {
        command: 'M621',
        status: 'unsupported',
        notes: 'Bambu Lab AMS filament switch confirm — unsupported on Anycubic',
      },
      M1002: {
        command: 'M1002',
        status: 'unsupported',
        notes: 'Bambu Lab status/stage macro — unsupported on Anycubic',
      },
    },
  },

  elegoo_klipper: {
    id: 'elegoo_klipper',
    brand: 'elegoo',
    models: ['cc1', 'cc2', 'centauri-carbon', 'centauri-carbon-2'],
    displayName: 'Elegoo Centauri Carbon (Klipper)',
    recommendedOrcaFlavor: 'klipper',
    verifiedFirmwareVersions: ['ElegooSlicer / Centauri Carbon Klipper'],
    verificationStatus: 'partially_verified',
    commands: {
      ...COMMON_FORBIDDEN_KLIPPER,
      SET_PRESSURE_ADVANCE: {
        command: 'SET_PRESSURE_ADVANCE',
        status: 'supported_verified',
        notes: 'Native Klipper pressure advance',
      },
      SET_VELOCITY_LIMIT: {
        command: 'SET_VELOCITY_LIMIT',
        status: 'supported_verified',
        notes: 'Native Klipper velocity/accel control',
      },
      EXCLUDE_OBJECT_DEFINE: {
        command: 'EXCLUDE_OBJECT_DEFINE',
        status: 'supported_verified',
        notes: 'Klipper Skip Object definition',
      },
      EXCLUDE_OBJECT_START: {
        command: 'EXCLUDE_OBJECT_START',
        status: 'supported_verified',
        notes: 'Klipper Skip Object start',
      },
      EXCLUDE_OBJECT_END: {
        command: 'EXCLUDE_OBJECT_END',
        status: 'supported_verified',
        notes: 'Klipper Skip Object end',
      },
      M204: {
        command: 'M204',
        status: 'supported_verified',
        notes: 'Klipper M204 S<accel>',
      },
      M729: {
        command: 'M729',
        status: 'supported_verified',
        notes: 'Elegoo Centauri Carbon OEM nozzle clean macro',
      },
      M749: {
        command: 'M749',
        status: 'supported_verified',
        notes: 'Elegoo Centauri Carbon OEM end-print park/mesh macro',
      },
      SET_PRINT_STATS_INFO: {
        command: 'SET_PRINT_STATS_INFO',
        status: 'supported_verified',
        notes: 'Klipper layer progress notification emitted in OEM Elegoo CC start/layer G-code',
      },
      G2: {
        command: 'G2',
        status: 'supported_unverified',
        notes:
          'Helical/CW arc move (emitted in OEM CC end G-code G2 I1 J0 Z+0.5; mark hardware unverified until confirmed on physical CC1)',
      },
      G3: {
        command: 'G3',
        status: 'supported_unverified',
        notes:
          'Helical/CCW arc move (emitted in OEM CC start purge G3 I-1 J0 Z0.6; mark hardware unverified until confirmed on physical CC1)',
      },
      M6211: {
        command: 'M6211',
        status: 'supported_unverified',
        notes: 'Elegoo Canvas AMS macro (multi-spool CC2 only; stripped on single-spool CC1)',
      },
      G9111: {
        command: 'G9111',
        status: 'unsupported',
        notes: 'Anycubic Kobra startup macro — forbidden on Elegoo',
      },
      M620: {
        command: 'M620',
        status: 'unsupported',
        notes: 'Bambu Lab AMS macro — forbidden on Elegoo',
      },
      M621: {
        command: 'M621',
        status: 'unsupported',
        notes: 'Bambu Lab AMS macro — forbidden on Elegoo',
      },
      M1002: {
        command: 'M1002',
        status: 'unsupported',
        notes: 'Bambu Lab stage macro — forbidden on Elegoo',
      },
    },
  },

  bambu_marlin: {
    id: 'bambu_marlin',
    brand: 'bambu',
    models: ['a1', 'a1-mini', 'a2l', 'p1p', 'p1s', 'p2s', 'x1', 'x1c', 'x1e', 'h2d'],
    displayName: 'Bambu Lab Firmware (Bambu Marlin)',
    recommendedOrcaFlavor: 'marlin',
    verifiedFirmwareVersions: ['Bambu Studio / OrcaSlicer Bambu Marlin'],
    verificationStatus: 'partially_verified',
    commands: {
      ...COMMON_FORBIDDEN_KLIPPER,
      M900: {
        command: 'M900',
        status: 'supported_verified',
        notes: 'Bambu Linear/Pressure Advance M900 K<val>',
      },
      M204: {
        command: 'M204',
        status: 'supported_verified',
        notes: 'Bambu acceleration control',
      },
      M620: {
        command: 'M620',
        status: 'supported_verified',
        notes: 'Bambu AMS filament switch start',
      },
      M621: {
        command: 'M621',
        status: 'supported_verified',
        notes: 'Bambu AMS filament switch end',
      },
      M1002: {
        command: 'M1002',
        status: 'supported_verified',
        notes: 'Bambu print stage notification',
      },
      M970: {
        command: 'M970',
        status: 'supported_unverified',
        notes: 'Bambu Lab A1 resonance/vibration calibration sweep in OEM BambuStudio start template',
      },
      M974: {
        command: 'M974',
        status: 'supported_unverified',
        notes: 'Bambu Lab A1 vibration sweep confirm in OEM BambuStudio start template',
      },
      M975: {
        command: 'M975',
        status: 'supported_unverified',
        notes: 'Bambu Lab vibration suppression toggle',
      },
      M983: {
        command: 'M983',
        status: 'supported_unverified',
        notes: 'Bambu Lab A1 dynamic extrusion / flow calibration command',
      },
      M984: {
        command: 'M984',
        status: 'supported_unverified',
        notes: 'Bambu Lab A1 dynamic extrusion confirm command',
      },
      G29: {
        command: 'G29',
        status: 'supported_verified',
        notes: 'Bambu Lab bed leveling / offset',
      },
      G39: {
        command: 'G39',
        status: 'supported_unverified',
        notes: 'Bambu Lab A1 nozzle clumping detection check',
      },
      G9111: {
        command: 'G9111',
        status: 'unsupported',
        notes: 'Anycubic Kobra macro — forbidden on Bambu Lab',
      },
      M6211: {
        command: 'M6211',
        status: 'unsupported',
        notes: 'Elegoo Canvas macro — forbidden on Bambu Lab',
      },
      M729: {
        command: 'M729',
        status: 'unsupported',
        notes: 'Elegoo nozzle wipe macro — forbidden on Bambu Lab',
      },
      M749: {
        command: 'M749',
        status: 'unsupported',
        notes: 'Elegoo bed mesh macro — forbidden on Bambu Lab',
      },
    },
  },

  flashforge_klipper: {
    id: 'flashforge_klipper',
    brand: 'flashforge',
    models: ['creator-5', 'creator-5-pro', 'adventurer-5m', 'ad5m', 'ad5m-pro'],
    displayName: 'FlashForge Klipper Firmware',
    recommendedOrcaFlavor: 'klipper',
    verifiedFirmwareVersions: [],
    verificationStatus: 'unverified',
    commands: {
      ...COMMON_FORBIDDEN_KLIPPER,
      SET_PRESSURE_ADVANCE: {
        command: 'SET_PRESSURE_ADVANCE',
        status: 'supported_unverified',
        notes: 'Standard Klipper PA — pending live firmware verification on Creator 5',
      },
      SET_VELOCITY_LIMIT: {
        command: 'SET_VELOCITY_LIMIT',
        status: 'supported_unverified',
        notes: 'Standard Klipper velocity/accel limit',
      },
      M204: {
        command: 'M204',
        status: 'supported_unverified',
        notes: 'Standard acceleration command',
      },
      M191: {
        command: 'M191',
        status: 'supported_unverified',
        notes:
          'Emitted as M191 S0 in upstream OrcaSlicer Flashforge Creator 5 start template (no active chamber heater on standard Creator 5)',
      },
      G2: {
        command: 'G2',
        status: 'supported_unverified',
        notes:
          'Arc fitting CW move (upstream Creator 5 process enables arc fitting; physical hardware verification required)',
      },
      G3: {
        command: 'G3',
        status: 'supported_unverified',
        notes:
          'Arc fitting CCW move (upstream Creator 5 process enables arc fitting; physical hardware verification required)',
      },
      G9111: {
        command: 'G9111',
        status: 'unsupported',
        notes: 'Anycubic Kobra macro — unsupported on FlashForge',
      },
      M6211: {
        command: 'M6211',
        status: 'unsupported',
        notes: 'Elegoo macro — unsupported on FlashForge',
      },
      M729: {
        command: 'M729',
        status: 'unsupported',
        notes: 'Elegoo macro — unsupported on FlashForge',
      },
      M749: {
        command: 'M749',
        status: 'unsupported',
        notes: 'Elegoo macro — unsupported on FlashForge',
      },
      M620: {
        command: 'M620',
        status: 'unsupported',
        notes: 'Bambu AMS macro — unsupported on FlashForge',
      },
      M621: {
        command: 'M621',
        status: 'unsupported',
        notes: 'Bambu AMS macro — unsupported on FlashForge',
      },
    },
  },

  generic_unverified: {
    id: 'generic_unverified',
    brand: 'generic',
    models: [],
    displayName: 'Generic / Unverified Firmware',
    recommendedOrcaFlavor: 'marlin2',
    verifiedFirmwareVersions: [],
    verificationStatus: 'unverified',
    commands: {
      ...COMMON_FORBIDDEN_KLIPPER,
    },
  },
};

export function resolveFirmwareCapabilityProfile(
  brand?: string | null,
  model?: string | null,
): FirmwareCapabilityProfile {
  const b = (brand ?? '').trim().toLowerCase();
  const m = (model ?? '').trim().toLowerCase();

  if (b === 'anycubic' || m.includes('kobra')) {
    return FIRMWARE_CAPABILITY_PROFILES.anycubic_kobra_x_hybrid;
  }
  if (b === 'elegoo' || m === 'cc1' || m === 'cc2' || m.includes('centauri')) {
    return FIRMWARE_CAPABILITY_PROFILES.elegoo_klipper;
  }
  if (b === 'bambu' || /^(a1|a2|p1|p2|x1|h2d)/.test(m)) {
    return FIRMWARE_CAPABILITY_PROFILES.bambu_marlin;
  }
  if (b === 'flashforge' || m.includes('creator-5') || m.includes('ad5m')) {
    return FIRMWARE_CAPABILITY_PROFILES.flashforge_klipper;
  }
  return FIRMWARE_CAPABILITY_PROFILES.generic_unverified;
}

/**
 * Translates firmware dialect commands whose translation is empirically verified
 * (e.g., Anycubic Kobra X: SET_PRESSURE_ADVANCE ADVANCE=<k> -> M900 K<k>).
 */
export function translateGcodeForFirmwareDialect(
  gcodeText: string,
  brand?: string | null,
  model?: string | null,
): {
  gcodeText: string;
  translations: Array<{ from: string; to: string; count: number }>;
  profileId: string;
} {
  const profile = resolveFirmwareCapabilityProfile(brand, model);
  if (profile.id !== 'anycubic_kobra_x_hybrid') {
    return { gcodeText, translations: [], profileId: profile.id };
  }

  let paCount = 0;
  let m204PtCount = 0;
  const translated = gcodeText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(';')) return line;
      const codeOnly = trimmed.split(';')[0].trim();
      if (/^SET_PRESSURE_ADVANCE\b/i.test(codeOnly)) {
        const advMatch = /\bADVANCE=([-+]?\d*\.?\d+)/i.exec(codeOnly);
        if (advMatch) {
          const val = Number(advMatch[1]);
          if (Number.isFinite(val) && val >= 0) {
            paCount++;
            return `M900 K${val} ; translated from SET_PRESSURE_ADVANCE for Kobra X`;
          }
        }
      }
      // If any Marlin2 M204 P<val> / T<val> was emitted without S<val>, convert P -> S for Kobra X Klipper compatibility
      if (/^M204\b/i.test(codeOnly) && !/\bS\d/i.test(codeOnly)) {
        const pMatch = /\bP(\d+(?:\.\d+)?)/i.exec(codeOnly);
        if (pMatch) {
          m204PtCount++;
          return `M204 S${pMatch[1]} ; translated from Marlin2 M204 P for Kobra X`;
        }
      }
      return line;
    })
    .join('\n');

  const translations: Array<{ from: string; to: string; count: number }> = [];
  if (paCount > 0) {
    translations.push({ from: 'SET_PRESSURE_ADVANCE', to: 'M900', count: paCount });
  }
  if (m204PtCount > 0) {
    translations.push({ from: 'M204 P', to: 'M204 S', count: m204PtCount });
  }
  return { gcodeText: translated, translations, profileId: profile.id };
}

/**
 * Audits all firmware-relevant commands observed inside a G-code file against the
 * target printer's FirmwareCapabilityProfile.
 */
export function auditGcodeFirmwareCompatibility(
  gcodeText: string,
  brand?: string | null,
  model?: string | null,
): FirmwareCompatibilityAudit {
  const profile = resolveFirmwareCapabilityProfile(brand, model);
  const supportedSet = new Set<string>();
  const unverifiedSet = new Set<string>();
  const unsupportedMap = new Map<string, string>();
  const forbiddenMap = new Map<string, string>();
  const needsTransCounts = new Map<string, { to: string; count: number }>();

  const lines = gcodeText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(';')) continue;
    const code = line.split(';')[0].trim();
    if (!code) continue;
    const cmd = code.split(/\s+/)[0].toUpperCase();
    const spec = profile.commands[cmd];
    if (!spec) continue;

    switch (spec.status) {
      case 'supported_verified':
        supportedSet.add(cmd);
        break;
      case 'supported_unverified':
        unverifiedSet.add(cmd);
        break;
      case 'needs_translation': {
        const prev = needsTransCounts.get(cmd);
        needsTransCounts.set(cmd, {
          to: spec.translateTo ?? 'unknown',
          count: (prev?.count ?? 0) + 1,
        });
        break;
      }
      case 'unsupported':
        if (!unsupportedMap.has(cmd)) unsupportedMap.set(cmd, spec.notes);
        break;
      case 'dangerous_forbidden':
        if (!forbiddenMap.has(cmd)) forbiddenMap.set(cmd, spec.notes);
        break;
    }
  }

  return {
    profileId: profile.id,
    brand: brand ?? profile.brand,
    model: model ?? 'unknown',
    recommendedOrcaFlavor: profile.recommendedOrcaFlavor,
    verificationStatus: profile.verificationStatus,
    verifiedFirmwareVersions: [...profile.verifiedFirmwareVersions],
    supportedCommands: [...supportedSet].sort(),
    translatedCommands: [...needsTransCounts.entries()].map(([from, info]) => ({
      from,
      to: info.to,
      count: info.count,
    })),
    unverifiedCommands: [...unverifiedSet].sort(),
    unsupportedCommands: [...unsupportedMap.entries()].map(([command, reason]) => ({
      command,
      reason,
    })),
    forbiddenCommands: [...forbiddenMap.entries()].map(([command, reason]) => ({
      command,
      reason,
    })),
  };
}
