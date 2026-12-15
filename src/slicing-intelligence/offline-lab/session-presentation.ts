import type { ExperimentSessionRecord } from './session-manager.service';
import type { WorkerLiveStatus } from './worker-daemon';

/** Execution progress has one denominator: the immutable current session. */
export function presentSessionProgress(live: WorkerLiveStatus | null, session: ExperimentSessionRecord | null) {
  if (!live) return null;
  const p = session?.progress;
  const attempts = (p?.newExecutions ?? 0) + (p?.reusedExperiments ?? 0);
  const target = p?.plannedAttempts ?? 0;
  return {
    ...live,
    currentSession: session,
    v3Insights: session ? live.v3Insights : null,
    progress: {
      ...live.progress,
      targetAttempts: target,
      committedAttempts: attempts,
      baselineCommittedAtRunStart: p?.reusedExperiments ?? 0,
      runNewAttempts: p?.newExecutions ?? 0,
      progressPct: target ? Math.min(100, attempts / target * 100) : 0,
      elapsedSec: session?.totalRuntimeSec ?? 0,
      ...(session ? {} : { startedAt: null, etaSec: null, throughputSlicesPerMin: 0, effectivePerMin: 0, actualOrcaPerMin: 0 }),
    },
    planProgress: {
      ...live.planProgress,
      planId: session?.planId ?? null,
      selectedModelsTotal: session?.selectedModels.length ?? 0,
      // Partial model completion cannot be inferred from historical model_state rows.
      completedModels: session?.status === 'completed' ? session.selectedModels.length : 0,
      partialModels: 0,
      pendingModels: session && session.status !== 'completed' ? session.selectedModels.length : 0,
      completedCells: p?.terminalCells ?? 0,
      totalPlannedCells: p?.totalPlannedCells ?? 0,
    },
  };
}
