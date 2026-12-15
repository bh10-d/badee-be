# P0 — Real user Offline Lab runtime/export audit (2026-12-13)

Status: completed with real Dashboard → Planner → Worker Daemon → Scheduler execution, pause/resume, MINIMAL export and staging import. Fixed local images deployed; historical evidence preserved.

## Preserved evidence

- Original ZIP: `offline-lab/results/experiment-results-minimal-2026-12-13T08-40-02.zip`, SHA-256 `65d725127df78675a1f0441515ec51caa91f82c255e2c683e9a2f8ba9ac1a7d4`.
- Independently verified **1,138/1,138 checksums**, 474 records, exact experiment-ID agreement with all 29 live SQLite context databases. No SQLite record absent from the ZIP.
- Original workspace `D:/offline-lab-data/workspace` was inspected with SQLite `readOnly:true`, within read transactions. No historical evidence was relabeled. Original ZIPs, model files and portable archives were not replaced.
- Audit outputs: `backend/storage/p0-runtime-audit/{summary,rows,candidates,cells,batches,sessions,session-reconciliation,zip-evidence,historical-import-audit}.json`.

## Findings and causal distinctions

### Actual image versus archive label

Both original running containers (`printfarm-offline-lab-worker`, `printfarm-offline-lab-dashboard`) and the local `printfarm-offline-slicing-lab:latest` tag resolve to **`sha256:b0f8558bf06ddbd05e66ae55f0c8934b04e346c93fc353b74d8892ebc2f43190`**. Orca's actual executable banner is `OrcaSlicer-2.5.3`.

The dashboard displayed `release-manifest.json.dockerImageId`, which still described the older **portable archive** (`107e942…`). This was stale UI provenance, not proof of an old running container. The fix separates runtime image identity from archive metadata and shows unverified when no runtime identity was supplied. The historical portable release manifest remains unchanged.

### V2 selection and actual V3 integration defects

The persisted user configuration is `v2_legacy` / `off`. All 213 new records actually used optimizer `2.2.0-adaptive`, analyzer `2.0.2`, with Orca 2.5.3 headers. Historical sessions did **not** pin optimizer/VPQE settings, and Start commands did not include them. It is therefore impossible to prove the user's historical selector choice from these snapshots; we do not attribute this to user error.

The real browser reproduced an initialization race: selectors and Start were usable while `state.configHydrated=false`. A V3/Standard selection was later overwritten by the first saved-config hydration to V2/off; Save sent V2/off. Browser request logs preserve the reproduction. Controls now remain disabled until hydration, Save rejects unhydrated state, and changing optimizer/VPQE refreshes the preview.

An intermediate real Dashboard run also exposed a distinct scheduler defect: after progressive V3 hypotheses were exhausted, execution fell through to `adaptiveSearch.planNextCandidates`, producing `adaptive_infill_motion_relief` under a V3 version label. This path is now explicitly closed. Exhaustion is a terminal search-space condition; absent V3/VPQE state blocks execution. V2 is used only for an explicitly selected V2 session (the shared immutable-baseline constructor remains reused).

Start pins the validated optimizer version and VPQE mode in its command payload. The daemon adds verified executable version/SHA-256 to the session. Resume checks those immutable settings and restores the original models, contexts and budget. Progressive baseline/accepted-parent states now persist as content-addressed snapshots referenced by transactional checkpoints, avoiding the former loss of V3 state on resume/cache eviction. Unknown modes/versions and V3/off are rejected.

### Incorrect engine provenance

The scheduler reused active December-12 batches and inherited `hostCtx.manifest.pinnedVersions`, including engine 2.3.0. Slice calls then stamped that stale version into new records and reproducibility keys. New capability observations came from actual G-code, explaining why `orca253Capabilities` coexisted with an incorrect engine label.

New daemon executions probe the actual binary. Incompatible engine/analyzer/optimizer/VPQE batches cannot supply reusable progress; a new batch preserves old records. Candidate IDs/strategy guards are scoped to the batch, while reproducibility dedup remains content-based. Reproducibility/cache keys include VPQE mode and surface/support analyzer versions. Headless slicing rejects conflicts between requested engine and measured G-code identity. Benchmarks also probe the real engine.

Exports include per-record declared/observed identity inventories; mixed analyzer/engine/optimizer inventories use `MIXED_PER_RECORD` instead of copying the first batch's version. Workspace export includes historical batches, not just the newest batch. Existing rows are not rebranded to 2.5.3.

### 216 planned versus 193 records: no export loss

| Latest-session model | Planned | Attempts before pause | Records before pause | Resume attempts / new records | Final records |
|---|---:|---:|---:|---:|---:|
| Batman | 87 | 87 | 87 | 0 / 0 | 87 |
| Single Layer | 42 | 42 | 22 | 0 / 0 | 22 |
| Z Wobble | 87 | 87 | 68 | 16 / 16 | 84 |
| Total | 216 | 216 | 177 | 16 / 16 | 193 |

The 39 differences before pause are reproducibility dedup conflicts: Single Layer 20, Z Wobble 19. SQLite performed `INSERT ... ON CONFLICT(reproducibility_key) DO NOTHING`, then marked each candidate committed regardless of insertion. Evidence was not overwritten; attempts and unique records were conflated. Resume used persisted unique-record counts after losing the in-memory attempted-candidate map, hence 16 additional attempts. Total lifetime committed candidate rows: **513 = 261 previous + 20 force-stopped + 232 latest attempts**. Distinct experiment rows: **474 = 261 + 20 + 193**.

The latest 72 cells are terminal (`budget_reached`) in SQLite. Their `completed` status does not establish three distinct experiments per cell. The workspace-wide export can remain partial because it includes earlier unfinished cells/models even when the latest session is completed. New exports explicitly distinguish current-session summary from lifetime totals and carry planned per-model context coverage; missing legacy coverage is marked unverified rather than guessed from the number of context directories.

Commit now returns an insertion receipt; duplicate attempts do not inflate new effective records or attach additional knowledge to an existing record. Completion budgets use committed attempts. Duplicate/no-op lifecycle changes clear RAG eligibility. Dashboard separates planned/new/reused attempts, terminal cells, effective/VPQE-complete records, V3 accepted/rejected candidates and lifetime totals.

### RAG/import semantics

The original ZIP has 424 effective rows but 451 legacy `ragEligible=true` flags: 23 duplicate and 4 no-op flags were stale. The importer/retrieval boundary now derives eligibility from lifecycle, complete canonical metrics, verified engine provenance and supported optimizer/VPQE evidence. Rejected V3 candidates may remain **negative virtual evidence** if complete; they are not presented as successful physical prints. Retrieval retains V3 evaluation/outcome semantics and requires explicit verified eligibility.

Read-only package validation with an **in-memory staging store** imported 267 historical rows and quarantined **207 effective rows with conflicting engine provenance**. Only 217 records were eligible. Non-effective records can remain archival evidence but are not retrievable. Repeat staging import inserted zero rows. No production PostgreSQL import or mutation occurred.

The historical workspace's fast dashboard RAG counter reports 424 lifecycle-effective rows; it is not the authoritative import/retrieval acceptance count of 217. Historical provenance conflicts remain preserved and are evaluated at the importer boundary; the counter must not be treated as permission to import the package.

### ETA

The latest session's 77-minute wall-clock span included approximately 59 minutes paused. Persisted active runtime was **1,080.1 seconds (~18 minutes)**, not 77 minutes of computation. The preserved final resume profile reports 16 attempts / 83.147 seconds = 11.5 attempts/min. The older benchmark reports 6.2 attempts/min, dated December 12 and labeled Orca 2.3.0. A historical 68.2 preview cannot be reconstructed from the overwritten current profiling file; the previous code accepted any recent profiling rate without optimizer, VPQE or workload compatibility checks.

The preview now reports uncalibrated instead of applying that generic rate to heavy workloads or V3 analysis. Active-session throughput continues to come from actual end-to-end work. The small validation STL's throughput is not a heavy-model performance claim.

## Validation and release boundary

- Scoped runtime/integrity and Phase 12 tests: 18 passed.
- Complete slicing-intelligence regression suite: **25 files / 130 tests passed**; output in `backend/storage/p0-runtime-audit/final-regression.txt`.
- `npm run build` passed.
- Intermediate real Dashboard run: one development `wave.stl`, verified Elegoo CC1 / 0.4 / PLA, budget 6, V3 Quality-Guided / VPQE Standard. Produced actual surface/support analysis, automatic defect hypotheses and progressive parent lineage. Its ZIP is retained because it exposed the V2 fallthrough and is **not** final acceptance.
- Final real browser run: session `sess_1797172941411_67f233`, one development `wave.stl`, verified `elegoo:cc1:0.4:PLA`, V3 Quality-Guided / VPQE Standard, budget 6. Paused after two attempts and resumed the same session with pinned settings and persisted parent state.
- Actual runtime: OrcaSlicer **2.5.3**, canonical analyzer **2.0.2**, optimizer **3.1.0-progressive-quality**, surface **0.3.1**, support **0.2.0**. All five records contain surface/support `complete_for_scope`; automatic defect candidates include accepted Arachne and a subsequent Arachne → ZAA child. No V2 adaptive candidate occurred.
- Final counters: planned 6, new/actual Orca 5, whole-session reused 0, effective 4, VPQE-complete 5, accepted 1, rejected 3, terminal cells 1/1. Stopped honestly at `search_space_exhausted` (5/6), without a fallback sixth attempt. Export is complete for the terminal cell, with verified model coverage.
- Final ZIP: `backend/storage/p0-dashboard-validation/results/experiment-results-minimal-2026-12-13T14-42-34.zip`; SHA-256 `deeb34a357bf66700b7a0c97ea1528fa64fe91585f69d9ee4c5835ed62ca9b5e`. **26/26 checksums**, 5/5 staging imports, zero quarantined, four eligible, no-op excluded, repeat import zero. MINIMAL contains no raw STL/G-code. Physical QC remains UNKNOWN.
- Exact image: `sha256:731e0428c79032c3eb2144aacb882696693ba98332cd272b11909a6656fc08d4`. Binary SHA-256: `28d272024125196580824c46d9080de921cb60c2ead08fe12ac1e0c6388fb686`. Full module hashes, pinned settings and counters: `backend/storage/p0-dashboard-validation/runtime-build-identity.json`. Browser POST trace, screenshots and pause snapshot are in the same directory; earlier validation workspaces/ZIPs remain preserved.
- Deployment: SQLite-consistent backups of all 29 contexts and root JSON control files are under `backend/storage/p0-runtime-audit/user-workspace-backup`. Record-content hashes verify all **474 historical records unchanged** after deployment. Only Offline Lab worker/dashboard were recreated; portable archive and release manifest were not rebuilt. Old image retained as `printfarm-offline-lab:p0-base-b0f8558`.
- The user's saved configuration remains V2/off. New V3 work must explicitly select **V3 Quality-Guided / VPQE Standard**; historical sessions without pinned settings cannot silently resume under new runtime assumptions. Exact optimizer/VPQE/engine now appear in the current-session panel, runtime engine/image are distinct from archive metadata, and launch scripts resolve the actual local Compose image.

## Three-way audit

- Performance: bounded post-processing pool retained; no new optimizer architecture. Checkpoint parent snapshots deduplicate by content hash and retain the existing bounded parent set. Export eligibility reuses already-read configuration snapshots. Preview stops using unqualified historical throughput.
- Database: additive local SQLite indexes for batch/model candidate and checkpoint lookups; atomic commit receipts, checkpoint/record writes and read-only original-workspace audit. No production schema or DB mutation. Legacy record contents remain intact.
- Security: worker has `network_mode: none`; test dashboard binds localhost:6417; engine probing uses `execFile` without shell interpolation. Provenance conflicts fail closed, physical QC remains UNKNOWN, no printers/ML/GPU/portable archive build.
