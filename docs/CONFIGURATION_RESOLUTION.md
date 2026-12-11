# CONFIGURATION RESOLUTION & STATE PROVENANCE SPECIFICATION

> **Status:** Implemented in Phase 1 & Phase 2  
> **Core Modules:**  
> - `backend/src/slicing-intelligence/configuration/config-resolver.ts`  
> - `backend/src/slicing-intelligence/configuration/patch-provenance.ts`  
> - `backend/src/slicing-intelligence/configuration/conflict-resolver.ts`  
> - `backend/src/slicing-intelligence/configuration/state-isolation.ts`  
> - `backend/src/slicing-intelligence/configuration/effective-config-pipeline.ts`

---

## 1. End-to-End Slicing Configuration Pipeline

```text
Requested Configuration
  -> Resolved Configuration (9-layer deterministic resolver + provenance map)
  -> Worker Profile (profile-builders.mjs, complete ORCA_ARRAY_KEYS, proportional nozzle widths)
  -> Orca Effective Configuration (parsed from G-code ;CONFIG_BLOCK)
  -> Final G-code Executed Commands (G9111 / M104 / M109 / M140 / M190 / M900 / M204 / EXCLUDE_OBJECT_*)
```

Every critical parameter (`nozzle_temperature`, `bed_temperature`, `layer_height`, `wall_loops`, `filament_flow_ratio`) is verified post-slicing against both Orca's effective config block AND actual executable G-code commands via `verifyEffectiveGcodeConfiguration()`.

---

## 2. 9-Layer Configuration Resolution Precedence

1. `factory_preset` — Base brand/printer/nozzle/material profile.
2. `hardware_constraints` — **NON-OVERRIDABLE invariant envelope** enforced as a ceiling on every resolved parameter (thermal caps, acceleration caps, build volume). No heuristic, user override, or experiment candidate can violate hardware limits.
3. `printer_calibration` — Verified physical printer tuning (`PrinterTunedProfile`). Protected against unverified heuristics (`community_knowledge`, `ai_reasoning`, unbacked `physics`).
4. `filament_calibration` — Verified filament-specific flow/temp/PA/retraction calibration. Protected against unverified heuristics.
5. `user_preferences` — User-wide workflow defaults.
6. `user_manual_overrides` — Explicit user edits in Studio; override non-experiment heuristics while remaining bounded by `hardware_constraints`.
7. `model_optimization` — Model-scoped proposals tied to `modelHash`. Invalidated when switching models.
8. `scene_optimization` — Orientation/layout/Z-range proposals tied to `sceneHash`. Invalidated on transform or model change.
9. `experimental_candidate_overrides` — Isolated candidate overrides created on immutable cloned snapshots via `createIsolatedCandidateSnapshot()`, never mutating Studio state.

---

## 3. Patch Provenance (`OptimizationPatch`) & Conflict Resolution

- Every patch carries `id`, `parameter`, `target`, `operation`, `previousValue`, `proposedValue`, `source`, `scope`, `evidenceIds`, `reason`, `confidence`, optional `modelHash`/`configHash`/`printerId`/`filamentId`, `createdAt`, and `version`.
- `resolveParameterConflict()` NEVER silently averages or drops conflicting advisor proposals:
  - Identical values corroborate and merge `evidenceIds`.
  - Verified calibration rejects unverified heuristics (`community_knowledge`, `ai_reasoning`, `physics`).
  - Closely matched competing non-calibration advisors (within 10 authority points) emit `status: 'deferred_multi_option'` preserving all alternative patches for candidate evaluation.

---

## 4. State Isolation & Stale-Report Protection

- **Cross-model isolation:** Switching models (`modelHash` change) invalidates `model`, `scene`, and `experiment` patches while preserving `hardware`, `printer_material` (calibration), and `user_preference` patches.
- **Printer/nozzle/material transition:** Switching printer model (including same-brand switches), nozzle diameter, or filament family invalidates `printer_material`, `model`, `scene`, and `experiment` patches.
- **Stale reports & concurrent jobs:** `checkReportFreshness()` rejects stale analysis whenever `modelHash`, `sceneHash`, `configHash`, `printerId`, or `sliceJobId` changed. Frontend `SlicerStudioView` tracks `activeSliceJobIdRef` so out-of-order `getSliceJobGcode` responses never overwrite newer slice jobs.
