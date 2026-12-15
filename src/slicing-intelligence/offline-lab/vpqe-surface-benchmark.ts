import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { FULL_SURFACE_VERSION, FullSurfaceQualityService } from '../quality/full-surface-quality.service';

/** Re-analyze matched actual Orca artifacts without spending another slicing/repackaging cycle. */
export async function runSurfaceEvidenceBenchmark(evidenceDirectory: string, outputDirectory: string) {
  const source = path.resolve(evidenceDirectory),
    output = path.resolve(outputDirectory);
  if (source === output) throw new Error('Surface benchmark requires a separate output directory');
  const sourceManifestPath = path.join(source, 'vpqe-benchmark.json');
  const sourceBytes = fs.readFileSync(sourceManifestPath);
  const sourceManifest = JSON.parse(sourceBytes.toString('utf8'));
  if (sourceManifest.expectedEngine !== 'OrcaSlicer 2.5.3' || sourceManifest.status !== 'complete_for_scope')
    throw new Error('Expected completed matched OrcaSlicer 2.5.3 benchmark evidence');
  fs.mkdirSync(output, { recursive: true });
  if (fs.readdirSync(output).length) throw new Error('Surface benchmark requires an empty output directory');
  const analyzer = new FullSurfaceQualityService();
  const entries: Array<Record<string, unknown>> = [];
  const manifest = {
    schemaVersion: '1.0.0',
    analyzerVersion: FULL_SURFACE_VERSION,
    sourceManifestSha256: createHash('sha256').update(sourceBytes).digest('hex'),
    engineBinarySha256: sourceManifest.engineBinarySha256,
    status: 'running',
    productionEligible: false,
    physicalQc: 'UNKNOWN',
    entries,
    error: null as string | null,
  };
  const save = () =>
    fs.writeFileSync(path.join(output, 'surface-benchmark.json'), JSON.stringify(manifest, null, 2));
  save();
  try {
    for (const fixture of ['flat', 'ramp', 'wave'])
      for (const mode of ['planar', 'zaa', 'fine-layer']) {
        const prefix = `${fixture}-${mode}`;
        const sourceEntry = sourceManifest.entries.find(
          (entry: { fixture: string; mode: string }) => entry.fixture === fixture && entry.mode === mode,
        );
        if (!sourceEntry) throw new Error(`Missing source entry ${prefix}`);
        for (const spacing of [0.5, 0.25]) {
          const cpuStart = process.cpuUsage(),
            before = process.memoryUsage();
          const report = await analyzer.analyzeFiles(
            path.join(source, `${fixture}.stl`),
            path.join(source, `${prefix}.gcode`),
            {
              translationMm: [122, 122, 0],
              spacingMm: spacing,
              searchDistanceMm: 0.5,
              toleranceMm: 0.1,
            },
          );
          if (
            report.identity.gcodeSha256 !== sourceEntry.quality.gcodeSha256 ||
            report.identity.stlSha256 !== sourceEntry.quality.stlSha256
          )
            throw new Error(`Evidence artifact hash mismatch: ${prefix}`);
          const filename = `${prefix}-${spacing}.surface.json`;
          fs.writeFileSync(path.join(output, filename), JSON.stringify(report, null, 2), { flag: 'wx' });
          entries.push({
            fixture,
            mode,
            spacingMm: spacing,
            status: report.status,
            metrics: report.metrics,
            resources: report.resources,
            cpuUsageMicroseconds: process.cpuUsage(cpuStart),
            rssBeforeBytes: before.rss,
            rssAfterBytes: process.memoryUsage().rss,
            report: filename,
            sampleDomainSha256: report.identity.sampleDomainSha256,
          });
          save();
        }
      }
    manifest.status = entries.every((entry) => entry.status === 'complete_for_scope')
      ? 'complete_for_scope'
      : 'incomplete';
    save();
    return manifest;
  } catch (error) {
    manifest.status = 'failed';
    manifest.error = error instanceof Error ? error.message : String(error);
    save();
    throw error;
  }
}
