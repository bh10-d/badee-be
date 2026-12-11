import { Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gzipSync } from 'zlib';
import { resolvePrinterHardwareSpecs } from '../../adapters/core/printer-specs';
import { PrismaService } from '../../database/prisma.service';
import { getBuiltInPresetsBundle } from '../../print-config/data/presets';
import type { ConfigurationTargetBundle } from '../configuration/config-resolver';
import {
  buildPrintContext,
  type CalibrationContext,
  type NozzleMaterialType,
  type PrintPurpose,
} from '../context/print-context';
import {
  assignDatasetSplitByModelFamily,
  type ExperimentDatasetSplit,
} from '../experiments/experiment-contracts';
import { ExperimentRepositoryService } from '../experiments/experiment-repository.service';
import type { EvidenceRecordV2, KnowledgeEntryV2 } from '../knowledge/knowledge-contracts';
import {
  type LegacyEvidenceRow,
  type LegacyPrintKnowledgeRow,
  mapLegacyDbRowToKnowledgeV2,
} from '../knowledge/knowledge-v1-v2-bridge';
import { CANONICAL_MEASUREMENT_ANALYZER_VERSION } from '../measurement/canonical-gcode-measurement.service';
import { FIRMWARE_CAPABILITY_PROFILES } from '../safety/firmware-capability-registry';
import {
  type ArtifactRetentionPolicy,
  assertNoSecretsInExport,
  DEFAULT_RETENTION_POLICY,
  EXPERIMENT_PACKAGE_SCHEMA_VERSION,
  type ExperimentBudgetSettings,
  type ExperimentModelSpec,
  type ExperimentPackageManifest,
  type ExperimentPackageProfiles,
  type ExperimentSearchStrategySettings,
  HOST_CONTEXT_SCHEMA_VERSION,
  type HostContextManifest,
  type OfflineCalibrationSnapshotPayload,
  type OfflineFirmwareCapabilitiesPayload,
  type OfflineHardwareConstraintsPayload,
  type OfflineKnowledgeSnapshotPayload,
  type OfflineVirtualExperienceSnapshotPayload,
  type PrintObjectiveWeights,
  type PrintRequirements,
} from './offline-lab-contracts';
import {
  buildChecksumsManifest,
  type PortableZipEntry,
  sha256Buffer,
  sha256String,
  writePortableZipFile,
} from './portable-zip.util';

/**
 * Host Experiment Package Exporter (Phase 11 Addendum — Section 3).
 *
 * Exports a completely self-contained, secret-free, version-pinned `experiment-package.zip`
 * containing STLs, immutable profiles, calibration snapshot, hardware constraints, firmware
 * capabilities, offline Knowledge Snapshot (with evidences & relationships), eligible
 * `development`-split virtual experience references, budgets, and retention policy.
 */

export interface ExportModelInput {
  modelId?: string;
  stlPath: string;
  filename?: string;
  modelFamily: string;
  modelLicense?: string;
  modelSource?: string;
  /** Optional explicit split override (default: deterministic assignDatasetSplitByModelFamily) */
  explicitDatasetSplit?: ExperimentDatasetSplit;
  purpose?: PrintPurpose;
  requirements?: PrintRequirements;
  objectiveOverride?: Partial<PrintObjectiveWeights>;
}

export interface ExportExperimentPackageRequest {
  outputZipPath: string;
  batchId?: string;
  models: ExportModelInput[];
  printerBrand: string;
  printerModel: string;
  extruderType?: 'direct_drive' | 'bowden' | 'unknown';
  nozzleDiameterMm?: number;
  nozzleMaterial?: NozzleMaterialType;
  materialCode: string;
  materialVariant?: string;
  filamentDensityGcm3?: number;
  filamentDiameterMm?: number;
  /** Optional immutable preset overrides merged on top of built-in brand pack */
  presetOverrides?: {
    process?: Record<string, string | number | boolean>;
    filament?: Record<string, string | number | boolean>;
    printer?: Record<string, string | number | boolean>;
    scene?: Record<string, string | number | boolean>;
  };
  /** Optional explicit calibration snapshot (otherwise queried from PrinterTunedProfile if Prisma available) */
  calibrationOverride?: CalibrationContext;
  /** Optional explicit offline knowledge entries (otherwise exported from PostgreSQL PrintKnowledgeEntry) */
  knowledgeEntriesOverride?: KnowledgeEntryV2[];
  knowledgeEvidencesOverride?: EvidenceRecordV2[];
  /** Include eligible `development`-split virtual experiments for offline Experience RAG (default true) */
  includeDevelopmentVirtualExperiences?: boolean;
  objectives?: Partial<PrintObjectiveWeights>;
  budgets?: Partial<ExperimentBudgetSettings>;
  searchStrategy?: Partial<ExperimentSearchStrategySettings>;
  retentionPolicy?: Partial<ArtifactRetentionPolicy>;
  engineVersion?: string;
  optimizerVersion?: string;
}

export interface ExportExperimentPackageResult {
  outputZipPath: string;
  packageId: string;
  batchId: string;
  packageBytes: number;
  packageSha256: string;
  manifest: ExperimentPackageManifest;
  models: ExperimentModelSpec[];
  knowledgeEntryCount: number;
  evidenceCount: number;
  virtualExperienceCount: number;
}

function buildDefaultFactoryPreset(
  brand: string,
  nozzleMm: number,
  materialCode: string,
  overrides?: ExportExperimentPackageRequest['presetOverrides'],
): ConfigurationTargetBundle {
  const bundle = getBuiltInPresetsBundle(brand);
  const machPreset =
    bundle.machines.find((m) => Math.abs(Number(m.values.nozzle_diameter ?? 0.4) - nozzleMm) < 0.05) ??
    bundle.machines[0];
  const procPreset = bundle.processes[0];
  const filPreset =
    bundle.filaments.find((f) =>
      String(f.name || '')
        .toUpperCase()
        .includes(materialCode.toUpperCase()),
    ) ?? bundle.filaments[0];

  return {
    process: {
      layer_height: Math.round(nozzleMm * 0.5 * 100) / 100,
      initial_layer_print_height: Math.max(0.2, Math.round(nozzleMm * 0.6 * 100) / 100),
      wall_loops: 2,
      top_shell_layers: 4,
      bottom_shell_layers: 3,
      sparse_infill_density: '15%',
      sparse_infill_pattern: 'gyroid',
      outer_wall_speed: 140,
      inner_wall_speed: 200,
      sparse_infill_speed: 220,
      internal_solid_infill_speed: 140,
      top_surface_speed: 100,
      travel_speed: 300,
      support_speed: 120,
      default_acceleration: 6500,
      outer_wall_acceleration: 4000,
      inner_wall_acceleration: 5000,
      travel_acceleration: 8000,
      enable_support: true,
      support_type: 'tree(auto)',
      support_style: 'default',
      support_threshold_angle: 30,
      support_top_z_distance: 0.2,
      brim_width: 0,
      seam_position: 'aligned',
      line_width: Math.round(nozzleMm * 1.05 * 100) / 100,
      outer_wall_line_width: Math.round(nozzleMm * 1.05 * 100) / 100,
      overhang_3_4_speed: 35,
      overhang_4_4_speed: 20,
      wall_generator: 'classic',
      enable_arc_fitting: false,
      infill_combination: false,
      ...(procPreset?.values as Record<string, string | number | boolean> | undefined),
      ...(overrides?.process ?? {}),
    },
    filament: {
      nozzle_temperature: 215,
      nozzle_temperature_initial_layer: 220,
      textured_plate_temp: 60,
      filament_flow_ratio: 0.96,
      filament_max_volumetric_speed: 13,
      pressure_advance: 0.036,
      filament_retraction_length: 1.3,
      filament_retraction_speed: 35,
      slow_down_for_layer_cooling: true,
      slow_down_layer_time: 5,
      slow_down_min_speed: 10,
      filament_density: 1.24,
      filament_diameter: 1.75,
      ...(filPreset?.values as Record<string, string | number | boolean> | undefined),
      ...(overrides?.filament ?? {}),
    },
    printer: {
      nozzle_diameter: nozzleMm,
      gcode_flavor: 'klipper',
      z_hop: 0.4,
      z_hop_types: 'Slope Lift',
      wipe: true,
      retract_when_changing_layer: true,
      ...(machPreset?.values as Record<string, string | number | boolean> | undefined),
      ...(overrides?.printer ?? {}),
    },
    scene: {
      ...(overrides?.scene ?? {}),
    },
  };
}

@Injectable()
export class ExperimentPackageExporterService {
  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly experimentRepo?: ExperimentRepositoryService,
  ) {}

  async exportPackage(req: ExportExperimentPackageRequest): Promise<ExportExperimentPackageResult> {
    if (!req.models || req.models.length === 0) {
      throw new Error('ExperimentPackageExporterService requires at least 1 STL model');
    }

    const nowIso = new Date().toISOString();
    const packageId = `pkg_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const batchId = req.batchId ?? `batch_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const nozzleMm = req.nozzleDiameterMm ?? 0.4;
    const hardwareSpecs = resolvePrinterHardwareSpecs(req.printerBrand, req.printerModel);

    // 1. Package & hash all STL artifacts (deduplicated by SHA-256 inside ZIP)
    const modelSpecs: ExperimentModelSpec[] = [];
    const stlEntriesByHash = new Map<string, PortableZipEntry>();
    for (let i = 0; i < req.models.length; i++) {
      const m = req.models[i];
      if (!fs.existsSync(m.stlPath)) {
        throw new Error(`STL file not found: ${m.stlPath}`);
      }
      const stlBuf = fs.readFileSync(m.stlPath);
      const stlSha256 = sha256Buffer(stlBuf);
      const packageStlPath = `stls/${stlSha256}.stl`;
      if (!stlEntriesByHash.has(stlSha256)) {
        stlEntriesByHash.set(stlSha256, {
          name: packageStlPath,
          data: stlBuf,
          compress: true,
        });
      }
      const filename = m.filename ?? path.basename(m.stlPath);
      const datasetSplit = assignDatasetSplitByModelFamily(
        m.modelFamily || stlSha256,
        undefined,
        m.explicitDatasetSplit ?? null,
      );

      modelSpecs.push({
        modelId: m.modelId ?? `mdl_${i + 1}_${stlSha256.slice(0, 8)}`,
        filename,
        packageStlPath,
        stlSha256,
        stlBytes: stlBuf.length,
        modelFamily: m.modelFamily,
        modelLicense: m.modelLicense ?? 'internal_workspace_fixture',
        modelSource: m.modelSource ?? filename,
        datasetSplit,
        purpose: m.purpose ?? 'unknown',
        requirements: m.requirements,
        objectiveOverride: m.objectiveOverride,
      });
    }

    // 2. Immutable profiles snapshot
    const immutableFactoryPreset = buildDefaultFactoryPreset(
      req.printerBrand,
      nozzleMm,
      req.materialCode,
      req.presetOverrides,
    );
    const profilesPayload: ExperimentPackageProfiles = {
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      extruderType: req.extruderType ?? 'direct_drive',
      nozzleDiameterMm: nozzleMm,
      nozzleMaterial: req.nozzleMaterial ?? 'brass',
      materialCode: req.materialCode,
      materialVariant: req.materialVariant ?? req.materialCode,
      filamentDensityGcm3:
        req.filamentDensityGcm3 ?? Number(immutableFactoryPreset.filament.filament_density ?? 1.24),
      filamentDiameterMm:
        req.filamentDiameterMm ?? Number(immutableFactoryPreset.filament.filament_diameter ?? 1.75),
      immutableFactoryPreset,
    };

    // 3. Calibration snapshot (read-only snapshot; NEVER includes credentials)
    const calibrationPayload = await this.loadCalibrationSnapshot(
      req.printerBrand,
      req.printerModel,
      req.materialCode,
      nozzleMm,
      req.calibrationOverride,
    );

    // 4. Hardware constraints & Firmware capabilities snapshot
    const hardwarePayload: OfflineHardwareConstraintsPayload = {
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      hardwareSpecs,
    };
    const firmwarePayload: OfflineFirmwareCapabilitiesPayload = {
      exportedAt: nowIso,
      profiles: FIRMWARE_CAPABILITY_PROFILES,
    };

    // 5. Offline Knowledge Snapshot (entries + evidences + causal relationship edges)
    const knowledgeSnapshot = await this.loadKnowledgeSnapshot(
      nowIso,
      req.knowledgeEntriesOverride,
      req.knowledgeEvidencesOverride,
    );

    // 6. Eligible `development`-ONLY Virtual Experiences for offline Experience RAG
    const virtualExperiences = await this.loadDevelopmentVirtualExperiences(
      nowIso,
      req.includeDevelopmentVirtualExperiences !== false,
    );

    // 7. Objectives, budgets, search strategy, retention policy
    const dummyCtx = buildPrintContext({
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      nozzleDiameterMm: nozzleMm,
      materialCode: req.materialCode,
      purpose: 'unknown',
    });
    const objectives: PrintObjectiveWeights = {
      ...dummyCtx.objective,
      ...(req.objectives ?? {}),
    };
    const budgets: ExperimentBudgetSettings = {
      maxCandidatesPerModel: Math.max(1, Math.min(50, req.budgets?.maxCandidatesPerModel ?? 10)),
      maxParallelModels: Math.max(1, Math.min(16, req.budgets?.maxParallelModels ?? 2)),
      maxMemoryMb: Math.max(512, req.budgets?.maxMemoryMb ?? 3584),
      sliceTimeoutMs: Math.max(15_000, req.budgets?.sliceTimeoutMs ?? 180_000),
      convergencePatienceRounds: Math.max(1, req.budgets?.convergencePatienceRounds ?? 2),
    };
    const searchStrategy: ExperimentSearchStrategySettings = {
      deterministicModeOnly: req.searchStrategy?.deterministicModeOnly ?? true,
      enableAdvisorCandidates: req.searchStrategy?.enableAdvisorCandidates ?? true,
      enableCommunityHypothesisCandidates: req.searchStrategy?.enableCommunityHypothesisCandidates ?? true,
      enableAdaptiveParetoMutation: req.searchStrategy?.enableAdaptiveParetoMutation ?? true,
      enableLocalFineZCandidates: req.searchStrategy?.enableLocalFineZCandidates ?? true,
      maxCommunityHypothesesPerModel: req.searchStrategy?.maxCommunityHypothesesPerModel ?? 2,
      randomSeed: req.searchStrategy?.randomSeed ?? 42,
    };
    const retentionPolicy: ArtifactRetentionPolicy = {
      ...DEFAULT_RETENTION_POLICY,
      ...(req.retentionPolicy ?? {}),
    };

    const manifest: ExperimentPackageManifest = {
      schemaVersion: EXPERIMENT_PACKAGE_SCHEMA_VERSION,
      packageId,
      batchId,
      createdAt: nowIso,
      exportedByHost: os.hostname(),
      pinnedVersions: {
        engineVersion: req.engineVersion ?? 'OrcaSlicer 2.3.0',
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion: req.optimizerVersion ?? '2.2.0-adaptive',
        knowledgeSnapshotVersion: knowledgeSnapshot.snapshotVersion,
        retrievalVersion: 'offline-structured-keyword-v2',
      },
      modelCount: modelSpecs.length,
      objectives,
      budgets,
      searchStrategy,
      retentionPolicy,
      secretsScrubbed: true,
      files: {
        models: 'models.json',
        profiles: 'profiles.json',
        calibrations: 'calibrations.json',
        hardwareConstraints: 'hardware-constraints.json',
        firmwareCapabilities: 'firmware-capabilities.json',
        knowledgeSnapshot: 'knowledge-snapshot.json.gz',
        virtualExperiences: 'virtual-experiences.json.gz',
        checksums: 'checksums.sha256',
      },
    };

    // Security Gate: recursively ensure ZERO secrets/credentials in ANY exported JSON!
    assertNoSecretsInExport(manifest, 'manifest');
    assertNoSecretsInExport(modelSpecs, 'models');
    assertNoSecretsInExport(profilesPayload, 'profiles');
    assertNoSecretsInExport(calibrationPayload, 'calibrations');
    assertNoSecretsInExport(hardwarePayload, 'hardwareConstraints');
    assertNoSecretsInExport(firmwarePayload, 'firmwareCapabilities');
    assertNoSecretsInExport(knowledgeSnapshot, 'knowledgeSnapshot');
    assertNoSecretsInExport(virtualExperiences, 'virtualExperiences');

    const entries: PortableZipEntry[] = [
      {
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'models.json',
        data: Buffer.from(JSON.stringify(modelSpecs, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'profiles.json',
        data: Buffer.from(JSON.stringify(profilesPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'calibrations.json',
        data: Buffer.from(JSON.stringify(calibrationPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'hardware-constraints.json',
        data: Buffer.from(JSON.stringify(hardwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'firmware-capabilities.json',
        data: Buffer.from(JSON.stringify(firmwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'knowledge-snapshot.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(knowledgeSnapshot), 'utf8')),
        compress: false,
      },
      {
        name: 'virtual-experiences.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(virtualExperiences), 'utf8')),
        compress: false,
      },
      ...stlEntriesByHash.values(),
    ];

    const checksumsText = buildChecksumsManifest(entries);
    entries.push({
      name: 'checksums.sha256',
      data: Buffer.from(checksumsText, 'utf8'),
      compress: true,
    });

    const written = writePortableZipFile(req.outputZipPath, entries);

    return {
      outputZipPath: req.outputZipPath,
      packageId,
      batchId,
      packageBytes: written.bytesWritten,
      packageSha256: written.sha256,
      manifest,
      models: modelSpecs,
      knowledgeEntryCount: knowledgeSnapshot.entryCount,
      evidenceCount: knowledgeSnapshot.evidenceCount,
      virtualExperienceCount: virtualExperiences.records.length,
    };
  }

  /**
   * Exports a reusable, secret-free `host-context-snapshot.zip` (Phase 11.1 — Section 7).
   * Contains ONLY pinned host knowledge, evidences, causal edges, calibrations, hardware/firmware
   * constraints, immutable profiles, and `development`-only virtual experiences (NO STLs!).
   * Copy ONCE to any offline lab machine so it can scan & run ANY `models/` folder offline!
   */
  async exportHostContextSnapshot(req: {
    outputZipPath: string;
    printerBrand: string;
    printerModel: string;
    extruderType?: 'direct_drive' | 'bowden' | 'unknown';
    nozzleDiameterMm?: number;
    nozzleMaterial?: NozzleMaterialType;
    materialCode: string;
    materialVariant?: string;
    filamentDensityGcm3?: number;
    filamentDiameterMm?: number;
    presetOverrides?: ExportExperimentPackageRequest['presetOverrides'];
    calibrationOverride?: CalibrationContext;
    knowledgeEntriesOverride?: KnowledgeEntryV2[];
    knowledgeEvidencesOverride?: EvidenceRecordV2[];
    includeDevelopmentVirtualExperiences?: boolean;
    engineVersion?: string;
    optimizerVersion?: string;
  }): Promise<{
    outputZipPath: string;
    contextId: string;
    bytesWritten: number;
    sha256: string;
    manifest: HostContextManifest;
    knowledgeEntryCount: number;
    evidenceCount: number;
    virtualExperienceCount: number;
  }> {
    const nowIso = new Date().toISOString();
    const contextId = `ctx_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const nozzleMm = req.nozzleDiameterMm ?? 0.4;
    const hardwareSpecs = resolvePrinterHardwareSpecs(req.printerBrand, req.printerModel);
    const immutableFactoryPreset = buildDefaultFactoryPreset(
      req.printerBrand,
      nozzleMm,
      req.materialCode,
      req.presetOverrides,
    );

    const profilesPayload: ExperimentPackageProfiles = {
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      extruderType: req.extruderType ?? 'direct_drive',
      nozzleDiameterMm: nozzleMm,
      nozzleMaterial: req.nozzleMaterial ?? 'brass',
      materialCode: req.materialCode,
      materialVariant: req.materialVariant ?? req.materialCode,
      filamentDensityGcm3:
        req.filamentDensityGcm3 ?? Number(immutableFactoryPreset.filament.filament_density ?? 1.24),
      filamentDiameterMm:
        req.filamentDiameterMm ?? Number(immutableFactoryPreset.filament.filament_diameter ?? 1.75),
      immutableFactoryPreset,
    };

    const calibrationPayload = await this.loadCalibrationSnapshot(
      req.printerBrand,
      req.printerModel,
      req.materialCode,
      nozzleMm,
      req.calibrationOverride,
    );
    const hardwarePayload: OfflineHardwareConstraintsPayload = {
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      hardwareSpecs,
    };
    const firmwarePayload: OfflineFirmwareCapabilitiesPayload = {
      exportedAt: nowIso,
      profiles: FIRMWARE_CAPABILITY_PROFILES,
    };
    const knowledgeSnapshot = await this.loadKnowledgeSnapshot(
      nowIso,
      req.knowledgeEntriesOverride,
      req.knowledgeEvidencesOverride,
    );
    const virtualExperiences = await this.loadDevelopmentVirtualExperiences(
      nowIso,
      req.includeDevelopmentVirtualExperiences !== false,
    );

    const manifest: HostContextManifest = {
      schemaVersion: HOST_CONTEXT_SCHEMA_VERSION,
      contextId,
      exportedAt: nowIso,
      exportedByHost: os.hostname(),
      pinnedVersions: {
        engineVersion: req.engineVersion ?? 'OrcaSlicer 2.3.0',
        analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
        optimizerVersion: req.optimizerVersion ?? '2.2.0-adaptive',
        knowledgeSnapshotVersion: knowledgeSnapshot.snapshotVersion,
        retrievalVersion: 'offline-structured-keyword-v2',
      },
      printerBrand: req.printerBrand,
      printerModel: req.printerModel,
      materialCode: req.materialCode,
      nozzleDiameterMm: nozzleMm,
      secretsScrubbed: true,
      files: {
        profiles: 'profiles.json',
        calibrations: 'calibrations.json',
        hardwareConstraints: 'hardware-constraints.json',
        firmwareCapabilities: 'firmware-capabilities.json',
        knowledgeSnapshot: 'knowledge-snapshot.json.gz',
        virtualExperiences: 'virtual-experiences.json.gz',
        checksums: 'checksums.sha256',
      },
    };

    assertNoSecretsInExport(manifest, 'hostContextManifest');
    assertNoSecretsInExport(profilesPayload, 'profiles');
    assertNoSecretsInExport(calibrationPayload, 'calibrations');
    assertNoSecretsInExport(hardwarePayload, 'hardwareConstraints');
    assertNoSecretsInExport(firmwarePayload, 'firmwareCapabilities');
    assertNoSecretsInExport(knowledgeSnapshot, 'knowledgeSnapshot');
    assertNoSecretsInExport(virtualExperiences, 'virtualExperiences');

    const entries: PortableZipEntry[] = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), compress: true },
      {
        name: 'profiles.json',
        data: Buffer.from(JSON.stringify(profilesPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'calibrations.json',
        data: Buffer.from(JSON.stringify(calibrationPayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'hardware-constraints.json',
        data: Buffer.from(JSON.stringify(hardwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'firmware-capabilities.json',
        data: Buffer.from(JSON.stringify(firmwarePayload, null, 2), 'utf8'),
        compress: true,
      },
      {
        name: 'knowledge-snapshot.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(knowledgeSnapshot), 'utf8')),
        compress: false,
      },
      {
        name: 'virtual-experiences.json.gz',
        data: gzipSync(Buffer.from(JSON.stringify(virtualExperiences), 'utf8')),
        compress: false,
      },
    ];
    entries.push({
      name: 'checksums.sha256',
      data: Buffer.from(buildChecksumsManifest(entries), 'utf8'),
      compress: true,
    });

    const written = writePortableZipFile(req.outputZipPath, entries);
    return {
      outputZipPath: req.outputZipPath,
      contextId,
      bytesWritten: written.bytesWritten,
      sha256: written.sha256,
      manifest,
      knowledgeEntryCount: knowledgeSnapshot.entryCount,
      evidenceCount: knowledgeSnapshot.evidenceCount,
      virtualExperienceCount: virtualExperiences.records.length,
    };
  }

  private async loadCalibrationSnapshot(
    brand: string,
    model: string,
    materialCode: string,
    nozzleMm: number,
    override?: CalibrationContext,
  ): Promise<OfflineCalibrationSnapshotPayload> {
    const exportedAt = new Date().toISOString();
    if (override) {
      return { exportedAt, calibration: override, sourceProfileId: 'explicit_override' };
    }

    const emptyCalibration: CalibrationContext = {
      hasPrinterTunedProfile: false,
      scopeMatch: 'uncalibrated',
      calibratedPrinterId: null,
      calibratedNozzleDiameterMm: nozzleMm,
      calibratedFilamentId: null,
      calibratedFilamentBrand: null,
      calibratedMaterialVariant: materialCode,
      calibratedNozzleTempC: null,
      calibratedBedTempC: null,
      calibratedFlowRatio: null,
      calibratedTopFlowRatio: null,
      calibratedPressureAdvanceK: null,
      calibratedRetractLengthMm: null,
      calibratedRetractSpeedMmS: null,
      calibratedVolumetricFlowMm3S: null,
      verifiedAt: null,
    };

    if (!this.prisma) {
      return { exportedAt, calibration: emptyCalibration, sourceProfileId: null };
    }

    try {
      const row = await this.prisma.printerTunedProfile.findFirst({
        where: {
          materialCode: { equals: materialCode, mode: 'insensitive' },
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (!row) {
        return { exportedAt, calibration: emptyCalibration, sourceProfileId: null };
      }
      const hasAny =
        row.optimalNozzleTemp !== null ||
        row.optimalFlowRatio !== null ||
        row.optimalPaK !== null ||
        row.optimalRetractLen !== null ||
        row.optimalBedTemp !== null;

      return {
        exportedAt,
        sourceProfileId: row.id,
        calibration: {
          hasPrinterTunedProfile: hasAny,
          scopeMatch: hasAny ? 'printer_material_family_fallback' : 'uncalibrated',
          calibratedPrinterId: row.printerId ?? `${brand}:${model}`,
          calibratedNozzleDiameterMm: row.nozzleDiameterMm ?? nozzleMm,
          calibratedFilamentId: row.filamentId ?? null,
          calibratedFilamentBrand: row.filamentBrand ?? null,
          calibratedMaterialVariant: row.materialVariant ?? materialCode,
          calibratedNozzleTempC: row.optimalNozzleTemp ?? null,
          calibratedBedTempC: row.optimalBedTemp ?? null,
          calibratedFlowRatio: row.optimalFlowRatio ?? null,
          calibratedTopFlowRatio: row.optimalTopFlowRatio ?? null,
          calibratedPressureAdvanceK: row.optimalPaK ?? null,
          calibratedRetractLengthMm: row.optimalRetractLen ?? null,
          calibratedRetractSpeedMmS: row.optimalRetractSpeed ?? null,
          calibratedVolumetricFlowMm3S: null,
          verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : row.updatedAt.toISOString(),
        },
      };
    } catch {
      return { exportedAt, calibration: emptyCalibration, sourceProfileId: null };
    }
  }

  private async loadKnowledgeSnapshot(
    exportedAt: string,
    entriesOverride?: KnowledgeEntryV2[],
    evidencesOverride?: EvidenceRecordV2[],
  ): Promise<OfflineKnowledgeSnapshotPayload> {
    if (entriesOverride) {
      const evidences = evidencesOverride ?? [];
      const hash = sha256String(JSON.stringify(entriesOverride.map((e) => `${e.id}:v${e.version}`))).slice(
        0,
        12,
      );
      return {
        snapshotVersion: `kb_offline_${entriesOverride.length}_${hash}`,
        exportedAt,
        entryCount: entriesOverride.length,
        evidenceCount: evidences.length,
        entries: entriesOverride,
        evidences,
        relationshipEdges: [],
      };
    }

    if (!this.prisma) {
      return {
        snapshotVersion: 'kb_offline_empty_0',
        exportedAt,
        entryCount: 0,
        evidenceCount: 0,
        entries: [],
        evidences: [],
        relationshipEdges: [],
      };
    }

    const dbEntries = await this.prisma.printKnowledgeEntry.findMany({
      include: { evidences: true, relationships: true },
      orderBy: { createdAt: 'asc' },
    });

    const entries: KnowledgeEntryV2[] = [];
    const evidences: EvidenceRecordV2[] = [];
    const relationshipEdges: OfflineKnowledgeSnapshotPayload['relationshipEdges'] = [];

    for (const row of dbEntries) {
      const patch = (row.parameterPatchJson ?? {}) as Record<string, unknown>;
      if (patch._archiveOnly === true) continue;
      if (row.lifecycleStatus === 'deprecated') continue;

      const mapped = mapLegacyDbRowToKnowledgeV2(
        row as unknown as LegacyPrintKnowledgeRow,
        (row.evidences ?? []) as unknown as LegacyEvidenceRow[],
      );
      entries.push(mapped.entry);
      for (const ev of mapped.evidences) {
        evidences.push(ev);
      }
      for (const rel of row.relationships ?? []) {
        relationshipEdges.push({
          fromKey: `defect:${rel.defectTag}`,
          toKey: `param:${rel.relevantParameter}`,
          relation: rel.possibleCause,
          weight: rel.confidence ?? 0.6,
          note: `${rel.intervention} => ${rel.expectedEffect}`,
        });
      }
    }

    const digest = sha256String(entries.map((e) => `${e.id}:v${e.version}`).join('|')).slice(0, 12);
    return {
      snapshotVersion: `kb_pg_snapshot_${entries.length}_${digest}`,
      exportedAt,
      entryCount: entries.length,
      evidenceCount: evidences.length,
      entries,
      evidences,
      relationshipEdges,
    };
  }

  private async loadDevelopmentVirtualExperiences(
    exportedAt: string,
    enabled: boolean,
  ): Promise<OfflineVirtualExperienceSnapshotPayload> {
    if (!enabled) {
      return { exportedAt, allowedSplit: 'development', records: [] };
    }
    if (this.experimentRepo) {
      const rows = await this.experimentRepo.loadRagReferenceRecords({
        allowedSplits: ['development'],
        limit: 200,
      });
      // Belt-and-suspenders anti-leakage guard: strictly ONLY `development`!
      const safe = rows.filter((r) => r.datasetSplit === 'development');
      return { exportedAt, allowedSplit: 'development', records: safe };
    }
    return { exportedAt, allowedSplit: 'development', records: [] };
  }
}
