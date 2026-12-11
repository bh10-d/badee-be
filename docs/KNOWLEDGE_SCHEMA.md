# KNOWLEDGE & DATASET SCHEMA SPECIFICATION

> **Status:** Implemented in Phase 6  
> **Core Modules & Prisma Schema:**  
> - `backend/prisma/schema.prisma`  
> - `backend/prisma/migrations/20261210_slicing_intelligence_v2/migration.sql` & `rollback.sql`  
> - `backend/src/slicing-intelligence/knowledge/knowledge-contracts.ts`  
> - `backend/src/slicing-intelligence/knowledge/multi-slicer-ingestion.service.ts`

---

## 1. Strict Three-Store Separation

| Store | Prisma Tables | Evidence Tier | Permitted Role |
|---|---|---|---|
| **Knowledge Dataset** | `PrintKnowledgeEntry`, `KnowledgeEvidenceRecord`, `KnowledgeRelationship`, `KnowledgeVersionSnapshot` | Technical / Creator / Manufacturer / Verified Claims | Retrieval context, candidate hypotheses, defect diagnosis |
| **Virtual Experiment Dataset** | `VirtualExperimentRecord` | Virtual slicing / toolpath / cost measurements ONLY | Candidate comparison, RAG experience retrieval (`development`/`validation` splits only) |
| **Physical Print Dataset** | `PrintDatasetSample`, `DatasetMedia`, `DatasetAnnotation` | Real-world print outcome, QC, photos, telemetry | Ground-truth validation, physical calibration & verification |

Virtual Experiment records NEVER overwrite or masquerade as Physical Print QC records.

---

## 2. `KnowledgeEntryV2` & `KnowledgeRelationship`

Every structured knowledge entry records:
- `type` (`hardware_constraint`, `material_property`, `parameter_semantics`, `defect_diagnosis`, `parameter_relationship`, `configuration_strategy`, `experimental_observation`).
- `applicability` (`printerBrands`, `printerModels`, `kinematics`, `extruderTypes`, `materials`, `materialVariants`, `nozzleRangeMm`, `layerHeightRangeMm`, `modelHeightRangeMm`, `purposes`, `slicerVersions`) AND explicit `exclusions[]`.
- `interventions[]` (canonical parameter, target, operation, value/range, dependencies, trade-offs) and `expectedEffects`.
- `sourceIds[]`, `evidenceIds[]`, `evidenceType`, `verificationStatus` (10-state lifecycle), `confidence`, `version`, `supersedes`.
- Relational causal graph (`KnowledgeRelationship`): `Defect -> Possible Cause -> Relevant Parameter -> Intervention -> Expected Effect -> Trade-off -> Evidence`.

---

## 3. Multi-Slicer Ingestion & Normalization Pipeline

`MultiSlicerIngestionService.ingest()` executes:
1. Source extraction & dialect identification (`cura`, `prusa`, `bambu`, `orca`, `unknown`).
2. Parameter normalization with explicit unit conversion (e.g., Cura `material_flow: 95` → `filament_flow_ratio: 0.95`, `infill_sparse_density: 15` → `'15%'`, Prusa `perimeters` → `wall_loops`) and semantic caveat annotations.
3. Context mapping that records `missingInformation[]` explicitly without fabricating missing nozzle/printer/variant fields.
4. Evidence linking, SHA-256 deduplication, conflict detection, and mandatory `pending_review` entry state.
