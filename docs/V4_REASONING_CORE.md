# Intelligence Engine V4 (`4.0.0-compositional-reasoning`) — Assumptions, Scope & Limitations

## 1. Module Overview
- **Executable Parameter Knowledge Graph** (`backend/src/slicing-intelligence/optimization/parameter-knowledge-graph.ts`, `1.0.0-orca253`):
  - Programmatically inventories `716` unique `CONFIG_BLOCK` options discovered from `OrcaSlicer 2.5.3` (`orca-253-discovered-keys.ts`) alongside `531` `slicer-schema.json` options (`531+` nodes mapped across `6` evidence stages and `20+` conditional mechanism/constraint edges).
  - Supports backward defect->mechanism->parameter traversal (`traverseBackwardFromMechanism`), forward consequence/side-effect traversal (`traverseForwardFromPatch`), and pre-slice constraint propagation (`propagateAndValidateConstraints`) across all `4` configuration scopes (`process`, `filament`, `printer`, `scene`).
- **Commanded Process-State & Identity Separation** (`backend/src/slicing-intelligence/measurement/process-state-extractor.ts`, wired into `CanonicalGcodeMeasurementService` `2.0.2` without mutating historical `2.0.2` nominal measurement semantics):
  - Extracts actual `M104`/`M109` nozzle temperatures, `M140`/`M190` bed temperatures, `M106`/`M107` P0/P2/P3 fan duty, `M572`/`M900`/`SET_PRESSURE_ADVANCE`, retraction length/speed distributions, and per-layer cooling intervals.
  - Emits 4 separate cryptographic identities: `nominalDepositionGeometryHash`, `fullExecutableToolpathHash`, `thermalAndCoolingHash`, and `extrusionPressureRetractionHash`.
- **Lightweight Analytical Physics Engine** (`backend/src/slicing-intelligence/physics/process-physics-model.service.ts`, `1.0.0-analytical`):
  - Evaluates lumped thermal retention & short-layer heat accumulation, peak volumetric flow ($Q = v \cdot w \cdot h$) against hotend ceiling, overhang sagging risk, bridge droop risk, and stringing/ooze risk.
  - Strictly labels every sub-assessment with an explicit `PhysicsEvidenceClass`: `NOMINAL_GEOMETRIC_MEASUREMENT`, `ANALYTICAL_PREDICTION`, `EMPIRICALLY_CALIBRATED_PREDICTION`, or `UNKNOWN`.
- **Compositional Reasoner & Multi-Branch Search** (`backend/src/slicing-intelligence/optimization/compositional-reasoning-v4.service.ts`, `4.0.0-compositional-reasoning`):
  - Diagnoses problems via geometric + analytical mechanisms, applies development-only RAG & within-session priority adjustments (`V4RagDecisionImpact` before/after), explores `support_free`, `supported_underside`, `thermal_flow`, `stringing_control`, `interaction_pair` (Factor A, Factor B, A+B), `localized_spatial` (3MF Z-ranges), `cost_efficiency`, and backward leave-one-out `minimal_simplification`.

## 2. Explicit Scientific Boundaries & Current Limitations
1. **Physical Validation Is Strictly `UNKNOWN`**: Without real physical test prints, polymer cooling curves, die swell, bridge creep, and ooze behavior remain deterministic analytical models (`ANALYTICAL_PREDICTION`), never empirical polymer ground truth.
2. **Nominal Geometry Fidelity**: VPQE `FullSurfaceQualityService` (`0.3.3`) and `DepositionSupportAnalyzerService` (`0.2.1`) measure nominal sliced stadium-swept toolpath geometry; thermal warping and micro-stringing do not appear in nominal extrusion paths and require process-state observability (`Test 9`).
3. **Budget-Ordered Search Bias**: Under tight attempt caps (`<= 8`), V4 explores `support_free`, `stringing_control`, and counterfactual simplification before escalating to sacrificial support trees; on sharp cantilevered overhangs without higher budget (`12–16`), V3's eager `tree_support` yields lower immediate unsupported length at higher support waste (`0.71–0.75 g`).
4. **Heavy STL / G-code Safety Caps**: Mesh/support operation limits (`50M` / `60M`) remain active; incomplete analyses fail closed and cannot become quality parents or enter Experience RAG (`physicalValidation: 'UNKNOWN'`, `productionEligible: false`).
