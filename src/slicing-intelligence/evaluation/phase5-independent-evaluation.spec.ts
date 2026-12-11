import { describe, expect, it } from 'vitest';
import { buildPrintContext } from '../context/print-context';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { auditGcodeFirmwareCompatibility } from '../safety/firmware-capability-registry';
import { IndependentEvaluationService } from './independent-evaluation.service';

describe('Phase 5 — Independent Quality, Risk, Cost, Confidence & Pareto Evaluator', () => {
  const measurer = new CanonicalGcodeMeasurementService();
  const evaluator = new IndependentEvaluationService();

  function makeSampleGcode(opts: {
    outerSpeedMmS: number;
    layerHeightMm: number;
    supportGramsFlag?: boolean;
    estTimeStr: string;
    layers?: number;
  }): string {
    const fOuter = opts.outerSpeedMmS * 60;
    const layers = opts.layers ?? 20;
    const eSeg = (2.5 * (opts.layerHeightMm / 0.2)).toFixed(2);
    const lines = [
      `; estimated printing time (normal mode) = ${opts.estTimeStr}`,
      '; filament_density = 1.24',
      '; filament_diameter = 1.75',
      'G90',
      'M83',
      'G9111 bedTemp=60 extruderTemp=210',
      'M204 S2000',
    ];
    for (let l = 1; l <= layers; l++) {
      const z = (l * opts.layerHeightMm).toFixed(2);
      lines.push(';LAYER_CHANGE', `;Z:${z}`, ';TYPE:Outer wall', `G1 X10 Y10 Z${z} F6000`);
      lines.push(`G1 X60 Y10 E${eSeg} F${fOuter}`, `G1 X60 Y60 E${eSeg} F${fOuter}`);
      if (opts.supportGramsFlag) {
        lines.push(';TYPE:Support', 'G1 X80 Y10 F6000', `G1 X80 Y60 E${eSeg} F4800`);
      }
    }
    return lines.join('\n');
  }

  it('keeps physicalQc strictly UNKNOWN when unprinted, reports issues without automatic patches, and tracks provenance', () => {
    const gcode = makeSampleGcode({
      outerSpeedMmS: 180,
      layerHeightMm: 0.28,
      supportGramsFlag: true,
      estTimeStr: '45m 0s',
    });
    const m = measurer.measure(gcode);
    const ctx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'ABS',
    });
    const fw = auditGcodeFirmwareCompatibility(gcode, 'anycubic', 'kobra-x');
    const report = evaluator.evaluate({
      measurement: m,
      context: ctx,
      firmwareAudit: fw,
      effectiveConfig: { filament_flow_ratio: 0.82 },
    });

    expect(report.physicalQc.status).toBe('UNKNOWN');
    expect(report.provenance.physicalQc).toBe('unknown');
    expect(report.provenance['cost.totalMaterialGrams']).toBe('measured');
    expect(report.provenance.predictedQuality).toBe('heuristic');
    // Reports open-frame ABS & extreme flow issues even though hasAutomaticPatch === false!
    expect(report.issues.some((i) => i.id === 'open_frame_high_temp_warping' && !i.hasAutomaticPatch)).toBe(
      true,
    );
    expect(report.issues.some((i) => i.id === 'extreme_flow_ratio')).toBe(true);
    expect(report.confidence.unknownFactors.some((u) => u.includes('Physical QC is UNKNOWN'))).toBe(true);
  });

  it('identifies Pareto trade-off (fine/slow vs fast/coarse) and strict Pareto dominance cleanly', () => {
    const ctx = buildPrintContext({
      printerBrand: 'anycubic',
      printerModel: 'kobra-x',
      nozzleDiameterMm: 0.4,
      materialCode: 'PLA',
    });

    const fineSlow = evaluator.evaluate({
      measurement: measurer.measure(
        makeSampleGcode({ outerSpeedMmS: 60, layerHeightMm: 0.12, estTimeStr: '2h 0m 0s', layers: 30 }),
      ),
      context: ctx,
    });
    const fastCoarse = evaluator.evaluate({
      measurement: measurer.measure(
        makeSampleGcode({ outerSpeedMmS: 150, layerHeightMm: 0.24, estTimeStr: '1h 0m 0s', layers: 15 }),
      ),
      context: ctx,
    });

    const tradeoffQuality = evaluator.compareCandidatesPareto(fineSlow, fastCoarse, {
      qualityPriority: 0.75,
      speedPriority: 0.1,
      materialPriority: 0.05,
      strengthPriority: 0.05,
      reliabilityPriority: 0.05,
    });
    expect(tradeoffQuality.dominance).toBe('pareto_incomparable_tradeoff');
    expect(tradeoffQuality.betterInA).toContain('quality');
    expect(tradeoffQuality.betterInB).toContain('timeSec');
    expect(tradeoffQuality.weightedPreferenceWinner).toBe('candidate_a');

    const tradeoffSpeed = evaluator.compareCandidatesPareto(fineSlow, fastCoarse, {
      qualityPriority: 0.1,
      speedPriority: 0.75,
      materialPriority: 0.05,
      strengthPriority: 0.05,
      reliabilityPriority: 0.05,
    });
    expect(tradeoffSpeed.weightedPreferenceWinner).toBe('candidate_b');

    // Candidate with identical quality/time/reliability but less wasted support strictly dominates
    const lessWaste = evaluator.evaluate({
      measurement: measurer.measure(
        makeSampleGcode({
          outerSpeedMmS: 80,
          layerHeightMm: 0.2,
          supportGramsFlag: false,
          estTimeStr: '1h 30m 0s',
        }),
      ),
      context: ctx,
    });
    const moreWaste = evaluator.evaluate({
      measurement: measurer.measure(
        makeSampleGcode({
          outerSpeedMmS: 80,
          layerHeightMm: 0.2,
          supportGramsFlag: true,
          estTimeStr: '1h 50m 0s',
        }),
      ),
      context: ctx,
    });
    const dom = evaluator.compareCandidatesPareto(lessWaste, moreWaste);
    expect(dom.dominance).toBe('candidate_a_dominates');
  });
});
