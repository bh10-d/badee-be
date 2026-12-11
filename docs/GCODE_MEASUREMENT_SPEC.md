# CANONICAL G-CODE MEASUREMENT ENGINE SPECIFICATION

> **Status:** Implemented in Phase 4  
> **Core Modules:**  
> - `backend/src/slicing-intelligence/measurement/canonical-gcode-measurement.service.ts`  
> - `backend/src/print-config/gcode-analyzer.util.ts`  
> - `frontend/src/lib/plate-parser.ts`  
> - `backend/slicer-worker/gcode-templates.mjs` (`parseGcodeStats`)

---

## 1. Measurement Isolation Principle

`CanonicalGcodeMeasurementService` performs **pure quantitative extraction** — it emits zero optimization patches and zero subjective quality scores. All metrics are computed in a single streaming `indexOf('\n')` pass over raw G-code text without allocating segment geometry arrays in RAM.

---

## 2. Canonical Modal Semantics (FE/BE Parity)

Both `CanonicalGcodeMeasurementService`, `gcode-analyzer.util.ts`, and `frontend/src/lib/plate-parser.ts` enforce identical semantics:
- **Motion & extrusion modes:** `G90`/`G91`, `M82`/`M83`, `G92 E<val>`, modal `F` feedrate, `G0`/`G1` linear moves, and `G2`/`G3` circular arcs (exact center-offset arc length `r * Δθ`).
- **Feature role mapping:** Supports both `;TYPE:` (Orca/Prusa/Bambu) and `;FEATURE:` (Cura/generic). Untyped pre-layer extrusions (such as purge lines) default strictly to `roleId = 13` (`Other/Purge`), NEVER `roleId = 9` (`Gap infill`).
- **Layer boundaries:** Honors `;LAYER_CHANGE` + `;Z:` markers directly so Layer 1 at `Z = 0.2mm` after a `Z = 0.3mm` purge line is never merged. `parseGcodeStats` counts `;LAYER_CHANGE` cleanly without double-counting `; AFTER_LAYER_CHANGE`.
- **Object vs Support separation:** Distinguishes `objectLayerCount` (layers containing roles `0..9`) from `supportOnlyLayerCount` (layers containing only roles `10..11`). Bounding boxes are tracked separately across `object`, `support`, `brimSkirt`, `purge`, and `completeToolpath`.
- **Material properties:** Reads `filament_density` and `filament_diameter` from G-code metadata (or caller override / material family default), never hardcoding PLA `1.24 g/cm³` across ABS/PETG/TPU.

---

## 3. Decimation Invariance & Performance

- Preview GPU decimation (`maxSegments` / `sampleStride` / micro-segment coalescing) ONLY filters visual geometry buffers — `layerTimesSec`, `layerTopSurfaceFull`, `featureStats`, `objectLayerCount`, `supportOnlyLayerCount`, and `sizeMm` are accumulated at **100% full resolution**.
- Volumetric flow percentiles (`P50`, `P90`, `P95`, `P99`, `max`) and per-feature speed/flow distributions use O(1)-memory fixed histograms.
- Results are cached by `(gcodeSha256, analyzerVersion, filamentDensityGcm3, filamentDiameterMm)`.

---

## 4. Metric Provenance, Streaming I/O & Normalized Reproducibility (Updated Phase 10.5)

- Every output field carries explicit provenance (`computed_from_gcode`, `read_from_orca_metadata`, `estimated_motion_model`, `inferred_heuristic`, `unknown`). Commanded feedrates (`F`-words) are explicitly documented as target feedrates, NOT physical achieved machine speeds (`physicalAchievedSpeedMmS: 'unknown'`).
- **Genuine Streaming File I/O vs In-Memory Scan (`ioMode`):** `measureFileStream(filePath)` streams `.gcode` and `.gcode.gz` line-by-line via `fs.createReadStream` + `zlib.createGunzip` + `readline` without loading 40–84 MB strings into V8 heap (`ioMode: 'file_stream_io'`); `measure(rawText)` reports `ioMode: 'in_memory_string_scan'`.
- **Layer Count Invariant:** `objectLayerCount + supportOnlyLayerCount + nonObjectNonSupportLayerCount === totalLayerCount` is strictly enforced across every report.
- **Normalized Toolpath Hash (`normalizedToolpathHash`):** Computes SHA-256 over executable toolpath lines with slicer wall-clock/timestamp comments stripped, distinguishing exact raw artifact hash (`gcodeSha256`) from deterministic toolpath/metric reproducibility.
- **Legacy Preview Parity:** `gcode-analyzer.util.ts` accumulates `outerSegs` and `slopeFillSegs` before preview decimation so legacy `exposedSlopeLayers` is also 100% decimation-invariant.
- **Unified Support Mass Ratio Semantics (Phase 10.6):** `supportTotalMassGrams = supportGrams + supportInterfaceGrams` and `supportMassRatio = supportTotalMassGrams / totalMaterialGrams`, explicitly tagged with `supportMassRatioDenominator: 'total_material_grams'` and `supportMassRatioIncludesInterface: true` (verified across 29/29 live bundles with max rounding diff `0.0005`).

---

## 5. Print Time Attribution Engine (Added Phase 10.6)

- **Module:** `backend/src/slicing-intelligence/measurement/print-time-attribution.service.ts` (`PrintTimeAttributionService` with `analyze()` and streaming `analyzeFileStream()`).
- **14 Time Attribution Categories:** `outerWall`, `innerWall`, `sparseInfill`, `solidInfill`, `topSurface`, `support`, `supportInterface`, `bridge`, `travel`, `retraction`, `zHop`, `coolingDelays`, `machineStartEnd`, `otherOperations`.
- **4 Strictly Separated Time Quantities:**
  1. `orcaMetadataEstimatedSec` (`read_from_orca_metadata`) — native OrcaSlicer `; estimated printing time`.
  2. `naiveKinematicDFSec` (`computed_from_gcode`) — raw `d / F`, explicitly flagged `NOT physical print time`.
  3. `trapezoidalMotionModelSec` (`estimated_motion_model`) — trapezoidal accel/decel + directional junction jerk integration clamped by effective `machine_max_acceleration_*` and live `M204`/`SET_VELOCITY_LIMIT`.
  4. `physicalPrintTimeSec: null` (`unknown`) — never fabricated when no real printer run occurred.
- **Residual & Root-Cause Diagnostics:** Reports explicit `unexplainedResidual` (`vsOrcaMetadataSec`, `vsOrcaMetadataPct`, known physical causes) and 16 diagnostic signals (machine kinematics ceiling, axis accel, jerk/junction, volumetric flow, cooling, retraction, Z-hop, travel, arc fitting, support adaptive layers, firmware dialect, Orca native estimator).
