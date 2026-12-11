import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Injectable } from '@nestjs/common';
import type { ConfigLayerMap, ConfigurationTargetBundle, ScalarParamValue } from './config-resolver';

/**
 * Authoritative Printer Profile Registry (Phase 11.2 Pre-Flight).
 *
 * Single source of truth shared by Slicer Studio, Worker payload builder,
 * Headless Slicing, and Portable Offline Lab.
 *
 * Rules enforced:
 *  - Built strictly from pinned OEM/upstream profile trees with full
 *    `inherits -> include -> leaf` resolution and SHA-256 provenance chains.
 *  - Zero LLM-synthesized hardware specs; zero silent cross-printer fallback.
 *  - Fail-closed for missing/mismatched identity, kinematics, or blocked contexts.
 *  - Explicitly separates advertised limits, OEM preset limits, and calibrated limits.
 *  - Never globally forces `enable_pressure_advance = 1` when `pressure_advance > 0`;
 *    resolves PA strictly from OEM profile, firmware capability, and calibration context.
 *  - Resolves effective retraction per exact (printer, nozzle, filament).
 */

export interface ProfileChainEntry {
  rel: string;
  name: string;
  type: string;
  sha256: string;
}

export interface AuthoritativePrinterMeta {
  printerId: string;
  brand: string;
  modelSlug: string;
  exactModel: string;
  displayName: string;
  accessoryMode: string;
  kinematicsType: 'core_xy' | 'bed_slinger';
  enclosed: boolean;
  extruderType: 'direct_drive' | 'bowden';
  sourceTier: 'oem_verified' | 'upstream_orca_audited';
  sourceLabel: string;
  pinnedCommitOrVersion: string | null;
  firmwarePaCommand: 'M900' | 'SET_PRESSURE_ADVANCE' | 'firmware_managed';
  declaredNozzlesMm: number[];
  physicalReadiness: 'unverified';
}

export interface AuthoritativeProfileContext {
  contextId: string;
  printerId: string;
  brand: string;
  modelSlug: string;
  exactModel: string;
  displayName: string;
  accessoryMode: string;
  physicalToolheadCount: number;
  nozzleDiameterMm: number;
  nozzleType: string;
  materialFamily: 'PLA' | 'PETG';
  machineProfileName: string;
  processProfileName: string | null;
  filamentProfileName: string | null;
  buildVolumeMm: { x: number; y: number; z: number };
  bedExcludeArea: string[];
  gcodeFlavor: string;
  layerHeightBoundsMm: { min: number | null; max: number | null };
  pressureAdvancePolicy: {
    oemEnablePressureAdvance: boolean | null;
    oemPressureAdvanceK: number | null;
    firmwarePaCommand: 'M900' | 'SET_PRESSURE_ADVANCE' | 'firmware_managed';
    effectiveDefaultEnabled: boolean;
  };
  effectiveRetractionPolicy: {
    machineRetractionLengthMm: number | null;
    filamentRetractionOverrideMm: number | null;
    expectedEffectiveRetractionMm: number | null;
    retractionSpeedMmS: number | null;
    deretractionSpeedMmS: number | null;
    zHopMm: number | null;
    zHopType: string | null;
  };
  limitsSeparation: {
    advertisedMaxAccelMmS2: number;
    oemPresetMaxAccelXMmS2: number | null;
    oemPresetMaxAccelYMmS2: number | null;
    oemPresetMaxAccelTravelMmS2: number | null;
    oemPresetMaxVolumetricMm3S: number | null;
    advertisedLimits?: {
      maxAccelMmS2: number;
    };
    oemPresetLimits?: {
      maxAccelXMmS2: number | null;
      maxAccelYMmS2: number | null;
      maxAccelTravelMmS2: number | null;
      maxAccelExtrudingMmS2: number | null;
      maxVolumetricMm3S: number | null;
    };
    engineEffectiveLimits?: {
      engineVersion: string;
      maxAccelXMmS2: number | null;
      maxAccelYMmS2: number | null;
      maxAccelTravelMmS2: number | null;
      maxAccelExtrudingMmS2: number | null;
      clampedByEngine: boolean;
      engineClampNote: string | null;
    };
    calibratedLimits: null;
  };
  filamentProfileIdentity?: {
    profileName: string | null;
    vendor: string;
    materialFamily: 'PLA' | 'PETG';
    materialVariant: string;
    sourceTier: 'oem_verified' | 'upstream_orca_audited';
    sourceLabel: string;
    pinnedCommitOrVersion: string | null;
    profileSha256: string | null;
    resolvedPayloadSha256: string;
    oemCompatiblePrinters: string[];
  };
  templateProvenance?: {
    startTemplateSha256: string | null;
    endTemplateSha256: string | null;
    startTemplateSource: string;
  };
  sourceProvenance: {
    sourceKey: string;
    sourceTier: 'oem_verified' | 'upstream_orca_audited';
    sourceLabel: string;
    pinnedCommitOrVersion: string | null;
    inheritanceResolutionOk: boolean;
    machineChain: ProfileChainEntry[];
    processChain: ProfileChainEntry[];
    filamentChain: ProfileChainEntry[];
    orca23RuntimeTemplateReference: {
      source: string;
      sha256: string | null;
      startLength: number;
      endLength: number;
    } | null;
  };
  status: 'eligible_virtual_slicing' | 'blocked';
  orca23RuntimeVerified: boolean;
  physicalReadiness: 'unverified';
  blockReasons: string[];
  auditWarnings: string[];
  resolvedMachineProfile: Record<string, unknown>;
  resolvedProcessProfile: Record<string, unknown>;
  resolvedFilamentProfile: Record<string, unknown>;
}

export interface AuthoritativeRegistryDocument {
  schemaVersion: string;
  generatedAt: string;
  policyNotes: string[];
  sources: Record<string, unknown>;
  printers: Record<string, AuthoritativePrinterMeta>;
  summary: {
    totalContexts: number;
    eligibleContexts: number;
    blockedContexts: number;
  };
  contexts: AuthoritativeProfileContext[];
}

export interface ResolvedPaDecision {
  enabled: boolean;
  valueK: number | null;
  firmwareCommand: 'M900' | 'SET_PRESSURE_ADVANCE' | 'firmware_managed';
  source: 'explicit_override' | 'calibration' | 'oem_profile' | 'disabled_default';
  reason: string;
}

export interface ResolvedRetractionDecision {
  expectedEffectiveRetractionMm: number | null;
  source: 'filament_override' | 'machine_nozzle_oem' | 'explicit_override' | 'unknown';
  machineRetractionMm: number | null;
  filamentRetractionOverrideMm: number | null;
}

export class AuthoritativeContextError extends Error {
  constructor(
    public readonly code: 'UNKNOWN_PRINTER_CONTEXT' | 'CONTEXT_BLOCKED' | 'IDENTITY_OR_KINEMATICS_MISSING',
    public readonly contextKey: string,
    public readonly reasons: string[],
  ) {
    super(`[AuthoritativeProfileRegistry:${code}] ${contextKey}: ${reasons.join('; ')}`);
    this.name = 'AuthoritativeContextError';
  }
}

const PRINTER_MODEL_ALIASES: Record<string, string> = {
  'bambu:a1': 'bambu:a1',
  'bambu:a1-combo': 'bambu:a1',
  'bambu:bambu-lab-a1': 'bambu:a1',
  'bambu:bambu lab a1': 'bambu:a1',
  'bambu:bambu lab a1 combo': 'bambu:a1',
  'elegoo:cc1': 'elegoo:cc1',
  'elegoo:centauri-carbon': 'elegoo:cc1',
  'elegoo:centauri carbon': 'elegoo:cc1',
  'elegoo:elegoo centauri carbon': 'elegoo:cc1',
  'anycubic:kobra-x': 'anycubic:kobra-x',
  'anycubic:kobra_x': 'anycubic:kobra-x',
  'anycubic:kobra x': 'anycubic:kobra-x',
  'anycubic:anycubic kobra x': 'anycubic:kobra-x',
  'flashforge:creator-5': 'flashforge:creator-5',
  'flashforge:creator5': 'flashforge:creator-5',
  'flashforge:creator 5': 'flashforge:creator-5',
  'flashforge:flashforge creator 5': 'flashforge:creator-5',
};

function firstScalar(val: unknown): string | number | boolean | null {
  const raw = Array.isArray(val) ? val[0] : val;
  if (raw === undefined || raw === null || raw === 'nil' || raw === '') return null;
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw;
  const s = String(raw).trim();
  if (!s) return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  // Preserve strings with '%' or coordinates like '0x0' or multi-line G-code
  if (/%|x|\n|\r|\s/i.test(s)) return s;
  const n = Number(s);
  return Number.isFinite(n) ? n : s;
}

function toFlatTargetMap(raw: Record<string, unknown>, keepArrayKeys: Set<string>): ConfigLayerMap {
  const out: ConfigLayerMap = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (keepArrayKeys.has(k)) {
      out[k] = Array.isArray(v) ? v.map(String).join(',') : String(v);
      continue;
    }
    if (k.endsWith('_gcode')) {
      out[k] = String(v);
      continue;
    }
    const sc = firstScalar(v);
    if (sc !== null) out[k] = sc as ScalarParamValue;
  }
  return out;
}

const KEEP_MACHINE_ARRAY_KEYS = new Set(['printable_area', 'bed_exclude_area']);

let cachedRegistry: { doc: AuthoritativeRegistryDocument; digest: string } | null = null;

function resolveDataFilePath(): string {
  const candidates = [
    path.join(__dirname, 'authoritative-profile-registry.data.json'),
    path.resolve(
      process.cwd(),
      'src',
      'slicing-intelligence',
      'configuration',
      'authoritative-profile-registry.data.json',
    ),
    path.resolve(
      process.cwd(),
      'dist',
      'slicing-intelligence',
      'configuration',
      'authoritative-profile-registry.data.json',
    ),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Authoritative profile registry data file not found. Checked: ${candidates.join(', ')}`);
}

export function loadAuthoritativeRegistry(): {
  doc: AuthoritativeRegistryDocument;
  digest: string;
} {
  if (!cachedRegistry) {
    const filePath = resolveDataFilePath();
    const rawText = fs.readFileSync(filePath, 'utf8');
    const digest = createHash('sha256').update(rawText).digest('hex');
    const doc = JSON.parse(rawText) as AuthoritativeRegistryDocument;
    cachedRegistry = { doc, digest };
  }
  return cachedRegistry;
}

export function canonicalizeAuthoritativePrinterId(
  brand?: string | null,
  model?: string | null,
): string | null {
  const b = (brand ?? '').trim().toLowerCase();
  const m = (model ?? '').trim().toLowerCase();
  if (!b && !m) return null;
  // Never confuse Centauri Carbon 2 with Centauri Carbon (Gen 1) or Creator 5 Pro with Creator 5!
  if (m.includes('carbon 2') || m === 'cc2' || m === 'centauri-carbon-2') return null;
  if (m.includes('creator 5 pro') || m === 'creator-5-pro') return null;
  if (m.includes('a1 mini') || m === 'a1-mini') return null;
  const direct = PRINTER_MODEL_ALIASES[`${b}:${m}`];
  if (direct) return direct;
  return null;
}

@Injectable()
export class AuthoritativeProfileRegistryService {
  private readonly doc: AuthoritativeRegistryDocument;
  private readonly digest: string;
  private readonly byContextId: Map<string, AuthoritativeProfileContext>;

  constructor() {
    const loaded = loadAuthoritativeRegistry();
    this.doc = loaded.doc;
    this.digest = loaded.digest;
    this.byContextId = new Map(this.doc.contexts.map((c) => [c.contextId, c]));
  }

  getRegistryDigest(): string {
    return this.digest;
  }

  getSummary(): AuthoritativeRegistryDocument['summary'] & {
    schemaVersion: string;
    registryDigest: string;
  } {
    return {
      ...this.doc.summary,
      schemaVersion: this.doc.schemaVersion,
      registryDigest: this.digest,
    };
  }

  listPrinters(): AuthoritativePrinterMeta[] {
    return Object.values(this.doc.printers);
  }

  listContexts(filter?: {
    printerIds?: string[];
    nozzlesMm?: number[];
    materials?: Array<'PLA' | 'PETG'>;
    status?: 'eligible_virtual_slicing' | 'blocked';
  }): AuthoritativeProfileContext[] {
    return this.doc.contexts.filter((c) => {
      if (filter?.status && c.status !== filter.status) return false;
      if (filter?.printerIds && filter.printerIds.length > 0 && !filter.printerIds.includes(c.printerId)) {
        return false;
      }
      if (
        filter?.nozzlesMm &&
        filter.nozzlesMm.length > 0 &&
        !filter.nozzlesMm.some((n) => Math.abs(n - c.nozzleDiameterMm) < 0.02)
      ) {
        return false;
      }
      if (filter?.materials && filter.materials.length > 0 && !filter.materials.includes(c.materialFamily)) {
        return false;
      }
      return true;
    });
  }

  listEligibleContexts(filter?: {
    printerIds?: string[];
    nozzlesMm?: number[];
    materials?: Array<'PLA' | 'PETG'>;
  }): AuthoritativeProfileContext[] {
    return this.listContexts({ ...filter, status: 'eligible_virtual_slicing' });
  }

  listBlockedContexts(filter?: {
    printerIds?: string[];
    nozzlesMm?: number[];
    materials?: Array<'PLA' | 'PETG'>;
  }): AuthoritativeProfileContext[] {
    return this.listContexts({ ...filter, status: 'blocked' });
  }

  getByContextId(contextId: string): AuthoritativeProfileContext | null {
    return this.byContextId.get(contextId) ?? null;
  }

  isManagedAuthoritativePrinter(brand?: string | null, model?: string | null): boolean {
    return canonicalizeAuthoritativePrinterId(brand, model) !== null;
  }

  findContext(
    brand: string,
    model: string,
    nozzleDiameterMm: number,
    materialFamily: string,
  ): AuthoritativeProfileContext | null {
    const printerId = canonicalizeAuthoritativePrinterId(brand, model);
    if (!printerId) return null;
    const matUpper = materialFamily.trim().toUpperCase();
    const baseMat: 'PLA' | 'PETG' | null = matUpper.startsWith('PLA')
      ? 'PLA'
      : matUpper.startsWith('PETG')
        ? 'PETG'
        : null;
    if (!baseMat) return null;
    return (
      this.doc.contexts.find(
        (c) =>
          c.printerId === printerId &&
          Math.abs(c.nozzleDiameterMm - nozzleDiameterMm) < 0.02 &&
          c.materialFamily === baseMat,
      ) ?? null
    );
  }

  /**
   * Fail-closed context resolution: NEVER silently falls back to another printer,
   * another nozzle, or a blocked context!
   */
  resolveContextOrThrow(
    brand: string,
    model: string,
    nozzleDiameterMm: number,
    materialFamily: string,
  ): AuthoritativeProfileContext {
    const reqKey = `${brand}:${model}:${nozzleDiameterMm}:${materialFamily}`;
    const ctx = this.findContext(brand, model, nozzleDiameterMm, materialFamily);
    if (!ctx) {
      throw new AuthoritativeContextError('UNKNOWN_PRINTER_CONTEXT', reqKey, [
        `No authoritative profile context exists for (${reqKey}). Silent cross-printer or cross-nozzle fallback is forbidden.`,
      ]);
    }
    if (ctx.status !== 'eligible_virtual_slicing') {
      throw new AuthoritativeContextError('CONTEXT_BLOCKED', ctx.contextId, ctx.blockReasons);
    }
    const mach = ctx.resolvedMachineProfile;
    if (
      !mach.printer_model ||
      !mach.machine_max_acceleration_x ||
      !mach.machine_max_acceleration_y ||
      !mach.machine_max_speed_x
    ) {
      throw new AuthoritativeContextError('IDENTITY_OR_KINEMATICS_MISSING', ctx.contextId, [
        'Resolved machine profile is missing mandatory printer_model or axis kinematics.',
      ]);
    }
    return ctx;
  }

  /**
   * Priority 2 Item #1: Scoped Pressure Advance resolution.
   * NEVER forces enable_pressure_advance = 1 globally simply because pressure_advance > 0!
   */
  resolvePressureAdvanceDecision(
    context: AuthoritativeProfileContext,
    overrides?: {
      explicitEnablePa?: boolean | null;
      explicitPaK?: number | null;
      calibratedPaK?: number | null;
    },
  ): ResolvedPaDecision {
    const fw = context.pressureAdvancePolicy.firmwarePaCommand;
    if (overrides?.explicitEnablePa === false) {
      return {
        enabled: false,
        valueK: overrides.explicitPaK ?? context.pressureAdvancePolicy.oemPressureAdvanceK,
        firmwareCommand: fw,
        source: 'explicit_override',
        reason: 'Explicitly disabled by configuration override.',
      };
    }
    if (overrides?.explicitEnablePa === true) {
      const k =
        overrides.explicitPaK ?? overrides.calibratedPaK ?? context.pressureAdvancePolicy.oemPressureAdvanceK;
      return {
        enabled: k !== null && k > 0,
        valueK: k,
        firmwareCommand: fw,
        source: 'explicit_override',
        reason:
          k !== null && k > 0
            ? `Explicitly enabled with K=${k} (${fw}).`
            : 'Explicitly enabled but no positive PA K value available.',
      };
    }
    if (
      overrides?.calibratedPaK !== undefined &&
      overrides.calibratedPaK !== null &&
      overrides.calibratedPaK > 0 &&
      fw !== 'firmware_managed'
    ) {
      return {
        enabled: true,
        valueK: overrides.calibratedPaK,
        firmwareCommand: fw,
        source: 'calibration',
        reason: `Enabled from printer/material calibration K=${overrides.calibratedPaK} (${fw}).`,
      };
    }
    if (context.pressureAdvancePolicy.effectiveDefaultEnabled) {
      return {
        enabled: true,
        valueK: context.pressureAdvancePolicy.oemPressureAdvanceK,
        firmwareCommand: fw,
        source: 'oem_profile',
        reason: `Enabled per OEM filament profile (${context.filamentProfileName}) K=${context.pressureAdvancePolicy.oemPressureAdvanceK} (${fw}).`,
      };
    }
    return {
      enabled: false,
      valueK: context.pressureAdvancePolicy.oemPressureAdvanceK,
      firmwareCommand: fw,
      source: 'disabled_default',
      reason:
        fw === 'firmware_managed'
          ? `Disabled in slicer per OEM ${context.exactModel} policy (firmware-managed flow dynamics; PA value is not forced ON).`
          : `Disabled in slicer per OEM ${context.filamentProfileName} profile (enable_pressure_advance is not enabled in OEM source even if nominal PA=${context.pressureAdvancePolicy.oemPressureAdvanceK ?? 'null'} is stored).`,
    };
  }

  /**
   * Priority 2 Item #2: Context-scoped Effective Retraction resolution per (printer, nozzle, filament).
   */
  resolveEffectiveRetractionDecision(
    context: AuthoritativeProfileContext,
    overrides?: {
      filamentRetractionOverrideMm?: number | null;
      machineRetractionOverrideMm?: number | null;
    },
  ): ResolvedRetractionDecision {
    if (
      overrides?.filamentRetractionOverrideMm !== undefined &&
      overrides.filamentRetractionOverrideMm !== null &&
      overrides.filamentRetractionOverrideMm >= 0
    ) {
      return {
        expectedEffectiveRetractionMm: overrides.filamentRetractionOverrideMm,
        source: 'explicit_override',
        machineRetractionMm: context.effectiveRetractionPolicy.machineRetractionLengthMm,
        filamentRetractionOverrideMm: overrides.filamentRetractionOverrideMm,
      };
    }
    if (context.effectiveRetractionPolicy.filamentRetractionOverrideMm !== null) {
      return {
        expectedEffectiveRetractionMm: context.effectiveRetractionPolicy.filamentRetractionOverrideMm,
        source: 'filament_override',
        machineRetractionMm: context.effectiveRetractionPolicy.machineRetractionLengthMm,
        filamentRetractionOverrideMm: context.effectiveRetractionPolicy.filamentRetractionOverrideMm,
      };
    }
    const machRet =
      overrides?.machineRetractionOverrideMm ?? context.effectiveRetractionPolicy.machineRetractionLengthMm;
    return {
      expectedEffectiveRetractionMm: machRet,
      source: machRet !== null ? 'machine_nozzle_oem' : 'unknown',
      machineRetractionMm: machRet,
      filamentRetractionOverrideMm: null,
    };
  }

  /**
   * Builds a clean `ConfigurationTargetBundle` (factory preset layer) directly from an
   * authoritative context so Slicer Studio, Headless Slicing, and Offline Lab share
   * 100% identical baseline configuration values!
   */
  buildFactoryConfigurationBundle(context: AuthoritativeProfileContext): ConfigurationTargetBundle {
    const processMap = toFlatTargetMap(context.resolvedProcessProfile, new Set());
    const filamentMap = toFlatTargetMap(context.resolvedFilamentProfile, new Set());
    const printerMap = toFlatTargetMap(context.resolvedMachineProfile, KEEP_MACHINE_ARRAY_KEYS);

    // Enforce Priority 2 Item #1 explicitly in factory bundle!
    const paDecision = this.resolvePressureAdvanceDecision(context);
    filamentMap.enable_pressure_advance = paDecision.enabled;
    if (paDecision.valueK !== null) {
      filamentMap.pressure_advance = paDecision.valueK;
    }

    // Ensure bed temp canonical keys are aligned from OEM filament
    const bedTemp =
      filamentMap.textured_plate_temp ?? filamentMap.hot_plate_temp ?? filamentMap.cool_plate_temp;
    if (bedTemp !== undefined && filamentMap.textured_plate_temp === undefined) {
      filamentMap.textured_plate_temp = bedTemp;
    }

    // Ensure machine identity & nozzle diameter are explicitly pinned
    printerMap.printer_model = context.exactModel;
    printerMap.printer_variant = String(context.nozzleDiameterMm);
    printerMap.nozzle_diameter = context.nozzleDiameterMm;
    printerMap.gcode_flavor = context.gcodeFlavor;
    printerMap.authoritative_context_id = context.contextId;
    printerMap.authoritative_registry_digest = this.digest.slice(0, 16);

    return {
      process: processMap,
      filament: filamentMap,
      printer: printerMap,
      scene: {},
    };
  }
}
