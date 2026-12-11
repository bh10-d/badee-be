# VIRTUAL EXPERIMENT DATA CONTRACT & READINESS INFRASTRUCTURE (V2)

> **Status:** Implemented & verified in Phase 9 (`backend/src/slicing-intelligence/experiments/`).  
> **Scope Boundary:** This phase builds the headless slicing interface, immutable record schema, reproducibility key, dataset split guard, deduplicated artifact storage, and 7 knowledge feedback contracts. It does **NOT** execute 100-STL / 2,000-slice batch runs or autonomous physical printing.

---

## 1. Headless Immutable-Snapshot Slicing (`headless-slicing.service.ts`)

Entry point:
```typescript
headlessSlicingService.sliceImmutableSnapshot({
  modelArtifact,
  sceneSnapshot,
  resolvedConfiguration,
  printContext,
  hardwareSpecs,
  engineVersion: 'OrcaSlicer 2.3.0',
  knowledgeSnapshotVersion: 'kb_v2_20261210',
  executionMode: 'experiment',
  slicerAdapter,
  artifactStorage,
});
```

### Strict Isolation Guarantees
1. **Zero UI / Queue / Print-Farm coupling:** No imports from Studio UI, `QueueService`, `PrintersService`, or `PrintJob`.
2. **Pre-Slicing Hardware Safety Gate (Tier 1 & Tier 2):** Unsafe parameters are blocked and recorded in `sliceFailureReason` **before** calling the slicer adapter.
3. **Post-Slicing Verification (Tier 3):** Runs `GcodeValidatorService`, `auditGcodeFirmwareCompatibility`, and `verifyEffectiveGcodeConfiguration`.
4. **Decoupled Measurement & Evaluation:** Runs `CanonicalGcodeMeasurementService` and `IndependentEvaluationService` with `physicalQcStatus` strictly locked to `'UNKNOWN'`.
5. **Telemetry:** Captures `executionDurationMs`, `cpuUserMs`, `cpuSystemMs`, `peakRssMb`, `heapUsedDeltaMb`, `gcodeRawBytes`, `gcodeCompressedBytes`, and `artifactDeduplicated`.

---

## 2. Canonical Experiment Record Schema (`experiment-contracts.ts`)

Aligned 1:1 with Prisma model `VirtualExperimentRecord` (`backend/prisma/schema.prisma`), capturing all 28+ required provenance, configuration, artifact, measurement, evaluation, safety, failure, and resource fields.

---

## 3. Deterministic Reproducibility Contract (`computeReproducibilityKey`) — Updated Phase 10.5

The SHA-256 `reproducibilityKey` hashes **all** outcome-affecting factors:
- `modelHash`, `sceneHash` (transforms, `layerRanges`, `extruders`)
- `printerBrand`, `printerModel`, `firmwareProfileId`
- `nozzleDiameterMm`
- `materialVariant`, `filamentDensityGcm3`, `filamentDiameterMm`
- `resolvedConfigHash` (all 4 scopes: `process`, `filament`, `printer`, `scene`)
- `engineVersion`, `analyzerVersion`, `optimizerVersion`
- `knowledgeSnapshotVersion`, `retrievalVersion`, `aiModelVersion`, `randomSeed`

Changing any single factor changes `reproducibilityKey` deterministically.

### Exact Artifact Reproducibility vs Normalized Toolpath Reproducibility
Live OrcaSlicer 2.3.0 embeds wall-clock generation timestamps in G-code header comments, so two independent slices of the exact same immutable snapshot can yield distinct raw `gcodeSha256` values. `VirtualExperimentRecord` therefore persists **both**:
1. **`gcodeSha256`** — exact SHA-256 of the stored raw G-code artifact (verified against disk `.gcode.gz`).
2. **`normalizedToolpathHash`** — SHA-256 of comment/timestamp-stripped executable G-code toolpath lines (verified identical across live OrcaSlicer re-slices alongside 100% identical measured metrics).

### Pre-Slicing Hardware Limit Enforcement
`HeadlessSlicingService.sliceImmutableSnapshot()` blocks ANY unresolved Tier 1 / Tier 2 finding with `severity === 'block'` OR `(category === 'hardware_absolute_limit' && severity === 'clamp')` **before** calling `HttpOrcaWorkerAdapter`, persisting the rejected candidate with non-null `sliceFailureReason` and `physicalQcStatus = 'UNKNOWN'`.

---

## 4. Model-Family Dataset Separation (`assignDatasetSplitByModelFamily`)

Splits strictly by `modelFamily` (or `modelHash` fallback) into `development` (70%), `validation` (15%), and `held_out` (15%).
- All candidate G-codes sliced from the same STL or geometry family land in the exact same split.
- `verifyNoDatasetSplitLeakage()` enforces zero cross-split leakage.
- `AdvancedRagService.retrieveSimilarVirtualExperiments()` hard-blocks `datasetSplit === 'held_out'` from ever entering RAG retrieval context.

---

## 5. Deduplicated Artifact Storage (`artifact-storage.service.ts`)

Isolated under a dedicated experiment artifact directory (never touching Print Farm `uploads/`):
- `gcode/<xx>/<sha256>.gcode.gz` (gzip compressed + SHA-256 integrity verified on read)
- `stl/<xx>/<sha256>.stl`
- `measurements/<xx>/<sha256>.measurement.json.gz`
- `configs/<xx>/<sha256>.config.json`
- Enforces configurable `maxTotalBytes` storage quota and `applyRetentionPolicy({ maxAgeMs, pinnedSha256Set })`.

---

## 6. Knowledge Feedback Contracts (`knowledge-feedback.service.ts`)

Implements all 7 required interfaces:
1. `recordVirtualExperiment()` — rejects any record whose `physicalQcStatus !== 'UNKNOWN'`.
2. `recordPhysicalPrintOutcome()` — persists genuine real-world print QC separately.
3. `attachEvidenceToKnowledge()` — links evidence with provenance without auto-promoting lifecycle state.
4. `proposeKnowledgeUpdate()` — blocks virtual-to-physical promotion (`virtual_slicing_evidence` cannot promote to `empirical_verified` or `production_eligible`) and blocks `basedSolelyOnOptimizerScore`.
5. `reviewKnowledgeUpdate()` — human approval/rejection gate.
6. `publishKnowledgeVersion()` — writes immutable `KnowledgeVersionSnapshotRecord` only for approved proposals.
7. `rollbackKnowledgeVersion()` — restores any previous version snapshot deterministically.

---

## 7. Candidate Readiness, Local Fine Z Effective Verification & Community Hypothesis Mode (Added Phase 10.6)

- **Effective Local Fine Z Verification (`candidate-evaluation.service.ts` + `threemf-builder.mjs` + `headless-slicing.service.ts`):**
  - `threemf-builder.mjs` emits `<object id="${groupIdx + 1}">` (1-based `ModelObject` order required by OrcaSlicer 2.3.0 `_BBS_3MF_Importer::_extract_layer_config_ranges_from_archive`) in `Metadata/layer_config_ranges.xml`.
  - Pre-slice `checkLocalFineZEngineSupport()` explicitly returns `UNSUPPORTED: ORCA_UNSUPPORTED_VARIABLE_LAYER_WITH_TREE_SUPPORT` when `layerRanges` is paired with `tree(auto)` / Organic supports.
  - Post-slice `verifyEffectiveLocalFineZFromGcode()` analyzes strictly **object-extrusion Z-levels** (resetting object-type state at `;Z:` so interleaved `independent_support_layer_height` support-only layers never corrupt `ΔZ`) to confirm in-band local height, preserved outside-band base height, zero global leakage, and monotonic transitions. Any ineffective run is classified `no_op`, never `effective`.
- **3-Tier Community Knowledge Usage Permissions (`knowledge-governance.service.ts` + `candidate-proposal.service.ts`):**
  - `classifyKnowledgeUsagePermission()` separates `advisory_only`, `eligible_for_virtual_hypothesis`, and `eligible_for_reviewed_configuration_proposal`.
  - `generateKnowledgeHypothesisCandidates()` turns scoped community/creator tips (e.g., `overhang_3_4_speed = 25 mm/s`) into isolated virtual experiment candidates while blocking `hardware_constraint` entries from becoming optimization targets and preserving calibration + Hardware Safety Gate enforcement.
- **8-State Candidate Lifecycle & 7-Axis Pareto Preservation (`CandidateEvaluationService`):**
  - Classifies every candidate into `requested`, `resolved`, `effective`, `no_op`, `duplicate`, `unsupported`, `safety_rejected`, or `slice_failure` across all 8 candidate archetypes (`baseline_replay`, `context_aware_advisor`, `knowledge_hypothesis`, `controlled_ablation`, `efficiency`, `quality`, `reliability`, `local_refinement`).
  - Excludes `duplicate`, `no_op`, `unsupported`, `safety_rejected`, and `slice_failure` from `validUniqueEffectiveCount`, preserves the full 7-axis Pareto frontier via `IndependentEvaluationService.compareCandidatesPareto()`, and surfaces `allPhysicalQcUnknownWarning` when all candidates have `physicalQcStatus = 'UNKNOWN'`.

---

## 8. Portable Offline Virtual Slicing Lab Contracts (Added Phase 11 Addendum)

- **Shared Intelligence Core Reuse (`offline-lab/shared-core-runtime.ts`, `optimization/adaptive-search.service.ts`):**
  - `createStandaloneIntelligenceCore()` instantiates the exact V2 Intelligence Engine (`GeometryAnalysisService`, `resolveConfiguration`, `ParameterRegistry`, offline `AdvancedRagService`, `FunctionalAdvisorsService`, `CandidateProposalService`, `AdaptiveSearchService`, `HardwareSafetyGateService`, `CanonicalGcodeMeasurementService`, `PrintTimeAttributionService`, `IndependentEvaluationService`, `CandidateEvaluationService`, `HeadlessSlicingService`) with ZERO NestJS DI, ZERO PostgreSQL, ZERO network, and ZERO LLM dependency.
  - `DirectOrcaCliAdapter` reuses `slicer-worker/slice-runner.mjs` + `buildOrcaWorkerPayload()` directly inside a single `--network none` Docker container (`printfarm-offline-slicing-lab:latest`).
- **Secret-Free Experiment Package (`experiment-package.zip`, `experiment-package-exporter.service.ts`):**
  - Version-pinned manifest (`schemaVersion: '1.0.0'`), content-hashed STLs, immutable profiles, calibration snapshot, hardware/firmware snapshots, offline Knowledge Snapshot (entries + evidences + causal edges), and strictly `development`-only virtual experience references.
  - Enforces recursive `assertNoSecretsInExport()` scrubbing + `checksums.sha256`.
- **SQLite WAL Store & 3-Mode Retention (`sqlite-lab-store.ts`, `retention-manager.ts`):**
  - Native Node 22 `node:sqlite` (`WAL`, `FULL` sync, `BEGIN IMMEDIATE` transactions) across 10 state/archive/checkpoint/artifact tables with crash/restart recovery (`recoverInterruptedState()`) guaranteeing committed candidates are never re-sliced.
  - Retention modes: `MINIMAL` (0 G-codes retained except `failure_debug`, 100% replayable from snapshot), `SELECTIVE` (default: baseline + Pareto + control + failure debug capped by `maxRetainedGcodesPerModel`), `FULL` (all `.gcode.gz`). Active `analyzing` and uncommitted artifacts are hard-locked against deletion.
- **Compact Result Export & Transactional Host Import (`compact-result-exporter.ts`, `result-package-importer.service.ts`):**
  - `experiment-results.zip` deduplicates geometry vectors (`models.json`), config/context blobs (`config-snapshots/<hash>.json`), and knowledge links (`knowledge-references.json`), never repackages STLs, supports `--partial` exports, and seals every file in `checksums.sha256`.
  - Host importer validates schema, checksums, version compatibility, provenance references, `physicalQcStatus === 'UNKNOWN'`, and dataset split integrity inside `prisma.$transaction()`, deduplicating idempotently by `reproducibilityKey` and quarantining corrupted/conflicted/tampered records without ever mutating calibrations or production profiles.

---

## 9. Automatic STL Discovery, Multi-Label Profiling & Practical Direct `models/` Workflow (Added Phase 11.1)

- **Automatic Model Discovery & Grouped Split (`offline-lab/model-discovery.service.ts`):**
  - Recursively scans an unclassified `models/` folder (subdirectories, case-insensitive `.stl`/`.STL`, binary + ASCII detection), computes SHA-256 exact duplicates, clusters uniform scale variants & near-duplicates via scale-invariant 11-D shape fingerprints into shared `geometryFamilyId`, checks mesh validity & build-volume compatibility without mutating/auto-scaling/auto-rotating raw STLs, and declares `mm_assumed_stl_unitless` with abnormal dimension warnings (`< 3mm` or `> 1000mm`).
  - Assigns non-exclusive multi-label geometry tags across 12 canonical classes (`organic_curved`, `mechanical_flat`, `mixed_geometry`, `tall_slender`, `low_wide`, `high_overhang`, `bridge_sensitive`, `thin_wall`, `fine_detail`, `shallow_slope`, `low_bed_contact`, `complex_mesh`) alongside continuous features (`2*V/A` equivalent shell thickness for hollow thin-wall enclosures) and explicit `unknown` semantics for `printPurpose`, `minimumStrength`, and `dimensionalToleranceMm`.
  - Computes seeded `70/15/15` dataset splits strictly grouped by `geometryFamilyId` (verified zero family leakage) and emits `model-catalog-summary.json` & `experiment-plan.json` on `scan` dry-run without slicing.
- **Context-Aware Planning & Pre-Flight Effective Verification (`adaptive-search.service.ts`, `effective-config-pipeline.ts`, `profile-builders.mjs`):**
  - `buildContextAwareSearchPlan()` skips support experiments on low/zero-overhang models and dynamically prioritizes `adaptive_thin_wall_arachne`, `adaptive_tall_stability_motion`, `adaptive_bridge_cooling`, and upper-band `adaptive_local_fine_z_band`.
  - `verifyEffectiveGcodeConfiguration()` verifies 7 parameters directly against OrcaSlicer G-code (`layer_height`, `outer_wall_speed`, `nozzle_temperature`, `bed_temperature`, `gcode_flavor`, **`pressure_advance`** via `M900 K`/`SET_PRESSURE_ADVANCE` + `enable_pressure_advance=1`, and **`retraction_length`** via `M82`/`M83`/`G92` negative-E extraction).
- **Direct `models/` Execution & `MINIMAL` Local Fine Z Snapshot Completeness (`offline-lab-runner.service.ts`, `compact-result-exporter.ts`, `result-package-importer.service.ts`):**
  - Supports reusable secret-free `host-context-snapshot.zip` (`export-context`) + direct `scan` (dry-run) / `run` against `offline-lab/lab-config.json`.
  - `experiment-results.zip` (including `MINIMAL` 0-G-code mode) persists `sceneSnapshotHash`, `config-snapshots/<sceneSnapshotHash>.json` (preserving Local Fine Z `layerRanges` & transforms for full pruned-snapshot replay), `localFineZVerification`, and per-patch `status` + `evidenceIds`.
  - Host Importer verifies local STL store hashes and reports `missingHostStlHashes[]` whenever an imported experiment references a model STL not yet stored on the host.
- **Phase 11.2 Pre-Flight Multi-Context Matrix & Cross-Context Integrity Additions:**
  - `CompactExperimentRow` records `authoritativeContextId` (exact `<brand>:<model>:<nozzle>:<material>` context from `AuthoritativeProfileRegistryService`) and 3-stage `patchProvenanceDiffs[]` (`requestedValue`, `resolvedValue`, `effectiveOrcaValue`, `executedGcodeValue`, `status`, `evidenceIds`).
  - `CompactModelResultSummary` includes optional `geometrySnapshotHashes[]`, and `MultiContextMatrixService.exportUnifiedResults()` persists every nozzle-specific `GeometryFeatureVector` in content-addressed `config-snapshots/<geometrySnapshotHash>.json` so unified multi-nozzle imports resolve every row with `0` quarantines.
  - `verifyMinimalFullCanonicalEquivalence(minimalZipPath, fullZipPath)` proves `MINIMAL` (`0` G-codes) and `FULL` archives carry 100% equivalent canonical records across experiments, config/scene/geometry snapshots, models, knowledge references, Pareto frontiers, and failures (`0` divergences).
  - `GeometryFeatureVector.shape.equivalentThicknessProxyMm` isolates `2V/A` explicitly with `provenance = 'heuristic_proxy'` and `reliability = 'low_non_watertight'` caveat on non-watertight meshes; `ToolpathFeatureVector.motion` records full-circle/helical/`P`-turn `G2`/`G3` arc distances and Z-hop arc counts (`fullCircleArcMoveCount`, `helicalArcMoveCount`, `arcZHopCount`).
- **Phase 11.2 Final Data Integrity Gate Contracts (`measurement-completeness.util.ts`, `authoritative-profile-registry.service.ts`, `multi-context-matrix.service.ts`, `result-package-importer.service.ts`):**
  - **9-Metric Measurement Completeness & RAG Eligibility Gate:** `validateMeasurementCompleteness()` audits all 9 required critical metrics (`estimatedPrintTimeSec`, `totalMaterialGrams`, `materialDistributionByFeature`, `supportMaterial`, `objectAndSupportLayerCounts`, `commandedVolumetricFlowStats`, `travelAndExtrusionDistances`, `timeAttribution`, `qualityReliabilityConfidenceReports`) with explicit `notApplicableReason` + provenance, never backfills `0`, embeds `completenessSummary` in `manifest.json` + `schemaCompleteness` in `verifyMinimalFullCanonicalEquivalence()`, and sets `ragEligible = false` for any incomplete effective experiment.
  - **Persisted `timeAttribution`, `filamentProfileIdentity` & `benchmarkMode`:** `VirtualExperimentRecordV2`, `CompactExperimentRow`, SQLite `experiment_records`, and PostgreSQL `measurementReportJson`/`candidateProposalJson` persist full `PrintTimeAttributionReport`, exact `filamentProfileIdentity` (`vendor`, `profileName`, `materialVariant`, `profileSha256`, `resolvedPayloadSha256`, `oemCompatiblePrinters`), and `benchmarkMode: 'OEM_NATIVE_BENCHMARK'`.
  - **Cryptographic OEM Macro Provenance & 3-Way Limits:** `GcodeValidatorService` Tier-3 accepts OEM start macros ONLY with `TrustedOemMacroProvenance` (`authoritativeContextId`, `registryDigest`, `expectedStartTemplateSha256 === resolvedStartTemplateSha256`, `templateHashVerified: true`). Registry separates `advertisedLimits`, `oemPresetLimits`, `engineEffectiveLimits`, and `calibratedLimits`.
  - **Cross-Batch Split Pinning & Mass-Batch Guardrails:** `GlobalSplitManifest` (`global-split-manifest.json`, `--split-manifest`) pins `modelHash -> (modelFamilyId, datasetSplit)` across multiple offline machines; `ResultPackageImporterService` detects and quarantines cross-batch `modelHash`/`modelFamily` split conflicts and persists via batched `findMany` + chunked `createMany` (`100` rows/chunk, `120s` tx timeout); `MultiContextMatrixService` enforces cumulative `globalMaxSlicingAttempts`, `diskQuotaMb`, and post-context `cleanupTempAfterContext`.
