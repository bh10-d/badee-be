import { Injectable } from '@nestjs/common';
import type { ConfigurationTargetBundle } from '../configuration/config-resolver';
import type { PrintContext } from '../context/print-context';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import type { DepositionSupportReport } from '../quality/deposition-support-analyzer.service';
import type { FullSurfaceReport } from '../quality/full-surface-quality.service';

/**
 * Physics-Informed Process Models (Phase 13 — Intelligence Engine V4, §6).
 *
 * Bounded, deterministic analytical approximations grounded in commanded G-code process state,
 * VPQE nominal deposition geometry, and PrintContext hardware/material constraints.
 * Every prediction carries an explicit EvidenceClass and uncertainty bounds — NEVER claimed as
 * physical polymer simulation or physically measured print outcomes!
 */

export const PROCESS_PHYSICS_MODEL_VERSION = '1.0.0-analytical';

export type PhysicsEvidenceClass =
  | 'DIRECT_GCODE_MEASUREMENT'
  | 'NOMINAL_GEOMETRIC_MEASUREMENT'
  | 'ANALYTICAL_PREDICTION'
  | 'EMPIRICALLY_CALIBRATED_PREDICTION'
  | 'PHYSICALLY_VERIFIED'
  | 'UNKNOWN';

export interface BoundedRiskEstimate {
  score: number; // [0..1], higher = higher physical risk
  uncertaintyBand: [number, number];
  uncertaintyLevel: 'low' | 'medium' | 'high';
  evidenceClass: PhysicsEvidenceClass;
  calibratedInputs: boolean;
  limitingFactors: string[];
  disclaimer: string;
}

export interface ProcessPhysicsAssessment {
  modelVersion: string;
  evidenceClassSummary: PhysicsEvidenceClass;
  contactAndAnchoring: {
    evidenceClass: PhysicsEvidenceClass;
    meanPreviousLayerOverlapPct: number;
    beadAspectStabilityRatio: number; // w / h
    criticalExteriorUnsupportedLengthMm: number;
    anchoredBridgeCount: number;
    unanchoredBridgeCount: number;
    isolatedIslandCount: number;
    supportInterfaceCoveragePct: number | null;
    geometrySupportsSupportFreeIntervention: boolean;
  };
  thermalAndCooling: {
    evidenceClass: PhysicsEvidenceClass;
    commandedNozzleTempC: number | null;
    estimatedPolymerSofteningTempC: number | null;
    softeningTempUncertaintyC: number;
    partCoolingDutyMeanPct: number | null;
    overhangCoolingDutyPct: number | null;
    medianLayerCoolingSec: number | null;
    p10LayerCoolingSec: number | null;
    shortLayerUnder6SecRatio: number;
    beadCrossSectionMm2: number;
    heatAccumulationRisk: BoundedRiskEstimate;
    shapeRetentionRisk: BoundedRiskEstimate;
    interlayerBondingOpportunity: BoundedRiskEstimate;
  };
  extrusionAndFlow: {
    evidenceClass: PhysicsEvidenceClass;
    commandedP95FlowMm3S: number;
    commandedMaxFlowMm3S: number;
    hotendCapacityMm3S: number;
    flowUtilizationRatio: number;
    pressureAdvanceActive: boolean;
    retractionCycles: number;
    retractionDistanceMedianMm: number | null;
    bowdenCompressionFactor: number;
    underExtrusionRisk: BoundedRiskEstimate;
    extrusionRestartDefectRisk: BoundedRiskEstimate;
  };
  overhangSaggingAndBridge: {
    evidenceClass: PhysicsEvidenceClass;
    overhangSagRisk: BoundedRiskEstimate;
    bridgeDroopRisk: BoundedRiskEstimate;
    analyticalSensitivityByParam: Record<string, number>;
  };
  stringingAndOoze: {
    evidenceClass: PhysicsEvidenceClass;
    travelDistanceMm: number;
    perimeterCrossingTravelCount: number;
    oozeExposureSec: number;
    stringingOozeRisk: BoundedRiskEstimate;
  };
  overallPhysicalRiskIndex: number; // max/bounded aggregate for ranking; NEVER suppresses local risk!
  overallUncertainty: 'low' | 'medium' | 'high';
  calibrationRecommendations: string[];
}

const MATERIAL_THERMAL_PRIORS: Record<string, { vitrificationC: number; printMidC: number; oozeFactor: number; warpRisk: number }> = {
  PLA: { vitrificationC: 58, printMidC: 210, oozeFactor: 0.42, warpRisk: 0.15 },
  PETG: { vitrificationC: 80, printMidC: 240, oozeFactor: 0.78, warpRisk: 0.25 },
  ABS: { vitrificationC: 102, printMidC: 255, oozeFactor: 0.45, warpRisk: 0.85 },
  ASA: { vitrificationC: 100, printMidC: 255, oozeFactor: 0.45, warpRisk: 0.80 },
  TPU: { vitrificationC: 30, printMidC: 225, oozeFactor: 0.85, warpRisk: 0.10 },
  PA: { vitrificationC: 70, printMidC: 265, oozeFactor: 0.82, warpRisk: 0.70 },
};

function clamp01(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
}

function band(score: number, halfWidth: number): [number, number] {
  return [clamp01(score - halfWidth), clamp01(score + halfWidth)];
}

function numOpt(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/%/g, '').trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

@Injectable()
export class ProcessPhysicsModelService {
  assess(input: {
    context: PrintContext;
    resolvedConfig: ConfigurationTargetBundle;
    measurement: ToolpathFeatureVector;
    surfaceReport?: FullSurfaceReport | null;
    supportReport?: DepositionSupportReport | null;
  }): ProcessPhysicsAssessment {
    const { context, resolvedConfig, measurement, supportReport } = input;
    const matFam = context.filament.family.toUpperCase();
    const prior = MATERIAL_THERMAL_PRIORS[matFam] ?? {
      vitrificationC: 65,
      printMidC: 220,
      oozeFactor: 0.55,
      warpRisk: 0.4,
    };
    const isCalibrated = context.calibration.scopeMatch === 'exact_instance_nozzle_filament';
    const baseEvidenceClass: PhysicsEvidenceClass = isCalibrated
      ? 'EMPIRICALLY_CALIBRATED_PREDICTION'
      : 'ANALYTICAL_PREDICTION';
    const uncLevel: 'low' | 'medium' | 'high' = isCalibrated ? 'medium' : 'high';
    const uncHalfWidth = isCalibrated ? 0.1 : 0.18;

    const nozzleMm = context.nozzle.diameterMm;
    const lhMm = measurement.layers.actualLayerHeightsMm.median ?? numOpt(resolvedConfig.process.layer_height, nozzleMm * 0.5);
    const lwMm = measurement.extrusion.effectiveLineWidthEstimatedMm ?? numOpt(resolvedConfig.process.outer_wall_line_width ?? resolvedConfig.process.line_width, nozzleMm * 1.05);
    const beadAreaMm2 = Math.round((Math.max(0, lwMm - lhMm) * lhMm + Math.PI * (lhMm / 2) ** 2) * 10000) / 10000;

    // 1. Geometric Contact & Anchoring (grounded in NOMINAL_GEOMETRIC_MEASUREMENT)
    const supMetrics = supportReport?.metrics;
    const overlapPct = supMetrics ? Math.round(supMetrics.meanPreviousLayerOverlapRatio * 1000) / 10 : 85;
    const critExtUnsupLen = supMetrics?.exteriorUnsupportedLengthMm ?? 0;
    const critOverhangCount = supMetrics?.criticalOverhangCount ?? 0;
    const anchoredBridgeCount = supMetrics
      ? Math.max(0, supMetrics.bridgeSegmentCount - supMetrics.unanchoredBridgeCount)
      : 0;
    const unanchoredBridgeCount = supMetrics?.unanchoredBridgeCount ?? 0;
    const isolatedIslandCount =
      supportReport?.findings.filter(
        (f) =>
          f.category === 'exterior_unsupported_overhang' &&
          f.previousLayerOverlapRatio < 0.05 &&
          f.lateralAnchorRatio < 0.05,
      ).length ?? 0;
    const supportInterfaceCoveragePct =
      supMetrics && supMetrics.supportCoveredLengthMm > 0
        ? Math.round((supMetrics.supportInterfaceCoveredLengthMm / supMetrics.supportCoveredLengthMm) * 1000) / 10
        : null;
    const wOverHRatio = Math.round((lwMm / Math.max(0.04, lhMm)) * 100) / 100;
    // Support-free interventions are feasible to test unless the mesh has numerous disconnected mid-air islands
    const geometrySupportsSupportFree = isolatedIslandCount <= 4;

    // 2. Thermal & Cooling Lumped Approximation
    const ps = measurement.processState;
    const commandedNozzleC =
      ps?.nozzleTempCommands.weightedTargetC ??
      ps?.nozzleTempCommands.initialC ??
      numOpt(resolvedConfig.filament.nozzle_temperature, prior.printMidC);
    const partCoolingMeanPct =
      ps?.fanCommands.partCoolingDutyPct.weightedMean ??
      numOpt(resolvedConfig.filament.fan_max_speed, matFam === 'PLA' ? 90 : 40);
    const overhangCoolingPct =
      ps?.fanCommands.partCoolingDutyPct.overhangFeatureDutyPct ??
      numOpt(resolvedConfig.filament.overhang_fan_speed, partCoolingMeanPct);
    const medLayerCoolingSec = ps?.coolingIntervals.medianLayerCoolingSec ?? measurement.layers.estimatedTimePerLayerSec.p50;
    const p10LayerCoolingSec = ps?.coolingIntervals.p10LayerCoolingSec ?? measurement.layers.estimatedTimePerLayerSec.min;
    const shortLayer6Ratio = ps?.coolingIntervals.shortLayerUnder6SecRatio ?? 0;

    // Lumped dimensionless thermal retention index ~ (T_nozzle - T_soft) * (A / A_ref) / (cooling_time * cooling_drive)
    const coolingDrive = context.printer.coolingCapability.hasPartCoolingFan
      ? 0.25 + 0.75 * (partCoolingMeanPct / 100)
      : 0.18;
    const massFactor = beadAreaMm2 / 0.08; // normalized to 0.4x0.2mm bead (~0.071 mm^2)
    const tempHeadroom = Math.max(40, commandedNozzleC - prior.vitrificationC);
    const heatAccumRaw =
      (shortLayer6Ratio * 0.55 + Math.min(1, (8 / Math.max(1.5, p10LayerCoolingSec || 10)) * 0.45)) *
      Math.min(1.4, (tempHeadroom / 150) * (massFactor ** 0.4) / coolingDrive);
    const heatScore = clamp01(heatAccumRaw * 0.65);

    const overhangCoolingDrive = context.printer.coolingCapability.hasPartCoolingFan
      ? 0.25 + 0.75 * ((overhangCoolingPct ?? partCoolingMeanPct) / 100)
      : 0.18;
    const shapeRetentionScore = clamp01(
      (tempHeadroom / 170) * (1 / Math.max(0.35, overhangCoolingDrive)) * (0.35 + 0.3 * shortLayer6Ratio) * Math.min(1.3, massFactor ** 0.35),
    );
    // Higher fan + lower nozzle temp lowers interlayer bonding opportunity (especially PETG/ABS/PC)
    const bondingOpportunityScore = clamp01(
      (0.35 + 0.4 * ((commandedNozzleC - (prior.printMidC - 20)) / 40)) * (1 - 0.35 * (partCoolingMeanPct / 100) * prior.warpRisk),
    );

    // 3. Extrusion & Flow Capacity Model
    const p95Flow = measurement.extrusion.commandedVolumetricFlowMm3S.p95;
    const maxFlow = measurement.extrusion.commandedVolumetricFlowMm3S.max;
    const capFlow = Math.min(
      context.printer.hotendMaxVolumetricMm3S,
      numOpt(resolvedConfig.filament.filament_max_volumetric_speed, context.printer.hotendMaxVolumetricMm3S),
    );
    const flowUtil = Math.round((p95Flow / Math.max(1, capFlow)) * 1000) / 1000;
    const tempFlowScale = 1 + (commandedNozzleC - prior.printMidC) * 0.006;
    const effCapFlow = Math.max(2, capFlow * tempFlowScale);
    const underExtrusionScore = clamp01(Math.max(0, (maxFlow / effCapFlow - 0.75) * 1.4));

    const retMedianMm = ps?.retractionProfile.medianDistanceMm ?? numOpt(resolvedConfig.printer.retraction_length, 0.8);
    const bowdenFactor = context.printer.extruderType === 'bowden' ? 2.2 : 1.0;
    const retractMaxSafe = context.printer.extruderType === 'bowden' ? 6.5 : context.filament.isFlexible ? 1.5 : 2.5;
    const retractExcessScore = clamp01(
      retMedianMm > retractMaxSafe * 0.75 ? (retMedianMm - retractMaxSafe * 0.75) / (retractMaxSafe * 0.5) : 0.05,
    );

    // 4. Overhang Sagging & Bridge Droop Risk (uniting geometric contact + thermal + bead aspect + speed)
    const overhangSpeedStat = measurement.motion.speedDistributionByFeature.find((f) => f.roleId === 2);
    const bridgeSpeedStat = measurement.motion.speedDistributionByFeature.find((f) => f.roleId === 7);
    const overhangSpeedMmS = overhangSpeedStat?.commandedFeedrateP50MmS ?? numOpt(resolvedConfig.process.overhang_2_4_speed, 40);
    const bridgeSpeedMmS = bridgeSpeedStat?.commandedFeedrateP50MmS ?? numOpt(resolvedConfig.process.bridge_speed, 50);

    const overlapDeficit = clamp01((100 - overlapPct) / 100);
    const aspectBonus = Math.min(0.25, Math.max(0, (wOverHRatio - 2.0) * 0.1));
    const speedCoolingPenalty = clamp01((overhangSpeedMmS / 80) * 0.5);
    const wallSeq = String(resolvedConfig.process.wall_sequence ?? 'inner wall/outer wall').toLowerCase();
    const wallOrderFactor = wallSeq.startsWith('outer') ? 1.15 : 0.88;
    const overhangSeverity = clamp01(
      Math.min(1, critOverhangCount / 15) * 0.35 + Math.min(1, critExtUnsupLen / 800) * 0.35 + overlapDeficit * 0.3,
    );
    const overhangSagScore = clamp01(
      Math.max(0, (overhangSeverity * 0.55 + shapeRetentionScore * 0.25 + speedCoolingPenalty * 0.2 - aspectBonus) * wallOrderFactor),
    );
    const bridgeFlow = numOpt(resolvedConfig.process.bridge_flow, 1.0);
    const bridgeDroopScore = clamp01(
      ((anchoredBridgeCount + unanchoredBridgeCount * 2) > 0 ? 0.25 : 0.02) +
        (unanchoredBridgeCount > 0 ? 0.35 : 0) +
        Math.max(0, (bridgeFlow - 0.9) * 0.4) +
        Math.max(0, (bridgeSpeedMmS - 60) / 120) * 0.2 +
        (1 - overhangCoolingDrive) * 0.25,
    );

    // 5. Stringing & Ooze Risk Model
    const travelSec = measurement.motion.travelTimeEstSec;
    const travelDistMm = measurement.motion.travelDistanceMm;
    const crossings = measurement.motion.perimeterCrossingTravelCount;
    const wipeActive = resolvedConfig.printer.wipe === true || resolvedConfig.printer.wipe === 1 || resolvedConfig.printer.wipe === '1';
    const tempOozeBoost = Math.max(0.5, 1 + (commandedNozzleC - prior.printMidC) * 0.025);
    const retractMitigation =
      Math.min(0.65, (retMedianMm / (context.printer.extruderType === 'bowden' ? 5.0 : 1.6)) * 0.55) +
      (wipeActive ? 0.12 : 0) +
      (resolvedConfig.process.reduce_crossing_wall ? 0.15 : 0);
    const rawTravelExpose = clamp01((crossings / 150) * 0.45 + Math.min(1, travelDistMm / 5000) * 0.35 + Math.min(1, travelSec / 120) * 0.2);
    const stringingScore = clamp01(rawTravelExpose * prior.oozeFactor * tempOozeBoost * Math.max(0.2, 1 - retractMitigation));

    const limitingHeat: string[] = [];
    if (shortLayer6Ratio > 0.2) limitingHeat.push(`${Math.round(shortLayer6Ratio * 100)}% layers <6s`);
    if (partCoolingMeanPct < 60 && matFam === 'PLA') limitingHeat.push(`low part fan duty (${partCoolingMeanPct}%)`);

    const limitingOverhang: string[] = [];
    if (critOverhangCount > 0) limitingOverhang.push(`${critOverhangCount} exterior critical overhangs`);
    if (critExtUnsupLen > 0) limitingOverhang.push(`${critExtUnsupLen.toFixed(1)}mm unsupported perimeter`);
    if (wallSeq.startsWith('outer')) limitingOverhang.push('outer wall before inner wall reduces lateral shelf');

    const limitingString: string[] = [];
    if (crossings > 0) limitingString.push(`${crossings} perimeter-crossing travels`);
    if (commandedNozzleC > prior.printMidC + 5) limitingString.push(`elevated nozzle temp (${commandedNozzleC}°C)`);
    if (!wipeActive) limitingString.push('wipe disabled');

    const calibrationRecs: string[] = [];
    if (!isCalibrated) {
      if (flowUtil > 0.78) calibrationRecs.push('Calibrate max volumetric flow & extrusion multiplier before raising speeds further');
      if (stringingScore > 0.45) calibrationRecs.push('Physical retraction tower recommended to verify retraction length vs filament moisture');
      if (!ps?.pressureAdvance.active) calibrationRecs.push('Calibrate pressure advance for sharper corner pressure control');
    }

    const overallRisk = clamp01(Math.max(overhangSagScore, bridgeDroopScore, heatScore, stringingScore * 0.85, underExtrusionScore));

    return {
      modelVersion: PROCESS_PHYSICS_MODEL_VERSION,
      evidenceClassSummary: baseEvidenceClass,
      contactAndAnchoring: {
        evidenceClass: supportReport ? 'NOMINAL_GEOMETRIC_MEASUREMENT' : 'UNKNOWN',
        meanPreviousLayerOverlapPct: overlapPct,
        beadAspectStabilityRatio: wOverHRatio,
        criticalExteriorUnsupportedLengthMm: critExtUnsupLen,
        anchoredBridgeCount,
        unanchoredBridgeCount,
        isolatedIslandCount,
        supportInterfaceCoveragePct,
        geometrySupportsSupportFreeIntervention: geometrySupportsSupportFree,
      },
      thermalAndCooling: {
        evidenceClass: baseEvidenceClass,
        commandedNozzleTempC: commandedNozzleC,
        estimatedPolymerSofteningTempC: prior.vitrificationC,
        softeningTempUncertaintyC: isCalibrated ? 4 : 10,
        partCoolingDutyMeanPct: partCoolingMeanPct,
        overhangCoolingDutyPct: overhangCoolingPct,
        medianLayerCoolingSec: medLayerCoolingSec,
        p10LayerCoolingSec: p10LayerCoolingSec,
        shortLayerUnder6SecRatio: shortLayer6Ratio,
        beadCrossSectionMm2: beadAreaMm2,
        heatAccumulationRisk: {
          score: heatScore,
          uncertaintyBand: band(heatScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: limitingHeat,
          disclaimer: 'Lumped approximation from commanded nozzle temp, layer revisit time, and PWM duty (not measured airflow or melt temperature).',
        },
        shapeRetentionRisk: {
          score: shapeRetentionScore,
          uncertaintyBand: band(shapeRetentionScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: limitingHeat,
          disclaimer: 'Relative shape-retention risk index; not physically verified without printed specimen.',
        },
        interlayerBondingOpportunity: {
          score: bondingOpportunityScore,
          uncertaintyBand: band(bondingOpportunityScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: partCoolingMeanPct > 80 && matFam !== 'PLA' ? ['High cooling reduces interlayer chain diffusion'] : [],
          disclaimer: 'Relative thermal bonding indicator (not tensile test measurement).',
        },
      },
      extrusionAndFlow: {
        evidenceClass: baseEvidenceClass,
        commandedP95FlowMm3S: p95Flow,
        commandedMaxFlowMm3S: maxFlow,
        hotendCapacityMm3S: capFlow,
        flowUtilizationRatio: flowUtil,
        pressureAdvanceActive: Boolean(ps?.pressureAdvance.active),
        retractionCycles: measurement.motion.retractionCycles,
        retractionDistanceMedianMm: retMedianMm,
        bowdenCompressionFactor: bowdenFactor,
        underExtrusionRisk: {
          score: underExtrusionScore,
          uncertaintyBand: band(underExtrusionScore, 0.12),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: flowUtil > 0.8 ? [`Peak flow ${maxFlow.toFixed(1)} approaching ${capFlow.toFixed(1)} mm3/s`] : [],
          disclaimer: 'Assumes ideal filament feed; mechanical extruder slip or clog requires physical verification.',
        },
        extrusionRestartDefectRisk: {
          score: retractExcessScore,
          uncertaintyBand: band(retractExcessScore, 0.15),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: retractExcessScore > 0.35 ? [`Retraction ${retMedianMm}mm high for ${context.printer.extruderType}`] : [],
          disclaimer: 'Excessive retraction increases melt-zone air draw and under-extrusion restart risk.',
        },
      },
      overhangSaggingAndBridge: {
        evidenceClass: baseEvidenceClass,
        overhangSagRisk: {
          score: overhangSagScore,
          uncertaintyBand: band(overhangSagScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: limitingOverhang,
          disclaimer: 'Relative overhang sagging risk from nominal overlap + cooling/speed commands; physical droop requires printing.',
        },
        bridgeDroopRisk: {
          score: bridgeDroopScore,
          uncertaintyBand: band(bridgeDroopScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: unanchoredBridgeCount > 0 ? [`${unanchoredBridgeCount} unanchored bridge spans`] : [],
          disclaimer: 'Relative bridge droop risk index; not physically confirmed.',
        },
        analyticalSensitivityByParam: {
          layer_height: -0.35,
          outer_wall_line_width: 0.25,
          overhang_2_4_speed: -0.22,
          overhang_fan_speed: 0.28,
          nozzle_temperature: -0.18,
        },
      },
      stringingAndOoze: {
        evidenceClass: baseEvidenceClass,
        travelDistanceMm: travelDistMm,
        perimeterCrossingTravelCount: crossings,
        oozeExposureSec: travelSec,
        stringingOozeRisk: {
          score: stringingScore,
          uncertaintyBand: band(stringingScore, uncHalfWidth),
          uncertaintyLevel: uncLevel,
          evidenceClass: baseEvidenceClass,
          calibratedInputs: isCalibrated,
          limitingFactors: limitingString,
          disclaimer: 'Predicted ooze propensity from travel exposure, commanded temp, retraction & wipe; filament moisture state is UNKNOWN.',
        },
      },
      overallPhysicalRiskIndex: overallRisk,
      overallUncertainty: uncLevel,
      calibrationRecommendations: calibrationRecs,
    };
  }
}
