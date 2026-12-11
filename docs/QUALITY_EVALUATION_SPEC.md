# INDEPENDENT QUALITY, RISK & COST EVALUATION SPECIFICATION

> **Status:** Implemented in Phase 5  
> **Core Modules:**  
> - `backend/src/slicing-intelligence/evaluation/independent-evaluation.service.ts`  
> - `backend/src/print-config/print-quality-analyzer.ts` (and mirrored `frontend/src/lib/print-quality-analyzer.ts`)

---

## 1. Strict Separation of Concerns

```text
ToolpathFeatureVector + GeometryFeatureVector + PrintContext
  -> IndependentEvaluationService (Quality + Risk + Cost + Confidence + PhysicalQc)
  -> Multi-Objective Vector (7 independent axes) -> Pareto Dominance Comparator
```

The Evaluator NEVER awards points simply because a configuration obeys optimizer patch templates, and NEVER substitutes `predictedQuality` for real-world `physicalQc`.

---

## 2. Five-Part Evaluation Report Contract

1. **`predictedQuality`** (`surfaceUniformityScore`, `detailFidelityScore`, `stairSteppingRisk`, `pittingRisk`, `stringingRisk`, `overhangQualityRisk`, `supportContactRisk`, `dimensionalFidelityProxy`, `compositeQualityIndex`) — explicitly tagged `heuristic` / `estimated`.
2. **`reliabilityRisk`** (`bedAdhesionRisk`, `tallModelStabilityRisk`, `collisionRisk`, `thermalRisk`, `extrusionRisk` using P95 commanded volumetric flow, `supportFailureRisk`, `firmwareCompatibilityStatus`, `compositeReliabilityIndex`).
3. **`cost`** (`estimatedPrintTimeSec`, `totalMaterialGrams`, `objectMaterialGrams`, `supportMaterialGrams`, `wasteMaterialGrams`, `wasteRatio`, geometry-aware `supportNecessityAssessment`, `materialDistributionByFeature`, `travelOverheadRatio`, `resourceUsageProxy`). High support mass is NOT blindly flagged as waste when STL overhang area or floating islands justify support.
4. **`confidence`** (`dataCompleteness`, `calibrationCoverage`, `knowledgeSupport`, `heuristicReliance`, `overallConfidence`, explicit `unknownFactors[]`).
5. **`physicalQc`** (`PASS` | `FAIL` | `PARTIAL` | `UNKNOWN`). Defaults strictly to `UNKNOWN` unless physical inspection evidence is provided.

---

## 3. Legacy `print-quality-analyzer.ts` Fixes Applied

- Mass-based `supportRatio` (replacing segment-count ratio that inflated tree supports by ~2×).
- `Spiral Lift` bonus gated on active `z_hop > 0`.
- Removed blanket penalty for calibrated `filament_flow_ratio` in `[0.90..1.04]`.
- Removed unconditional `-14` penalty when `infill_combination === false`.
- `applyTunedProfileToPatches` now propagates `optimalPaK` (`pressure_advance` + `enable_pressure_advance`) and syncs `filament_retraction_length`.
- Added FlashForge Creator 5 / 5 Pro to `resolveMachineEnvelope`.

---

## 4. Multi-Objective Pareto Comparison & Constraint Gating (Updated Phase 10.5)

- `compareCandidatesPareto(evalA, evalB, optionalWeights)` evaluates **all 7 axes**:
  - **5 continuous optimization objectives:** `quality`, `reliability`, `timeSec`, `materialGrams`, `wasteGrams`.
  - **2 explicit requirement constraints (`strengthConstraint`, `dimensionalConstraint`):** checked against `PrintContext.requirements.minimumStrength` and `dimensionalToleranceMm` (`satisfied` | `violated` | `unknown_insufficient_data` | `not_required`). A candidate that violates a required constraint can NEVER Pareto-dominate a feasible candidate, and missing evidence is reported honestly as `unknown_insufficient_data` (never silently ignored).
- Legacy `print-quality-analyzer.ts` is explicitly tagged `evaluatorRole: 'legacy_ui_diagnostic_only'` and isolated from production candidate selection.
- 10-axis controlled sensitivity verified in `phase10_5-contracts-sensitivity.spec.ts` (layer height, outer acceleration, overhang speed, support coverage, out-of-calibration flow ratio, thin walls, tall/slender ratio, walls/infill strength, material mass, and print time).
