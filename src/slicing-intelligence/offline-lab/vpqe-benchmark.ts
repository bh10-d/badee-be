import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { observeZaaCapabilities } from '../optimization/orca-capability-registry';
import { makeQualityFixture } from '../quality/quality-fixtures';
import {
  VirtualPrintQualityService,
  VPQE_VERSION,
  type VpqeReport,
} from '../quality/virtual-print-quality.service';

interface SliceResult {
  gcodeText: string;
}
interface Runner {
  runSliceJob(payload: Record<string, unknown>, overrides?: Record<string, unknown>): Promise<SliceResult>;
}

async function sha256File(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export function compareUpperEnvelopes(baseline: VpqeReport, candidate: VpqeReport) {
  const compatible =
    baseline.status === 'complete_for_scope' &&
    candidate.status === 'complete_for_scope' &&
    baseline.stlSha256 === candidate.stlSha256 &&
    baseline.analyzerVersion === candidate.analyzerVersion &&
    baseline.engineVersion === candidate.engineVersion &&
    JSON.stringify(baseline.geometry.translationMm) === JSON.stringify(candidate.geometry.translationMm) &&
    baseline.geometry.resolutionMm === candidate.geometry.resolutionMm &&
    baseline.geometry.toleranceMm === candidate.geometry.toleranceMm &&
    baseline.geometry.targetSamples === candidate.geometry.targetSamples &&
    baseline.geometry.targetSamples > 0;
  const p95a = baseline.geometry.absoluteDeviationP95Mm,
    p95b = candidate.geometry.absoluteDeviationP95Mm;
  const maxA = baseline.geometry.absoluteDeviationMaxMm,
    maxB = candidate.geometry.absoluteDeviationMaxMm;
  const coverageA = baseline.geometry.coveredSamplePercent,
    coverageB = candidate.geometry.coveredSamplePercent;
  const withinA = baseline.geometry.withinTolerancePercent,
    withinB = candidate.geometry.withinTolerancePercent;
  const eligible =
    compatible &&
    p95a !== null &&
    p95b !== null &&
    maxA !== null &&
    maxB !== null &&
    coverageA !== null &&
    coverageB !== null &&
    withinA !== null &&
    withinB !== null;
  return {
    comparable: eligible,
    p95DeltaMm: eligible ? p95b - p95a : null,
    coveredSamplePercentDelta: eligible ? coverageB - coverageA : null,
    withinTolerancePercentDelta: eligible ? withinB - withinA : null,
    // Prevent sparse/incomplete candidates from "winning" by losing their hardest regions.
    observedUpperEnvelopeImprovement:
      eligible && p95b < p95a - 0.001 && maxB <= maxA + 0.001 && coverageB >= coverageA && withinB >= withinA,
    productionRecommendation: false,
    physicalQc: 'UNKNOWN',
  };
}

/** Explicit research command, separate process, sequential fixed-size fixtures, no farm/DB calls. */
export async function runVpqeBenchmark(outputDirectory: string): Promise<Record<string, unknown>> {
  const output = path.resolve(outputDirectory);
  fs.mkdirSync(output, { recursive: true });
  const manifestPath = path.join(output, 'vpqe-benchmark.json');
  if (fs.existsSync(manifestPath) || fs.readdirSync(output).length > 0)
    throw new Error(
      'VPQE benchmark requires an empty output directory; previous evidence is never overwritten',
    );
  const runnerPath =
    process.env.OFFLINE_LAB_SLICE_RUNNER_PATH ||
    path.resolve(__dirname, '../../../slicer-worker/slice-runner.mjs');
  const dynamicImport = new Function('spec', 'return import(spec)') as (spec: string) => Promise<Runner>;
  const runner = await dynamicImport(pathToFileURL(runnerPath).href);
  const analyzer = new VirtualPrintQualityService();
  const canonical = new CanonicalGcodeMeasurementService();
  const entries: Record<string, unknown>[] = [];
  const manifest: Record<string, unknown> = {
    schemaVersion: '1.0.0',
    analyzerVersion: VPQE_VERSION,
    expectedEngine: 'OrcaSlicer 2.5.3',
    engineBinarySha256: await sha256File(
      process.env.SLICER_BIN || '/opt/orcaslicer/squashfs-root/bin/orca-slicer',
    ),
    sliceRunnerSha256: await sha256File(runnerPath),
    status: 'running',
    physicalQc: 'UNKNOWN',
    productionEligible: false,
    createdAt: new Date().toISOString(),
    entries,
  };
  const save = () => fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  save();
  try {
    for (const fixture of ['flat', 'ramp', 'wave'] as const) {
      const stl = makeQualityFixture(fixture);
      const stlPath = path.join(output, `${fixture}.stl`);
      fs.writeFileSync(stlPath, stl);
      let baseline: VpqeReport | undefined;
      let baselineFineGrid: VpqeReport | undefined;
      for (const mode of ['planar', 'zaa', 'fine-layer'] as const) {
        const enabled = mode === 'zaa';
        const layerHeight = mode === 'fine-layer' ? 0.1 : 0.2;
        const processConfig = {
          zaa_enabled: enabled,
          zaa_min_z: 0.05,
          zaa_minimize_perimeter_height: 35,
          zaa_dont_alternate_fill_direction: false,
          layer_height: layerHeight,
          enable_support: false,
          enable_arc_fitting: false,
        };
        const payload = {
          printerBrand: 'elegoo',
          printerModel: 'cc1',
          buildVolumeMm: { x: 256, y: 256, z: 256 },
          files: [{ filename: `${fixture}.stl`, stlBuffer: stl }],
          settings: {
            autoOrient: false,
            autoArrange: false,
            materialCode: 'PLA',
            nozzleDiameterMm: 0.4,
            layerHeightMm: layerHeight,
            elegooProfiles: {
              process: processConfig,
              filament: { filament_density: [1.24], filament_diameter: [1.75] },
            },
          },
        };
        const prefix = `${fixture}-${mode}`;
        const requestedPath = path.join(output, `${prefix}.request.json`);
        fs.writeFileSync(
          requestedPath,
          JSON.stringify(
            {
              ...payload,
              files: [{ filename: `${fixture}.stl`, sha256: createHash('sha256').update(stl).digest('hex') }],
            },
            null,
            2,
          ),
        );
        const result = await runner.runSliceJob(payload, { threadsPerJob: 1, timeoutMs: 120000 });
        const gcodePath = path.join(output, `${prefix}.gcode`);
        fs.writeFileSync(gcodePath, result.gcodeText);
        const report = await analyzer.analyzeFiles(stlPath, gcodePath, {
          translationMm: [122, 122, 0],
          resolutionMm: 0.2,
          toleranceMm: 0.1,
        });
        if (report.engineVersion !== 'OrcaSlicer 2.5.3')
          throw new Error(`VPQE_ENGINE_MISMATCH:${report.engineVersion}`);
        for (const key of [
          'zaa_enabled',
          'zaa_min_z',
          'zaa_minimize_perimeter_height',
          'zaa_dont_alternate_fill_direction',
        ] as const) {
          if (
            report.effectiveConfig[key] === undefined ||
            Number(report.effectiveConfig[key]) !== Number(processConfig[key])
          )
            throw new Error(`VPQE_ZAA_CONFIG_NOT_EFFECTIVE:${key}`);
        }
        fs.writeFileSync(path.join(output, `${prefix}.quality.json`), JSON.stringify(report, null, 2));
        const fineGrid = await analyzer.analyzeFiles(stlPath, gcodePath, {
          translationMm: [122, 122, 0],
          resolutionMm: 0.1,
          toleranceMm: 0.1,
        });
        fs.writeFileSync(
          path.join(output, `${prefix}.quality-0.1mm.json`),
          JSON.stringify(fineGrid, null, 2),
        );
        const measured = await canonical.measureFileStream(gcodePath);
        const baselineEntry = entries.find((entry) => entry.fixture === fixture && entry.mode === 'planar');
        const baselineCanonical = baselineEntry?.canonical as { normalizedToolpathHash: string } | undefined;
        const capabilities = observeZaaCapabilities({
          engineVersion: report.engineVersion,
          sliceSucceeded: true,
          requested: processConfig,
          effective: report.effectiveConfig,
          matchedMotion:
            baseline &&
            baselineCanonical &&
            baseline.status === 'complete_for_scope' &&
            report.status === 'complete_for_scope'
              ? {
                  baselineEnabled: baseline.effectiveConfig.zaa_enabled === '1',
                  baselineNonPlanarSegments: baseline.deposition.nonPlanarSegments,
                  candidateNonPlanarSegments: report.deposition.nonPlanarSegments,
                  baselineToolpathHash: baselineCanonical.normalizedToolpathHash,
                  candidateToolpathHash: measured.normalizedToolpathHash,
                }
              : undefined,
        });
        if (mode === 'planar') baseline = report;
        if (mode === 'planar') baselineFineGrid = fineGrid;
        entries.push({
          fixture,
          mode,
          requestedProcess: processConfig,
          capabilities,
          quality: report,
          comparison: mode !== 'planar' && baseline ? compareUpperEnvelopes(baseline, report) : null,
          finerGridCheck: {
            resolutionMm: 0.1,
            status: fineGrid.status,
            geometry: fineGrid.geometry,
            comparison:
              mode !== 'planar' && baselineFineGrid
                ? compareUpperEnvelopes(baselineFineGrid, fineGrid)
                : null,
          },
          canonical: {
            analyzerVersion: measured.analyzerVersion,
            normalizedToolpathHash: measured.normalizedToolpathHash,
            layers: measured.layers.objectLayerCount,
            materialGrams: measured.material.totalMaterialGrams,
            modelVolumeMm3:
              ((measured.material.totalMaterialGrams -
                measured.material.supportGrams -
                measured.material.supportInterfaceGrams -
                measured.material.brimSkirtGrams -
                measured.material.purgeOtherGrams) /
                1.24) *
              1000,
            commandedMotionTimeSec: measured.motion.totalCommandedTimeEstSec,
          },
          artifacts: {
            stl: `${fixture}.stl`,
            gcode: `${prefix}.gcode`,
            request: `${prefix}.request.json`,
            quality: `${prefix}.quality.json`,
            finerGridQuality: `${prefix}.quality-0.1mm.json`,
          },
        });
        save();
      }
    }
    const zaaWorked = entries.some(
      (e) => e.mode === 'zaa' && (e.quality as VpqeReport).deposition.nonPlanarSegments > 0,
    );
    manifest.status =
      entries.every((e) => (e.quality as VpqeReport).status === 'complete_for_scope') && zaaWorked
        ? 'complete_for_scope'
        : 'incomplete';
    manifest.zaaMotionObserved = zaaWorked;
    save();
    return manifest;
  } catch (error) {
    manifest.status = 'failed';
    manifest.error = (error as Error).message;
    save();
    throw error;
  }
}
