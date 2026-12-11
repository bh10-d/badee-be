import { Injectable } from '@nestjs/common';
import type { PrintContext } from '../context/print-context';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { FirmwareCompatibilityAudit } from '../safety/firmware-capability-registry';

/**
 * Independent Quality, Risk, Cost & Confidence Evaluation Engine (Master Plan V2 — Phase 5).
 *
 * Strictly decoupled from:
 *  - Measurement Engine (consumes measured ToolpathFeatureVector + GeometryFeatureVector)
 *  - Optimization Advisors (NEVER rewards configs simply for matching optimizer patch defaults!)
 *  - Physical QC (NEVER masks missing physical prints behind predicted quality scores!)
 *
 * Supports Multi-Objective & Pareto Dominance candidate comparison across 7 independent objectives.
 */

export type PhysicalQcStatus = 'PASS' | 'FAIL' | 'PARTIAL' | 'UNKNOWN';
export type EvaluationDataKind = 'measured' | 'estimated' | 'heuristic' | 'unknown';

export interface EvaluationIssueFinding {
  id: string;
  domain: 'quality' | 'reliability' | 'cost' | 'firmware';
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  dataKind: EvaluationDataKind;
  hasAutomaticPatch: boolean;
}

export interface PredictedQualityReport {
  /** Higher = better (0..100) */
  surfaceUniformityScore: number;
  detailFidelityScore: number;
  /** Higher = MORE risk (0..100) */
  stairSteppingRisk: number;
  pittingRisk: number;
  stringingRisk: number;
  overhangQualityRisk: number;
  supportContactRisk: number;
  /** Higher = better (0..100) */
  dimensionalFidelityProxy: number;
  /** Composite quality summary (0..100) — never treated as physical ground truth */
  compositeQualityIndex: number;
}

export interface ReliabilityRiskReport {
  /** Higher = MORE risk (0..100) */
  bedAdhesionRisk: number;
  tallModelStabilityRisk: number;
  collisionRisk: number;
  thermalRisk: number;
  extrusionRisk: number;
  supportFailureRisk: number;
  firmwareCompatibilityStatus:
    | 'verified_compatible'
    | 'needs_translation'
    | 'has_unverified_commands'
    | 'incompatible'
    | 'unknown';
  /** Higher = safer / more reliable (0..100) */
  compositeReliabilityIndex: number;
}

export interface CostEvaluationReport {
  estimatedPrintTimeSec: number | null;
  timeSource: 'orca_metadata' | 'gcode_motion_model' | 'unknown';
  totalMaterialGrams: number;
  objectMaterialGrams: number;
  supportMaterialGrams: number;
  wasteMaterialGrams: number;
  wasteRatio: number;
  supportNecessityAssessment:
    | 'justified_by_geometry'
    | 'potentially_excessive'
    | 'no_support'
    | 'unknown_no_geometry';
  materialDistributionByFeature: Record<string, number>;
  travelOverheadRatio: number;
  resourceUsageProxy: {
    machineHours: number;
    filamentMeters: number;
  };
}

export interface ConfidenceReport {
  dataCompleteness: number;
  calibrationCoverage: number;
  knowledgeSupport: number;
  heuristicReliance: number;
  overallConfidence: number;
  unknownFactors: string[];
}

export interface PhysicalQcRecord {
  status: PhysicalQcStatus;
  measuredAt: string | null;
  inspector: string | null;
  notes: string | null;
  dimensionalErrorMm?: number | null;
}

export interface MultiObjectiveVector {
  /** Higher = better (0..100) */
  quality: number;
  /** Higher = better (0..100) */
  reliability: number;
  /** Lower = better (seconds) */
  timeSec: number;
  /** Lower = better (grams) */
  materialGrams: number;
  /** Lower = better (grams) */
  wasteGrams: number;
  strengthRequirementSatisfied: boolean | null;
  dimensionalRequirementSatisfied: boolean | null;
}

export interface IndependentEvaluationReport {
  evaluatorVersion: string;
  predictedQuality: PredictedQualityReport;
  reliabilityRisk: ReliabilityRiskReport;
  cost: CostEvaluationReport;
  confidence: ConfidenceReport;
  physicalQc: PhysicalQcRecord;
  objectives: MultiObjectiveVector;
  issues: EvaluationIssueFinding[];
  provenance: Record<string, EvaluationDataKind>;
}

export interface ParetoComparisonResult {
  dominance:
    | 'candidate_a_dominates'
    | 'candidate_b_dominates'
    | 'pareto_incomparable_tradeoff'
    | 'equivalent';
  deltas: {
    qualityDelta: number;
    reliabilityDelta: number;
    timeSecDelta: number;
    materialGramsDelta: number;
    wasteGramsDelta: number;
  };
  /** Explicit feasibility handling for the 2 constraint axes (strength & dimensional tolerance). */
  constraintStatus: {
    candidateAFeasible: boolean | 'unknown';
    candidateBFeasible: boolean | 'unknown';
    strengthFeasibility: { a: boolean | null; b: boolean | null };
    dimensionalFeasibility: { a: boolean | null; b: boolean | null };
    unassessedRequirements: string[];
  };
  betterInA: string[];
  betterInB: string[];
  weightedPreferenceWinner: 'candidate_a' | 'candidate_b' | 'tie' | null;
  rationale: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function numCfg(cfg: Record<string, unknown>, key: string, fallback: number | null = null): number | null {
  const raw = cfg[key];
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback;
  const v = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(String(v).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

@Injectable()
export class IndependentEvaluationService {
  evaluate(input: {
    measurement: ToolpathFeatureVector;
    context: PrintContext;
    effectiveConfig?: Record<string, unknown>;
    firmwareAudit?: FirmwareCompatibilityAudit | null;
    knowledgeMatchCount?: number;
    physicalQc?: Partial<PhysicalQcRecord> | null;
  }): IndependentEvaluationReport {
    const m = input.measurement;
    const ctx = input.context;
    const cfg = {
      ...m.metadata.extractedConfig,
      ...(input.effectiveConfig ?? {}),
    };
    const issues: EvaluationIssueFinding[] = [];

    const nozzleDia = ctx.nozzle.diameterMm || 0.4;
    const actualLh = m.layers.actualLayerHeightsMm.median ?? m.metadata.layerHeightMm ?? 0.2;
    const lhRatio = actualLh / Math.max(0.15, nozzleDia);

    // 1. PREDICTED QUALITY (independent of optimizer patch checklist!)
    const outerSpeedFeat = m.motion.speedDistributionByFeature.find((f) => f.roleId === 0);
    const outerSwing =
      outerSpeedFeat && outerSpeedFeat.commandedFeedrateMinMmS > 5
        ? outerSpeedFeat.commandedFeedrateMaxMmS / outerSpeedFeat.commandedFeedrateMinMmS
        : 1.0;

    let surfaceUniformity = 95;
    surfaceUniformity -= Math.min(30, Math.max(0, (outerSwing - 1.5) * 10));
    surfaceUniformity -= Math.min(25, m.extrusion.flowVariationCoeff * 35);
    if (ctx.filament.variant === 'PLA SILK' && outerSwing > 1.8) {
      surfaceUniformity -= 12;
      issues.push({
        id: 'silk_sheen_variation',
        domain: 'quality',
        severity: 'medium',
        title: 'PLA Silk sheen variation risk',
        detail: `Outer wall commanded speed swings ${outerSwing.toFixed(1)}× on PLA Silk (gloss sensitive to thermal/speed changes).`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }
    surfaceUniformity = Math.round(clamp(surfaceUniformity, 15, 99));

    let detailFidelity = 96 - Math.max(0, (lhRatio - 0.25) * 65);
    if (ctx.geometry?.printability.stairSteppingSensitivity === 'high' && lhRatio > 0.42) {
      detailFidelity -= 12;
    }
    const thinWallCount = ctx.geometry?.printability.thinWallRegionsCount ?? 0;
    const minLocalThick = ctx.geometry?.shape.estimatedLocalThicknessMm.min ?? null;
    const effLineW =
      m.extrusion.effectiveLineWidthEstimatedMm ??
      numCfg(cfg, 'outer_wall_line_width', nozzleDia * 1.05) ??
      nozzleDia * 1.05;
    if (thinWallCount > 0 || (minLocalThick !== null && minLocalThick < effLineW * 1.6)) {
      const thinPenalty = Math.min(
        22,
        thinWallCount * 4 + (minLocalThick !== null && minLocalThick < effLineW ? 12 : 0),
      );
      detailFidelity -= thinPenalty;
      if (thinPenalty >= 8) {
        issues.push({
          id: 'thin_wall_fidelity_risk',
          domain: 'quality',
          severity: thinPenalty >= 14 ? 'high' : 'medium',
          title: 'Thin wall feature approaches or falls below extrusion line width',
          detail: `Detected ${thinWallCount} thin-wall Z-region(s) (min local thickness ${minLocalThick ?? 'unknown'}mm vs ~${effLineW}mm extrusion width).`,
          dataKind: 'estimated',
          hasAutomaticPatch: false,
        });
      }
    }
    detailFidelity = Math.round(clamp(detailFidelity, 15, 99));

    const shallowRatio = ctx.geometry?.printability.shallowSlopeAreaRatio ?? 0;
    const stairSteppingRisk = Math.round(
      clamp(
        lhRatio * 55 + shallowRatio * 90 + Math.min(25, (m.layers.exposedMidTopSurfaceSegments / 400) * 20),
        5,
        98,
      ),
    );
    if (stairSteppingRisk >= 60) {
      issues.push({
        id: 'elevated_stair_stepping_risk',
        domain: 'quality',
        severity: stairSteppingRisk >= 75 ? 'high' : 'medium',
        title: 'Elevated stair-stepping on shallow slopes',
        detail: `Layer height ${actualLh}mm on ${nozzleDia}mm nozzle (${Math.round(lhRatio * 100)}% of nozzle) with ${m.layers.exposedMidTopSurfaceSegments} mid-height top-surface segments.`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }

    const gapMassRatio =
      m.material.totalMaterialGrams > 0 ? m.material.gapInfillGrams / m.material.totalMaterialGrams : 0;
    const flowRatioCfg = numCfg(cfg, 'filament_flow_ratio', null);
    let pittingRisk = 10 + Math.min(40, gapMassRatio * 350);
    if (m.layers.exposedMidTopSurfaceSegments > 150) pittingRisk += 18;
    // Only flag extreme flow anomalies (<0.88 or >1.08), NEVER penalize calibrated 0.94..0.97!
    if (flowRatioCfg !== null && (flowRatioCfg < 0.88 || flowRatioCfg > 1.08)) {
      pittingRisk += 20;
      issues.push({
        id: 'extreme_flow_ratio',
        domain: 'quality',
        severity: 'medium',
        title: 'Flow ratio outside normal calibrated band',
        detail: `Configured filament_flow_ratio=${flowRatioCfg} is outside typical [0.88..1.08] range.`,
        dataKind: 'heuristic',
        hasAutomaticPatch: false,
      });
    }
    pittingRisk = Math.round(clamp(pittingRisk, 5, 95));

    const travelRatio =
      m.motion.extrusionDistanceMm + m.motion.travelDistanceMm > 0
        ? m.motion.travelDistanceMm / (m.motion.extrusionDistanceMm + m.motion.travelDistanceMm)
        : 0;
    const activeZHopMm = numCfg(cfg, 'filament_z_hop', numCfg(cfg, 'z_hop', 0)) ?? 0;
    const zHopType = String(cfg.filament_z_hop_types ?? cfg.z_hop_types ?? '').toLowerCase();
    let stringingRisk =
      10 + Math.min(35, travelRatio * 80) + Math.min(25, (m.motion.perimeterCrossingTravelCount / 400) * 20);
    if (ctx.filament.isFlexible) stringingRisk += 18;
    if (ctx.filament.family === 'PETG') stringingRisk += 10;
    // Spiral lift ONLY reduces stringing risk if z_hop > 0 (actually enabled)!
    if (activeZHopMm > 0.01 && zHopType.includes('spiral')) {
      stringingRisk -= 8;
    }
    stringingRisk = Math.round(clamp(stringingRisk, 5, 95));

    const ovhWallRatio =
      m.material.totalMaterialGrams > 0 ? m.material.overhangWallGrams / m.material.totalMaterialGrams : 0;
    const ovhSpeedFeat = m.motion.speedDistributionByFeature.find((f) => f.roleId === 2);
    const ovhP95Speed = ovhSpeedFeat?.commandedFeedrateP95MmS ?? 0;
    const ovhSpeedPenalty = ovhP95Speed > 35 ? Math.min(35, (ovhP95Speed - 35) * 0.45) : 0;
    const geoOvhArea = ctx.geometry?.printability.overhangAreaTotalMm2 ?? 0;
    const overhangQualityRisk = Math.round(
      clamp(10 + Math.min(40, ovhWallRatio * 400) + Math.min(30, geoOvhArea / 250) + ovhSpeedPenalty, 5, 95),
    );
    if (ovhSpeedPenalty >= 15) {
      issues.push({
        id: 'fast_overhang_speed_risk',
        domain: 'quality',
        severity: ovhSpeedPenalty >= 25 ? 'high' : 'medium',
        title: 'High commanded overhang wall speed increases curling/droop risk',
        detail: `Overhang wall P95 commanded speed is ${ovhP95Speed} mm/s (>35 mm/s cooling slowdown threshold).`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }

    // Support contact risk & geometry-aware support waste assessment (NEVER blindly penalize necessary support!)
    let supportNecessityAssessment: CostEvaluationReport['supportNecessityAssessment'] = 'no_support';
    let supportContactRisk = 5;
    if (m.support.supportTotalMassGrams > 0.05) {
      supportContactRisk = Math.round(
        clamp(
          15 + m.support.supportMassRatio * 65 + (m.support.supportInterfaceMassGrams > 0 ? -6 : 8),
          8,
          92,
        ),
      );
      if (!ctx.geometry) {
        supportNecessityAssessment = 'unknown_no_geometry';
      } else {
        const needsSupportByGeo =
          ctx.geometry.printability.overhangAreaTotalMm2 > 150 ||
          ctx.geometry.printability.floatingIslandsCount > 0 ||
          ctx.geometry.printability.unsupportedRegionsCount >= 3;
        supportNecessityAssessment =
          needsSupportByGeo && m.support.supportMassRatio <= 0.45
            ? 'justified_by_geometry'
            : !needsSupportByGeo && m.support.supportMassRatio > 0.08
              ? 'potentially_excessive'
              : m.support.supportMassRatio > 0.45
                ? 'potentially_excessive'
                : 'justified_by_geometry';
      }
      if (supportNecessityAssessment === 'potentially_excessive') {
        issues.push({
          id: 'potentially_excessive_support',
          domain: 'cost',
          severity: 'medium',
          title: 'Support material may exceed geometric necessity',
          detail: `Support accounts for ${(m.support.supportMassRatio * 100).toFixed(1)}% of mass (${m.support.supportTotalMassGrams}g); evaluate orientation or support angle/branch diameter alternatives.`,
          dataKind: 'estimated',
          hasAutomaticPatch: false,
        });
      }
    }

    const maxCmdAccel =
      numCfg(cfg, 'outer_wall_acceleration', null) ??
      m.motion.accelerationCommandsMmS2.max ??
      numCfg(cfg, 'default_acceleration', 0) ??
      0;
    let dimensionalFidelityProxy = 94;
    const accelRingingThreshold = ctx.printer.kinematics === 'bed_slinger' ? 3500 : 7000;
    if (maxCmdAccel > accelRingingThreshold) {
      const accelPenalty = Math.min(
        28,
        ((maxCmdAccel - accelRingingThreshold) / 1000) *
          (ctx.printer.kinematics === 'bed_slinger' ? 4.5 : 2.5),
      );
      dimensionalFidelityProxy -= accelPenalty;
    }
    if (m.extrusion.flowVariationCoeff > 0.45) dimensionalFidelityProxy -= 10;
    if (thinWallCount > 0 && minLocalThick !== null && minLocalThick < effLineW) {
      dimensionalFidelityProxy -= 12;
    }
    dimensionalFidelityProxy = Math.round(clamp(dimensionalFidelityProxy, 20, 99));

    const compositeQualityIndex = Math.round(
      clamp(
        0.22 * surfaceUniformity +
          0.2 * detailFidelity +
          0.13 * (100 - stairSteppingRisk) +
          0.12 * (100 - pittingRisk) +
          0.09 * (100 - stringingRisk) +
          0.08 * (100 - overhangQualityRisk) +
          0.08 * (100 - supportContactRisk) +
          0.08 * dimensionalFidelityProxy,
        10,
        99,
      ),
    );

    // 2. RELIABILITY & RISK
    const geoContactRatio = ctx.geometry?.shape.baseFootprintRatio ?? null;
    const hasBrim = m.material.brimSkirtGrams > 0.1;
    let bedAdhesionRisk = 15;
    if (geoContactRatio !== null && geoContactRatio < 0.25 && !hasBrim) bedAdhesionRisk += 35;
    else if (geoContactRatio !== null && geoContactRatio < 0.4 && !hasBrim) bedAdhesionRisk += 15;
    if (ctx.filament.requiresEnclosure && ctx.printer.enclosure === 'open_frame') bedAdhesionRisk += 35;
    bedAdhesionRisk = Math.round(clamp(bedAdhesionRisk, 5, 98));

    const slenderness =
      ctx.geometry?.shape.slendernessRatio ??
      (m.boundingBoxes.object.valid
        ? m.boundingBoxes.object.sizeMm.z /
          Math.max(1, Math.min(m.boundingBoxes.object.sizeMm.x, m.boundingBoxes.object.sizeMm.y))
        : 1);
    let tallModelStabilityRisk = 10;
    if (slenderness >= 3.0) tallModelStabilityRisk += 40;
    else if (slenderness >= 2.0) tallModelStabilityRisk += 22;
    if (ctx.printer.kinematics === 'bed_slinger' && slenderness >= 2.2) tallModelStabilityRisk += 18;
    if (hasBrim) tallModelStabilityRisk -= 12;
    tallModelStabilityRisk = Math.round(clamp(tallModelStabilityRisk, 5, 98));

    let collisionRisk = 10;
    if (slenderness >= 2.5 && activeZHopMm <= 0) collisionRisk += 22;
    if (
      (ctx.geometry?.printability.floatingIslandsCount ?? 0) > 0 &&
      m.support.supportTotalMassGrams < 0.05
    ) {
      collisionRisk += 35;
      issues.push({
        id: 'unsupported_floating_islands',
        domain: 'reliability',
        severity: 'high',
        title: 'Unsupported floating geometry regions detected',
        detail: `Geometry contains ${ctx.geometry?.printability.floatingIslandsCount} elevated local minima with near-zero support material in G-code.`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }
    collisionRisk = Math.round(clamp(collisionRisk, 5, 98));

    let thermalRisk = 10;
    if (m.layers.shortLayerStreakUnder6Sec >= 10) {
      thermalRisk += Math.min(45, m.layers.shortLayerStreakUnder6Sec * 1.5);
      issues.push({
        id: 'short_layer_thermal_accumulation',
        domain: 'reliability',
        severity: m.layers.shortLayerStreakUnder6Sec >= 25 ? 'high' : 'medium',
        title: 'Consecutive short layers (<6s) risk heat accumulation',
        detail: `${m.layers.shortLayerStreakUnder6Sec} consecutive full-resolution object layers print under 6s.`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }
    if (ctx.filament.requiresEnclosure && ctx.printer.enclosure === 'open_frame') {
      thermalRisk += 35;
      issues.push({
        id: 'open_frame_high_temp_warping',
        domain: 'reliability',
        severity: 'high',
        title: 'High-temp warping/delamination risk on open-frame printer',
        detail: `${ctx.filament.variant} typically requires an enclosed chamber, while ${ctx.printer.brand}/${ctx.printer.model} is open-frame.`,
        dataKind: 'heuristic',
        hasAutomaticPatch: false,
      });
    }
    thermalRisk = Math.round(clamp(thermalRisk, 5, 98));

    // Extrusion risk uses P95 commanded volumetric flow AND deviation from verified calibrated flow ratio!
    const flowCap = ctx.calibration.calibratedVolumetricFlowMm3S ?? ctx.printer.hotendMaxVolumetricMm3S;
    const p95Flow = m.extrusion.commandedVolumetricFlowMm3S.p95;
    let extrusionRisk = 10;
    if (p95Flow > flowCap) {
      extrusionRisk += Math.min(55, (p95Flow - flowCap) * 8);
      issues.push({
        id: 'volumetric_flow_p95_exceeds_capacity',
        domain: 'reliability',
        severity: 'high',
        title: 'P95 commanded volumetric flow exceeds hotend/calibrated capacity',
        detail: `Measured P95 flow ${p95Flow} mm³/s exceeds reference capacity ${flowCap} mm³/s.`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }
    if (
      ctx.calibration.calibratedFlowRatio != null &&
      flowRatioCfg != null &&
      Math.abs(flowRatioCfg - ctx.calibration.calibratedFlowRatio) >= 0.04
    ) {
      const dev = Math.abs(flowRatioCfg - ctx.calibration.calibratedFlowRatio);
      extrusionRisk += Math.min(30, Math.round(dev * 250));
      issues.push({
        id: 'flow_deviates_from_calibrated_band',
        domain: 'reliability',
        severity: dev >= 0.08 ? 'high' : 'medium',
        title: 'Flow ratio deviates from calibrated operating band',
        detail: `Active flow=${flowRatioCfg} deviates by ${(dev * 100).toFixed(1)}% from calibrated ${ctx.calibration.calibratedFlowRatio}.`,
        dataKind: 'estimated',
        hasAutomaticPatch: false,
      });
    }
    if (
      ctx.filament.isAbrasive &&
      (ctx.nozzle.material === 'brass' || ctx.nozzle.material === 'stainless_steel')
    ) {
      extrusionRisk += 30;
      issues.push({
        id: 'abrasive_nozzle_wear',
        domain: 'reliability',
        severity: 'high',
        title: 'Abrasive filament on soft nozzle',
        detail: `${ctx.filament.variant} requires hardened_steel/carbide nozzle (active: ${ctx.nozzle.material}).`,
        dataKind: 'heuristic',
        hasAutomaticPatch: false,
      });
    }
    extrusionRisk = Math.round(clamp(extrusionRisk, 5, 98));

    let supportFailureRisk = 5;
    if (m.support.supportTotalMassGrams > 0.1) {
      supportFailureRisk = 15;
      if (m.support.supportHeightMaxMm > 120) supportFailureRisk += 22;
      if (m.support.supportOnlyLayerCount > 150) supportFailureRisk += 15;
      if (ctx.printer.kinematics === 'bed_slinger' && m.support.supportHeightMaxMm > 100) {
        supportFailureRisk += 14;
      }
    }
    supportFailureRisk = Math.round(clamp(supportFailureRisk, 5, 95));

    let firmwareCompatibilityStatus: ReliabilityRiskReport['firmwareCompatibilityStatus'] = 'unknown';
    if (input.firmwareAudit) {
      if (
        input.firmwareAudit.forbiddenCommands.length > 0 ||
        input.firmwareAudit.unsupportedCommands.length > 0
      ) {
        firmwareCompatibilityStatus = 'incompatible';
        issues.push({
          id: 'firmware_incompatible_commands',
          domain: 'firmware',
          severity: 'high',
          title: 'Unsupported or forbidden firmware commands present',
          detail: `Incompatible commands detected for ${input.firmwareAudit.profileId}.`,
          dataKind: 'measured',
          hasAutomaticPatch: false,
        });
      } else if (input.firmwareAudit.translatedCommands.length > 0) {
        firmwareCompatibilityStatus = 'needs_translation';
      } else if (input.firmwareAudit.unverifiedCommands.length > 0) {
        firmwareCompatibilityStatus = 'has_unverified_commands';
      } else {
        firmwareCompatibilityStatus = 'verified_compatible';
      }
    }

    const avgRisk =
      (bedAdhesionRisk +
        tallModelStabilityRisk +
        collisionRisk +
        thermalRisk +
        extrusionRisk +
        supportFailureRisk) /
      6;
    const compositeReliabilityIndex = Math.round(
      clamp(100 - avgRisk - (firmwareCompatibilityStatus === 'incompatible' ? 35 : 0), 5, 99),
    );

    // 3. COST
    const estTimeSec = m.metadata.estimatedSec ?? Math.round(m.motion.totalCommandedTimeEstSec);
    const timeSource: CostEvaluationReport['timeSource'] =
      m.metadata.estimatedSec != null
        ? 'orca_metadata'
        : m.motion.totalCommandedTimeEstSec > 0
          ? 'gcode_motion_model'
          : 'unknown';
    const wasteGrams = round1(
      m.support.supportTotalMassGrams + m.material.brimSkirtGrams + m.material.purgeOtherGrams,
    );
    const objectGrams = round1(Math.max(0, m.material.totalMaterialGrams - wasteGrams));
    const wasteRatio =
      m.material.totalMaterialGrams > 0 ? round3(wasteGrams / m.material.totalMaterialGrams) : 0;

    const cost: CostEvaluationReport = {
      estimatedPrintTimeSec: estTimeSec > 0 ? estTimeSec : null,
      timeSource,
      totalMaterialGrams: round1(m.material.totalMaterialGrams),
      objectMaterialGrams: objectGrams,
      supportMaterialGrams: round1(m.support.supportTotalMassGrams),
      wasteMaterialGrams: wasteGrams,
      wasteRatio,
      supportNecessityAssessment,
      materialDistributionByFeature: { ...m.material.materialRatioByFeature },
      travelOverheadRatio: round3(travelRatio),
      resourceUsageProxy: {
        machineHours: round3((estTimeSec || 0) / 3600),
        filamentMeters: round3(m.material.totalFilamentLengthMm / 1000),
      },
    };

    // 4. CONFIDENCE & UNKNOWN FACTORS
    const unknownFactors: string[] = [];
    let completeness = 0.4; // Base: has measured G-code
    if (ctx.geometry) completeness += 0.25;
    else unknownFactors.push('Pre-slicing STL GeometryFeatureVector not supplied');
    if (ctx.calibration.hasPrinterTunedProfile) completeness += 0.2;
    else unknownFactors.push('No verified PrinterTunedProfile calibration for this printer/material');
    if (ctx.purpose !== 'unknown') completeness += 0.1;
    else unknownFactors.push('Print purpose is unknown (trade-off priorities are neutral)');
    if (ctx.nozzle.material === 'unknown') {
      unknownFactors.push('Nozzle material is unknown (cannot guarantee abrasive wear safety)');
    }
    if (input.firmwareAudit?.verificationStatus === 'unverified') {
      unknownFactors.push(
        `Firmware profile "${input.firmwareAudit.profileId}" has no verified live firmware runs`,
      );
    }
    if (!input.physicalQc || input.physicalQc.status === 'UNKNOWN' || !input.physicalQc.status) {
      unknownFactors.push('Physical QC is UNKNOWN (no real print inspection recorded yet)');
    }

    const calCoverage = ctx.calibration.hasPrinterTunedProfile ? 0.85 : 0;
    const knowledgeSupport = Math.min(1, (input.knowledgeMatchCount ?? 0) / 5);
    const heuristicReliance = round3(
      clamp(1 - (0.5 * completeness + 0.3 * calCoverage + 0.2 * knowledgeSupport), 0.15, 0.9),
    );

    const confidence: ConfidenceReport = {
      dataCompleteness: round3(clamp(completeness, 0, 1)),
      calibrationCoverage: calCoverage,
      knowledgeSupport: round3(knowledgeSupport),
      heuristicReliance,
      overallConfidence: round3(
        clamp(completeness * 0.6 + calCoverage * 0.25 + knowledgeSupport * 0.15, 0.1, 0.95),
      ),
      unknownFactors,
    };

    // 5. PHYSICAL QC — NEVER fabricated or conflated with predicted score!
    const physicalQc: PhysicalQcRecord = {
      status: input.physicalQc?.status ?? 'UNKNOWN',
      measuredAt: input.physicalQc?.measuredAt ?? null,
      inspector: input.physicalQc?.inspector ?? null,
      notes: input.physicalQc?.notes ?? null,
      ...(input.physicalQc?.dimensionalErrorMm !== undefined
        ? { dimensionalErrorMm: input.physicalQc.dimensionalErrorMm }
        : {}),
    };

    // Requirements checks (strength & dimensional constraints)
    const wallLoopsCfg = numCfg(cfg, 'wall_loops', null);
    const infillPctCfg = numCfg(cfg, 'sparse_infill_density', null);
    const strengthSatisfied =
      ctx.requirements.minimumStrength != null
        ? wallLoopsCfg != null && infillPctCfg != null
          ? wallLoopsCfg >= (ctx.requirements.minimumStrength >= 0.8 ? 4 : 3) &&
            infillPctCfg >= (ctx.requirements.minimumStrength >= 0.8 ? 25 : 20)
          : null
        : null;
    const dimSatisfied =
      ctx.requirements.dimensionalToleranceMm != null
        ? dimensionalFidelityProxy >= (ctx.requirements.dimensionalToleranceMm <= 0.15 ? 85 : 75)
        : null;

    const objectives: MultiObjectiveVector = {
      quality: compositeQualityIndex,
      reliability: compositeReliabilityIndex,
      timeSec: estTimeSec || 0,
      materialGrams: cost.totalMaterialGrams,
      wasteGrams: cost.wasteMaterialGrams,
      strengthRequirementSatisfied: strengthSatisfied,
      dimensionalRequirementSatisfied: dimSatisfied,
    };

    return {
      evaluatorVersion: '2.0.0',
      predictedQuality: {
        surfaceUniformityScore: surfaceUniformity,
        detailFidelityScore: detailFidelity,
        stairSteppingRisk,
        pittingRisk,
        stringingRisk,
        overhangQualityRisk,
        supportContactRisk,
        dimensionalFidelityProxy,
        compositeQualityIndex,
      },
      reliabilityRisk: {
        bedAdhesionRisk,
        tallModelStabilityRisk,
        collisionRisk,
        thermalRisk,
        extrusionRisk,
        supportFailureRisk,
        firmwareCompatibilityStatus,
        compositeReliabilityIndex,
      },
      cost,
      confidence,
      physicalQc,
      objectives,
      issues,
      provenance: {
        'cost.totalMaterialGrams': 'measured',
        'cost.supportMaterialGrams': 'measured',
        'cost.estimatedPrintTimeSec': timeSource === 'orca_metadata' ? 'estimated' : 'heuristic',
        predictedQuality: 'heuristic',
        reliabilityRisk: 'estimated',
        'reliabilityRisk.firmwareCompatibilityStatus': input.firmwareAudit ? 'measured' : 'unknown',
        physicalQc: physicalQc.status === 'UNKNOWN' ? 'unknown' : 'measured',
      },
    };
  }

  /**
   * Multi-objective Pareto Dominance comparison between two independent evaluations.
   */
  compareCandidatesPareto(
    evalA: IndependentEvaluationReport,
    evalB: IndependentEvaluationReport,
    weights?: PrintContext['objective'] | null,
  ): ParetoComparisonResult {
    const a = evalA.objectives;
    const b = evalB.objectives;
    const betterInA: string[] = [];
    const betterInB: string[] = [];

    const cmpHigh = (name: string, va: number, vb: number, eps = 1) => {
      if (va > vb + eps) betterInA.push(name);
      else if (vb > va + eps) betterInB.push(name);
    };
    const cmpLow = (name: string, va: number, vb: number, eps = 1) => {
      if (va < vb - eps) betterInA.push(name);
      else if (vb < va - eps) betterInB.push(name);
    };

    cmpHigh('quality', a.quality, b.quality, 1);
    cmpHigh('reliability', a.reliability, b.reliability, 1);
    cmpLow('timeSec', a.timeSec, b.timeSec, 30);
    cmpLow('materialGrams', a.materialGrams, b.materialGrams, 0.5);
    cmpLow('wasteGrams', a.wasteGrams, b.wasteGrams, 0.5);

    // 7-axis Constraint Feasibility Gating for strengthRequirementSatisfied & dimensionalRequirementSatisfied
    const evalFeasibility = (v: MultiObjectiveVector): boolean | 'unknown' => {
      if (v.strengthRequirementSatisfied === false || v.dimensionalRequirementSatisfied === false) {
        return false;
      }
      if (v.strengthRequirementSatisfied === true || v.dimensionalRequirementSatisfied === true) {
        return true;
      }
      return 'unknown';
    };
    const aFeasible = evalFeasibility(a);
    const bFeasible = evalFeasibility(b);
    const unassessedRequirements: string[] = [];
    if (a.strengthRequirementSatisfied === null && b.strengthRequirementSatisfied === null) {
      unassessedRequirements.push(
        'strengthRequirementSatisfied (not requested or insufficient wall/infill data)',
      );
    }
    if (a.dimensionalRequirementSatisfied === null && b.dimensionalRequirementSatisfied === null) {
      unassessedRequirements.push(
        'dimensionalRequirementSatisfied (not requested or no physical tolerance spec)',
      );
    }

    if (aFeasible === true && bFeasible === false) betterInA.push('constraint_feasibility');
    if (bFeasible === true && aFeasible === false) betterInB.push('constraint_feasibility');

    let dominance: ParetoComparisonResult['dominance'];
    if (aFeasible === true && bFeasible === false) {
      dominance = 'candidate_a_dominates';
    } else if (bFeasible === true && aFeasible === false) {
      dominance = 'candidate_b_dominates';
    } else if (betterInA.length > 0 && betterInB.length === 0) {
      dominance = 'candidate_a_dominates';
    } else if (betterInB.length > 0 && betterInA.length === 0) {
      dominance = 'candidate_b_dominates';
    } else if (betterInA.length === 0 && betterInB.length === 0) {
      dominance = 'equivalent';
    } else {
      dominance = 'pareto_incomparable_tradeoff';
    }

    let weightedPreferenceWinner: ParetoComparisonResult['weightedPreferenceWinner'] = null;
    if (aFeasible === true && bFeasible === false) {
      weightedPreferenceWinner = 'candidate_a';
    } else if (bFeasible === true && aFeasible === false) {
      weightedPreferenceWinner = 'candidate_b';
    } else if (weights) {
      const maxT = Math.max(1, a.timeSec, b.timeSec);
      const maxM = Math.max(1, a.materialGrams, b.materialGrams);
      // Pairwise normalized advantage in [-1..+1]: positive favors Candidate A, negative favors B
      const qualAdv = (a.quality - b.quality) / Math.max(1, Math.max(a.quality, b.quality));
      const relAdv = (a.reliability - b.reliability) / Math.max(1, Math.max(a.reliability, b.reliability));
      const timeAdv = (b.timeSec - a.timeSec) / maxT;
      const matAdv = (b.materialGrams - a.materialGrams) / maxM;
      const netAdv =
        weights.qualityPriority * qualAdv * 2.5 +
        weights.reliabilityPriority * relAdv * 2.0 +
        weights.speedPriority * timeAdv +
        weights.materialPriority * matAdv;
      weightedPreferenceWinner = Math.abs(netAdv) < 0.01 ? 'tie' : netAdv > 0 ? 'candidate_a' : 'candidate_b';
    }

    return {
      dominance,
      deltas: {
        qualityDelta: round1(a.quality - b.quality),
        reliabilityDelta: round1(a.reliability - b.reliability),
        timeSecDelta: Math.round(a.timeSec - b.timeSec),
        materialGramsDelta: round1(a.materialGrams - b.materialGrams),
        wasteGramsDelta: round1(a.wasteGrams - b.wasteGrams),
      },
      constraintStatus: {
        candidateAFeasible: aFeasible,
        candidateBFeasible: bFeasible,
        strengthFeasibility: {
          a: a.strengthRequirementSatisfied,
          b: b.strengthRequirementSatisfied,
        },
        dimensionalFeasibility: {
          a: a.dimensionalRequirementSatisfied,
          b: b.dimensionalRequirementSatisfied,
        },
        unassessedRequirements,
      },
      betterInA,
      betterInB,
      weightedPreferenceWinner,
      rationale:
        aFeasible === true && bFeasible === false
          ? 'Candidate A satisfies required strength/dimensional constraints while Candidate B violates them'
          : bFeasible === true && aFeasible === false
            ? 'Candidate B satisfies required strength/dimensional constraints while Candidate A violates them'
            : dominance === 'candidate_a_dominates'
              ? `Candidate A strictly Pareto-dominates B on: ${betterInA.join(', ')}`
              : dominance === 'candidate_b_dominates'
                ? `Candidate B strictly Pareto-dominates A on: ${betterInB.join(', ')}`
                : dominance === 'equivalent'
                  ? 'Candidates are equivalent within measurement tolerance across all objectives'
                  : `Pareto trade-off: A leads on [${betterInA.join(', ')}], B leads on [${betterInB.join(', ')}]`,
    };
  }
}
