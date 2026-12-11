# ADVANCED RAG ARCHITECTURE FOR 3D PRINTING OPTIMIZATION

> **Status:** Implemented in Phase 7  
> **Core Modules:**  
> - `backend/src/slicing-intelligence/retrieval/advanced-rag.service.ts`  
> - `backend/src/slicing-intelligence/retrieval/knowledge-relationship-graph.service.ts`  
> - `backend/src/slicing-intelligence/retrieval/ai-reasoning-contract.ts`

---

## 1. 11-Stage Retrieval Pipeline

```text
PrintContext + GeometryFeatureVector + ToolpathFeatureVector + DefectTags
  1. Context Interpretation
  2. Query Planning (material family/variant, printer, extruder, nozzle, keywords)
  3. Metadata Filtering (drops deprecated, _archiveOnly, held_out dataset split)
  4. Structured Applicability Retrieval
  5. Lexical Keyword Retrieval (100% offline-capable)
  6. Semantic Vector Retrieval (optional embedder with automatic offline fallback)
  7. Hybrid Ranking (configurable RagRankingWeights — marked empiricallyCalibrated: false)
  8. Evidence-Aware Reranking (manufacturer/physical > replication > virtual > creator; URL deduplication)
  9. Context Compatibility Validation (HARD REJECT incompatible Bowden/DD, PLA Silk/PLA, exclusions, nozzle)
 10. Conflict Detection (retains competing hypotheses without averaging)
 11. Safe Context Assembly (strips prompt-injection directives from untrusted creator content)
```

---

## 2. Public Retrieval Interfaces & Runtime Policy (Updated Phase 10.5)

- `retrieveFromDatabase(context, opts)` — production PostgreSQL-backed pipeline running indexed GIN Full-Text Search (`PrintKnowledgeEntry_fts_gin_idx` via disjunctive `to_tsquery('simple', ...)` + `ts_rank_cd`), hardware identifier normalization (`kobra-x` / `Kobra X` / `kobra_x`), V1/V2 bridge mapping (`knowledge-v1-v2-bridge.ts`), linked `KnowledgeEvidenceRecord` joins, `_archiveOnly` filtering, and `RagRuntimeTelemetry`.
- `retrieveTechnicalKnowledge(context, opts)`
- `retrieveDefectKnowledge(defect, context)`
- `retrieveRelevantStrategies(context)`
- `retrieveCalibration(context)`
- `retrieveCompatibleParameterRanges(context)`
- `retrieveSimilarPhysicalPrints(context)`
- `retrieveSimilarVirtualExperiments(context, { evaluationMode })` — enforces anti-leakage policy by `evaluationMode`:
  - `held_out` split is **ALWAYS hard-blocked** in every mode.
  - `validation` split is **hard-blocked** in `development_eval` and `benchmark_eval` modes (and excluded by default in `production` unless `allowValidationSplit: true`).
  - Returns honest `empty_no_virtual_experiments` when no eligible virtual experiments exist.
- `detectKnowledgeConflicts(entries, context)`
- **Current Runtime Provider Status & Provider-Independent Interfaces (Updated Phase 10.6):**
  - Core module: `backend/src/slicing-intelligence/retrieval/rag-providers.ts` (`EmbeddingProvider`, `SemanticRetrievalProvider`, `RerankerProvider`, `LlmReasoningProvider`, `StructuredProposalValidator`, `DualModeRagComparisonService`).
  - Default deterministic providers (`OfflineNullEmbeddingProvider`, `DeterministicPgGinSemanticFallbackProvider`, `DeterministicEvidenceRerankerProvider`) run out-of-the-box with PostgreSQL GIN FTS (`PrintKnowledgeEntry_fts_gin_idx`).
  - When external Embedding/LLM providers are configured, `DualModeRagComparisonService.runComparison()` compares `deterministic_physics_structured_rag` vs `physics_hybrid_rag_llm_reasoning`, recording model version, prompt version, token usage, latency, retrieval `evidenceIds`, and strict proposal validation.
  - **Hard Security Boundary (`enforceLlmProposalSecurityBoundary`):** Blocks any LLM proposal containing raw G-code execution, credentials/secrets access, or autonomous printer-control commands (`startPrint`, `dispatchJob`, `sendGcode`, `M104/M109/G28/G9111`, etc.).
  - No external LLM or Embedding API keys are currently configured in `backend/.env` (`pgvector` is not installed on local PostgreSQL 16.16), so `hybridLlmMode` honestly reports `executed: false` while deterministic baseline runs live against PostgreSQL.

---

## 3. Multi-Cause Causal Graph & AI Proposal Grounding

- `KnowledgeRelationshipGraphService` maps `Defect -> Possible Cause -> Relevant Parameter -> Intervention -> Expected Effect -> Trade-off -> Evidence` (e.g., 6 distinct physical causes for `stringing`).
- `validateAiStructuredProposal()` strictly enforces Zod `.strict()`, rejects fabricated `evidenceIds` not present in the retrieved evidence set, rejects parameters outside the canonical Parameter Registry, and blocks any AI attempt to alter hardware limits (`maxNozzleTemp`, `maxAccelMmS2`, `machine_start_gcode`, etc.).
