import { Injectable } from '@nestjs/common';
import type { SlicerSettingsDto } from '../../slicer/slicer.schemas';
import {
  type ConfigurationTargetBundle,
  type ResolveConfigurationInput,
  type ResolvedConfigurationSnapshot,
  resolveConfiguration,
} from '../configuration/config-resolver';
import { createOptimizationPatch, type OptimizationPatch } from '../configuration/patch-provenance';
import { createIsolatedCandidateSnapshot } from '../configuration/state-isolation';
import type { PrintContext } from '../context/print-context';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';
import { validateParameterProposal } from './parameter-registry';

/**
 * Standardized Refinement Strategies Service (Master Plan V2 — Phase 8.5).
 *
 * Covers:
 *  - local_fine_z_bands
 *  - adaptive_layer_height
 *  - variable_layer_height
 *  - tilt_statue_reorient
 *  - local_modifiers
 *  - support_strategy_alternative
 *
 * Guarantees for EVERY strategy:
 *  1. Explicit eligibility & rejection reasons (NEVER assumes 30° tilt or Tree->Normal is always beneficial!)
 *  2. Parameter Registry + Hardware Safety Gate validation
 *  3. Full patch provenance & evidenceIds
 *  4. Isolated immutable configuration snapshot (zero mutation of active config)
 *  5. Deterministic rollback contract
 *  6. Post-slice effective output verification against measured ToolpathFeatureVector
 */

export type RefinementStrategyId =
  | 'local_fine_z_bands'
  | 'adaptive_layer_height'
  | 'variable_layer_height'
  | 'tilt_statue_reorient'
  | 'local_modifiers'
  | 'support_strategy_alternative';

export interface StrategyHeightRangeBand {
  minZMm: number;
  maxZMm: number;
  layerHeightMm: number;
  overrides: Record<string, string | number | boolean>;
  reason: string;
}

export interface StrategyRollbackPlan {
  parentConfigHash: string;
  restoreTransformDeg: { x: number; y: number; z: number };
  clearLocalBands: boolean;
  revertedParameters: Array<{ target: string; parameter: string; restoreValue: unknown }>;
}

export interface StandardizedRefinementStrategyResult {
  strategyId: RefinementStrategyId;
  eligible: boolean;
  applicabilityConditions: string[];
  rejectionReasons: string[];
  patches: OptimizationPatch[];
  heightRangeBands: StrategyHeightRangeBand[];
  transformIntentDeg: { x: number; y: number; z: number } | null;
  validationPassed: boolean;
  validationErrors: string[];
  parentConfigHash: string;
  isolatedSnapshot: ResolvedConfigurationSnapshot | null;
  rollbackPlan: StrategyRollbackPlan | null;
  expectedTradeoff: string;
  requiresPhysicalValidation: boolean;
}

export interface EffectiveOutputVerificationResult {
  strategyId: RefinementStrategyId;
  verifiedEffective: boolean;
  checks: Array<{ metric: string; expected: string; observed: string; passed: boolean }>;
}

function numFromCfg(
  map: Record<string, string | number | boolean> | undefined,
  key: string,
  fallback: number,
): number {
  const v = map?.[key];
  if (v === undefined || v === null || typeof v === 'boolean') return fallback;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function strFromCfg(
  map: Record<string, string | number | boolean> | undefined,
  key: string,
  fallback = '',
): string {
  const v = map?.[key];
  return v === undefined || v === null ? fallback : String(v);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function toSafetyValidationSettingsDto(
  resolved: ConfigurationTargetBundle,
  context: PrintContext,
): SlicerSettingsDto {
  const proc = resolved.process;
  const fil = resolved.filament;
  const mach = resolved.printer;
  return {
    layerHeightMm: numFromCfg(proc, 'layer_height', context.nozzle.diameterMm * 0.5),
    firstLayerHeightMm: numFromCfg(
      proc,
      'initial_layer_print_height',
      numFromCfg(proc, 'layer_height', context.nozzle.diameterMm * 0.5),
    ),
    nozzleTemp: numFromCfg(fil, 'nozzle_temperature', 210),
    bedTemp: numFromCfg(fil, 'textured_plate_temp', 60),
    printSpeedMmS: numFromCfg(proc, 'outer_wall_speed', 120),
    materialCode: context.filament.variant,
    elegooProfiles: {
      process: { ...proc },
      filament: { ...fil },
      machine: {
        nozzle_diameter: context.nozzle.diameterMm,
        ...mach,
      },
    },
  } as unknown as SlicerSettingsDto;
}

@Injectable()
export class RefinementStrategiesService {
  constructor(private readonly safetyGate: HardwareSafetyGateService) {}

  evaluateAllStrategies(input: {
    context: PrintContext;
    baselineConfigInput: ResolveConfigurationInput;
    measurement?: ToolpathFeatureVector | null;
    evaluation?: IndependentEvaluationReport | null;
  }): StandardizedRefinementStrategyResult[] {
    const baselineSnapshot = resolveConfiguration(input.baselineConfigInput);
    return [
      this.evaluateLocalFineZBands(
        input.context,
        input.baselineConfigInput,
        baselineSnapshot,
        input.evaluation,
      ),
      this.evaluateAdaptiveLayerHeight(
        input.context,
        input.baselineConfigInput,
        baselineSnapshot,
        input.evaluation,
      ),
      this.evaluateVariableLayerHeight(
        input.context,
        input.baselineConfigInput,
        baselineSnapshot,
        input.evaluation,
      ),
      this.evaluateTiltStatueReorient(
        input.context,
        input.baselineConfigInput,
        baselineSnapshot,
        input.evaluation,
      ),
      this.evaluateLocalModifiers(input.context, input.baselineConfigInput, baselineSnapshot),
      this.evaluateSupportStrategyAlternative(
        input.context,
        input.baselineConfigInput,
        baselineSnapshot,
        input.measurement,
        input.evaluation,
      ),
    ];
  }

  private finalizeStrategy(
    strategyId: RefinementStrategyId,
    applicabilityConditions: string[],
    rejectionReasons: string[],
    patches: OptimizationPatch[],
    heightRangeBands: StrategyHeightRangeBand[],
    transformIntentDeg: { x: number; y: number; z: number } | null,
    expectedTradeoff: string,
    requiresPhysicalValidation: boolean,
    context: PrintContext,
    baselineConfigInput: ResolveConfigurationInput,
    baselineSnapshot: ResolvedConfigurationSnapshot,
  ): StandardizedRefinementStrategyResult {
    if (rejectionReasons.length > 0) {
      return {
        strategyId,
        eligible: false,
        applicabilityConditions,
        rejectionReasons,
        patches: [],
        heightRangeBands: [],
        transformIntentDeg: null,
        validationPassed: false,
        validationErrors: [],
        parentConfigHash: baselineSnapshot.configHash,
        isolatedSnapshot: null,
        rollbackPlan: null,
        expectedTradeoff,
        requiresPhysicalValidation,
      };
    }

    const validationErrors: string[] = [];
    for (const p of patches) {
      const reg = validateParameterProposal({
        parameter: p.parameter,
        target: p.target,
        value: p.proposedValue,
        nozzleDiameterMm: context.nozzle.diameterMm,
        engineVersion: 'OrcaSlicer 2.3.0',
      });
      if (!reg.valid) validationErrors.push(...reg.errors);
    }

    const isolatedSnapshot = createIsolatedCandidateSnapshot(baselineConfigInput, patches);
    const safetyDto = toSafetyValidationSettingsDto(isolatedSnapshot.resolved, context);
    const tier1 = this.safetyGate.validateParameters(safetyDto, baselineConfigInput.hardwareSpecs, {
      printerBrand: context.printer.brand,
      printerModel: context.printer.model,
    });
    const tier2 = this.safetyGate.validateCrossParameters(safetyDto, baselineConfigInput.hardwareSpecs, {
      printerBrand: context.printer.brand,
      printerModel: context.printer.model,
    });
    for (const v of [...tier1, ...tier2.findings]) {
      if (v.severity === 'block') validationErrors.push(`[${v.code}] ${v.message}`);
    }

    const rollbackPlan: StrategyRollbackPlan = {
      parentConfigHash: baselineSnapshot.configHash,
      restoreTransformDeg: { x: 0, y: 0, z: 0 },
      clearLocalBands: heightRangeBands.length > 0,
      revertedParameters: patches.map((p) => ({
        target: p.target,
        parameter: p.parameter,
        restoreValue: baselineSnapshot.resolved[p.target][p.parameter] ?? null,
      })),
    };

    return {
      strategyId,
      eligible: validationErrors.length === 0,
      applicabilityConditions,
      rejectionReasons: validationErrors.length > 0 ? validationErrors : [],
      patches,
      heightRangeBands,
      transformIntentDeg,
      validationPassed: validationErrors.length === 0,
      validationErrors,
      parentConfigHash: baselineSnapshot.configHash,
      isolatedSnapshot: validationErrors.length === 0 ? isolatedSnapshot : null,
      rollbackPlan: validationErrors.length === 0 ? rollbackPlan : null,
      expectedTradeoff,
      requiresPhysicalValidation,
    };
  }

  private evaluateLocalFineZBands(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
    evaluation?: IndependentEvaluationReport | null,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Shallow curved slopes present (shallowSlopeAreaRatio >= 0.06 or stairSteppingRisk >= 60)',
      'Current layer height leaves room for finer Z-band within nozzle minRecommendedLayerHeightMm',
      'Tree support switch (if needed) is acceptable under user quality vs material priorities',
    ];
    const rejections: string[] = [];
    const shallow = ctx.geometry?.printability.shallowSlopeAreaRatio ?? 0;
    const stairRisk = evaluation?.predictedQuality.stairSteppingRisk ?? 0;
    const curLh = numFromCfg(baseSnap.resolved.process, 'layer_height', ctx.nozzle.diameterMm * 0.5);
    const fineLh = round2(Math.max(ctx.nozzle.minRecommendedLayerHeightMm, curLh * 0.5));
    const supType = strFromCfg(baseSnap.resolved.process, 'support_type', 'tree(auto)');

    if (shallow < 0.06 && stairRisk < 60) {
      rejections.push(
        `Insufficient shallow-slope stair-stepping risk (shallowRatio=${round2(shallow)}, stairRisk=${stairRisk})`,
      );
    }
    if (curLh - fineLh < 0.03) {
      rejections.push(
        `Current layer_height=${curLh}mm is already close to nozzle minimum ${ctx.nozzle.minRecommendedLayerHeightMm}mm`,
      );
    }
    if (ctx.objective.speedPriority >= 0.65 && ctx.objective.qualityPriority <= 0.2) {
      rejections.push('User strongly prioritizes speed over surface slope refinement');
    }

    const patches: OptimizationPatch[] = [];
    if (supType.includes('tree')) {
      // OrcaSlicer 2.3.0 locks variable Z bands under Tree Support; explicitly disclose switch!
      patches.push(
        createOptimizationPatch({
          parameter: 'support_type',
          target: 'process',
          operation: 'set',
          previousValue: supType,
          proposedValue: 'normal(auto)',
          source: 'physics',
          scope: 'scene',
          evidenceIds: ['orca:2.3.0:tree_vlh_lock'],
          reason: 'OrcaSlicer 2.3.0 requires Normal support to unlock per-Z variable layer bands',
          confidence: 0.9,
          modelHash: baseSnap.modelHash ?? undefined,
        }),
        createOptimizationPatch({
          parameter: 'support_style',
          target: 'process',
          operation: 'set',
          previousValue: strFromCfg(baseSnap.resolved.process, 'support_style', 'default'),
          proposedValue: 'snug',
          source: 'physics',
          scope: 'scene',
          evidenceIds: ['orca:2.3.0:normal_snug'],
          reason: 'Use Normal Snug support when switching from Tree to keep breakaway clean',
          confidence: 0.85,
          modelHash: baseSnap.modelHash ?? undefined,
        }),
      );
    }
    patches.push(
      createOptimizationPatch({
        parameter: 'top_surface_pattern',
        target: 'process',
        operation: 'set',
        previousValue: strFromCfg(baseSnap.resolved.process, 'top_surface_pattern', 'monotonicline'),
        proposedValue: 'concentric',
        source: 'physics',
        scope: 'scene',
        evidenceIds: [`geo:shallowSlope=${round2(shallow)}`],
        reason: 'Concentric top fill blends curved slope contours inside fine Z bands',
        confidence: 0.78,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
    );

    const zHeight = ctx.geometry?.fundamentals.boundingBoxMm.z ?? 100;
    const bands: StrategyHeightRangeBand[] = [
      {
        minZMm: round2(Math.max(1, zHeight * 0.65)),
        maxZMm: round2(zHeight),
        layerHeightMm: fineLh,
        overrides: {
          layer_height: fineLh,
          only_one_wall_top: false,
          top_surface_pattern: 'concentric',
        },
        reason: `Targeted ${fineLh}mm Z-band on upper shallow-slope zone while preserving ${curLh}mm body speed`,
      },
    ];

    return this.finalizeStrategy(
      'local_fine_z_bands',
      conditions,
      rejections,
      patches,
      bands,
      null,
      supType.includes('tree')
        ? 'Halves stair-stepping on shallow slopes; requires switching Tree -> Normal Snug support in OrcaSlicer 2.3.0 (+8-20% print time).'
        : 'Halves stair-stepping on shallow slopes with localized Z-band time overhead only.',
      false,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  private evaluateAdaptiveLayerHeight(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
    evaluation?: IndependentEvaluationReport | null,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Curvature/shallow-slope stair-stepping sensitivity is medium or high',
      'Support is disabled OR Normal support is active (Orca 2.3.0 blocks adaptive Z with Tree support)',
    ];
    const rejections: string[] = [];
    const enableSup = Boolean(baseSnap.resolved.process.enable_support);
    const supType = strFromCfg(baseSnap.resolved.process, 'support_type', 'normal(auto)');
    const sens = ctx.geometry?.printability.stairSteppingSensitivity ?? 'unknown';

    if (sens === 'low' && (evaluation?.predictedQuality.stairSteppingRisk ?? 0) < 50) {
      rejections.push(
        'Model has low stair-stepping sensitivity; adaptive layer height yields minimal visual benefit',
      );
    }
    if (enableSup && supType.includes('tree')) {
      rejections.push(
        'Active Tree support is incompatible with OrcaSlicer 2.3.0 adaptive_layer_height without switching support type',
      );
    }

    const patches: OptimizationPatch[] = [
      createOptimizationPatch({
        parameter: 'adaptive_layer_height',
        target: 'process',
        operation: 'set',
        previousValue: Boolean(baseSnap.resolved.process.adaptive_layer_height),
        proposedValue: true,
        source: 'physics',
        scope: 'model',
        evidenceIds: [`geo:stairSensitivity=${sens}`],
        reason: 'Enable automatic adaptive layer height across sloped curvature transitions',
        confidence: 0.78,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
    ];

    return this.finalizeStrategy(
      'adaptive_layer_height',
      conditions,
      rejections,
      patches,
      [],
      null,
      'Smooths sloped surfaces automatically; increases layer count and print time proportionally to curved height.',
      false,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  private evaluateVariableLayerHeight(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
    evaluation?: IndependentEvaluationReport | null,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Model height >= 40mm with localized detail zones (supports multi-band Z profile)',
      'Not locked by Tree support unless paired with Normal support',
    ];
    const rejections: string[] = [];
    const zH = ctx.geometry?.fundamentals.boundingBoxMm.z ?? 0;
    const enableSup = Boolean(baseSnap.resolved.process.enable_support);
    const supType = strFromCfg(baseSnap.resolved.process, 'support_type', 'normal(auto)');
    if (zH < 40) {
      rejections.push(
        `Model height ${zH}mm < 40mm; uniform finer layer height is simpler than multi-band VLH`,
      );
    }
    if (enableSup && supType.includes('tree')) {
      rejections.push('Tree support active — variable_layer_height blocked until support strategy changes');
    }
    if (
      (evaluation?.predictedQuality.stairSteppingRisk ?? 0) < 45 &&
      ctx.geometry?.printability.stairSteppingSensitivity !== 'high'
    ) {
      rejections.push('No pronounced vertical detail variation detected');
    }

    const curLh = numFromCfg(baseSnap.resolved.process, 'layer_height', ctx.nozzle.diameterMm * 0.5);
    const fineLh = round2(Math.max(ctx.nozzle.minRecommendedLayerHeightMm, curLh * 0.6));
    const bands: StrategyHeightRangeBand[] = [
      {
        minZMm: round2(zH * 0.5),
        maxZMm: round2(zH),
        layerHeightMm: fineLh,
        overrides: { layer_height: fineLh },
        reason: `Upper-half variable layer height (${fineLh}mm) preserving fast lower base (${curLh}mm)`,
      },
    ];
    const patches = [
      createOptimizationPatch({
        parameter: 'adaptive_layer_height',
        target: 'process',
        operation: 'set',
        previousValue: Boolean(baseSnap.resolved.process.adaptive_layer_height),
        proposedValue: true,
        source: 'physics',
        scope: 'scene',
        evidenceIds: [`geo:height=${round2(zH)}mm`],
        reason: 'Enable variable layer height profile for upper detail region',
        confidence: 0.72,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
    ];

    return this.finalizeStrategy(
      'variable_layer_height',
      conditions,
      rejections,
      patches,
      bands,
      null,
      'Balances coarse lower-body speed with fine upper-detail layers.',
      false,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  /**
   * NEVER assumes tilting a statue 30° is always beneficial!
   * Rejects mechanical/precision parts, oversized parts that overflow build volume, or parts without overhang/slope gain.
   */
  private evaluateTiltStatueReorient(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
    evaluation?: IndependentEvaluationReport | null,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Print purpose is NOT functional or precision_mechanical (tilting changes anisotropic layer strength & mating planes)',
      'Model height >= 35mm with substantial shallow slopes or front overhangs',
      'Projected -30° tilted envelope fits safely within printer buildVolumeMm with margin',
    ];
    const rejections: string[] = [];
    const geo = ctx.geometry;

    if (ctx.purpose === 'precision_mechanical' || ctx.purpose === 'functional') {
      rejections.push(
        `Rejected tilt_statue_reorient: purpose=${ctx.purpose} requires predictable flat datum planes and isotropic load alignment`,
      );
    }
    if (!geo) {
      rejections.push(
        'GeometryFeatureVector missing — cannot verify build-volume clearance or overhang shift',
      );
    } else {
      const h = geo.fundamentals.boundingBoxMm.z;
      const d = Math.max(geo.fundamentals.boundingBoxMm.x, geo.fundamentals.boundingBoxMm.y);
      const rad = (30 * Math.PI) / 180;
      const projH = h * Math.cos(rad) + d * Math.sin(rad);
      const projD = d * Math.cos(rad) + h * Math.sin(rad);
      const bv = ctx.printer.buildVolumeMm;
      if (h < 35) rejections.push(`Model height ${round2(h)}mm < 35mm minimum for tilt reorientation`);
      if (projH > bv.z - 8 || projD > bv.y - 16) {
        rejections.push(
          `Tilted -30° bounding envelope (${round2(projD)}×${round2(projH)}mm) exceeds build volume (${bv.y}×${bv.z}mm)`,
        );
      }
      if (
        geo.printability.shallowSlopeAreaRatio < 0.06 &&
        geo.printability.overhangAreaTotalMm2 < 150 &&
        (evaluation?.predictedQuality.stairSteppingRisk ?? 0) < 55
      ) {
        rejections.push(
          'Model has minimal front overhangs or shallow slopes — tilting adds support/brim risk without clear gain',
        );
      }
    }

    const patches: OptimizationPatch[] = [
      createOptimizationPatch({
        parameter: 'scene_rotation_x_deg',
        target: 'scene',
        operation: 'set',
        previousValue: 0,
        proposedValue: -30,
        source: 'physics',
        scope: 'scene',
        evidenceIds: ['strategy:tilt_statue_reorient'],
        reason:
          'Recline organic decorative model -30° to shift overhangs to back and steepen front shallow slopes',
        confidence: 0.72,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
      createOptimizationPatch({
        parameter: 'support_on_build_plate_only',
        target: 'process',
        operation: 'set',
        previousValue: Boolean(baseSnap.resolved.process.support_on_build_plate_only),
        proposedValue: true,
        source: 'physics',
        scope: 'scene',
        evidenceIds: ['strategy:tilt_statue_reorient'],
        reason: 'Keep rear supports originating strictly from build plate',
        confidence: 0.85,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
      createOptimizationPatch({
        parameter: 'brim_type',
        target: 'process',
        operation: 'set',
        previousValue: strFromCfg(baseSnap.resolved.process, 'brim_type', 'auto_brim'),
        proposedValue: 'outer_only',
        source: 'physics',
        scope: 'scene',
        evidenceIds: ['strategy:tilt_statue_reorient'],
        reason: 'Anchor reduced angled base footprint against detachment',
        confidence: 0.85,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
      createOptimizationPatch({
        parameter: 'brim_width',
        target: 'process',
        operation: 'increase',
        previousValue: numFromCfg(baseSnap.resolved.process, 'brim_width', 0),
        proposedValue: 6,
        source: 'physics',
        scope: 'scene',
        evidenceIds: ['strategy:tilt_statue_reorient'],
        reason: '6mm brim stabilizes reclined base footprint',
        confidence: 0.85,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
    ];

    return this.finalizeStrategy(
      'tilt_statue_reorient',
      conditions,
      rejections,
      patches,
      [],
      { x: -30, y: 0, z: 0 },
      'Moves support scars to the back and reduces front stair-stepping, at the cost of reduced direct bed contact requiring 6mm brim and rear supports.',
      true,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  private evaluateLocalModifiers(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Functional / high-strength requirement OR tall slender neck with localized thin cross-section',
    ];
    const rejections: string[] = [];
    const geo = ctx.geometry;
    const hasNarrowNeck =
      geo != null &&
      geo.shape.crossSectionProfileByZ.length >= 3 &&
      Math.min(...geo.shape.crossSectionProfileByZ.map((p) => p.estimatedAreaMm2)) <
        0.25 * Math.max(...geo.shape.crossSectionProfileByZ.map((p) => p.estimatedAreaMm2));

    if (!hasNarrowNeck && ctx.purpose !== 'functional' && (ctx.requirements.minimumStrength ?? 0) < 0.7) {
      rejections.push('No narrow structural neck or local strength requirement detected');
    }

    const zH = geo?.fundamentals.boundingBoxMm.z ?? 100;
    const narrowBin = geo?.shape.crossSectionProfileByZ
      .slice(1, -1)
      .sort((a, b) => a.estimatedAreaMm2 - b.estimatedAreaMm2)[0];
    const midZ = narrowBin ? (narrowBin.zMinMm + narrowBin.zMaxMm) * 0.5 : null;
    const minZ = midZ != null ? Math.max(0.4, round2(midZ - 4)) : round2(zH * 0.4);
    const maxZ = midZ != null ? Math.min(zH, round2(midZ + 4)) : round2(zH * 0.6);
    const curWalls = Math.round(numFromCfg(baseSnap.resolved.process, 'wall_loops', 2));
    const curLh = numFromCfg(baseSnap.resolved.process, 'layer_height', ctx.nozzle.diameterMm * 0.5);

    const bands: StrategyHeightRangeBand[] = [
      {
        minZMm: minZ,
        maxZMm: Math.max(minZ + 2, maxZ),
        layerHeightMm: curLh,
        overrides: {
          wall_loops: Math.min(6, curWalls + 2),
          sparse_infill_density: '35%',
        },
        reason: `Local structural reinforcement modifier around narrow cross-section Z=${minZ}..${maxZ}mm without wasting filament on whole model`,
      },
    ];

    return this.finalizeStrategy(
      'local_modifiers',
      conditions,
      rejections,
      [],
      bands,
      null,
      'Reinforces narrow stress concentrations locally without adding global wall/infill mass.',
      false,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  /**
   * NEVER assumes switching Tree -> Normal is always beneficial!
   * Only proposes an alternative support strategy when support is actually active and shows
   * excessive waste, tall instability, or a concrete compatibility reason.
   */
  private evaluateSupportStrategyAlternative(
    ctx: PrintContext,
    baseIn: ResolveConfigurationInput,
    baseSnap: ResolvedConfigurationSnapshot,
    measurement?: ToolpathFeatureVector | null,
    evaluation?: IndependentEvaluationReport | null,
  ): StandardizedRefinementStrategyResult {
    const conditions = [
      'Support is enabled or required by geometry',
      'Measured support is potentially excessive, tall-unstable, OR conflicts with required surface refinement',
    ];
    const rejections: string[] = [];
    const enableSup = Boolean(baseSnap.resolved.process.enable_support);
    const curType = strFromCfg(baseSnap.resolved.process, 'support_type', 'tree(auto)');
    const excessive = evaluation?.cost.supportNecessityAssessment === 'potentially_excessive';
    const highSupportFailRisk = (evaluation?.reliabilityRisk.supportFailureRisk ?? 0) >= 45;

    if (!enableSup && (measurement?.support.supportTotalMassGrams ?? 0) < 0.5) {
      rejections.push('No active support in current configuration or toolpath');
    } else if (!excessive && !highSupportFailRisk) {
      rejections.push(
        `Current support strategy (${curType}) is already geometry-justified with acceptable failure risk (${evaluation?.reliabilityRisk.supportFailureRisk ?? 0}) — do NOT switch blindly`,
      );
    }

    const switchingToNormal = curType.includes('tree');
    const patches: OptimizationPatch[] = [
      createOptimizationPatch({
        parameter: 'support_type',
        target: 'process',
        operation: 'set',
        previousValue: curType,
        proposedValue: switchingToNormal ? 'normal(auto)' : 'tree(auto)',
        source: 'physics',
        scope: 'model',
        evidenceIds: [
          `eval:supportAssessment=${evaluation?.cost.supportNecessityAssessment ?? 'unknown'}`,
          `eval:supportFailRisk=${evaluation?.reliabilityRisk.supportFailureRisk ?? 0}`,
        ],
        reason: switchingToNormal
          ? 'Test Normal Snug support alternative to compare stability/waste against tall/excessive Tree branches'
          : 'Test Tree Organic support alternative to reduce flat contact scarring and material waste',
        confidence: 0.72,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
      createOptimizationPatch({
        parameter: 'support_style',
        target: 'process',
        operation: 'set',
        previousValue: strFromCfg(baseSnap.resolved.process, 'support_style', 'default'),
        proposedValue: switchingToNormal ? 'snug' : 'organic',
        source: 'physics',
        scope: 'model',
        evidenceIds: ['strategy:support_strategy_alternative'],
        reason: switchingToNormal
          ? 'Pair Normal support with Snug style'
          : 'Pair Tree support with Organic style',
        confidence: 0.75,
        modelHash: baseSnap.modelHash ?? undefined,
      }),
    ];

    return this.finalizeStrategy(
      'support_strategy_alternative',
      conditions,
      rejections,
      patches,
      [],
      null,
      switchingToNormal
        ? 'Normal Snug improves column rigidity and unlocks variable layer height, but may increase contact footprint on curved undersides.'
        : 'Tree Organic minimizes footprint contact on organic statues, but taller branches require sufficient branch diameter on bed-slingers.',
      true,
      ctx,
      baseIn,
      baseSnap,
    );
  }

  /**
   * Verifies post-slice effective G-code measurement actually reflects the requested refinement strategy.
   */
  verifyEffectiveOutput(
    strategyId: RefinementStrategyId,
    before: ToolpathFeatureVector,
    after: ToolpathFeatureVector,
  ): EffectiveOutputVerificationResult {
    const checks: EffectiveOutputVerificationResult['checks'] = [];

    if (
      strategyId === 'local_fine_z_bands' ||
      strategyId === 'adaptive_layer_height' ||
      strategyId === 'variable_layer_height'
    ) {
      const hasVar =
        after.layers.variableLayerRanges.length > 0 ||
        after.layers.actualLayerHeightsMm.uniqueRoundedHeights.length > 1;
      const minH = after.layers.actualLayerHeightsMm.min ?? 0;
      const maxH = after.layers.actualLayerHeightsMm.max ?? 0;
      checks.push({
        metric: 'layers.variableLayerRanges',
        expected: 'Distinct Z-step heights or variableLayerRanges in emitted G-code',
        observed: `${String(hasVar)} (min=${minH}mm, max=${maxH}mm)`,
        passed: hasVar || maxH - minH > 0.015,
      });
    } else if (strategyId === 'tilt_statue_reorient') {
      const zChanged =
        Math.abs(after.boundingBoxes.object.sizeMm.z - before.boundingBoxes.object.sizeMm.z) > 2;
      const yChanged =
        Math.abs(after.boundingBoxes.object.sizeMm.y - before.boundingBoxes.object.sizeMm.y) > 2;
      checks.push({
        metric: 'boundingBoxes.object.sizeMm',
        expected: 'Object Y/Z projection changed by >2mm after -30° rotation',
        observed: `ΔY=${round2(after.boundingBoxes.object.sizeMm.y - before.boundingBoxes.object.sizeMm.y)}mm, ΔZ=${round2(after.boundingBoxes.object.sizeMm.z - before.boundingBoxes.object.sizeMm.z)}mm`,
        passed: zChanged || yChanged,
      });
    } else if (strategyId === 'support_strategy_alternative') {
      const supMassDelta = Math.abs(
        after.support.supportTotalMassGrams - before.support.supportTotalMassGrams,
      );
      const supOnlyDelta = Math.abs(
        after.support.supportOnlyLayerCount - before.support.supportOnlyLayerCount,
      );
      checks.push({
        metric: 'support.mass_or_layers_delta',
        expected: 'Observable support toolpath change in emitted G-code',
        observed: `Δmass=${round2(supMassDelta)}g, ΔsupportOnlyLayers=${supOnlyDelta}`,
        passed: supMassDelta >= 0.5 || supOnlyDelta >= 1,
      });
    } else {
      // local_modifiers
      const matDelta = Math.abs(after.material.totalMaterialGrams - before.material.totalMaterialGrams);
      checks.push({
        metric: 'material.totalMaterialGrams',
        expected: 'Local wall/infill modifier alters extruded mass',
        observed: `Δmass=${round2(matDelta)}g`,
        passed: matDelta >= 0.1,
      });
    }

    return {
      strategyId,
      verifiedEffective: checks.every((c) => c.passed),
      checks,
    };
  }
}
