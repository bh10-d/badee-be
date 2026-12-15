# VPQE 0.1 — shared core, offline evidence first

Development update 2026-12-13: the portable release described below remains unchanged. Source now also includes an experimental full-surface normal-ray analyzer and corrected Preview/canonical XYZ handling. Full-surface and upper-envelope scores have different meanings and cannot be compared interchangeably. See [PHASE12_IMPLEMENTATION.md](PHASE12_IMPLEMENTATION.md) for commands, 18 new full-surface reports, uncertainty, current gate status and unfinished lifecycle/optimization work.

## Decision and scope

Reuse the OrcaSlicer **2.5.3** Z Contouring implementation. Do not fork/backport `ContourZ.cpp` or rewrite emitted Z/E values. The shared `slicing-intelligence/quality` module measures the result independently. This first increment implements **sampled upper-envelope fidelity**, not a complete virtual material simulator. It remains research-only and never returns production approval.

Verified upstream sources (tag-pinned source is authoritative over a moving wiki):

- [2.5.3 ContourZ.cpp](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.3/src/libslic3r/ContourZ.cpp)
- [2.5.3 PrintConfig.cpp](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.3/src/libslic3r/PrintConfig.cpp)
- [Z Contouring documentation](https://github.com/OrcaSlicer/OrcaSlicer/wiki/quality_settings_z_contouring)

The four process parameters are `zaa_enabled`, `zaa_min_z` (default 0.05 mm), `zaa_minimize_perimeter_height` (35 degrees), and `zaa_dont_alternate_fill_direction` (false). These already pass through `buildOrcaProfiles()` via `settings.elegooProfiles.process`. The benchmark verifies all four in the **generated G-code footer** and checks actual XYZ extrusion, rather than trusting successful CLI exit alone. This does not register ZAA as a production optimizer parameter yet.

## Existing code reused and boundaries found

- `slicer-worker/slice-runner.mjs`: same executable, profile builder and post-processing as backend/offline-lab; no hardware commands.
- `profile-builders.mjs::translateStlToBedCenter`: for a single STL with orientation disabled, translates mesh bounds center to bed center and min Z to zero. Benchmark fixtures have bounds `[0,12] x [0,12]`, use a 256 mm bed, and explicitly record translation `[122,122,0]`.
- `measurement/canonical-gcode-measurement.service.ts`: retained as independent material/time/hash cross-check; its complete metrics are not replaced by preview samples. Commanded motion time is **not actual print time** and does not include full acceleration/cooling/firmware behavior.
- `evaluation/independent-evaluation.service.ts`: existing quality proxies remain unchanged. VPQE does not feed a new composite score into production candidates.
- `frontend/src/lib/plate-parser.ts`: the original single-Z endpoint bug is fixed in the Phase 12 development source; XYZ extrusion/travel metrics and non-planar micro-segments are preserved. Arc/dialect parity remains pending. VPQE does not consume or trust preview geometry.
- Existing parameter-registry and hardware checks retain their verification boundaries. An upgraded binary does not establish every parameter or machine as verified.

## Implementation

`quality/deposition-reader.ts` decodes XYZ endpoints, explicit independent E mode, G92 coordinate offsets, retract debt, feature roles, nominal layer markers and WIDTH/HEIGHT metadata. XY I/J arcs (including full circles and helical Z) use a 0.01 mm chord tolerance; volume is preserved across tessellation. Z-hop and support/purge are excluded from model deposition. Unsupported R/other-plane arcs, volumetric mode, firmware retract, multiple tools, unknown post-deposition G commands, and missing bead metadata invalidate completeness. This is a deliberately limited G-code dialect, not a generic firmware interpreter; arbitrary macros and physical firmware offsets are not simulated.

`quality/virtual-print-quality.service.ts` rasterizes the STL upper envelope onto a bounded XY sample grid. Each actual model extrusion covers a nominal capsule footprint; its flat roof follows the segment's interpolated Z. The highest roof at each target sample is compared with the STL. This is an explicit **flat-roof bead approximation**, not a claim that molten polymer has that shape. E volume is measured independently and does not certify width or surface roughness.

Reports include signed error, absolute-error P50/P95/max, projected sample area, footprint coverage, fraction of **all** target samples within a configurable tolerance, role exposure observations, and up to 128 spatial findings with source line/layer. Missing samples remain in coverage denominators. Exposed inner/infill roles alone are not defects. `complete_for_scope` means analysis completed for this limited scope; it does not mean the model is good or safe to print.

Input requires explicit mesh-to-G-code translation. Bake any rotation/scale into the input STL first. Auto-orientation, multi-object arrangement and modifier transforms must not be guessed from rendered bounds. G-code hashes normalize line endings to LF; STL hashes identify exact bytes.

## CPU and memory contract

- G-code read in 64 KiB chunks; line length capped at 64 KiB. No complete G-code or segment list inside the analyzer.
- STL capped at 32 MiB / 200,000 triangles. Explicit failures instead of silently skipping mesh regions.
- Default 250,000 cells, hard maximum 1,000,000. Five typed grid arrays consume 25 bytes/cell; mesh, quantile workspace and parser overhead are additional. No 3D dense voxel grid.
- Default 50 million raster operations, hard maximum 100 million. Exhaustion produces `incomplete`; comparison cannot promote that result. No silent resolution reduction.
- Benchmark runs nine small synthetic slices sequentially in a dedicated CLI process. The existing slicer runner still returns each fixture's G-code string, so the harness is intentionally not a large-model batch service.
- Docker memory limits may be unavailable on some hosts; container flags are not evidence that cgroups enforce them. Use the analyzer's own bounds regardless.

## Commands and evidence

In an updated offline-lab package, run `vpqe-benchmark.bat`. It verifies the installed image against the manifest, creates a timestamped results directory, and runs with `--network none`. This does not start the regular lab scheduler or touch experiment SQLite data.

Inside the offline image:

```text
vpqe-benchmark --out /data/results/vpqe-run
vpqe-analyze --stl /data/model.stl --gcode /data/model.gcode --translation 122,122,0 --resolution 0.2 --tolerance 0.1 --out /data/report.json
```

The benchmark requires an empty directory. It saves STL, requested profile, G-code, reports at **0.2 and 0.1 mm** resolution, engine-binary SHA-256, runner SHA-256, canonical hashes, and a checkpointed manifest. It compares planar 0.2 mm, ZAA 0.2 mm, and planar 0.1 mm on a flat control, ramp, and convex/concave wave. No candidate is automatically sent to printers or inserted into RAG. A geometric improvement requires lower P95 without increasing maximum error (beyond 0.001 mm numeric tolerance), losing coverage or losing within-tolerance samples; this is a diagnostic observation, not a production selection policy.

Exit codes: `0` complete for scope, `2` incomplete analysis, `1` invalid input/runtime error. G-code analyze refuses to overwrite a report; benchmark refuses to overwrite prior evidence.

## Validation and next gates

Analytical fixtures test zero-error planar/ramp reconstruction, known positive/negative offsets, lost coverage, transforms, role ambiguity, modal coordinates, retract/Z-hop, helical volume conservation, unsupported inputs and resource exhaustion. Existing canonical/offline regression tests remain required.

The real benchmark demonstrates capability and can reveal regressions. It is **not** an OEM/held-out/physical quality benchmark. In the initial smoke run, ZAA improved the ramp P95 but worsened the wave P95 under this approximation. Keep both results; do not tune the evaluator to reward ZAA.

Before extending to production:

1. Establish stable findings across sample resolutions and known geometry, including edge/width/height uncertainty; maintain analytical tests for every added metric.
2. Add deposition-order/layer-neighborhood support, bridge anchors and underside analysis. Do not infer under-chin quality from the upper envelope.
3. Add local thickness/volume and true boundary coverage; distinguish topology gaps from normal stair stepping and intentional openings.
4. Extend the spatial contract for modifiers/transforms and verify parameter effects against 2.5.3. Add controlled local search and retain negative evidence.
5. Add nozzle/head geometry plus XYZ kinematic checks before any non-planar production recommendation. Unknown hardware geometry remains unknown.
6. Add held-out model/context tests and operator-approved physical measurements. Update web parser/renderer and API only once metrics and their costs are stable.

No ML/GPU, production DB migration, automatic print, thermal smoothing, or global ZAA enablement is included in this increment.
