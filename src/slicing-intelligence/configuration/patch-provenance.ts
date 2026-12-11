import { createHash } from 'crypto';

/**
 * Canonical Patch Provenance Contract (Master Plan V2 — Phase 2.2).
 *
 * Every configuration change proposed by factory defaults, calibration, physics advisors,
 * community/empirical knowledge, virtual experiments, AI reasoning, or manual users
 * carries explicit scope, evidence IDs, confidence, and hash bindings.
 */

export type PatchTarget = 'process' | 'filament' | 'printer' | 'scene';

export type PatchOperation = 'set' | 'increase' | 'decrease' | 'clamp' | 'suggest_range';

export type PatchSource =
  | 'factory'
  | 'calibration'
  | 'physics'
  | 'community_knowledge'
  | 'empirical_knowledge'
  | 'virtual_experiment'
  | 'ai_reasoning'
  | 'user';

export type PatchScope =
  | 'hardware'
  | 'printer_material'
  | 'user_preference'
  | 'model'
  | 'scene'
  | 'experiment';

export interface OptimizationPatch {
  id: string;
  parameter: string;
  target: PatchTarget;
  operation: PatchOperation;
  previousValue: unknown;
  proposedValue: unknown;
  source: PatchSource;
  scope: PatchScope;
  evidenceIds: string[];
  reason: string;
  confidence: number | null;
  modelHash?: string;
  configHash?: string;
  printerId?: string;
  filamentId?: string;
  createdAt: string;
  version: string;
}

export interface LegacyQualityPatchLike {
  scope: 'process' | 'filament' | 'printer';
  key: string;
  from: string | number | boolean;
  to: string | number | boolean;
  label?: string;
  sourceKnowledgeId?: string;
  sourceTitle?: string;
  sourceTrustLevel?: string;
}

export function createOptimizationPatch(
  input: Omit<OptimizationPatch, 'id' | 'createdAt' | 'version'> & {
    id?: string;
    createdAt?: string;
    version?: string;
  },
): OptimizationPatch {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const version = input.version ?? '2.0.0';
  const id =
    input.id ??
    `patch_${createHash('sha256')
      .update(
        JSON.stringify({
          p: input.parameter,
          t: input.target,
          op: input.operation,
          v: input.proposedValue,
          src: input.source,
          sc: input.scope,
          mh: input.modelHash ?? '',
          ev: input.evidenceIds,
        }),
      )
      .digest('hex')
      .slice(0, 14)}`;

  return {
    id,
    parameter: input.parameter,
    target: input.target,
    operation: input.operation,
    previousValue: input.previousValue,
    proposedValue: input.proposedValue,
    source: input.source,
    scope: input.scope,
    evidenceIds: [...input.evidenceIds],
    reason: input.reason,
    confidence: input.confidence,
    ...(input.modelHash ? { modelHash: input.modelHash } : {}),
    ...(input.configHash ? { configHash: input.configHash } : {}),
    ...(input.printerId ? { printerId: input.printerId } : {}),
    ...(input.filamentId ? { filamentId: input.filamentId } : {}),
    createdAt,
    version,
  };
}

export function fromLegacyQualityPatch(
  legacy: LegacyQualityPatchLike,
  ctx: {
    source?: PatchSource;
    scope?: PatchScope;
    modelHash?: string;
    configHash?: string;
    printerId?: string;
    filamentId?: string;
    confidence?: number | null;
  } = {},
): OptimizationPatch {
  const inferredSource: PatchSource =
    ctx.source ??
    (legacy.sourceKnowledgeId
      ? legacy.sourceTrustLevel === 'factory_verified'
        ? 'empirical_knowledge'
        : 'community_knowledge'
      : 'physics');

  return createOptimizationPatch({
    parameter: legacy.key,
    target: legacy.scope,
    operation: 'set',
    previousValue: legacy.from,
    proposedValue: legacy.to,
    source: inferredSource,
    scope: ctx.scope ?? 'model',
    evidenceIds: legacy.sourceKnowledgeId ? [legacy.sourceKnowledgeId] : [],
    reason: legacy.sourceTitle || legacy.label || `Set ${legacy.key} -> ${String(legacy.to)}`,
    confidence: ctx.confidence ?? null,
    modelHash: ctx.modelHash,
    configHash: ctx.configHash,
    printerId: ctx.printerId,
    filamentId: ctx.filamentId,
  });
}
