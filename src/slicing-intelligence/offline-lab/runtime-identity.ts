import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { promisify } from 'node:util';
import { CANONICAL_MEASUREMENT_ANALYZER_VERSION } from '../measurement/canonical-gcode-measurement.service';

export interface RuntimeSelection {
  optimizerMode: 'v2_legacy' | 'v3_quality_guided' | 'v4_compositional_reasoning';
  vpqeMode: 'off' | 'fast_screening' | 'standard' | 'detailed';
  optimizerVersion: string;
  analyzerVersion: string;
  engineVersion?: string;
  binarySha256?: string;
}

export function resolveRuntimeSelection(config: { optimizerMode?: unknown; vpqeMode?: unknown; optimizerVersion?: unknown; analyzerVersion?: unknown }): RuntimeSelection {
  const optimizerMode = config.optimizerMode ?? 'v2_legacy';
  if (
    optimizerMode !== 'v2_legacy' &&
    optimizerMode !== 'v3_quality_guided' &&
    optimizerMode !== 'v4_compositional_reasoning'
  ) {
    throw new Error('UNAVAILABLE_OPTIMIZER: ' + String(optimizerMode));
  }
  const requiresVpqe = optimizerMode === 'v3_quality_guided' || optimizerMode === 'v4_compositional_reasoning';
  const vpqeMode = config.vpqeMode ?? (requiresVpqe ? 'standard' : 'off');
  if (!['off', 'fast_screening', 'standard', 'detailed'].includes(String(vpqeMode))) {
    throw new Error('UNAVAILABLE_VPQE_MODE: ' + String(vpqeMode));
  }
  if (requiresVpqe && vpqeMode === 'off') {
    throw new Error('V3_REQUIRES_VPQE: select a supported VPQE mode; V2 fallback is forbidden');
  }
  const optimizerVersion =
    optimizerMode === 'v4_compositional_reasoning'
      ? '4.0.0-compositional-reasoning'
      : optimizerMode === 'v3_quality_guided'
        ? '3.1.0-progressive-quality'
        : '2.2.0-adaptive';
  if (config.optimizerVersion !== undefined && config.optimizerVersion !== optimizerVersion) throw new Error('UNAVAILABLE_OPTIMIZER_VERSION');
  if (config.analyzerVersion !== undefined && config.analyzerVersion !== CANONICAL_MEASUREMENT_ANALYZER_VERSION) throw new Error('UNAVAILABLE_ANALYZER_VERSION');
  return {
    optimizerMode,
    vpqeMode: vpqeMode as RuntimeSelection['vpqeMode'],
    optimizerVersion,
    analyzerVersion: CANONICAL_MEASUREMENT_ANALYZER_VERSION,
  };
}

let identity: Promise<{ engineVersion: string; binarySha256: string }> | undefined;
export function verifyRuntimeEngine() {
  return identity ??= (async () => {
    const binary = process.env.SLICER_BIN || '/opt/orcaslicer/squashfs-root/bin/orca-slicer';
    const { stdout, stderr } = await promisify(execFile)(binary, ['--help'], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const version = `${stdout}\n${stderr}`.match(/OrcaSlicer[- ](\d+\.\d+\.\d+)/)?.[1];
    if (!version) throw new Error('UNVERIFIED_RUNTIME_ENGINE: OrcaSlicer version banner missing');
    return { engineVersion: `OrcaSlicer ${version}`, binarySha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex') };
  })();
}
