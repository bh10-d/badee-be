# INTELLIGENCE ARCHITECTURE — STANDARDIZATION V2

> **Status:** Standardization V2 Phases 0–10 Completed (`2026-12-10`)  
> **Scope:** Intelligent Slicing Engine Standardization V2 foundation for future Virtual Slicing Experiment Engine (excludes 100-STL / 2,000-slice batch execution, Massive Scheduler, LLM/ML training, auto-updating weights from virtual data, and autonomous physical printing).

---

## 1. Current System Architecture & Target Module Responsibilities

The codebase is a monorepo containing:
- **Backend (`backend/src/*`):** NestJS 11, Prisma 6.6 (PostgreSQL), Vitest 3.1, Biome 2.6.
- **Slicer Sidecar (`backend/slicer-worker/*`):** Node ESM HTTP worker invoking OrcaSlicer 2.3.0 CLI (`server.mjs`, `profile-builders.mjs`, `threemf-builder.mjs`, `gcode-templates.mjs`).
- **Frontend (`frontend/src/*`):** React 19, Vite 6, Three.js Slicer Studio (`SlicerStudioView.tsx`, `SlicerPreviewHud.tsx`, `slicer-config-logic.ts`, `plate-parser.ts`, `threemf-io.ts`).

### Target Slicing Intelligence Layer Map (Refactored & Extended In-Place)

Rather than rewriting working subsystems, Standardization V2 organizes responsibilities cleanly across existing backend/frontend modules plus focused new domain services under `backend/src/slicing-intelligence/` (and shared contracts):

```text
slicing-intelligence/
├── configuration/      # Parameter Registry, Unified Config Resolver, Patch Provenance, Conflict Resolver, State Isolation
├── safety/             # Firmware Capability Registry, 3-Tier Hardware Safety Gate (Param -> Cross-Param -> Final G-code/3MF)
├── context/            # Pre-slicing GeometryFeatureVector (extending StlAnalyzerService), Printer/Filament/Nozzle/PrintContext
├── measurement/        # Canonical Streaming G-code Measurement Engine (Full-res ToolpathFeatureVector, Metric Provenance)
├── evaluation/         # Decoupled QualityEvaluator, RiskEvaluator, CostEvaluator, ConfidenceEstimator, Pareto Comparison
├── knowledge/          # Standardized KnowledgeEntry + EvidenceRecord + 10-State Lifecycle + Multi-Slicer Normalizer + Conflicts
├── retrieval/          # 11-Stage Context-Aware Advanced RAG (Structured + FTS + Optional Semantic + Evidence Reranking + Graph)
├── optimization/       # Context-Driven Functional Advisors, Standardized Refinement Strategies, CandidateProposal Isolation
├── experiments/        # Headless sliceImmutableSnapshot, Canonical Experiment Schema, Reproducibility Hash, Splits, Artifact Store
└── validation/         # Golden Fixtures, Regression Suites, Retrieval Evaluation, Pilot Harness, Readiness Gate
```

---

## 2. Re-Audit Defect Ledger (`BUG-P0-01` .. `BUG-P0-14`) — Phase 0 vs Post-Refactor Status

Database check note: PostgreSQL at `127.0.0.1:6432` and the OrcaSlicer Docker sidecar at `:6010` were **offline/unreachable** in the local sandbox during verification. Per Master Plan rules, zero assumptions were made about database contents, SQL migrations + rollback scripts were authored and Prisma Client was regenerated offline, and all validation suites ran deterministically on golden workspace fixtures & synthetic STLs.

| Bug ID | Trạng thái sau Refactor | Bằng chứng đã xác minh | Root cause đã xử lý | Test hồi quy |
|---|---|---|---|---|
| **BUG-P0-01** | **FIXED (Phase 1)** | `SlicerStudioView.tsx` syncs `projectFilaments[0]` from `filamentValues`; `profile-builders.mjs` preserves `ep.filament` & initial-layer temp delta | Removed stale `projectFilaments[0]` unconditional temperature overwrite | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-02** | **FIXED (Phase 1)** | Temp Tower emits valid `M104 S<temp>` (zero `SNaN`); `layerActions` pause/swap/custom injected & sanitized | Accepted both `tempC`/`nozzleTemp` & `type`/`kind` in schema + worker | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-03** | **FIXED (Phase 1)** | `PLA SILK`, `ASA`, `seamPosition: 'back'`, `brimType: 'outer_only'`, canonical+display `bedType` & `printSequence` accepted end-to-end | Expanded Zod schemas & worker lookup maps cleanly | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-04** | **FIXED (Phase 1)** | Rich-scene 3MF preserves `filament_retraction_*`, `filament_z_hop*`, `filament_wipe*`, machine identity, & non-clobbered keys | Expanded `ORCA_ARRAY_KEYS`, guarded machine vs filament merge, removed `'Bambu Lab A1'` fallback | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-05** | **FIXED (Phase 1)** | `FirmwareCapabilityRegistry` models Kobra X hybrid dialect (`klipper` + `G9111` + `M900 K` + `M204 S` + `EXCLUDE_OBJECT_*`) with explicit dialect translation & audit | Removed blind `marlin2` force-overwrite; added `translateGcodeForFirmwareDialect` & `auditGcodeFirmwareCompatibility` | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-06** | **FIXED (Phase 1 + 10)** | `GcodeValidatorService` detects `G9111` temps (220°C/60°C), `NaN`/`Infinity`, `M104/109/140/190` `S`/`R`, Klipper forbidden commands, `G2`/`G3` swept arc extrema, cross-brand macros, & `.3mf` embedded G-code | Upgraded `GcodeValidatorService` & 3-tier `HardwareSafetyGateService` | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` + `phase10-integration-readiness.spec.ts` |
| **BUG-P0-07** | **FIXED (Phase 1)** | Backend Safety Gate enforced on ALL paths (`QueueService.enqueue/assignPrinter/dispatch/runAutoDispatchTick`, `SlicerService.printJobNow`, `PrintersService.validateGcode`) | Wired `GcodeValidatorService.validateArtifact` & expanded `clampSlicerSettingsToHardware` across `elegooProfiles.*` | `phase0-baseline-regression.spec.ts` + `phase1-correctness-safety.spec.ts` |
| **BUG-P0-08** | **FIXED (Phase 4)** | `parseGcodeStats` reports exact `495` (Bishop), `1000` (Jesus Sys), `1432` (GPT-OPT-V1) instead of `990/2000/2864` | Stopped double-counting `;LAYER_CHANGE` + `; AFTER_LAYER_CHANGE` | `phase0-baseline-regression.spec.ts` + `phase10-integration-readiness.spec.ts` |
| **BUG-P0-09** | **FIXED (Phase 4)** | `CanonicalGcodeMeasurementService` & upgraded parsers separate object/support layers (`1000 / 405`), 5 bounding boxes (`object` ~65.8×70×200mm), dynamic filament density/diameter, default role `13` (Purge/Other), `;FEATURE:`, & `G2`/`G3` arc length | Full streaming zero-allocation canonical parser + FE/BE parity fixes | `phase0-baseline-regression.spec.ts` + `phase4-canonical-measurement.spec.ts` |
| **BUG-P0-10** | **FIXED (Phase 4)** | `shortLayerStreak` & top-surface metrics computed BEFORE preview decimation (`200k` vs `800k` vs full-res invariant!) | Added full-res `layerTimesSec`, `layerHasObject`, `layerTopSurfaceFull` pre-decimation | `phase0-baseline-regression.spec.ts` + `phase4-canonical-measurement.spec.ts` + `phase10-integration-readiness.spec.ts` |
| **BUG-P0-11** | **FIXED (Phase 5)** | Decoupled `IndependentEvaluationService` + fixed legacy `print-quality-analyzer.ts` (mass-based `supportRatio`, Spiral Lift gated on `z_hop > 0`, removed blanket `flow < 0.98` & `infill_combination` penalties, `physicalQc: 'UNKNOWN'`) | Separated measurement, evaluation, risk, cost, confidence, and physical QC | `phase0-baseline-regression.spec.ts` + `phase5-independent-evaluation.spec.ts` |
| **BUG-P0-12** | **FIXED (Phase 6 + 7)** | `PLA SILK`/`PLA MATTE` isolated from plain `PLA`; unknown nozzle returns `'unknown'` (never `'hardened_steel'`); 11-stage `AdvancedRagService` rejects incompatible Bowden/variant/nozzle matches and preserves conflicts | Standardized `KnowledgeEntryV2`, `EvidenceRecordV2`, `KnowledgeGovernanceService`, `AdvancedRagService` | `phase0-baseline-regression.spec.ts` + `phase6-knowledge-standardization.spec.ts` + `phase7-advanced-rag.spec.ts` |
| **BUG-P0-13** | **FIXED (Phase 2 + 4)** | Metadata scan expanded to 256KB head / 128KB tail; FlashForge/H2D/P2S/A2L recognized; `print-config.service.ts` & `dataset-capture.service.ts` read `elegooProfiles` + verified `extractedConfig` | Fixed metadata scan window, brand inference, and SliceRecord config extraction | `phase0-baseline-regression.spec.ts` + `phase2-config-state-provenance.spec.ts` |
| **BUG-P0-14** | **FIXED (Phase 2)** | `SlicerStudioView.tsx` restores `preOptimizeSnapshot` on model switch, resets presets on same-brand printer switch, syncs nozzle widths, & guards concurrent slice responses with `activeSliceJobIdRef`; BE `StateIsolation` enforces hash/job freshness | Scoped patch lifecycle & snapshot isolation (`config-resolver.ts`, `state-isolation.ts`) | `phase2-config-state-provenance.spec.ts` + `phase10-integration-readiness.spec.ts` |

---

## 3. Golden Fixture Baseline Summary (`backend/docs/baselines/phase0-golden-baseline.json`)

| Fixture | Size (MB) | Parse 800k (ms) | Heap Δ (MB) | Meta Layers | Worker `parseGcodeStats` | Full Obj / Sup-Only | Support Mass vs Seg Ratio | `shortLayerStreak` (5M / 800k / 200k) | Score (5M / 800k / 200k) | Validator `maxNoz / maxBed` |
|---|---:|---:|---:|---:|---:|---|---:|---|---|---|
| `bishop_oem_020` | 11.87 | 754 | 102.3 | 495 | **990** | 495 / 0 | 27.5% / 36.2% | 48 / 48 / **442** | 60 / 60 / 60 | 205 / 60 |
| `bishop_sys_baseline_020` | 11.79 | 706 | 1.7 | 495 | **990** | 495 / 0 | 27.1% / 38.2% | 49 / 49 / **489** | 61 / 61 / 61 | **0 / 0** |
| `bishop_sys_balanced_020` | 14.05 | 817 | -1.1 | 495 | **990** | 495 / 0 | 25.0% / 32.0% | 24 / 24 / **441** | 81 / 81 / 81 | **0 / 0** |
| `jesus_sys_baseline_020` | 41.12 | 2,160 | 273.0 | 1,000 | **2,000** | 1,000 / 0 | 15.4% / 23.7% | 3 / **896** / **995** | 68 / 68 / 68 | **0 / 0** |
| `jesus_sys_balanced_020` | 51.44 | 2,902 | 348.1 | 1,000 | **2,000** | 1,000 / 0 | 15.4% / 19.4% | 2 / **549** / **995** | 83 / 83 / 83 | **0 / 0** |
| `jesus_sys_ultrafine_016` | 66.54 | 3,563 | 427.9 | 1,250 | **2,500** | 1,250 / 0 | 16.7% / 20.7% | 3 / **697** / **1,244** | 84 / 84 / **86** | **0 / 0** |
| `jesus_gpt_opt_v1_020` | 83.78 | 4,557 | 423.5 | 1,432 | **2,864** | 1,000 / **405** | 27.9% / **55.3%** | 3 / **850** / **1,341** | 65 / 65 / **73** | 215 / **0** |

Jesus STL (`StlAnalyzerService` pre-refactor): `367,246` tris, `70.5 × 66.8 × 200.0 mm`, `315.69 cm³`, `453.39 cm²`, `overhangPercent: 2.3%`, `needsSupport: false` (under-detects floating sleeve/hand overhangs requiring 18–31g support), `durationMs: 146ms`.

---

## 4. Dependency Map & Sequential Implementation Plan (Phases 1–10)

```mermaid
flowchart TD
  P0["Phase 0: Re-Audit & Golden Baseline"] --> P1["Phase 1: Core Correctness, Firmware Registry & 3-Tier Safety Gate"]
  P1 --> P2["Phase 2: Unified Config Resolver, Provenance & State Isolation"]
  P1 --> P3["Phase 3: Pre-Slicing GeometryFeatureVector & PrintContext"]
  P1 --> P4["Phase 4: Canonical Full-Res Streaming G-code Measurement Engine"]
  P3 --> P5["Phase 5: Independent Quality, Risk, Cost & Pareto Evaluator"]
  P4 --> P5
  P2 --> P6["Phase 6: Knowledge & Dataset Schema, Evidence Model & Multi-Slicer Normalizer"]
  P3 --> P7["Phase 7: 11-Stage Context-Aware Advanced RAG & AI Proposal Contract"]
  P6 --> P7
  P2 --> P8["Phase 8: Canonical Parameter Registry, Functional Advisors & CandidateProposal"]
  P5 --> P8
  P7 --> P8
  P2 --> P9["Phase 9: Headless sliceImmutableSnapshot, Experiment Schema, Splits & Artifact Store"]
  P4 --> P9
  P5 --> P9
  P6 --> P9
  P8 --> P9
  P9 --> P10["Phase 10: Golden Benchmarks, 20 Regression Cases, Small Pilot & Readiness Gate"]
```

Each phase requires passing unit, regression, typecheck, and lint checks plus updating its Section VII documentation before advancing.
