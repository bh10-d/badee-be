# KNOWLEDGE EVIDENCE & LIFECYCLE POLICY

> **Status:** Implemented in Phase 6  
> **Core Module:** `backend/src/slicing-intelligence/knowledge/knowledge-governance.service.ts`

---

## 1. Evidence Type Taxonomy (8 Distinct Levels)

1. `manufacturer_documentation` — Official printer/material manufacturer specs.
2. `internal_physical_verification` — In-house verified physical test prints with QC records.
3. `independent_replication` — Independent replication across distinct sources/machines.
4. `controlled_experiment` — Controlled A/B physical experiment with documented baseline.
5. `before_after_comparison` — Creator or operator before/after comparison.
6. `physical_print_observation` — Single reported physical observation.
7. `virtual_slicing_evidence` — Slicing/toolpath/cost verification ONLY (NEVER physical quality proof).
8. `creator_claim` — Video/post claim lacking controlled replication.

---

## 2. 10-State Knowledge Lifecycle & Hard Governance Guards

```text
imported -> extracted -> pending_review -> unverified -> evidence_backed
  -> experimental -> empirical_verified -> production_eligible
  (any state may transition to: disputed | deprecated)
```

**Mandatory Non-Negotiable Rules (enforced by `KnowledgeGovernanceService`):**
- Community/creator claims and virtual slicing evidence **CANNOT** become `hardware_constraint`.
- Community/creator claims **CANNOT** auto-upgrade to `empirical_verified` or `production_eligible`.
- `virtual_slicing_evidence` **CANNOT** upgrade an entry to physical `empirical_verified`.
- Missing source metadata (nozzle, temperature, material variant, printer model) MUST remain `null` / listed in `missingInformation[]` — AI/ingestion NEVER fabricates missing facts.
- `production_eligible` requires BOTH `empirical_verified` status AND explicit human review approval.

---

## 3. Conflict Preservation Policy

When two entries propose different values for the same canonical parameter:
- **NEVER** average conflicting values.
- **NEVER** delete older knowledge merely because a newer post exists.
- **NEVER** treat view count or popularity as primary proof.
- Classify conflicts explicitly into:
  - `different_applicability_context` (e.g., Bowden vs Direct-Drive, PLA Silk vs PLA) → `context_scoped`.
  - `duplicate_or_copied_source` (matching source URL/claim) → `deduplicate_source` (NOT counted as independent replication!).
  - `direct_contradiction` → `coexist_hypotheses` (both retained with supporting/refuting `evidenceIds`).
