import type { RuntimeSelection } from './runtime-identity';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ImmutablePlanSnapshot } from './experiment-planner.service';
import { verifyAndRecoverLegacyWorkspace } from './global-workload-scheduler.service';
import { aggregateWorkspaceLifecycleMetrics } from './multi-context-matrix.service';
import { SqliteLabStore } from './sqlite-lab-store';

/**
 * Session Lifecycle Manager, Reference-Aware Workspace Cleaner & Reset Lab Data Service
 * (Phase 11.4 Addendum — Session Lifecycle, Stop & Workspace Cleanup).
 *
 * Cleanly separates:
 *  - Experiment Session Lifecycle (`sessions.json`): independent sessions with unique `sessionId`,
 *    immutable plan, progress, status, terminal reason, and history.
 *  - Persistent Experiment Dataset Lifecycle (`workspace/contexts/<ctx>/lab-state.sqlite`):
 *    accumulated committed experiments, canonical measurements, snapshots, splits, and provenance.
 */

export type ExperimentSessionStatus =
  | 'created'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  | 'blocked';

export interface ExperimentSessionProgress {
  vpqeCompleteExperiments?: number;
  acceptedV3Candidates?: number;
  rejectedV3Candidates?: number;
  plannedAttempts: number;
  newExecutions: number;
  actualOrcaExecutions: number;
  reusedExperiments: number;
  effectiveExperiments: number;
  failedExperiments: number;
  cancelledExperiments: number;
  terminalCells: number;
  totalPlannedCells: number;
}

export interface ExperimentSessionRecord {
  sessionId: string;
  status: ExperimentSessionStatus;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  totalRuntimeSec: number;
  planId: string | null;
  immutablePlan: ImmutablePlanSnapshot | null;
  runtimeSettings?: RuntimeSelection;
  selectedModels: string[];
  selectedContexts: string[];
  candidateBudget: number;
  knowledgeSnapshotVersion: string | null;
  progress: ExperimentSessionProgress;
  terminalReason: string | null;
  terminalReasonBreakdown: Record<string, number>;
  continuationOfSessionId: string | null;
  legacyMigrated?: boolean;
  legacyNote?: string | null;
}

export interface SessionStoreFile {
  schemaVersion: '1.0.0';
  updatedAt: string;
  activeSessionId: string | null;
  sessions: ExperimentSessionRecord[];
}

export interface CleanWorkspaceCategory {
  id: string;
  label: string;
  bytes: number;
  fileCount: number;
  paths: string[];
}

export interface CleanWorkspacePreview {
  checkedAt: string;
  blockedByActiveJobs: boolean;
  blockReason: string | null;
  currentWorkspaceBytes: number;
  reclaimableBytes: number;
  reclaimableMb: number;
  categoriesToClean: CleanWorkspaceCategory[];
  preservedCategories: string[];
}

export interface CleanWorkspaceResult {
  executedAt: string;
  reclaimedBytes: number;
  reclaimedMb: number;
  deletedFilesCount: number;
  deletedDirsCount: number;
  integrityVerified: boolean;
  contextsScanned: number;
  experimentsPreserved: number;
  unrecoverableMissingSnapshots: number;
}

export interface ResetLabDataPreview {
  checkedAt: string;
  blockedByActiveSession: boolean;
  blockReason: string | null;
  experimentRecordsToDelete: number;
  sessionsToDelete: number;
  contextsToDelete: number;
  bytesToDelete: number;
  mbToDelete: number;
  preservedItems: string[];
}

export interface ResetLabDataResult {
  executedAt: string;
  deletedExperiments: number;
  deletedSessions: number;
  deletedContexts: number;
  reclaimedBytes: number;
  backupArchivePath: string | null;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function measurePathBytes(targetPath: string): { bytes: number; files: number } {
  if (!fs.existsSync(targetPath)) return { bytes: 0, files: 0 };
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isFile()) return { bytes: st.size, files: 1 };
    if (!st.isDirectory()) return { bytes: 0, files: 0 };
    let bytes = 0;
    let files = 0;
    const stack = [targetPath];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        try {
          if (ent.isDirectory()) stack.push(full);
          else if (ent.isFile()) {
            bytes += fs.statSync(full).size;
            files++;
          }
        } catch {
          /* ignore transient file */
        }
      }
    }
    return { bytes, files };
  } catch {
    return { bytes: 0, files: 0 };
  }
}

export const ACTIVE_SESSION_STATUSES = new Set<ExperimentSessionStatus>([
  'running',
  'pausing',
  'stopping',
]);

export class OfflineLabSessionManager {
  readonly workspaceDir: string;
  readonly sessionsPath: string;
  readonly hotDir: string | null;
  readonly slicerWorkDir: string;

  constructor(opts: { workspaceDir: string; hotDir?: string | null; slicerWorkDir?: string }) {
    this.workspaceDir = path.resolve(opts.workspaceDir);
    this.sessionsPath = path.join(this.workspaceDir, 'sessions.json');
    this.hotDir = opts.hotDir ? path.resolve(opts.hotDir) : null;
    this.slicerWorkDir = path.resolve(
      opts.slicerWorkDir || process.env.SLICER_WORK_DIR || path.join(os.tmpdir(), 'slicer-jobs'),
    );
  }

  /**
   * Loads `sessions.json`, performing a 100% non-destructive, backwards-compatible migration
   * from legacy V2 workspaces (preserving all committed experiments without fabricating provenance).
   */
  loadStore(): SessionStoreFile {
    const existing = readJsonSafe<SessionStoreFile>(this.sessionsPath);
    if (existing && Array.isArray(existing.sessions)) {
      return existing;
    }

    const nowIso = new Date().toISOString();
    const initial: SessionStoreFile = {
      schemaVersion: '1.0.0',
      updatedAt: nowIso,
      activeSessionId: null,
      sessions: [],
    };

    // Detect legacy V2 workspace data (existing SQLite contexts or active-plan-snapshot.json)
    const legacyMetrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
      skipDiskWalk: true,
      hotContextsRoot: this.hotDir,
    });
    const legacyPlan = readJsonSafe<ImmutablePlanSnapshot>(
      path.join(this.workspaceDir, 'active-plan-snapshot.json'),
    );

    if (legacyMetrics.totals.totalAttempts > 0 || legacyPlan) {
      const legacySession: ExperimentSessionRecord = {
        sessionId: legacyPlan?.planId ? `legacy_${legacyPlan.planId}` : 'legacy_workspace_v2',
        status: 'paused',
        createdAt: legacyPlan?.createdAt ?? nowIso,
        startedAt: legacyPlan?.createdAt ?? null,
        endedAt: nowIso,
        totalRuntimeSec: 0,
        planId: legacyPlan?.planId ?? null,
        immutablePlan: legacyPlan ?? null,
        selectedModels: legacyPlan?.selectedModelHashes ?? [],
        selectedContexts:
          legacyPlan?.selectedContextIds ??
          legacyMetrics.perContext.map((c) => c.contextId).filter(Boolean),
        candidateBudget: legacyPlan?.candidateBudgetCeiling ?? 10,
        knowledgeSnapshotVersion: null,
        progress: {
          plannedAttempts: legacyPlan?.effectiveAttemptsLimit ?? legacyMetrics.totals.totalAttempts,
          newExecutions: legacyMetrics.totals.totalAttempts,
          actualOrcaExecutions: legacyMetrics.totals.actualOrcaInvocations,
          reusedExperiments: 0,
          effectiveExperiments: legacyMetrics.totals.effective,
          failedExperiments: legacyMetrics.totals.slice_failure + legacyMetrics.totals.safety_rejected,
          cancelledExperiments: 0,
          terminalCells: 0,
          totalPlannedCells: legacyPlan?.compatibleCellsCount ?? 0,
        },
        terminalReason: 'legacy_v2_migrated_paused',
        terminalReasonBreakdown: {},
        continuationOfSessionId: null,
        legacyMigrated: true,
        legacyNote:
          'Imported from pre-Phase-11.4 V2 workspace without modifying any committed experiment records, snapshots, or splits.',
      };
      initial.sessions.push(legacySession);
      initial.activeSessionId = legacySession.sessionId;
      this.saveStore(initial);
    }

    return initial;
  }

  saveStore(store: SessionStoreFile): void {
    store.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.sessionsPath, store);
  }

  listSessions(): ExperimentSessionRecord[] {
    return this.loadStore().sessions;
  }

  getCurrentSession(): ExperimentSessionRecord | null {
    const store = this.loadStore();
    if (store.activeSessionId) {
      const found = store.sessions.find((s) => s.sessionId === store.activeSessionId);
      if (found) return found;
    }
    return store.sessions.length > 0 ? store.sessions[0] : null;
  }

  hasActiveRunningSession(): boolean {
    const store = this.loadStore();
    return store.sessions.some((s) => ACTIVE_SESSION_STATUSES.has(s.status));
  }

  /**
   * Reconciles any session left in `running|pausing|stopping` after an unexpected daemon crash/restart.
   * NEVER auto-resumes a `stopped` session!
   */
  reconcileAfterDaemonStartup(): void {
    const store = this.loadStore();
    let changed = false;
    for (const s of store.sessions) {
      if (s.status === 'stopping') {
        s.status = 'stopped';
        s.endedAt = s.endedAt ?? new Date().toISOString();
        s.terminalReason = s.terminalReason ?? 'stopped_before_daemon_restart';
        changed = true;
      } else if (s.status === 'running' || s.status === 'pausing') {
        s.status = 'paused';
        s.terminalReason = s.terminalReason ?? 'interrupted_by_daemon_restart';
        changed = true;
      }
    }
    if (changed) this.saveStore(store);
  }

  createNewSession(params: {
    immutablePlan: ImmutablePlanSnapshot;
    runtimeSettings?: RuntimeSelection;
    selectedModelLabels?: string[];
    knowledgeSnapshotVersion?: string | null;
    reusedExperiments: number;
    continuationOfSessionId?: string | null;
  }): ExperimentSessionRecord {
    const store = this.loadStore();
    if (store.sessions.some((s) => ACTIVE_SESSION_STATUSES.has(s.status))) {
      throw new Error(
        'Cannot create a new session while another session is active (running/pausing/stopping). Stop or pause the current session first.',
      );
    }

    const nowIso = new Date().toISOString();
    const session: ExperimentSessionRecord = {
      sessionId: `sess_${Date.now()}_${randomBytes(3).toString('hex')}`,
      status: 'running',
      createdAt: nowIso,
      startedAt: nowIso,
      endedAt: null,
      totalRuntimeSec: 0,
      planId: params.immutablePlan.planId,
      immutablePlan: params.immutablePlan,
      runtimeSettings: params.runtimeSettings,
      selectedModels:
        params.selectedModelLabels && params.selectedModelLabels.length > 0
          ? params.selectedModelLabels
          : params.immutablePlan.selectedModelHashes,
      selectedContexts: [...params.immutablePlan.selectedContextIds],
      candidateBudget: params.immutablePlan.candidateBudgetCeiling,
      knowledgeSnapshotVersion: params.knowledgeSnapshotVersion ?? null,
      progress: {
        plannedAttempts: params.immutablePlan.effectiveAttemptsLimit,
        newExecutions: 0,
        actualOrcaExecutions: 0,
        reusedExperiments: params.reusedExperiments,
        effectiveExperiments: 0,
        failedExperiments: 0,
        cancelledExperiments: 0,
        terminalCells: 0,
        totalPlannedCells: params.immutablePlan.compatibleCellsCount,
      },
      terminalReason: null,
      terminalReasonBreakdown: {},
      continuationOfSessionId: params.continuationOfSessionId ?? null,
    };

    store.sessions.unshift(session);
    if (store.sessions.length > 100) store.sessions.length = 100;
    store.activeSessionId = session.sessionId;
    this.saveStore(store);
    return session;
  }

  resumeExistingSession(sessionId?: string | null): ExperimentSessionRecord {
    const store = this.loadStore();
    const target = sessionId
      ? store.sessions.find((s) => s.sessionId === sessionId)
      : store.sessions.find((s) => s.sessionId === store.activeSessionId) ?? store.sessions[0];

    if (!target) {
      throw new Error('No paused session available to resume. Start a new session instead.');
    }
    if (target.status === 'stopped') {
      throw new Error(
        `Session ${target.sessionId} is stopped and cannot be auto-resumed. Create a new session or explicit continuation session instead.`,
      );
    }
    if (target.status === 'completed') {
      throw new Error(`Session ${target.sessionId} is already completed. Start a new session instead.`);
    }
    target.status = 'running';
    target.endedAt = null;
    if (!target.startedAt) target.startedAt = new Date().toISOString();
    store.activeSessionId = target.sessionId;
    this.saveStore(store);
    return target;
  }

  updateSession(
    sessionId: string,
    patch: {
      status?: ExperimentSessionStatus;
      endedAt?: string | null;
      addRuntimeSec?: number;
      /** Sets exact cumulative runtime (seconds) without double-counting across incremental live saves. */
      totalRuntimeSecAbsolute?: number;
      terminalReason?: string | null;
      terminalReasonBreakdown?: Record<string, number>;
      progressDelta?: Partial<ExperimentSessionProgress>;
      progressAbsolute?: Partial<ExperimentSessionProgress>;
    },
  ): ExperimentSessionRecord | null {
    const store = this.loadStore();
    const sess = store.sessions.find((s) => s.sessionId === sessionId);
    if (!sess) return null;

    if (patch.status) sess.status = patch.status;
    if (patch.endedAt !== undefined) sess.endedAt = patch.endedAt;
    if (typeof patch.totalRuntimeSecAbsolute === 'number' && patch.totalRuntimeSecAbsolute >= 0) {
      sess.totalRuntimeSec = Math.round(patch.totalRuntimeSecAbsolute * 10) / 10;
    } else if (typeof patch.addRuntimeSec === 'number' && patch.addRuntimeSec > 0) {
      sess.totalRuntimeSec = Math.round((sess.totalRuntimeSec + patch.addRuntimeSec) * 10) / 10;
    }
    if (patch.terminalReason !== undefined) sess.terminalReason = patch.terminalReason;
    if (patch.terminalReasonBreakdown) {
      for (const [k, v] of Object.entries(patch.terminalReasonBreakdown)) {
        sess.terminalReasonBreakdown[k] = (sess.terminalReasonBreakdown[k] ?? 0) + v;
      }
    }
    if (patch.progressDelta) {
      for (const [k, v] of Object.entries(patch.progressDelta)) {
        if (typeof v === 'number') {
          const key = k as keyof ExperimentSessionProgress;
          sess.progress[key] = (sess.progress[key] ?? 0) + v;
        }
      }
    }
    if (patch.progressAbsolute) {
      Object.assign(sess.progress, patch.progressAbsolute);
    }
    this.saveStore(store);
    return sess;
  }

  // =========================================================================
  // CLEAN WORKSPACE (Reference-Aware Operational Garbage Collection)
  // =========================================================================

  private collectCleanableCategories(): CleanWorkspaceCategory[] {
    const categories: CleanWorkspaceCategory[] = [];

    // 1. Temporary OrcaSlicer job directories & centered STL cache in SLICER_WORK_DIR
    if (fs.existsSync(this.slicerWorkDir)) {
      const jobPaths: string[] = [];
      let jobBytes = 0;
      let jobFiles = 0;
      const cachePaths: string[] = [];
      let cacheBytes = 0;
      let cacheFiles = 0;
      for (const ent of fs.readdirSync(this.slicerWorkDir, { withFileTypes: true })) {
        const full = path.join(this.slicerWorkDir, ent.name);
        const m = measurePathBytes(full);
        if (ent.name === '_centered_cache') {
          cachePaths.push(full);
          cacheBytes += m.bytes;
          cacheFiles += m.files;
        } else if (ent.name.startsWith('job_')) {
          jobPaths.push(full);
          jobBytes += m.bytes;
          jobFiles += m.files;
        }
      }
      if (jobPaths.length > 0) {
        categories.push({
          id: 'temp_slice_jobs',
          label: 'Thư mục slice tạm thời / bỏ dở (slicer-jobs/job_*)',
          bytes: jobBytes,
          fileCount: jobFiles,
          paths: jobPaths,
        });
      }
      if (cachePaths.length > 0) {
        categories.push({
          id: 'evictable_stl_cache',
          label: 'Cache STL đã căn giữa bàn in có thể tái tạo (_centered_cache)',
          bytes: cacheBytes,
          fileCount: cacheFiles,
          paths: cachePaths,
        });
      }
    }

    // 2. Orphan .tmp.* files & rotated .prev event logs in workspace/.control & workspace root
    const orphanPaths: string[] = [];
    let orphanBytes = 0;
    let orphanFiles = 0;
    const scanOrphansInDir = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        if (ent.name.includes('.tmp.') || ent.name.endsWith('.ndjson.prev')) {
          const full = path.join(dir, ent.name);
          const m = measurePathBytes(full);
          orphanPaths.push(full);
          orphanBytes += m.bytes;
          orphanFiles += m.files;
        }
      }
    };
    scanOrphansInDir(this.workspaceDir);
    scanOrphansInDir(path.join(this.workspaceDir, '.control'));
    if (orphanPaths.length > 0) {
      categories.push({
        id: 'orphan_temp_and_rotated_logs',
        label: 'File tạm .tmp.* & log xoay vòng vượt retention (.ndjson.prev)',
        bytes: orphanBytes,
        fileCount: orphanFiles,
        paths: orphanPaths,
      });
    }

    // 3. Unreferenced generated artifact files on disk (reference-aware GC against SQLite artifact_references!)
    const contextsRoot = path.join(this.workspaceDir, 'contexts');
    const unrefPaths: string[] = [];
    let unrefBytes = 0;
    let unrefFiles = 0;
    if (fs.existsSync(contextsRoot)) {
      for (const ent of fs.readdirSync(contextsRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const ctxDir = path.join(contextsRoot, ent.name);
        const dbPath = path.join(ctxDir, 'lab-state.sqlite');
        const artRoot = path.join(ctxDir, 'artifacts');
        if (!fs.existsSync(dbPath) || !fs.existsSync(artRoot)) continue;

        const retainedHashes = new Set<string>();
        const store = new SqliteLabStore(dbPath);
        try {
          for (const ref of store.listArtifactRefs()) {
            if (ref.status !== 'pruned') retainedHashes.add(ref.artifactHash);
          }
          for (const exp of store.listAllExperiments()) {
            if (exp.gcodeArtifactHash && exp.gcodeRetainedInPackage) {
              retainedHashes.add(exp.gcodeArtifactHash);
            }
          }
        } catch {
          continue;
        } finally {
          store.close();
        }

        const gcodeDir = path.join(artRoot, 'gcode');
        if (fs.existsSync(gcodeDir)) {
          const stack = [gcodeDir];
          while (stack.length > 0) {
            const cur = stack.pop()!;
            for (const f of fs.readdirSync(cur, { withFileTypes: true })) {
              const full = path.join(cur, f.name);
              if (f.isDirectory()) stack.push(full);
              else if (f.isFile() && f.name.endsWith('.gcode.gz')) {
                const hash = f.name.replace(/\.gcode\.gz$/, '');
                if (!retainedHashes.has(hash)) {
                  const m = measurePathBytes(full);
                  unrefPaths.push(full);
                  unrefBytes += m.bytes;
                  unrefFiles += m.files;
                }
              }
            }
          }
        }
      }
    }
    if (unrefPaths.length > 0) {
      categories.push({
        id: 'unreferenced_artifacts',
        label: 'Artifact G-code không còn được tham chiếu bởi bất kỳ experiment nào',
        bytes: unrefBytes,
        fileCount: unrefFiles,
        paths: unrefPaths,
      });
    }

    return categories;
  }

  previewCleanWorkspace(activeJobsCount: number): CleanWorkspacePreview {
    const blocked = activeJobsCount > 0 || this.hasActiveRunningSession();
    const wsSize = measurePathBytes(this.workspaceDir).bytes;
    const categoriesToClean = this.collectCleanableCategories();
    const reclaimableBytes = categoriesToClean.reduce((acc, c) => acc + c.bytes, 0);

    return {
      checkedAt: new Date().toISOString(),
      blockedByActiveJobs: blocked,
      blockReason: blocked
        ? 'Không thể dọn dẹp khi đang có session hoặc OrcaSlicer job đang chạy. Hãy Stop Session trước.'
        : null,
      currentWorkspaceBytes: wsSize,
      reclaimableBytes,
      reclaimableMb: Math.round((reclaimableBytes / 1048576) * 100) / 100,
      categoriesToClean,
      preservedCategories: [
        'Toàn bộ committed experiments & canonical measurements (SQLite)',
        'Configuration snapshots & Knowledge snapshots',
        'Dataset split manifest (global-split-manifest.json)',
        'Lịch sử các phiên thực nghiệm (sessions.json)',
        'Thư mục STL gốc (models/) & Host Context Snapshot (host-snapshot/)',
        'Cấu hình người dùng (lab-config.json) & các file ZIP đã xuất (results/)',
      ],
    };
  }

  executeCleanWorkspace(activeJobsCount: number): CleanWorkspaceResult {
    const preview = this.previewCleanWorkspace(activeJobsCount);
    if (preview.blockedByActiveJobs) {
      throw new Error(preview.blockReason || 'Cannot clean workspace while jobs are active.');
    }

    let reclaimedBytes = 0;
    let deletedFilesCount = 0;
    let deletedDirsCount = 0;

    for (const cat of preview.categoriesToClean) {
      for (const p of cat.paths) {
        if (!fs.existsSync(p)) continue;
        const m = measurePathBytes(p);
        const isDir = fs.lstatSync(p).isDirectory();
        fs.rmSync(p, { recursive: true, force: true });
        reclaimedBytes += m.bytes;
        deletedFilesCount += m.files;
        if (isDir) deletedDirsCount++;
      }
    }

    // Verify referential integrity after cleanup!
    const integrity = verifyAndRecoverLegacyWorkspace(this.workspaceDir, { createBackup: false });

    return {
      executedAt: new Date().toISOString(),
      reclaimedBytes,
      reclaimedMb: Math.round((reclaimedBytes / 1048576) * 100) / 100,
      deletedFilesCount,
      deletedDirsCount,
      integrityVerified: integrity.unrecoverableMissingCount === 0,
      contextsScanned: integrity.contextsScanned,
      experimentsPreserved: integrity.experimentsScanned,
      unrecoverableMissingSnapshots: integrity.unrecoverableMissingCount,
    };
  }

  // =========================================================================
  // RESET LAB DATA (Advanced / Danger Zone — Explicit "RESET" Required)
  // =========================================================================

  previewResetLabData(activeJobsCount: number): ResetLabDataPreview {
    const blocked = activeJobsCount > 0 || this.hasActiveRunningSession();
    const metrics = aggregateWorkspaceLifecycleMetrics(this.workspaceDir, {
      skipDiskWalk: true,
      hotContextsRoot: this.hotDir,
    });
    const store = this.loadStore();
    const contextsDir = path.join(this.workspaceDir, 'contexts');
    const bytesToDelete =
      measurePathBytes(contextsDir).bytes +
      measurePathBytes(this.sessionsPath).bytes +
      measurePathBytes(path.join(this.workspaceDir, 'active-plan-snapshot.json')).bytes +
      (this.hotDir ? measurePathBytes(path.join(this.hotDir, 'contexts')).bytes : 0);

    return {
      checkedAt: new Date().toISOString(),
      blockedByActiveSession: blocked,
      blockReason: blocked
        ? 'Không thể Reset Lab Data khi đang có session đang chạy. Hãy Stop Session trước.'
        : null,
      experimentRecordsToDelete: metrics.totals.totalAttempts,
      sessionsToDelete: store.sessions.length,
      contextsToDelete: metrics.perContext.length,
      bytesToDelete,
      mbToDelete: Math.round((bytesToDelete / 1048576) * 100) / 100,
      preservedItems: [
        'Thư mục STL gốc (models/)',
        'Host Context Snapshot (host-snapshot/)',
        'Authoritative Printer Registry (built-in)',
        'Cấu hình người dùng (lab-config.json)',
        'Các file kết quả đã xuất (results/*.zip)',
      ],
    };
  }

  executeResetLabData(params: {
    confirmation: string;
    activeJobsCount: number;
    backupArchivePath?: string | null;
  }): ResetLabDataResult {
    if (params.confirmation !== 'RESET') {
      throw new Error('Reset Lab Data yêu cầu xác nhận chính xác chuỗi "RESET".');
    }
    const preview = this.previewResetLabData(params.activeJobsCount);
    if (preview.blockedByActiveSession) {
      throw new Error(preview.blockReason || 'Cannot reset lab data while a session is active.');
    }

    const targets = [
      path.join(this.workspaceDir, 'contexts'),
      this.sessionsPath,
      path.join(this.workspaceDir, 'active-plan-snapshot.json'),
      path.join(this.workspaceDir, 'last-plan-preview.json'),
      path.join(this.workspaceDir, 'runtime-profiling-report.json'),
      ...(this.hotDir ? [path.join(this.hotDir, 'contexts')] : []),
    ];

    for (const t of targets) {
      if (fs.existsSync(t)) {
        fs.rmSync(t, { recursive: true, force: true });
      }
    }

    return {
      executedAt: new Date().toISOString(),
      deletedExperiments: preview.experimentRecordsToDelete,
      deletedSessions: preview.sessionsToDelete,
      deletedContexts: preview.contextsToDelete,
      reclaimedBytes: preview.bytesToDelete,
      backupArchivePath: params.backupArchivePath ?? null,
    };
  }
}
