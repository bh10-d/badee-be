# P0 — Offline Lab New Session workflow (2026-12-13)

## Root causes

- Dashboard `mon-btn-start` (New Session) called `triggerStart`, saving the old draft and immediately enqueueing Start. There was no preparation lifecycle or verified-preview binding.
- Lifetime aggregation called `getFastLifecycleSummary(active.batchId)`. Starting incompatible batches hid 53 historical rows: Anycubic Kobra X / 0.25 / PETG **17**, Bambu A1 / 0.2 / PETG **19**, Elegoo CC1 / 0.2 / PETG **17**. SQLite still contained **474**, whereas active batches contained **421**. All original record IDs/content hashes match the previously verified backup. No restoration or relabeling was needed.
- The overall panel combined workspace model progress with the current plan denominator. API presentation now uses only the current session's counters; preparation has zero execution progress and no active V3 results. Historical records/sessions remain visible separately.
- Read-only planner/metrics probes opened writable SQLite stores and ran schema initialization. On the non-empty Windows bind mount this caused lock contention during acceptance. These two probe paths now use read-only connections; constructor failures close connections.

## Changes

- `offline-lab/ui/index.html`: New Session calls preparation only, opens Setup, clears previous model/context selection, defaults V3/Standard and budget 6, refreshes the backend plan. Start sends the preview token and the exact previewed request. Async preview revisions reject out-of-order responses. Hydration guards remain intact; V2 remains selectable. Resume is available only for the original paused session.
- `dashboard-server.ts`: preparation marker preserves historical sessions; active/paused sessions and pending execution commands must safely terminate first. Start requires an unexpired, matching backend preview and rechecks the plan against current catalog/progress. Invalid V3/off fails closed. Preparation cannot Resume an old session.
- `session-presentation.ts`: current-session progress is independent of lifetime totals; preparation clears progress, run counters and V3 insights.
- `multi-context-matrix.service.ts`, `worker-daemon.ts`: lifetime committed totals include all batches; they are not estimated from attempts in the current run.
- `sqlite-lab-store.ts`, `experiment-planner.service.ts`: read-only probe option, no schema writes for Dashboard/planner reads.
- `new-session-workflow.spec.ts`: focused regression coverage for hidden historical records, read-only enforcement, current/preparation counters, preparation without Start, active-session rejection, stale/missing previews, invalid V3/off and Resume during preparation.

## Validation

- Build passed. **10 targeted tests passed** across workflow, runtime-integrity and existing planner/scheduler regression files. Final preparation counter adjustment also passed the workflow tests again.
- Actual browser acceptance used an isolated SQLite-consistent copy of the existing 474-record workspace, saved V2/off settings, localhost:6418, one development `wave.stl`, verified `elegoo:cc1:0.4:PLA`, budget 6. New Session opened Setup with V3/Standard and no Orca process. Exactly **one explicit Start request** carried the same V3/Standard configuration as the preview and worker command.
- Session `sess_1797176146276_bc1a08`: paused after two committed attempts, resumed with the same immutable session, then stopped gracefully after four. Actual Orca 2.5.3 / optimizer 3.1.0-progressive-quality / VPQE Standard, complete surface and support analysis for all four records; baseline, defect-driven candidates and progressive parent candidate present.
- An early New Session click while Stop was still draining was rejected. After the worker became stopped with zero Orca processes, New Session succeeded without another Start. Historical total **478 = 474 original + 4 new**; all **474 original IDs and record-content SHA-256 hashes unchanged**. Acceptance browser reconnected after a slow Windows bind-mount status refresh; no session reset or alternate execution harness was used.
- MINIMAL ZIP: `backend/storage/p0-new-session-final/results/experiment-results-minimal-2026-12-13T15-39-33.zip`, **478 records / 1,153 valid checksums**. In-memory import: 271 accepted, 207 known historical provenance conflicts quarantined, 220 eligible, repeat import zero. No production import. Full reports, POST trace, screenshots, paused/stopped snapshots and integrity proof are in `backend/storage/p0-new-session-final/`.
- Execution/export acceptance image: `sha256:659073ebb91f566652adaba65306526de64c63098155eca5d615d7d5e6302d31`. The final image additionally zeros hidden preparation run counters and clears stale V3 insights; its browser preparation proof and deployed identity are recorded in `deployment.json` in the same artifact directory.

## Runtime identity and release boundary

Observed original worker/dashboard both really ran `sha256:7473c9212f57974bee82737f7457fda0da2a1064f394f7f06ddb1062adf41bb2`, created 2026-12-13T14:52:04Z. Its history shows the full Dockerfile build, whereas `731e…` was an overlay build. Worker, dashboard, aggregation module and UI hashes match between the two images. The digest discrepancy is real but not a code-version regression in these modules; rebuild was justified by this workflow fix, not by digest difference alone.

Only local Offline Lab worker/dashboard are deployed. The user workspace is left idle in preparation with V3/Standard and empty model/context selections. Historical session settings, original ZIPs, production PostgreSQL, geometry/optimizer algorithms and portable archives remain unchanged.

## Three-way audit

- Performance: bounded preview-token cache and expiry, existing preview debounce retained, read-only probes avoid schema-write contention; no new timers/listeners or dependencies. Slow Windows bind-mount disk/status refresh is not claimed resolved by this narrow fix.
- Database: all-batch aggregate queries, no per-record lookup in the live query path; original ID/hash comparisons were read-only. No restoration, reset or production mutation.
- Security: Start validates preview token/request/plan and runtime mode; safe termination guard covers pending execution. Worker remains network-isolated, dashboard local; no printer actions or new external access.
