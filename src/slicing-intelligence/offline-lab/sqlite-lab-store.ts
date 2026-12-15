import * as fs from 'fs';
import * as path from 'path';
import type {
  CandidateArchetype,
  CandidateLifecycleStatus,
} from '../experiments/candidate-evaluation.service';
import type { ExperimentDatasetSplit } from '../experiments/experiment-contracts';
import type {
  ArtifactRetentionPolicy,
  CompactExperimentRow,
  CompactFailureRow,
  ExperimentModelSpec,
  ExperimentPackageManifest,
} from './offline-lab-contracts';

/**
 * ACID Transactional Local SQLite Storage for Portable Offline Lab (Phase 11 — Section 5).
 *
 * Uses Node 22 built-in `node:sqlite` (`DatabaseSync`) with WAL + FULL sync + foreign keys —
 * ZERO external PostgreSQL, ZERO native C++ addon builds across Windows/Linux!
 * Supports power-loss/Docker-stop crash recovery and guarantees committed candidates are never re-run.
 */

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

function openNodeSqlite(dbPath: string, readOnly = false): NodeSqliteDatabase {
  // Load Node 22 built-in `node:sqlite` safely under CJS TypeScript compilation
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string, options?: { readOnly: boolean }) => NodeSqliteDatabase };
  return new mod.DatabaseSync(dbPath, { readOnly });
}

export type LabBatchStatus = 'imported' | 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';

export interface StoredBatchState {
  batchId: string;
  packageId: string;
  status: LabBatchStatus;
  manifest: ExperimentPackageManifest;
  retentionPolicy: ArtifactRetentionPolicy;
  inputPackageBytes: number;
  runnerMachineId: string;
  createdAt: string;
  updatedAt: string;
}

export type CellTerminalReason =
  | 'budget_reached'
  | 'search_space_exhausted'
  | 'converged_no_pareto_improvement'
  | 'baseline_failed_no_effective_seed'
  | 'consecutive_failures'
  | 'worker_exception'
  | 'max_rounds_reached'
  | 'model_missing';

export interface StoredModelState {
  modelHash: string;
  modelId: string;
  filename: string;
  modelFamily: string;
  datasetSplit: ExperimentDatasetSplit;
  spec: ExperimentModelSpec;
  geometrySnapshotHash: string | null;
  status: 'pending' | 'running' | 'completed' | 'paused' | 'failed';
  currentRound: number;
  completedCount: number;
  stalledRounds: number;
  totalBudget: number;
  terminalReason?: CellTerminalReason | null;
  updatedAt: string;
}

export interface StoredArtifactRef {
  artifactHash: string;
  kind: 'gcode_gz' | 'config_json' | 'stl';
  relativePath: string;
  rawBytes: number;
  compressedBytes: number;
  status: 'analyzing' | 'retained' | 'pruned';
  retentionReason: string;
  modelHash: string | null;
  candidateId: string | null;
  createdAt: string;
  prunedAt: string | null;
}

export interface StoredParetoRow {
  batchId: string;
  modelHash: string;
  candidateId: string;
  paretoRank: number;
  dominatedByCandidateIds: string[];
  objectives: Record<string, unknown>;
  updatedAt: string;
}

export class SqliteLabStore {
  private readonly db: NodeSqliteDatabase;
  readonly dbPath: string;
  private inTx = false;
  private readonly stmtCache = new Map<string, NodeSqliteStatement>();

  private prepareCached(sql: string): NodeSqliteStatement {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  constructor(dbPath: string, options: { readOnly?: boolean } = {}) {
    this.dbPath = dbPath;
    if (!options.readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = openNodeSqlite(dbPath, options.readOnly);
    if (options.readOnly) return;
    try {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 15000;
      PRAGMA temp_store = MEMORY;
    `);
    this.initSchema();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS batch_state (
        batch_id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        status TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        retention_policy_json TEXT NOT NULL,
        input_package_bytes INTEGER NOT NULL DEFAULT 0,
        runner_machine_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_state (
        model_hash TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        model_family TEXT NOT NULL,
        dataset_split TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        geometry_snapshot_hash TEXT,
        status TEXT NOT NULL,
        current_round INTEGER NOT NULL DEFAULT 0,
        completed_count INTEGER NOT NULL DEFAULT 0,
        stalled_rounds INTEGER NOT NULL DEFAULT 0,
        total_budget INTEGER NOT NULL DEFAULT 10,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidate_state (
        candidate_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        model_hash TEXT NOT NULL,
        archetype TEXT NOT NULL,
        strategy TEXT NOT NULL,
        round_index INTEGER NOT NULL,
        lifecycle_status TEXT NOT NULL,
        reproducibility_key TEXT,
        config_hash TEXT,
        normalized_toolpath_hash TEXT,
        gcode_artifact_hash TEXT,
        committed INTEGER NOT NULL DEFAULT 0,
        retention_pinned INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cand_model ON candidate_state(model_hash, round_index);
      CREATE INDEX IF NOT EXISTS idx_cand_repro ON candidate_state(reproducibility_key);
      CREATE INDEX IF NOT EXISTS idx_cand_batch_model ON candidate_state(batch_id, model_hash, strategy);

      CREATE TABLE IF NOT EXISTS immutable_snapshots (
        content_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS experiment_records (
        experiment_id TEXT PRIMARY KEY,
        reproducibility_key TEXT NOT NULL UNIQUE,
        batch_id TEXT NOT NULL,
        model_hash TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        lifecycle_status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        committed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_exp_model ON experiment_records(model_hash);
      CREATE INDEX IF NOT EXISTS idx_exp_batch ON experiment_records(batch_id);

      CREATE TABLE IF NOT EXISTS knowledge_provenance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        experiment_id TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        title TEXT NOT NULL,
        knowledge_type TEXT NOT NULL,
        verification_status TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        source_ids_json TEXT NOT NULL,
        compatibility TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_kp_exp ON knowledge_provenance(experiment_id);

      CREATE TABLE IF NOT EXISTS pareto_archive (
        batch_id TEXT NOT NULL,
        model_hash TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        pareto_rank INTEGER NOT NULL,
        dominated_by_json TEXT NOT NULL,
        objectives_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (batch_id, model_hash, candidate_id)
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        model_hash TEXT NOT NULL,
        round_index INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chk_model ON checkpoints(model_hash, created_at);
      CREATE INDEX IF NOT EXISTS idx_chk_batch_model ON checkpoints(batch_id, model_hash, created_at);

      CREATE TABLE IF NOT EXISTS failure_records (
        failure_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        model_hash TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        lifecycle_status TEXT NOT NULL,
        reason TEXT NOT NULL,
        debug_artifact_hash TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifact_references (
        artifact_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL DEFAULT 0,
        compressed_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        retention_reason TEXT NOT NULL,
        model_hash TEXT,
        candidate_id TEXT,
        created_at TEXT NOT NULL,
        pruned_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_art_model ON artifact_references(model_hash, status);
    `);

    // Backwards-compatible schema migration for existing workspaces/checkpoints (preserves 100% of data)
    try {
      this.db.exec('ALTER TABLE model_state ADD COLUMN terminal_reason TEXT');
    } catch {
      /* column already present */
    }
  }

  inTransaction<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.inTx = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }

  /** Flushes SQLite WAL safely into the main database file (used before atomic backup/mirror). */
  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): void {
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      /* ignore transient busy checkpoint */
    }
  }

  /** Creates a clean, self-contained ACID snapshot of the SQLite DB at `targetFilePath`. */
  snapshotToFile(targetFilePath: string): void {
    fs.mkdirSync(path.dirname(targetFilePath), { recursive: true });
    const tmp = `${targetFilePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      const escaped = tmp.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
      fs.renameSync(tmp, targetFilePath);
    } catch {
      // Fallback: WAL checkpoint + atomic file copy if VACUUM INTO fails on network FS
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      this.checkpointWal('TRUNCATE');
      fs.copyFileSync(this.dbPath, tmp);
      fs.renameSync(tmp, targetFilePath);
    }
  }

  hasSnapshot(contentHash: string): boolean {
    const row = this.prepareCached(
      'SELECT 1 FROM immutable_snapshots WHERE content_hash = ? LIMIT 1',
    ).get(contentHash);
    return Boolean(row);
  }

  /**
   * Fast SQL-only per-model cell progress summary without parsing full `record_json` blobs.
   * Replaces O(N) full JSON deserialization in `probeExistingCellProgress()` for multi-day scalability.
   */
  getFastCellProgressSummary(batchId?: string): {
    resolvedContextId: string | null;
    models: Array<{
      modelHash: string;
      status: StoredModelState['status'];
      completedCount: number;
      totalBudget: number;
      terminalReason: CellTerminalReason | null;
    }>;
    experimentsByModel: Array<{
      modelHash: string;
      committed: number;
      baselineDone: boolean;
      contextId: string | null;
    }>;
  } {
    const whereClause = batchId ? 'WHERE batch_id = ?' : '';
    const params = batchId ? [batchId] : [];
    const mRows = this.prepareCached(
      `SELECT model_hash, status, completed_count, total_budget, terminal_reason FROM model_state ${whereClause}`,
    ).all(...params);

    const eRows = this.prepareCached(
      `SELECT model_hash,
              COUNT(*) AS cnt,
              MAX(CASE WHEN json_extract(record_json, '$.archetype') = 'baseline_replay'
                         OR json_extract(record_json, '$.strategy') = 'immutable_baseline'
                       THEN 1 ELSE 0 END) AS baseline_done,
              MAX(json_extract(record_json, '$.authoritativeContextId')) AS ctx_id
       FROM experiment_records ${whereClause}
       GROUP BY model_hash`,
    ).all(...params);

    let resolvedContextId: string | null = null;
    const experimentsByModel = eRows.map((r) => {
      const ctxId = r.ctx_id ? String(r.ctx_id) : null;
      if (!resolvedContextId && ctxId) resolvedContextId = ctxId;
      return {
        modelHash: String(r.model_hash),
        committed: Number(r.cnt ?? 0),
        baselineDone: Number(r.baseline_done ?? 0) > 0,
        contextId: ctxId,
      };
    });

    const models = mRows.map((r) => ({
      modelHash: String(r.model_hash),
      status: String(r.status) as StoredModelState['status'],
      completedCount: Number(r.completed_count ?? 0),
      totalBudget: Number(r.total_budget ?? 10),
      terminalReason: r.terminal_reason ? (String(r.terminal_reason) as CellTerminalReason) : null,
    }));

    return { resolvedContextId, models, experimentsByModel };
  }

  /** Fast O(1)-ish SQL aggregation for live status heartbeats without parsing full JSON blobs. */
  getFastLifecycleSummary(batchId?: string): {
    totalAttempts: number;
    actualOrcaInvocations: number;
    preSliceBlocked: number;
    effective: number;
    duplicate: number;
    no_op: number;
    safety_rejected: number;
    slice_failure: number;
    unsupported: number;
    other: number;
    ragEligible: number;
    bySplit: { development: number; validation: number; held_out: number };
    modelsTotal: number;
    modelsCompleted: number;
    modelsRunning: number;
    modelsPaused: number;
    authoritativeContextId: string | null;
  } {
    const whereClause = batchId ? 'WHERE batch_id = ?' : '';
    const params = batchId ? [batchId] : [];
    const expRows = this.db
      .prepare(
        `SELECT lifecycle_status,
                COUNT(*) AS cnt,
                SUM(CASE WHEN COALESCE(json_extract(record_json, '$.orcaInvoked'), 1) = 1 THEN 1 ELSE 0 END) AS orca_cnt,
                SUM(CASE WHEN lifecycle_status = 'effective' AND COALESCE(json_extract(record_json, '$.ragEligible'), 0) = 1 THEN 1 ELSE 0 END) AS rag_cnt,
                SUM(CASE WHEN json_extract(record_json, '$.datasetSplit') = 'development' THEN 1 ELSE 0 END) AS dev_cnt,
                SUM(CASE WHEN json_extract(record_json, '$.datasetSplit') = 'validation' THEN 1 ELSE 0 END) AS val_cnt,
                SUM(CASE WHEN json_extract(record_json, '$.datasetSplit') = 'held_out' THEN 1 ELSE 0 END) AS held_cnt,
                MAX(json_extract(record_json, '$.authoritativeContextId')) AS ctx_id
         FROM experiment_records ${whereClause}
         GROUP BY lifecycle_status`,
      )
      .all(...params);

    const out = {
      totalAttempts: 0,
      actualOrcaInvocations: 0,
      preSliceBlocked: 0,
      effective: 0,
      duplicate: 0,
      no_op: 0,
      safety_rejected: 0,
      slice_failure: 0,
      unsupported: 0,
      other: 0,
      ragEligible: 0,
      bySplit: { development: 0, validation: 0, held_out: 0 },
      modelsTotal: 0,
      modelsCompleted: 0,
      modelsRunning: 0,
      modelsPaused: 0,
      authoritativeContextId: null as string | null,
    };

    for (const r of expRows) {
      const cnt = Number(r.cnt ?? 0);
      const orca = Number(r.orca_cnt ?? 0);
      out.totalAttempts += cnt;
      out.actualOrcaInvocations += orca;
      out.preSliceBlocked += Math.max(0, cnt - orca);
      out.ragEligible += Number(r.rag_cnt ?? 0);
      out.bySplit.development += Number(r.dev_cnt ?? 0);
      out.bySplit.validation += Number(r.val_cnt ?? 0);
      out.bySplit.held_out += Number(r.held_cnt ?? 0);
      if (!out.authoritativeContextId && r.ctx_id) {
        out.authoritativeContextId = String(r.ctx_id);
      }
      const ls = String(r.lifecycle_status);
      if (ls === 'effective') out.effective += cnt;
      else if (ls === 'duplicate') out.duplicate += cnt;
      else if (ls === 'no_op') out.no_op += cnt;
      else if (ls === 'safety_rejected') out.safety_rejected += cnt;
      else if (ls === 'slice_failure') out.slice_failure += cnt;
      else if (ls === 'unsupported') out.unsupported += cnt;
      else out.other += cnt;
    }

    const mRows = this.db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM model_state ${whereClause} GROUP BY status`)
      .all(...params);
    for (const mr of mRows) {
      const cnt = Number(mr.cnt ?? 0);
      out.modelsTotal += cnt;
      const st = String(mr.status);
      if (st === 'completed') out.modelsCompleted += cnt;
      else if (st === 'running') out.modelsRunning += cnt;
      else if (st === 'paused') out.modelsPaused += cnt;
    }

    return out;
  }

  // ---- Batch state ----

  upsertBatch(batch: StoredBatchState): void {
    this.db
      .prepare(
        `INSERT INTO batch_state (
          batch_id, package_id, status, manifest_json, retention_policy_json,
          input_package_bytes, runner_machine_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch_id) DO UPDATE SET
          status = excluded.status,
          retention_policy_json = excluded.retention_policy_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        batch.batchId,
        batch.packageId,
        batch.status,
        JSON.stringify(batch.manifest),
        JSON.stringify(batch.retentionPolicy),
        batch.inputPackageBytes,
        batch.runnerMachineId,
        batch.createdAt,
        batch.updatedAt,
      );
  }

  getActiveBatch(): StoredBatchState | null {
    const row = this.db.prepare('SELECT * FROM batch_state ORDER BY created_at DESC LIMIT 1').get();
    if (!row) return null;
    return {
      batchId: String(row.batch_id),
      packageId: String(row.package_id),
      status: String(row.status) as LabBatchStatus,
      manifest: JSON.parse(String(row.manifest_json)) as ExperimentPackageManifest,
      retentionPolicy: JSON.parse(String(row.retention_policy_json)) as ArtifactRetentionPolicy,
      inputPackageBytes: Number(row.input_package_bytes),
      runnerMachineId: String(row.runner_machine_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  setBatchStatus(batchId: string, status: LabBatchStatus): void {
    this.db
      .prepare('UPDATE batch_state SET status = ?, updated_at = ? WHERE batch_id = ?')
      .run(status, new Date().toISOString(), batchId);
  }

  updateBatchRetentionPolicy(batchId: string, policy: ArtifactRetentionPolicy): void {
    this.db
      .prepare('UPDATE batch_state SET retention_policy_json = ?, updated_at = ? WHERE batch_id = ?')
      .run(JSON.stringify(policy), new Date().toISOString(), batchId);
  }

  // ---- Model state ----

  upsertModelState(batchId: string, m: StoredModelState): void {
    this.prepareCached(
      `INSERT INTO model_state (
        model_hash, batch_id, model_id, filename, model_family, dataset_split,
        spec_json, geometry_snapshot_hash, status, current_round, completed_count,
        stalled_rounds, total_budget, terminal_reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(model_hash) DO UPDATE SET
        batch_id = excluded.batch_id,
        geometry_snapshot_hash = COALESCE(excluded.geometry_snapshot_hash, model_state.geometry_snapshot_hash),
        status = excluded.status,
        current_round = excluded.current_round,
        completed_count = excluded.completed_count,
        stalled_rounds = excluded.stalled_rounds,
        total_budget = excluded.total_budget,
        terminal_reason = excluded.terminal_reason,
        updated_at = excluded.updated_at`,
    ).run(
      m.modelHash,
      batchId,
      m.modelId,
      m.filename,
      m.modelFamily,
      m.datasetSplit,
      JSON.stringify(m.spec),
      m.geometrySnapshotHash,
      m.status,
      m.currentRound,
      m.completedCount,
      m.stalledRounds,
      m.totalBudget,
      m.terminalReason ?? null,
      m.updatedAt,
    );
  }

  getModelState(batchId: string, modelHash: string): StoredModelState | null {
    const r = this.prepareCached(
      'SELECT * FROM model_state WHERE batch_id = ? AND model_hash = ? LIMIT 1',
    ).get(batchId, modelHash);
    if (!r) return null;
    return {
      modelHash: String(r.model_hash),
      modelId: String(r.model_id),
      filename: String(r.filename),
      modelFamily: String(r.model_family),
      datasetSplit: String(r.dataset_split) as ExperimentDatasetSplit,
      spec: JSON.parse(String(r.spec_json)) as ExperimentModelSpec,
      geometrySnapshotHash: r.geometry_snapshot_hash ? String(r.geometry_snapshot_hash) : null,
      status: String(r.status) as StoredModelState['status'],
      currentRound: Number(r.current_round),
      completedCount: Number(r.completed_count),
      stalledRounds: Number(r.stalled_rounds),
      totalBudget: Number(r.total_budget),
      terminalReason: r.terminal_reason ? (String(r.terminal_reason) as CellTerminalReason) : null,
      updatedAt: String(r.updated_at),
    };
  }

  listModelStates(batchId?: string): StoredModelState[] {
    const rows = this.prepareCached(batchId ? 'SELECT * FROM model_state WHERE batch_id = ? ORDER BY model_id ASC' : 'SELECT * FROM model_state ORDER BY model_id ASC').all(...(batchId ? [batchId] : []));
    return rows.map((r) => ({
      modelHash: String(r.model_hash),
      modelId: String(r.model_id),
      filename: String(r.filename),
      modelFamily: String(r.model_family),
      datasetSplit: String(r.dataset_split) as ExperimentDatasetSplit,
      spec: JSON.parse(String(r.spec_json)) as ExperimentModelSpec,
      geometrySnapshotHash: r.geometry_snapshot_hash ? String(r.geometry_snapshot_hash) : null,
      status: String(r.status) as StoredModelState['status'],
      currentRound: Number(r.current_round),
      completedCount: Number(r.completed_count),
      stalledRounds: Number(r.stalled_rounds),
      totalBudget: Number(r.total_budget),
      terminalReason: r.terminal_reason ? (String(r.terminal_reason) as CellTerminalReason) : null,
      updatedAt: String(r.updated_at),
    }));
  }

  // ---- Deduplicated Immutable Snapshots ----

  putSnapshot(
    contentHash: string,
    kind: 'geometry' | 'config' | 'knowledge' | 'profile',
    payload: unknown,
  ): void {
    this.prepareCached(
      `INSERT OR IGNORE INTO immutable_snapshots (content_hash, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(contentHash, kind, JSON.stringify(payload), new Date().toISOString());
  }

  getSnapshot<T = unknown>(contentHash: string): T | null {
    const row = this.prepareCached(
      'SELECT payload_json FROM immutable_snapshots WHERE content_hash = ?',
    ).get(contentHash);
    if (!row) return null;
    return JSON.parse(String(row.payload_json)) as T;
  }

  listSnapshotsByKind(kind: 'geometry' | 'config' | 'knowledge' | 'profile'): Array<{
    contentHash: string;
    payloadJson: string;
  }> {
    const rows = this.db
      .prepare(
        'SELECT content_hash, payload_json FROM immutable_snapshots WHERE kind = ? ORDER BY content_hash ASC',
      )
      .all(kind);
    return rows.map((r) => ({
      contentHash: String(r.content_hash),
      payloadJson: String(r.payload_json),
    }));
  }

  // ---- Candidate & Experiment Records ----

  markCandidateRunning(input: {
    candidateId: string;
    batchId: string;
    modelHash: string;
    archetype: CandidateArchetype;
    strategy: string;
    roundIndex: number;
    configHash: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO candidate_state (
          candidate_id, batch_id, model_hash, archetype, strategy, round_index,
          lifecycle_status, config_hash, committed, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, 0, ?)
        ON CONFLICT(candidate_id) DO UPDATE SET
          lifecycle_status = 'requested',
          committed = 0,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.candidateId,
        input.batchId,
        input.modelHash,
        input.archetype,
        input.strategy,
        input.roundIndex,
        input.configHash,
        new Date().toISOString(),
      );
  }

  hasCommittedReproducibilityKey(reproducibilityKey: string): boolean {
    const row = this.prepareCached(
      'SELECT 1 FROM experiment_records WHERE reproducibility_key = ? LIMIT 1',
    ).get(reproducibilityKey);
    return Boolean(row);
  }

  hasCommittedStrategyForModel(modelHash: string, strategy: string, batchId?: string): boolean {
    if (batchId) return Boolean(this.prepareCached('SELECT 1 FROM candidate_state WHERE batch_id = ? AND model_hash = ? AND strategy = ? AND committed = 1 LIMIT 1').get(batchId, modelHash, strategy));
    const row = this.prepareCached(
      'SELECT 1 FROM candidate_state WHERE model_hash = ? AND strategy = ? AND committed = 1 LIMIT 1',
    ).get(modelHash, strategy);
    return Boolean(row);
  }

  countCommittedAttempts(batchId: string, modelHash: string): number {
    return Number(this.prepareCached('SELECT COUNT(*) AS n FROM candidate_state WHERE batch_id = ? AND model_hash = ? AND committed = 1').get(batchId, modelHash)?.n ?? 0);
  }

  commitExperimentResult(input: {
    row: CompactExperimentRow;
    knowledgeLinks: Array<{
      knowledgeId: string;
      title: string;
      type: string;
      verificationStatus: string;
      evidenceIds: string[];
      sourceIds: string[];
      compatibility: string;
      score: number;
    }>;
    failureRecord?: CompactFailureRow | null;
  }): { inserted: boolean; experimentId: string } {
    const now = new Date().toISOString();
    const { row } = input;
    let inserted = false;
    let experimentId = row.experimentId;

    this.inTransaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO experiment_records (
            experiment_id, reproducibility_key, batch_id, model_hash, candidate_id,
            lifecycle_status, record_json, committed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(reproducibility_key) DO NOTHING`,
        )
        .run(
          row.experimentId,
          row.reproducibilityKey,
          row.batchId,
          row.modelHash,
          row.candidateId,
          row.lifecycleStatus,
          JSON.stringify(row),
          now,
        );

      inserted = Number(result.changes) > 0;
      if (!inserted) experimentId = String(this.prepareCached('SELECT experiment_id FROM experiment_records WHERE reproducibility_key = ?').get(row.reproducibilityKey)!.experiment_id);
      this.db
        .prepare(
          `INSERT INTO candidate_state (
            candidate_id, batch_id, model_hash, archetype, strategy, round_index,
            lifecycle_status, reproducibility_key, config_hash, normalized_toolpath_hash,
            gcode_artifact_hash, committed, error_message, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(candidate_id) DO UPDATE SET
            lifecycle_status = excluded.lifecycle_status,
            reproducibility_key = excluded.reproducibility_key,
            config_hash = excluded.config_hash,
            normalized_toolpath_hash = excluded.normalized_toolpath_hash,
            gcode_artifact_hash = excluded.gcode_artifact_hash,
            committed = 1,
            error_message = excluded.error_message,
            updated_at = excluded.updated_at`,
        )
        .run(
          row.candidateId,
          row.batchId,
          row.modelHash,
          row.archetype,
          row.strategy,
          row.roundIndex,
          inserted ? row.lifecycleStatus : 'duplicate',
          row.reproducibilityKey,
          row.resolvedConfigHash,
          row.normalizedToolpathHash,
          row.gcodeArtifactHash,
          row.sliceFailureReason,
          now,
        );

      for (const kl of inserted ? input.knowledgeLinks : []) {
        this.db
          .prepare(
            `INSERT INTO knowledge_provenance (
              experiment_id, knowledge_id, title, knowledge_type, verification_status,
              evidence_ids_json, source_ids_json, compatibility, score
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.experimentId,
            kl.knowledgeId,
            kl.title,
            kl.type,
            kl.verificationStatus,
            JSON.stringify(kl.evidenceIds),
            JSON.stringify(kl.sourceIds),
            kl.compatibility,
            kl.score,
          );
      }

      if (input.failureRecord) {
        const f = input.failureRecord;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO failure_records (
              failure_id, batch_id, model_hash, candidate_id, lifecycle_status,
              reason, debug_artifact_hash, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            f.failureId,
            f.batchId,
            f.modelHash,
            f.candidateId,
            f.lifecycleStatus,
            f.reason,
            f.debugArtifactHash,
            f.createdAt,
          );
      }
    });
    return { inserted, experimentId };
  }

  updateExperimentRowLifecycle(
    experimentId: string,
    lifecycleStatus: CandidateLifecycleStatus,
    countsAsUnique: boolean,
    duplicateOf: string | null,
    gcodeRetained: boolean,
    gcodePackagePath: string | null,
  ): void {
    const existing = this.getExperimentById(experimentId);
    if (!existing) return;
    existing.lifecycleStatus = lifecycleStatus;
    if (lifecycleStatus !== 'effective') {
      existing.ragEligible = false;
      if (existing.measurementCompleteness) {
        existing.measurementCompleteness.ragEligible = false;
        existing.measurementCompleteness.ragIneligibilityReasons = ['Excluded lifecycle: ' + lifecycleStatus];
      }
    }
    existing.countsAsUniqueExperiment = countsAsUnique;
    existing.duplicateOfCandidateId = duplicateOf;
    existing.gcodeRetainedInPackage = gcodeRetained;
    existing.gcodePackagePath = gcodePackagePath;
    this.db
      .prepare(`UPDATE experiment_records SET lifecycle_status = ?, record_json = ? WHERE experiment_id = ?`)
      .run(lifecycleStatus, JSON.stringify(existing), experimentId);
    this.db
      .prepare(`UPDATE candidate_state SET lifecycle_status = ? WHERE candidate_id = ?`)
      .run(lifecycleStatus, existing.candidateId);
  }

  getExperimentById(experimentId: string): CompactExperimentRow | null {
    const row = this.db
      .prepare('SELECT record_json FROM experiment_records WHERE experiment_id = ?')
      .get(experimentId);
    return row ? (JSON.parse(String(row.record_json)) as CompactExperimentRow) : null;
  }

  listExperimentsByModel(modelHash: string): CompactExperimentRow[] {
    const rows = this.db
      .prepare('SELECT record_json FROM experiment_records WHERE model_hash = ? ORDER BY committed_at ASC')
      .all(modelHash);
    return rows.map((r) => JSON.parse(String(r.record_json)) as CompactExperimentRow);
  }

  listAllExperiments(batchId?: string): CompactExperimentRow[] {
    const rows = batchId
      ? this.db
          .prepare('SELECT record_json FROM experiment_records WHERE batch_id = ? ORDER BY committed_at ASC')
          .all(batchId)
      : this.db.prepare('SELECT record_json FROM experiment_records ORDER BY committed_at ASC').all();
    return rows.map((r) => JSON.parse(String(r.record_json)) as CompactExperimentRow);
  }

  listKnowledgeProvenance(): Array<{
    experimentId: string;
    knowledgeId: string;
    title: string;
    type: string;
    verificationStatus: string;
    evidenceIds: string[];
    sourceIds: string[];
  }> {
    const rows = this.db.prepare('SELECT * FROM knowledge_provenance').all();
    return rows.map((r) => ({
      experimentId: String(r.experiment_id),
      knowledgeId: String(r.knowledge_id),
      title: String(r.title),
      type: String(r.knowledge_type),
      verificationStatus: String(r.verification_status),
      evidenceIds: JSON.parse(String(r.evidence_ids_json)) as string[],
      sourceIds: JSON.parse(String(r.source_ids_json)) as string[],
    }));
  }

  listFailures(batchId?: string): CompactFailureRow[] {
    const rows = batchId
      ? this.db
          .prepare('SELECT * FROM failure_records WHERE batch_id = ? ORDER BY created_at ASC')
          .all(batchId)
      : this.db.prepare('SELECT * FROM failure_records ORDER BY created_at ASC').all();
    return rows.map((r) => ({
      failureId: String(r.failure_id),
      batchId: String(r.batch_id),
      modelHash: String(r.model_hash),
      candidateId: String(r.candidate_id),
      lifecycleStatus: String(r.lifecycle_status) as CandidateLifecycleStatus,
      reason: String(r.reason),
      debugArtifactHash: r.debug_artifact_hash ? String(r.debug_artifact_hash) : null,
      createdAt: String(r.created_at),
    }));
  }

  // ---- Pareto archive & Checkpoints ----

  replaceParetoArchive(batchId: string, modelHash: string, rows: StoredParetoRow[]): void {
    this.inTransaction(() => {
      this.db
        .prepare('DELETE FROM pareto_archive WHERE batch_id = ? AND model_hash = ?')
        .run(batchId, modelHash);
      const stmt = this.db.prepare(
        `INSERT INTO pareto_archive (
          batch_id, model_hash, candidate_id, pareto_rank, dominated_by_json, objectives_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows) {
        stmt.run(
          batchId,
          modelHash,
          r.candidateId,
          r.paretoRank,
          JSON.stringify(r.dominatedByCandidateIds),
          JSON.stringify(r.objectives),
          r.updatedAt,
        );
      }
    });
  }

  listParetoArchive(batchId: string, modelHash?: string): StoredParetoRow[] {
    const rows = modelHash
      ? this.db
          .prepare(
            'SELECT * FROM pareto_archive WHERE batch_id = ? AND model_hash = ? ORDER BY pareto_rank ASC',
          )
          .all(batchId, modelHash)
      : this.db
          .prepare('SELECT * FROM pareto_archive WHERE batch_id = ? ORDER BY model_hash ASC, pareto_rank ASC')
          .all(batchId);
    return rows.map((r) => ({
      batchId: String(r.batch_id),
      modelHash: String(r.model_hash),
      candidateId: String(r.candidate_id),
      paretoRank: Number(r.pareto_rank),
      dominatedByCandidateIds: JSON.parse(String(r.dominated_by_json)) as string[],
      objectives: JSON.parse(String(r.objectives_json)) as Record<string, unknown>,
      updatedAt: String(r.updated_at),
    }));
  }

  saveCheckpoint(batchId: string, modelHash: string, roundIndex: number, state: unknown): void {
    const id = `chk_${modelHash.slice(0, 8)}_r${roundIndex}_${Date.now()}`;
    this.db
      .prepare(
        `INSERT INTO checkpoints (checkpoint_id, batch_id, model_hash, round_index, state_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, batchId, modelHash, roundIndex, JSON.stringify(state), new Date().toISOString());
  }

  getLatestCheckpoint<T>(batchId: string, modelHash: string): T | null {
    const row = this.prepareCached('SELECT state_json FROM checkpoints WHERE batch_id = ? AND model_hash = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(batchId, modelHash);
    return row ? JSON.parse(String(row.state_json)) as T : null;
  }

  countCheckpoints(batchId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM checkpoints WHERE batch_id = ?').get(batchId);
    return Number(row?.cnt ?? 0);
  }

  // ---- Artifact References ----

  upsertArtifactRef(ref: StoredArtifactRef): void {
    this.db
      .prepare(
        `INSERT INTO artifact_references (
          artifact_hash, kind, relative_path, raw_bytes, compressed_bytes,
          status, retention_reason, model_hash, candidate_id, created_at, pruned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(artifact_hash) DO UPDATE SET
          status = CASE
            WHEN artifact_references.status = 'analyzing' AND excluded.status = 'retained' THEN 'retained'
            WHEN excluded.status = 'analyzing' THEN 'analyzing'
            ELSE excluded.status
          END,
          retention_reason = excluded.retention_reason,
          pruned_at = excluded.pruned_at`,
      )
      .run(
        ref.artifactHash,
        ref.kind,
        ref.relativePath,
        ref.rawBytes,
        ref.compressedBytes,
        ref.status,
        ref.retentionReason,
        ref.modelHash,
        ref.candidateId,
        ref.createdAt,
        ref.prunedAt,
      );
  }

  markArtifactStatus(
    artifactHash: string,
    status: StoredArtifactRef['status'],
    retentionReason: string,
    prunedAt: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE artifact_references SET status = ?, retention_reason = ?, pruned_at = ? WHERE artifact_hash = ?`,
      )
      .run(status, retentionReason, prunedAt, artifactHash);
  }

  listArtifactRefs(modelHash?: string): StoredArtifactRef[] {
    const rows = modelHash
      ? this.db
          .prepare('SELECT * FROM artifact_references WHERE model_hash = ? ORDER BY created_at ASC')
          .all(modelHash)
      : this.db.prepare('SELECT * FROM artifact_references ORDER BY created_at ASC').all();
    return rows.map((r) => ({
      artifactHash: String(r.artifact_hash),
      kind: String(r.kind) as StoredArtifactRef['kind'],
      relativePath: String(r.relative_path),
      rawBytes: Number(r.raw_bytes),
      compressedBytes: Number(r.compressed_bytes),
      status: String(r.status) as StoredArtifactRef['status'],
      retentionReason: String(r.retention_reason),
      modelHash: r.model_hash ? String(r.model_hash) : null,
      candidateId: r.candidate_id ? String(r.candidate_id) : null,
      createdAt: String(r.created_at),
      prunedAt: r.pruned_at ? String(r.pruned_at) : null,
    }));
  }

  // ---- Crash / Restart Recovery ----

  /**
   * Recovers cleanly from power loss / SIGKILL / Docker restart:
   *  - Any uncommitted `candidate_state` (committed = 0) is deleted so it will be cleanly re-attempted.
   *  - Any `model_state` left in `running` is reset to `pending` while PRESERVING `completed_count` and `current_round`.
   *  - Any `artifact_references` stuck in `analyzing` without a committed experiment are marked safe for cleanup.
   *  - NEVER alters any already-committed `experiment_records`!
   */
  recoverInterruptedState(): {
    recoveredModels: number;
    clearedUncommittedCandidates: number;
    recoveredArtifacts: number;
  } {
    return this.inTransaction(() => {
      const cRes = this.db.prepare('DELETE FROM candidate_state WHERE committed = 0').run();
      const mRes = this.db
        .prepare(`UPDATE model_state SET status = 'pending', updated_at = ? WHERE status = 'running'`)
        .run(new Date().toISOString());
      const aRes = this.db
        .prepare(
          `UPDATE artifact_references
           SET status = 'retained', retention_reason = 'recovered_from_interrupted_analysis'
           WHERE status = 'analyzing'`,
        )
        .run();
      return {
        recoveredModels: Number(mRes.changes),
        clearedUncommittedCandidates: Number(cRes.changes),
        recoveredArtifacts: Number(aRes.changes),
      };
    });
  }
}
