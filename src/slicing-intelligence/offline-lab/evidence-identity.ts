import type { CompactExperimentRow, CompactResultManifest, ExperimentPackageManifest } from './offline-lab-contracts';

export function summarizeEvidenceIdentity(rows: CompactExperimentRow[], fallback: ExperimentPackageManifest['pinnedVersions']): Pick<CompactResultManifest, 'pinnedVersions' | 'identityInventory'> {
  const inventory = new Map<string, NonNullable<CompactResultManifest['identityInventory']>[number]>();
  for (const row of rows) {
    const identity = { engineVersion: row.engineVersion, observedEngineVersion: row.measurementReport?.metadata.slicerName?.match(/^OrcaSlicer \d+\.\d+\.\d+/)?.[0] ?? null, analyzerVersion: row.analyzerVersion, optimizerVersion: row.optimizerVersion };
    const key = JSON.stringify(identity);
    const prior = inventory.get(key);
    if (prior) prior.records++;
    else inventory.set(key, { ...identity, records: 1 });
  }
  const pinnedVersions = { ...fallback };
  for (const key of ['engineVersion', 'analyzerVersion', 'optimizerVersion'] as const) {
    const versions = new Set(rows.map(r => r[key]));
    if (versions.size > 1) pinnedVersions[key] = 'MIXED_PER_RECORD';
    else if (versions.size === 1) pinnedVersions[key] = [...versions][0];
  }
  return { pinnedVersions, identityInventory: [...inventory.values()] };
}
