import { FULL_SURFACE_VERSION } from './full-surface-quality.service';
import { DEPOSITION_SUPPORT_ANALYZER_VERSION } from './deposition-support-analyzer.service';

export function vpqeCacheIdentity(mode: string): string | undefined {
  return mode === 'off' ? undefined : `${mode}/surface-${FULL_SURFACE_VERSION}/support-${DEPOSITION_SUPPORT_ANALYZER_VERSION}`;
}

export function hasCompatibleVpqeEvidence(optimizerVersion: string, summary: unknown): boolean {
  if (!optimizerVersion.startsWith('3.') && !optimizerVersion.startsWith('4.')) {
    return optimizerVersion === '2.2.0-adaptive' || optimizerVersion === '2.0.0';
  }
  const supported = optimizerVersion === '3.1.0-progressive-quality' || optimizerVersion === '4.0.0-compositional-reasoning';
  if (!supported || !summary || typeof summary !== 'object') return false;
  const s = summary as Record<string, any>;
  return ['fast_screening', 'standard', 'detailed'].includes(s.mode) && !s.skippedReason &&
    s.surfaceAnalyzerVersion === FULL_SURFACE_VERSION && s.supportAnalyzerVersion === DEPOSITION_SUPPORT_ANALYZER_VERSION &&
    s.surface?.status === 'complete_for_scope' && s.support?.status === 'complete_for_scope';
}
