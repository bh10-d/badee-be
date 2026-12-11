# PARAMETER REGISTRY & ADAPTIVE OPTIMIZATION SPEC (V2)

> **Status:** Implemented & verified in Phase 8 (`backend/src/slicing-intelligence/optimization/`).  
> **Scope:** Canonical Parameter Registry, 10 Context-Driven Functional Advisors, Standardized Refinement Strategies, and Isolated `CandidateProposal` Generation. (Does **not** run 20-slice optimization loops yet.)

---

## 1. Canonical Parameter Registry (`parameter-registry.ts`)

Every parameter eligible for proposal by Functional Advisors, Refinement Strategies, or AI Reasoning MUST exist in `CANONICAL_PARAMETER_REGISTRY` with full metadata:

- `canonicalKey` & cross-slicer `slicerKeys` (`orca`, `bambu`, `prusa`, `cura`)
- `type` (`number | integer | boolean | enum | percent_string | string`) & `unit`
- `scope` (`process | filament | printer | scene`)
- `validRange` / `enumValues`
- `conditionalDependencies` (e.g., `layer_height` vs `nozzle_diameter`, `filament_z_hop_types` vs `filament_z_hop`, `adaptive_layer_height` vs `support_type`)
- Sensitivity flags: `nozzleDependent`, `materialDependent`, `machineDependent`, `calibrationSensitive`
- Governance flags: `supportedEngineVersions` (`['OrcaSlicer 2.3.0']`), `affectsGcode`, `eligibleForOptimization`, `requiresPhysicalValidation`

### Protected Non-Optimizable Keys (`eligibleForOptimization: false`)

The following parameters are explicitly registered as non-optimizable hardware/firmware facts and are rejected by `validateParameterProposal()` and `validateAiStructuredProposal()`:
- `gcode_flavor` (governed exclusively by `FirmwareCapabilityRegistry`)
- `nozzle_diameter` (physical installed hardware)
- `filament_density` (polymer physical property)
- `machine_start_gcode` (protected machine macro)

### Nozzle-Proportional Physical Validation

`validateParameterProposal()` rejects hardcoded 0.4mm-only assumptions and validates:
- `layer_height` within `[0.20 * nozzleDiameterMm, 0.75 * nozzleDiameterMm]`
- `line_width`, `outer_wall_line_width`, `inner_wall_line_width` within `[0.85 * nozzleDiameterMm, 1.60 * nozzleDiameterMm]`

---

## 2. Ten Functional Advisors (`functional-advisors.service.ts`)

All advisors are pure producers that emit `OptimizationPatch[]` and `CalibrationRecommendation[]` without mutating Studio state:

| Advisor | Key Context Inputs | Eliminated Legacy Anti-Patterns |
|---|---|---|
| `LayerHeightAdvisor` | Nozzle diameter, stair-stepping sensitivity, small feature scale, purpose, speed/quality priority, max print time | Removed blind `height > 70mm => 0.16mm` rule |
| `WallAndInfillAdvisor` | Purpose, `minimumStrength`, nozzle width, slenderness, speed vs strength objective | Removed unconditional 3–4 wall rule & unconditional `infill_combination` |
| `SpeedAndMotionAdvisor` | Kinematics (`bed_slinger` vs `corexy`), slenderness, `PLA SILK` / `TPU`, hotend volumetric capacity | Scales bed-slinger tall acceleration & warns for max volumetric test when uncalibrated |
| `SupportAdvisor` | Overhang area, floating islands, model height, kinematics, nozzle diameter, material family | Replaced fixed `tree_support_branch_diameter` with height × nozzle × kinematics sizing |
| `CoolingAdvisor` | Full-res `shortLayerStreakUnder6Sec`, material family, enclosure, overhang area | Prevents high overhang fan on ABS/ASA/PC |
| `ThermalAdvisor` | `CalibrationContext` (`PrinterTunedProfile`) | Removed blind `PLA flow = 0.98`; emits calibration recommendations when uncalibrated |
| `RetractionAdvisor` | Extruder architecture, TPU flexibility, slenderness, stringing risk, `CalibrationContext` | Removed blind `retract_speed = 45` & blind `z_hop = 0` on tall slender parts; emits multi-cause stringing calibration + drying advice |
| `BedAdhesionAdvisor` | Base footprint ratio, slenderness, open-frame warping risk | Scales brim width dynamically |
| `OrientationAdvisor` | `GeometryFeatureVector.orientationCandidates`, printer build volume | Only proposes cardinal reorientation if overhang drops ≥12% without losing bed contact |
| `LocalRefinementAdvisor` | Shallow slopes, `precision_mechanical` tolerance, compatible RAG knowledge hits | Separates mechanical (`precise_outer_wall: true`) from organic shallow-slope sealing; traces RAG `evidenceIds` |

---

## 3. Standardized Refinement Strategies (`refinement-strategies.service.ts`)

Covers all 6 strategies:
1. `local_fine_z_bands`
2. `adaptive_layer_height`
3. `variable_layer_height`
4. `tilt_statue_reorient`
5. `local_modifiers`
6. `support_strategy_alternative`

Every strategy evaluation outputs:
- Explicit `applicabilityConditions`, `eligible`, and `rejectionReasons` (e.g., `tilt_statue_reorient` is rejected on `functional` / `precision_mechanical` parts or when tilted envelope overflows build volume; `support_strategy_alternative` is rejected when current support is already geometry-justified with low risk).
- Parameter Registry + Hardware Safety Gate validation (`validationPassed`, `validationErrors`).
- Isolated `ResolvedConfigurationSnapshot` + deterministic `StrategyRollbackPlan`.
- Post-slice `verifyEffectiveOutput(strategyId, beforeMeasurement, afterMeasurement)` verification.

---

## 4. Candidate Proposal Contract (`candidate-proposal.service.ts`)

Implements the exact `CandidateProposal` data contract (`id`, `modelHash`, `sceneHash`, `parentConfigHash`, `candidateConfigHash`, `strategy`, `patches`, `objective`, `rationale`, `evidenceIds`, `expectedEffects`, `uncertainty`, `requiresPhysicalValidation`) along with:
- `generateCandidateProposals()` producing distinct isolated strategies (`adaptive_balanced`, `quality_surface_focused`, `efficiency_fast_material`, `reliability_conservative`, plus eligible opt-in refinement strategies).
- `createCandidateFromAiProposal()` enforcing Zod + grounded citation + Canonical Parameter Registry + Safety Gate validation.
- `compareProposalToBaseline()` returning exact parameter diff, provenance, `evidenceIdsUsed`, and `preservedCalibratedParameters`.
