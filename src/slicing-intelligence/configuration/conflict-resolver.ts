import type { OptimizationPatch, PatchScope, PatchSource } from './patch-provenance';

/**
 * Configuration Conflict Resolver (Master Plan V2 — Phase 2.4).
 *
 * When multiple advisors propose different values for the same (target, parameter):
 *  - NEVER silently overwrites!
 *  - Compares scope, source authority, evidence backing, calibration protection, and print purpose.
 *  - Explicitly preserves multi-option candidates (`deferred_multi_option`) whenever evidence
 *    cannot decisively prove one proposal strictly dominates another.
 */

export type ConflictOutcomeStatus = 'accepted' | 'rejected' | 'clamped' | 'deferred_multi_option';

export interface PatchConflictResolution {
  parameterKey: string; // `${target}:${parameter}`
  status: ConflictOutcomeStatus;
  winningPatch: OptimizationPatch | null;
  rejectedPatches: Array<{ patch: OptimizationPatch; reason: string }>;
  alternativePatches: OptimizationPatch[];
  decisionReason: string;
}

export interface ConflictResolutionContext {
  purpose?: 'decorative' | 'functional' | 'precision_mechanical' | 'prototype' | 'unknown';
  hasVerifiedCalibrationForParam?: (target: string, parameter: string) => boolean;
  allowExperimentOverride?: boolean;
}

const SOURCE_AUTHORITY: Record<PatchSource, number> = {
  user: 90,
  calibration: 85,
  empirical_knowledge: 70,
  virtual_experiment: 58,
  physics: 55,
  community_knowledge: 40,
  ai_reasoning: 38,
  factory: 20,
};

const SCOPE_SPECIFICITY: Record<PatchScope, number> = {
  hardware: 100,
  experiment: 80,
  scene: 65,
  model: 60,
  user_preference: 55,
  printer_material: 50,
};

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a != null && b != null && !Number.isNaN(Number(a)) && !Number.isNaN(Number(b))) {
    return Math.abs(Number(a) - Number(b)) < 1e-6;
  }
  return String(a) === String(b);
}

function scorePatchAuthority(patch: OptimizationPatch, ctx: ConflictResolutionContext): number {
  let score = SOURCE_AUTHORITY[patch.source] ?? 30;
  // Evidence boost (bounded so spam evidenceIds cannot overwhelm calibration/user authority)
  score += Math.min(10, patch.evidenceIds.length * 3);
  if (patch.confidence !== null && Number.isFinite(patch.confidence)) {
    score += Math.round(Math.max(0, Math.min(1, patch.confidence)) * 8);
  }
  // Small specificity tiebreaker for model/scene over generic factory
  score += Math.round((SCOPE_SPECIFICITY[patch.scope] ?? 40) * 0.05);

  // Purpose-aware nudge for mechanical/functional vs decorative (never overrides calibration/user)
  if (ctx.purpose === 'functional' || ctx.purpose === 'precision_mechanical') {
    if (patch.source === 'physics' && /wall_loops|infill|line_width|compensation/i.test(patch.parameter)) {
      score += 4;
    }
  }
  return score;
}

/**
 * Resolves a set of candidate OptimizationPatches targeting the SAME (target, parameter).
 */
export function resolveParameterConflict(
  patches: OptimizationPatch[],
  ctx: ConflictResolutionContext = {},
): PatchConflictResolution {
  if (patches.length === 0) {
    return {
      parameterKey: 'unknown:unknown',
      status: 'rejected',
      winningPatch: null,
      rejectedPatches: [],
      alternativePatches: [],
      decisionReason: 'No patches provided',
    };
  }

  const parameterKey = `${patches[0].target}:${patches[0].parameter}`;

  // Deduplicate identical proposed values while retaining the highest-authority provenance
  if (patches.length === 1) {
    const only = patches[0];
    if (
      ctx.hasVerifiedCalibrationForParam?.(only.target, only.parameter) &&
      (only.source === 'community_knowledge' ||
        only.source === 'ai_reasoning' ||
        only.source === 'physics') &&
      only.scope !== 'experiment'
    ) {
      return {
        parameterKey,
        status: 'rejected',
        winningPatch: null,
        rejectedPatches: [
          {
            patch: only,
            reason: `Protected verified calibration for ${parameterKey} cannot be overwritten by ${only.source} heuristic`,
          },
        ],
        alternativePatches: [only],
        decisionReason: `Calibration protection preserved calibrated ${parameterKey} against ${only.source}`,
      };
    }
    return {
      parameterKey,
      status: 'accepted',
      winningPatch: only,
      rejectedPatches: [],
      alternativePatches: [],
      decisionReason: `Single uncontested patch from ${only.source} (${only.scope})`,
    };
  }

  // Check if all proposals agree on the exact same value
  const firstVal = patches[0].proposedValue;
  const allAgree = patches.every((p) => valuesEqual(p.proposedValue, firstVal));
  if (allAgree) {
    const sorted = [...patches].sort((a, b) => scorePatchAuthority(b, ctx) - scorePatchAuthority(a, ctx));
    const mergedEvidence = [...new Set(patches.flatMap((p) => p.evidenceIds))];
    const winner: OptimizationPatch = {
      ...sorted[0],
      evidenceIds: mergedEvidence,
      reason: `${sorted[0].reason} (corroborated by ${patches.length} sources)`,
    };
    return {
      parameterKey,
      status: 'accepted',
      winningPatch: winner,
      rejectedPatches: [],
      alternativePatches: [],
      decisionReason: `All ${patches.length} advisors agreed on ${String(firstVal)}`,
    };
  }

  // Calibration protection check: if a calibration patch is among the conflicting set,
  // unverified heuristics (community_knowledge / ai_reasoning / unbacked physics) NEVER override it!
  const calPatch = patches.find((p) => p.source === 'calibration');
  const userPatch = patches.find((p) => p.source === 'user');
  const expPatch = ctx.allowExperimentOverride ? patches.find((p) => p.scope === 'experiment') : undefined;

  if (expPatch) {
    const others = patches.filter((p) => p.id !== expPatch.id);
    return {
      parameterKey,
      status: 'accepted',
      winningPatch: expPatch,
      rejectedPatches: others.map((p) => ({
        patch: p,
        reason: `Superseded in isolated experiment candidate by experiment override (${expPatch.id})`,
      })),
      alternativePatches: others,
      decisionReason: `Isolated experiment candidate override accepted for ${parameterKey}`,
    };
  }

  if (userPatch) {
    const others = patches.filter((p) => p.id !== userPatch.id);
    return {
      parameterKey,
      status: 'accepted',
      winningPatch: userPatch,
      rejectedPatches: others.map((p) => ({
        patch: p,
        reason: `Superseded by explicit user manual override (${userPatch.id})`,
      })),
      alternativePatches: others,
      decisionReason: `Explicit user override took precedence for ${parameterKey}`,
    };
  }

  if (calPatch) {
    const others = patches.filter((p) => p.id !== calPatch.id);
    return {
      parameterKey,
      status: 'accepted',
      winningPatch: calPatch,
      rejectedPatches: others.map((p) => ({
        patch: p,
        reason: `Rejected because ${parameterKey} is protected by verified printer/material calibration (${calPatch.id})`,
      })),
      alternativePatches: others,
      decisionReason: `Verified calibration protected ${parameterKey} against conflicting ${others.map((o) => o.source).join(', ')}`,
    };
  }

  // Otherwise rank competing non-user/non-calibration advisors (e.g. physics vs community_knowledge vs empirical)
  const ranked = patches
    .map((patch) => ({ patch, score: scorePatchAuthority(patch, ctx) }))
    .sort((a, b) => b.score - a.score);

  const top = ranked[0];
  const second = ranked[1];

  // If top two conflicting proposals are closely matched in authority (within 10 pts) and neither is user/calibration,
  // DO NOT silently average or discard — preserve BOTH options as deferred_multi_option for candidate comparison!
  if (top.score - second.score <= 10) {
    return {
      parameterKey,
      status: 'deferred_multi_option',
      winningPatch: null,
      rejectedPatches: [],
      alternativePatches: ranked.map((r) => r.patch),
      decisionReason: `Unresolved conflict on ${parameterKey} between ${top.patch.source} (${String(top.patch.proposedValue)}) and ${second.patch.source} (${String(second.patch.proposedValue)}); retained as multi-option candidates`,
    };
  }

  const losers = ranked.slice(1);
  return {
    parameterKey,
    status: 'accepted',
    winningPatch: top.patch,
    rejectedPatches: losers.map((l) => ({
      patch: l.patch,
      reason: `Lower authority/evidence (${l.patch.source}, score=${l.score}) than ${top.patch.source} (score=${top.score})`,
    })),
    alternativePatches: losers.map((l) => l.patch),
    decisionReason: `${top.patch.source} (score=${top.score}) decisively beat ${second.patch.source} (score=${second.score}) for ${parameterKey}`,
  };
}

export function resolveAllPatchConflicts(
  patches: OptimizationPatch[],
  ctx: ConflictResolutionContext = {},
): PatchConflictResolution[] {
  const byKey = new Map<string, OptimizationPatch[]>();
  for (const p of patches) {
    const key = `${p.target}:${p.parameter}`;
    const list = byKey.get(key) ?? [];
    list.push(p);
    byKey.set(key, list);
  }
  const results: PatchConflictResolution[] = [];
  for (const group of byKey.values()) {
    results.push(resolveParameterConflict(group, ctx));
  }
  return results;
}
