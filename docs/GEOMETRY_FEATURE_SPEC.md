# GEOMETRY FEATURE & PRINT CONTEXT SPECIFICATION

> **Status:** Implemented in Phase 3  
> **Core Modules:**  
> - `backend/src/slicing-intelligence/context/geometry-analysis.service.ts`  
> - `backend/src/slicing-intelligence/context/print-context.ts`  
> - Reuses `parseStlBuffer` from `backend/src/orders/stl-analyzer.service.ts`

---

## 1. Pre-Slicing Computational Geometry (`GeometryFeatureVector`)

`GeometryAnalysisService.analyzeStl()` runs purely on transformed STL meshes BEFORE slicing, completely decoupled from Studio UI and immune to support/brim/skirt/purge contamination.

### Measured vs. Estimated Feature Provenance

| Group | Directly Measured from Transformed STL | Estimated Geometry Heuristic | Unknown / Unsupplied |
|---|---|---|---|
| **Fundamentals** | `boundingBoxMm`, `volumeCm3`, `surfaceAreaCm2`, `triangleCount`, `connectedComponents` (≤150k tris), `watertight` / `manifoldStatus` (≤150k tris), `geometryHash` | — | `watertight` on meshes >150k tris |
| **Shape** | `aspectRatioXY`, `slendernessRatio`, `centerOfMassMm` (volume-weighted tetrahedra), `bedContactAreaMm2`, `baseFootprintMm2`, `surfaceNormalDistribution`, `curvatureDistribution` (dihedral angles ≤150k tris) | `crossSectionProfileByZ`, `estimatedLocalThicknessMm`, `smallFeatureScaleMm`, normal-variation curvature (>150k tris) | — |
| **Printability** | `overhangAngleHistogramPct` (0–30 / 30–45 / 45–60 / 60–75 / 75–90°), `overhangAreaTotalMm2`, `severeOverhangAreaMm2`, `overhangAreaByZ`, `shallowSlopeAreaRatio`, `stabilityIndicators` | `unsupportedRegionsCount`, `bridgeCandidates` (`count`, `max/meanEstimatedSpanMm`), `thinWallRegionsCount`, `floatingIslandsCount`, `stairSteppingSensitivity` | — |
| **Orientation** | 6 cardinal candidates (`+Z/-Z/+X/-X/+Y/-Y`) with transformed build volume, contact area, overhang delta %, CoM height, stability ratio, build volume fit | — | `aestheticZonesProtected: null` |

---

## 2. Unified `PrintContext`

Combines `GeometryFeatureVector`, `PrinterContext`, `FilamentContext`, `NozzleContext`, `CalibrationContext`, `purpose`, `objective`, and `requirements`:
- **No blind assumptions:** `purpose` defaults to `'unknown'` (never assumes organic mesh = decorative or prismatic mesh = structural).
- **Variant isolation:** `parseMaterialClassification()` separates `family` (`PLA`) from `variant` (`PLA SILK`, `PLA MATTE`, `PLA+`, `PLA-CF`, `PLA-GLOW`, `TPU 95A`).
- **Nozzle awareness (Updated Phase 10.5):** `NozzleContext` distinguishes **`recommendedLineWidthRangeMm`** (`0.9×–1.4×` nozzle diameter, optimal operating window for advisors) from **`hardValidationLineWidthRangeMm`** (`0.85×–1.6×` nozzle diameter, matching `ParameterRegistry` hard safety validation limits), scales layer height dynamically (`0.2×–0.75×` nozzle), and marks unknown nozzle materials as `'unknown'` rather than `'hardened_steel'`.
- **Large-mesh topology provenance (Updated Phase 10.5):** On meshes exceeding `150,000` triangles, half-edge manifold/watertight traversal is intentionally skipped to preserve bounded memory/latency; `fundamentals.manifoldStatus` reports `'unknown'`, `fundamentals.topologySkippedReason` records the exact triangle count and threshold, and `provenance` explicitly labels every estimated geometry heuristic (`crossSectionProfileByZ`, `estimatedLocalThicknessMm`, `bridgeCandidates`, `thinWallRegionsCount`, `floatingIslandsCount`).
- **Calibration scoping (Updated Phase 10.5):** `CalibrationContext` tracks `printerId`, `nozzleDiameterMm`, `filamentId`, `filamentBrand`, `materialVariant`, and explicit `scopeMatch` (`exact_printer_nozzle_filament` | `printer_nozzle_variant` | `printer_family_fallback` | `uncalibrated`) matching `PrinterTunedProfile` DB scope columns.
- **Scale awareness:** `modelScaleClass` differentiates miniature (<60mm), medium (60–150mm), and large (>150mm) geometries so 50mm vs 200mm models produce distinct print contexts.
