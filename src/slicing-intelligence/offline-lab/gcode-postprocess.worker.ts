import { parentPort } from 'worker_threads';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { verifyEffectiveGcodeConfiguration } from '../configuration/effective-config-pipeline';
import { verifyEffectiveLocalFineZFromGcode } from '../experiments/candidate-evaluation.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { PrintTimeAttributionService } from '../measurement/print-time-attribution.service';
import { DepositionSupportAnalyzerService } from '../quality/deposition-support-analyzer.service';
import { FullSurfaceQualityService } from '../quality/full-surface-quality.service';
import type { AuthoritativeGeometryTransform } from '../quality/geometry-transform';
import { detachStringsDeep } from './runtime-health.util';

/**
 * Off-Thread G-code Post-Processing Worker (Phase 11.5.1 — Full-Pipeline Bottleneck Elimination).
 *
 * Executes the EXACT canonical Tier-3 GcodeValidatorService, verifyEffectiveGcodeConfiguration,
 * CanonicalGcodeMeasurementService, PrintTimeAttributionService, and Local Fine Z verification
 * off the main Node.js event loop so 30–140 MB G-code analysis NEVER stalls heartbeats,
 * Pause/Stop signals, or concurrent OrcaSlicer dispatches!
 */

const gcodeValidator = new GcodeValidatorService();
const measurementEngine = new CanonicalGcodeMeasurementService();
const timeAttributionEngine = new PrintTimeAttributionService();
const fullSurfaceAnalyzer = new FullSurfaceQualityService();
const supportAnalyzer = new DepositionSupportAnalyzerService();

async function* yieldLines(gcodeText: string): AsyncGenerator<string> {
  let start = 0;
  let nl = gcodeText.indexOf('\n');
  while (nl >= 0) {
    yield gcodeText.slice(start, nl).replace(/\r$/, '');
    start = nl + 1;
    nl = gcodeText.indexOf('\n', start);
  }
  if (start < gcodeText.length) yield gcodeText.slice(start);
}

if (parentPort) {
  parentPort.on(
    'message',
    async (msg: {
      jobId: number;
      gcodeText: string;
      validatorOpts: Parameters<GcodeValidatorService['validate']>[1];
      effVerifyRequested: Parameters<typeof verifyEffectiveGcodeConfiguration>[0]['requested'];
      effVerifyResolved: Record<string, unknown>;
      printerBrand: string;
      printerModel: string;
      measurementOpts: { filamentDensityGcm3: number; filamentDiameterMm: number };
      localFineZInput: Omit<Parameters<typeof verifyEffectiveLocalFineZFromGcode>[0], 'gcodeText'> | null;
      vpqeOptions?: {
        mode: 'fast_screening' | 'standard' | 'detailed';
        stlBuffer: Uint8Array;
        authoritativeTransform: AuthoritativeGeometryTransform;
      } | null;
    }) => {
      const t0 = Date.now();
      try {
        const gcodeText = msg.gcodeText;
        const tier3Val = gcodeValidator.validate(gcodeText, msg.validatorOpts);
        const effVerify = verifyEffectiveGcodeConfiguration({
          requested: msg.effVerifyRequested,
          resolved: msg.effVerifyResolved,
          gcodeText,
          printerBrand: msg.printerBrand,
          printerModel: msg.printerModel,
        });
        const measurement = measurementEngine.measure(gcodeText, msg.measurementOpts);
        const timeAttribution = timeAttributionEngine.analyze(gcodeText);
        const localFineZVerification = msg.localFineZInput
          ? verifyEffectiveLocalFineZFromGcode({
              ...msg.localFineZInput,
              gcodeText,
            })
          : null;

        let vpqeSummary: {
          mode: string;
          surfaceReport: Awaited<ReturnType<FullSurfaceQualityService['analyze']>> | null;
          supportReport: Awaited<ReturnType<DepositionSupportAnalyzerService['analyze']>> | null;
          vpqeError?: string | null;
        } | null = null;

        if (msg.vpqeOptions?.authoritativeTransform.verified) {
          const spacingMm =
            msg.vpqeOptions.mode === 'detailed' ? 0.25 : msg.vpqeOptions.mode === 'standard' ? 0.5 : 1.0;
          const stlBuf = Buffer.from(msg.vpqeOptions.stlBuffer);
          let surfaceReport: Awaited<ReturnType<FullSurfaceQualityService['analyze']>> | null = null;
          let supportReport: Awaited<ReturnType<DepositionSupportAnalyzerService['analyze']>> | null = null;
          const vpqeErrs: string[] = [];
          try {
            surfaceReport = await fullSurfaceAnalyzer.analyze(stlBuf, yieldLines(gcodeText), {
              translationMm: msg.vpqeOptions.authoritativeTransform.translationMm,
              authoritativeTransform: msg.vpqeOptions.authoritativeTransform,
              spacingMm,
              adaptiveSpacing: true,
              filamentDiameterMm: msg.measurementOpts.filamentDiameterMm,
            });
          } catch (vpqeSurfaceErr) {
            vpqeErrs.push(
              `surface:${vpqeSurfaceErr instanceof Error ? vpqeSurfaceErr.message : String(vpqeSurfaceErr)}`,
            );
          }
          try {
            supportReport = await supportAnalyzer.analyze(yieldLines(gcodeText), {
              filamentDiameterMm: msg.measurementOpts.filamentDiameterMm,
              sampleStepMm: msg.vpqeOptions.mode === 'detailed' ? 0.35 : 0.6,
            });
          } catch (vpqeSupportErr) {
            vpqeErrs.push(
              `support:${vpqeSupportErr instanceof Error ? vpqeSupportErr.message : String(vpqeSupportErr)}`,
            );
          }
          vpqeSummary = {
            mode: msg.vpqeOptions.mode,
            surfaceReport: surfaceReport ? detachStringsDeep(surfaceReport) : null,
            supportReport: supportReport ? detachStringsDeep(supportReport) : null,
            vpqeError: vpqeErrs.length > 0 ? vpqeErrs.join('; ') : null,
          };
        }

        parentPort!.postMessage({
          jobId: msg.jobId,
          ok: true,
          durationMs: Date.now() - t0,
          tier3Val: detachStringsDeep(tier3Val),
          effVerify: detachStringsDeep(effVerify),
          measurement: detachStringsDeep(measurement),
          timeAttribution: detachStringsDeep(timeAttribution),
          localFineZVerification: localFineZVerification ? detachStringsDeep(localFineZVerification) : null,
          vpqeSummary,
        });
      } catch (err) {
        parentPort!.postMessage({
          jobId: msg.jobId,
          ok: false,
          durationMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
}
