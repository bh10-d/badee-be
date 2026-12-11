# WORKFLOW_HISTORY.md — Backend Repo

> Đọc file này và [ARCHITECTURE.md](./ARCHITECTURE.md) trước khi bắt đầu task mới trong repo `backend`.

## Trạng thái hiện tại
- **Giai đoạn:** **HOÀN TẤT PORTABLE OFFLINE LAB V2 — REAL-WORLD PERFORMANCE, DATA INTEGRITY & OPERATOR UX FIX** (kiểm toán trực tiếp gói thực tế `experiment-results-minimal-2026-12-11T14-49-48.zip` gồm 90 experiments / 110 STLs trên laptop đích; thay bộ điều phối V1 bằng **Global Workload Scheduler** + **Linux-native Hot SQLite Staging** qua Docker volume tránh nghẽn 9p + **Linux `taskset` CPU affinity** cho OrcaSlicer 2.3.0 + **Adaptive Performance Controller**; benchmark có kiểm soát trước/sau trên máy dev Docker `--network none`: **`59.42s → 17.60s` (`3.38×` nhanh hơn, `-70.4%` thời gian)**, **`24.2 → 81.9 attempts/min`**, phủ **`8/8` contexts & `4/4` máy in** thay vì `2/8`; vá triệt để `90/90` `resolvedConfigHash` thiếu bằng **Hard Referential Integrity Gate** + công cụ khôi phục mật mã SHA-256 `verify-workspace` & `update.bat` bảo toàn 100% workspace cũ; thiết kế lại hoàn toàn Dashboard hướng người vận hành với **Backend Experiment Planner** tự tính `5 STL × 29 contexts × 20 deep = 2,900` và thu gọn Advanced Settings; chụp đủ **8 ảnh runtime UX thật** và đóng gói lại `offline-lab/portable-offline-lab-image.tar` + `release-manifest.json`).
- **Task kế tiếp:** **Bàn giao Portable Offline Lab V2 (`offline-lab/`)** để chủ hệ thống chạy `update.bat` trên laptop thực nghiệm (giữ nguyên toàn bộ `models/`, `workspace/`, 90 experiments cũ và `global-split-manifest.json`), bấm **Auto Benchmark** trên chính laptop đích (`Ryzen 5 5600H / 24 GB RAM / RTX 3060 Ti`) và tự khởi chạy thực nghiệm.

---

## Lịch sử Task

### [Portable Offline Lab V2 — Real-World 90-Exp Audit, Global Workload Scheduler, Hot SQLite Volume, `taskset` Threading, Hard Referential Integrity & Operator UX Redesign]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Giải quyết dứt điểm các vấn đề hiệu năng (`1.87 exp/min`, 12% CPU, 2/29 contexts), toàn vẹn dữ liệu (`90/90` thiếu `resolvedConfigHash`, `manifest.batchStatus` giả `completed`, `0/90` RAG eligible do xếp alphabet rơi vào `held_out`, lỗi log `-s`), và UX (bắt người dùng tự tính Global Max Attempts) phát hiện sau lần chạy thực tế trên laptop đích với `experiment-results-minimal-2026-12-11T14-49-48.zip`.
- **Đã thực hiện:**
  1. **Kiểm toán trực tiếp ZIP 90 experiments & Profiling thực nghiệm ([phase11_3-real-world-90exp-audit.json](./baselines/phase11_3-real-world-90exp-audit.json), [phase11_3-io-and-threading-profile.json](./baselines/phase11_3-io-and-threading-profile.json)):**
     - Xác minh trực tiếp `110` STLs (`88` families, `dev=68/val=14/held_out=28`), `90` experiments (`75` effective, `15` no-op, `90/90` `orcaInvoked`, `90/90` `held_out`, `0/90` RAG eligible, chỉ `bambu:a1:0.2:PLA/PETG`), `90/90` (`8/8` hash riêng) thiếu `resolvedConfigHash` trong `config-snapshots/` và chứng minh bằng SHA-256 `90/90` khớp `stableConfigHash(requestedConfig)`.
     - Đo thực nghiệm 9p Windows bind mount vs Linux FS: quét cây 150 file chậm **`336.5×`** (`673ms` vs `2ms`), tạo file chậm **`44.3×`**, SQLite autocommit chậm **`77×`** (`154ms` vs `2ms`). Chứng minh thực nghiệm trên `/proc/<pid>/status`: OrcaSlicer 2.3.0 **phớt lờ hoàn toàn** `TBB_NUM_THREADS`/`OMP_NUM_THREADS` (luôn mở 12 luồng), chỉ tuân thủ Linux CPU affinity **`taskset -c`** (`taskset -c 0 → 1 thread`, `0,1 → 2 threads`, `0-3 → 4 threads`).
  2. **Global Workload Scheduler, Hot SQLite Staging, `taskset`, O(1) Artifact Accounting & Adaptive Controller (`global-workload-scheduler.service.ts`, `adaptive-perf-controller.ts`, `auto-perf-tuner.service.ts`, `slice-runner.mjs`, `artifact-storage.service.ts`, `sqlite-lab-store.ts`, `offline-lab-runner.service.ts`, `worker-daemon.ts`):**
     - Điều phối model × context độc lập qua bounded global pool (`atomic` giữ chỗ từng lượt, giữ thứ tự lineage trong cùng cell), loại bỏ nút cổ chai giữ chỗ thô (`330+105=435`) và đóng gói/giải nén lặp STL (`inputPackageBytes = 0`).
     - Tự phát hiện mount `9p` → chuyển SQLite sang Linux volume nóng `/var/lib/offline-lab-hot` (`PRAGMA synchronous=NORMAL`, `temp_store=MEMORY`) và mirror nguyên tử (`VACUUM INTO`) về `./workspace/` sau mỗi checkpoint/pause; thay `computeCurrentUsageBytes()` O(N²) thành đếm O(1) và telemetry bằng SQL aggregate không parse JSON.
     - Ép giới hạn luồng OrcaSlicer thực qua `taskset -c` quay vòng theo worker slot; nâng cấp AUTO Benchmark đo toàn pipeline trên mẫu đa dạng (nhẹ/vừa/nặng).
     - Benchmark có kiểm soát trước/sau trên máy dev hiện tại (`--network none --cpus 8 --memory 12g`, `5` STLs × `8` contexts, `24` attempts, `c=4, t=1`, `MINIMAL`, [phase11_3-before-after-benchmark-report.json](./baselines/phase11_3-before-after-benchmark-report.json)): **`59.42s → 17.60s` (`3.38×`, `-70.4%`)**, **`24.2 → 81.9 attempts/min`**, **`2/8 → 8/8 contexts`**, **`1/4 → 4/4 printers`**, replay từ MINIMAL snapshot khớp **`13.71g == 13.71g`**, **`120 == 120` layers**, `normalizedToolpathMatches: true`. (Ghi rõ: đây là số đo máy dev, chưa đo trên laptop đích `24 GB / RTX 3060 Ti`.)
  3. **Hard Referential Integrity Gate, Truthful Partial Export & Safe Legacy Recovery (`compact-result-exporter.ts`, `result-package-importer.service.ts`, `offline-lab-contracts.ts`, `offline-lab-cli.ts`):**
     - Lưu bền vững `resolvedConfigHash` + `baselineConfigHash`; cưỡng chế kiểm tra `100%` toàn vẹn tham chiếu trên cả Export lẫn Host Importer (từ chối xuất/nhập nếu thiếu bất kỳ hash nào); báo trung thực `batchStatus`, `isPartialExport`, `modelsCompleted/Partial/Pending`; sửa lỗi log `-s`; thêm lệnh `verify-workspace --backup` khôi phục mật mã SHA-256 cho workspace V1 cũ (`16/16` dòng kiểm chứng sống trong Docker, `0` lỗi).
  4. **Operator-First Dashboard UX, Backend Experiment Planner & Fixed Windows Scripts (`experiment-planner.service.ts`, `dashboard-server.ts`, `offline-lab/ui/index.html`, `launch.bat`, `update.bat`, `verify-bundle.ps1`, `update-helper.ps1`, `start.bat`, `stop.bat`, `host-export-context.bat`, `export-offline-bundle.bat`, `OFFLINE_SETUP.md`):**
     - Thiết kế lại hoàn toàn UI 2 tab: 5 bước chuẩn bị trực quan (`Model Library` + Smart Selection chống bias alphabet, `Mục đích thực nghiệm` giữ nguyên split, `4 Máy in / Nozzle / Vật liệu` giữ nguyên 3 blocked contexts, `4 mức độ tối ưu`, `Xem trước kế hoạch` xác thực backend tự tính `5 STL × 29 contexts × 20 deep = 2,900`), thu gọn `Cài đặt nâng cao` mặc định, sửa `globalMaxAttemptsOverride` không vượt ngân sách khi resume; thêm màn hình giám sát trực tiếp Worker Pool, Pause/Export pipeline stepper và bộ đếm dataset tách biệt.
     - Kiểm chứng sống 100% trên Windows (`launch.bat` `exitCode=0`, xác minh `dockerImageId` + `registryDigest` không bao giờ tạo manifest giả, `NetworkMode=none`, `DeviceRequests=[]`), chụp đủ **8 ảnh runtime thật** (`backend/docs/baselines/v2-screenshots/v2-shot-01..08.png`) và đóng gói `offline-lab/portable-offline-lab-image.tar` (`967.9 MB`, `sha256: 2650b44e...`) + `release-manifest.json`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Tăng `3.38×` tốc độ end-to-end trong benchmark có kiểm soát trên máy dev, `sqlite_commit` median `2ms`, `geometry_analysis` cached `0ms`, loại bỏ hoàn toàn đóng băng heartbeat trên Windows 9p.
  - **Database & N+1:** 0 thay đổi schema PostgreSQL production (`printfarm` nguyên vẹn); SQLite telemetry chuyển sang 1 truy vấn SQL `GROUP BY` không parse JSON hàng loạt.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `network_mode: none`, bind `127.0.0.1:4177`, 0 GPU/CUDA, 0 gửi G-code đến máy in thật, kiểm tra digest cứng qua `verify-bundle.ps1` (exit `1` khi thiếu/lệch manifest), toàn bộ `.bat`/`.ps1` chuẩn pure ASCII + CRLF, không còn `&` chưa thoát trong `echo`.

### [Final Delivery — Offline Lab Localhost Dashboard, AUTO Performance Tuning, 40-Rejection Root-Cause Fix & 2,000-Record Import Proof]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Hoàn thiện trải nghiệm 1 chạm (`launch.bat`) mở Offline Lab Dashboard trên localhost cho máy thực nghiệm (Ryzen 5 5600H, 24 GB RAM, RTX 3060 Ti, không cần GPU/CUDA, giữ `slicer-worker` ở `network_mode: none`), tự benchmark hiệu năng CPU/RAM, hiển thị riêng từng bộ đếm lifecycle + actual Orca invocations, phân loại & xử lý 40 bản ghi `safety_rejected`, kiểm chứng import 2.000 bản ghi hợp lệ không cần chạy mass slicing, làm rõ phạm vi Kobra X `38/39` vs `33/34` và pin Docker image digest + registry digest trong release manifest.
- **Đã thực hiện:**
  1. **Truy gốc 40 `safety_rejected` & Đối chiếu Kobra X (`functional-advisors.service.ts`, `parameter-registry.ts`, `candidate-evaluation.service.ts`, `headless-slicing.service.ts`, [phase11_2-safety-rejected-root-cause-audit.json](./baselines/phase11_2-safety-rejected-root-cause-audit.json)):**
     - Xác nhận `0/40` là vi phạm an toàn phần cứng; cả `40/40` là lỗi trên 5 context `0.8 mm` dùng `tree(auto)` (`support_line_width = 0.82 mm > default tree_support_tip_diameter = 0.80 mm`) kết hợp lỗi `CandidateEvaluationService` gắn nhãn `safety_rejected` khi `!tier3Passed` trên lỗi runtime OrcaSlicer. Đã đăng ký `tree_support_tip_diameter`, scale tỷ lệ theo đầu phun trong `SupportAdvisor`, sửa phân loại `slice_failure` vs `safety_rejected`, và thêm cờ `orcaInvoked: boolean`. Kiểm chứng sống trên cả 5 context `0.8 mm`: `15/15` chạy sạch (**`0` `safety_rejected`**, **`0` `slice_failure`**).
     - Đối chiếu rõ `kobra-x-oem-gcode-reference.json` chỉ có chính xác `34` trường máy (`33/34` khớp tuyệt đối, thiếu duy nhất `machine_max_junction_deviation="0,0"` mặc định `0` trên Klipper); con số `38/39` trước đó là lỗi đếm prose trong bảng Markdown và đã được đính chính.
  2. **AUTO Performance Tuning CPU-Only (`auto-perf-tuner.service.ts`, [phase11_2-host-auto-benchmark-report.json](./baselines/phase11_2-host-auto-benchmark-report.json)):**
     - Tự dò CPU/RAM thực tế (tôn trọng Linux cgroup), sweep an toàn `(concurrency, threadsPerJob)` không cần GPU/CUDA, ưu tiên cấu hình bền vững cho chạy nhiều ngày (trong ngưỡng 5% của đỉnh throughput).
     - Đo thực tế trên máy dev hiện tại (`AMD Ryzen 5 5600H`, `8` cores container / `15.3 GB` RAM, `--network none`): `c1_t2: 71.6/min` → `c4_t2: 116.5/min` → `c4_t1: 127.7/min` → **`c6_t1: 150.6/min` (được chọn)** → `c8_t1: 156.4/min`. Ghi rõ kết quả này chỉ thuộc máy dev hiện có; người dùng bấm `Auto benchmark` trên chính laptop đích 24 GB / RTX 3060 Ti trước khi chạy batch lớn.
  3. **Offline Lab Dashboard, `network_mode: none` Daemon, `launch.bat` & Pinned Release Manifest (`worker-daemon.ts`, `dashboard-server.ts`, `offline-lab/ui/index.html`, `offline-lab/docker-compose.yml`, `offline-lab/launch.bat`, `stop.bat`, `generate-release-manifest.mjs`, [release-manifest.json](../../offline-lab/release-manifest.json)):**
     - Kiểm chứng sống bằng `docker inspect`: `printfarm-offline-lab-worker` chạy `NetworkMode: "none"`, `DeviceRequests: null`, `RestartPolicy: "unless-stopped"`; Dashboard `127.0.0.1:4177` hoàn tất trọn luồng `Scan → Auto Benchmark → Start → Pause (8/30) → Resume (30/30, 0 lỗi) → Export MINIMAL (334.2 KB)` và chụp ảnh thật [dashboard-screenshot.png](../../offline-lab/dashboard-screenshot.png).
  4. **Kiểm chứng Import Quy Mô Lớn 2.000 Bản Ghi Hợp Lệ ([phase11_2-large-scale-import-2000-report.json](./baselines/phase11_2-large-scale-import-2000-report.json)):**
     - Fixture `2,000` bản ghi canonical hợp lệ (`100` models × `20` candidates, gói `MINIMAL` `7.88 MB`) import trực tiếp vào `printfarm_v2_staging`: lần 1 **`2,000/2,000` trong `46.04s`** (`43.4 rows/s`, `+41.6 MB` RSS, `0` lỗi); lần 2 idempotent **`0` imported / `2,000` skipped trong `972 ms`**; dọn sạch 2.000 dòng fixture ngay sau khi đo.
- **Audit 3 chiều:**
  - **Hiệu suất:** `threadsPerJob=1` với `concurrency=6` tăng `+110%` throughput so với `c1_t2` và `+29.3%` so với `c4_t2`; import 2.000 dòng hoàn tất gọn trong `46s` (tx timeout `120s`), idempotent check `< 1s`.
  - **Database & N+1:** 0 thay đổi schema Prisma; fixture 2.000 dòng đã dọn sạch khỏi `printfarm_v2_staging`; production `printfarm` hoàn toàn không bị chạm tới.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `network_mode: none` cho slicing container, Dashboard chỉ bind `127.0.0.1:4177`, 0 GPU/CUDA passthrough, 0 gửi G-code đến máy in thật, pin đầy đủ `dockerImageId` + `registryDigest` + SHA-256 bundle trong `release-manifest.json`.

### [Phase 11.2 Final Data Integrity Gate — 6-Stage Measurement Completeness, Cryptographic OEM Provenance, Cross-Batch Split Quarantine & 435-Slice Real Smoke Test]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Xử lý dứt điểm toàn bộ 7 điểm blocking check phát hiện khi GPT rà soát `phase11_2-multi-context-pilot-report.json` và `phase11_2-four-printer-oem-diff.json` trước khi bàn giao Offline Lab cho batch quy mô lớn (không refactor kiến trúc lớn, không mở thêm tính năng mới, không chạy mass batch, không chạm production DB và không gửi G-code đến máy in).
- **Đã thực hiện:**
  1. **6-Stage Measurement Completeness & RAG Gate (`measurement-completeness.util.ts`, `experiment-contracts.ts`, `headless-slicing.service.ts`, `offline-lab-runner.service.ts`, `compact-result-exporter.ts`, `result-package-importer.service.ts`, `experiment-repository.service.ts`, `advanced-rag.service.ts`):**
     - Truy gốc lỗi `totalMaterialGrams = null` & `peakCommandedFlowMm3S = null` trong báo cáo pilot cũ là lỗi mapping trường của script tổng hợp (`.totalGrams` / `.commandedFlowMm3S` thay vì `.totalMaterialGrams` / `.commandedVolumetricFlowMm3S`), đồng thời phát hiện và vá 1 khoảng trống thật xuyên pipeline: **`timeAttribution` (`PrintTimeAttributionReport`)** trước đó chưa được lưu bền vững vào `VirtualExperimentRecordV2` / `CompactExperimentRow` / PostgreSQL `measurementReportJson`.
     - Chuẩn hóa `validateMeasurementCompleteness()` kiểm tra trọn bộ **9 critical metrics** kèm `notApplicableReason` + provenance (không bao giờ điền `0` giả), tích hợp `schemaCompleteness` vào `verifyMinimalFullCanonicalEquivalence()`, và chặn cứng `ragEligible = false` đối với mọi dòng thiếu dữ liệu.
     - Kiểm chứng sống xuyên 6 tầng (`Raw G-code → Measurement → Evaluation → SQLite lab-state.sqlite → Compact MINIMAL Export → PostgreSQL printfarm_v2_staging Readback`): **`29/29`** Part A và **`80/80`** Part B effective đạt **100% (9/9 metrics)**; xuất [phase11_2-partB-96exp-minimal.zip](./baselines/phase11_2-partB-96exp-minimal.zip) (`633.1 KB`, gọn hơn `85.6×` so với `FULL`, `0` divergence) và [phase11_2-measurement-completeness-report.json](./baselines/phase11_2-measurement-completeness-report.json).
  2. **Authoritative Profile Final Verification & Material Identity (`authoritative-profile-registry.data.json`, `authoritative-profile-registry.service.ts`, `gcode-validator.service.ts`):**
     - Xác định trường duy nhất chưa khớp trong `kobra-x-oem-gcode-reference.json` (`33/34`): `machine_max_junction_deviation = "0,0"` (vắng trong JSON `AnycubicSlicerNext 1.3.2611.15`, mặc định `0` trên Klipper với `jerk = 20 mm/s`).
     - Xác minh `Elegoo PLA @ECC` (`21 mm³/s`) & `Elegoo PETG @ECC` (`11 mm³/s`) đều khai báo tường minh `"Elegoo Centauri Carbon 0.2 nozzle"` trong `compatible_printers`; đo trực tiếp trên G-code OrcaSlicer 2.3.0 chứng minh lưu lượng in vật thể thực tế chỉ **`<= 2.80 mm³/s`** (`P95 = 2.25 mm³/s`), đỉnh `33.67 / 17.64 mm³/s` chỉ nằm ở 10 đoạn prime/purge đầu G-code (`Other/Purge`).
     - Giữ nguyên `3/32` context bị block, giữ `Creator 5` là `upstream_only` / `physicalReadiness: "unverified"`, thay cờ boolean lỏng lẻo bằng `TrustedOemMacroProvenance` ràng buộc SHA-256 template + `registryDigest` + `authoritativeContextId` ở Tier-3 `GcodeValidatorService`, tách riêng `advertisedLimits` / `oemPresetLimits` / `engineEffectiveLimits` (ghi rõ Orca 2.3.0 C++ clamp `6000 mm/s²` trên Bambu A1) / `calibratedLimits`, lưu `16` `filamentProfileIdentity` độc lập (không gộp `HS PLA` / `PLA Basic` / OEM `PLA`) và gắn nhãn `benchmarkMode: "OEM_NATIVE_BENCHMARK"`.
  3. **Cross-Batch Split Pinning, Mass-Batch Guardrails & Batched Importer (`multi-context-matrix.service.ts`, `offline-lab-cli.ts`, `offline-lab-runner.service.ts`, `result-package-importer.service.ts`, `offline-lab/lab-config.json`, `offline-lab/OFFLINE_SETUP.md`):**
     - Bổ sung `global-split-manifest.json` (`--split-manifest`) và quarantine xung đột `modelHash`/`modelFamily` ↔ `datasetSplit` xuyên batch tại Host Importer.
     - Bổ sung `massBatchGuardrails` (`globalMaxSlicingAttempts`, `diskQuotaMb`, `cleanupTempAfterContext`), sửa kế toán cộng dồn `globalMaxSlicingAttempts` khi resume, vá bug biên `OfflineLabRunner.runBatch()` đánh dấu nhầm `paused` khi `newCandidatesExecuted === stopAfter` đúng lúc mọi model đã `completed`, và tối ưu `ResultPackageImporterService` dùng `findMany` + `createMany` theo lô `100` dòng (`timeout: 120s`) giảm từ `1,306` SQL queries (>5s timeout) xuống **`7` queries (`~2s` cho 435 dòng)**.
  4. **Real-Model Smoke Test — 5 STL chưa phân loại × 29 Contexts × Max 3 Attempts (`<= 435`, `--network none` Docker + `printfarm_v2_staging`, [phase11_2-smoke-test-5stl-29ctx-report.json](./baselines/phase11_2-smoke-test-5stl-29ctx-report.json), [phase11_2-smoke-test-5stl-29ctx-minimal.zip](./baselines/phase11_2-smoke-test-5stl-29ctx-minimal.zip)):**
     - Chạy Pass 1 trần `--max-attempts 60` (`4` context, `60` slices, `376s`) → Pass 2 resume `--max-attempts 435` (`4` context cũ bỏ qua tức thì từ checkpoint, `375` slices mới = **`435/435`**, `0` cắt lại trùng, `0` context lỗi, `3.18 MB` file tạm tự dọn, `0` file tạm sót, `3.4 s/attempt`, `66.19 MB` workspace disk, gói `MINIMAL` chỉ **`2.69 MB`** với `0` G-code).
     - Kiểm chứng **`353/353` (100%)** effective rows đạt đủ 9 critical metrics, **`0` lỗi profile isolation**, **`0` lỗi split**, import sống **`435/435`** vào `printfarm_v2_staging` + import lần 2 **`0` trùng**, mô phỏng gói máy #2 đảo split bị bắt & cách ly (`crossBatchSplitConflicts = 1`, `imported = 0`, file quarantine ghi ra đĩa), và `ExperimentRepositoryService.loadRagReferenceRecords()` trả đúng **`203`** dòng `development` hoàn chỉnh với **`0` rò rỉ `validation`/`held_out`/thiếu dữ liệu**.
- **Audit 3 chiều:**
  - **Hiệu suất:** Cắt lớp `435` lượt thực tế đạt `~3.4s/attempt` ở `concurrency=4`; gói `MINIMAL` chỉ `~6.3 KB/thí nghiệm`; importer theo lô giảm `186×` số round-trip SQL (`1,306 → 7` queries cho 435 dòng).
  - **Database & N+1:** Loại bỏ hoàn toàn N+1 `findUnique`/`create`/`$executeRawUnsafe` theo từng dòng trong `ResultPackageImporterService`; kiểm chứng đọc-ghi nguyên vẹn trên `printfarm_v2_staging`, production `printfarm` giữ nguyên 100%.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `--network none`, `TrustedOemMacroProvenance` kiểm tra SHA-256 template trước khi cho phép macro OEM Layer-0, chặn tuyệt đối dữ liệu thiếu metric khỏi Experience RAG, không gửi G-code đến máy in thật.

### [Phase 11.2 Pre-Flight — Authoritative Profile Registry, 6 Cross-Context Integrity Fixes & Multi-Context Offline Lab Readiness]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Chuẩn hóa đồng thời profile cho 4 máy in (`Bambu Lab A1 Combo`, `Elegoo Centauri Carbon` đời đầu, `Anycubic Kobra X`, `Flashforge Creator 5`) từ nguồn OEM/upstream thật (resolve trọn vẹn `inherits -> include -> leaf`, không dùng LLM sinh thông số, không fallback ngầm sang máy khác); xử lý 6 phát hiện Cross-Context Integrity từ Phase 11.1; tích hợp Automatic Multi-Context Experiment Matrix vào Portable Offline Lab; chạy live pilot xác minh cả 11 trường đầu ra thực thi trên OrcaSlicer 2.3.0 thật (`--network none`) và đóng gói bộ công cụ Windows 6 bước.
- **Đã thực hiện:**
  1. **Priority 1 — Authoritative Profile Registry & Đồng bộ Studio → Worker → Offline Lab (`authoritative-profile-registry.data.json`, `authoritative-profile-registry.service.ts`, `bambu.presets.ts`, `elegoo.presets.json`, `anycubic.presets.ts`, `flashforge.presets.ts`, `printer-specs.ts`, `http-orca-worker.adapter.ts`, `slicer-worker/profile-builders.mjs`, `firmware-capability-registry.ts`):**
     - Thu thập và giải kế thừa đầy đủ (`inherits -> include -> leaf`) từ các nguồn pin commit/version: `bambulab/BambuStudio @ 58a36385` + template BBL chính thức của OrcaSlicer 2.3.0 (giải quyết cú pháp `nozzle_diameter != 0.2` gây `exit 156` trên Orca 2.3.0), `elegooofficial/ElegooSlicer @ 2d507e39`, `AnycubicSlicerNext 1.3.2611.15` OEM, `OrcaSlicer/OrcaSlicer @ fe7e5612` (do repo OEM `FlashForge/Orca-Flashforge @ c45cc821` chưa có Creator 5).
     - Xuất báo cáo đối chiếu từng trường [phase11_2-four-printer-oem-diff.json](./baselines/phase11_2-four-printer-oem-diff.json) sửa **108 sai lệch** (`bambu:a1`: 28, `elegoo:cc1`: 16 + `maxChamberTemp: 60 -> 0`, `anycubic:kobra-x`: 17, `flashforge:creator-5`: 47 + tách khỏi `Creator 5 Pro`), bỏ fallback ngầm `brandBundle.machines[0]` trong `HttpOrcaWorkerAdapter`, và fail-closed chặn **3/32 context** (`anycubic:kobra-x:0.8:PLA` mâu thuẫn nhiệt `260°C > 240°C`, `flashforge:creator-5:0.25:PLA` Generic PLA `25 mm³/s`, `flashforge:creator-5:0.25:PETG` thiếu profile).
  2. **Priority 2 — 6 Hạng mục Cross-Context Integrity (`profile-builders.mjs`, `effective-config-pipeline.ts`, `geometry-analysis.service.ts`, `compact-result-exporter.ts`, `canonical-gcode-measurement.service.ts`, `headless-slicing.service.ts`, `gcode-validator.service.ts`):**
     - **#1 Scoped PA:** Bỏ luật bật toàn cục `enable_pressure_advance = 1` khi `pressure_advance > 0`; chỉ bật theo OEM/firmware/calibration (`bambu:a1` & `elegoo:cc1` OFF, `kobra-x` & `creator-5` ON).
     - **#2 Per-Context Retraction:** Xác minh theo từng bộ `(printer, nozzle, filament)` (`0.4 / 0.5 / 0.8 / 1.2 / 1.3 / 2.0 mm`), không hardcode `0.8 mm` toàn cục.
     - **#3 Tách `2V/A` Proxy:** Tách `2V/A` thành `shape.equivalentThicknessProxyMm` (`provenance = 'heuristic_proxy'`, cảnh báo `low_non_watertight` trên mesh hở), không trộn với local wall thickness.
     - **#4 `MINIMAL`/`FULL` Equivalence:** Bổ sung `verifyMinimalFullCanonicalEquivalence()` chứng minh tương đương 100% trên 6 chiều dữ liệu (`0` divergence).
     - **#5 Full-Circle/Helical `G2`/`G3`, `P` Turn & Z-Hop Arc:** Export `computeArcLengthMm()` hỗ trợ cung tròn kín, nhiều vòng `P<n>`, chiều dài xoắn ốc 3D $\sqrt{L_{xy}^2 + \Delta z^2}$ và đo Bambu Spiral Lift / Elegoo helical Z-hop (`fullCircleArcMoveCount`, `helicalArcMoveCount`, `arcZHopCount`).
     - **#6 3-Stage Patch Provenance:** Ghi `requested -> resolved -> effective` + `executedGcodeValue` vào `patchProvenanceDiffs[]`.
     - Sửa thêm các phát hiện sống từ OrcaSlicer 2.3.0: truyền đủ `travelLimitsMm` (`Bambu A1 minX = -49 mm`) & `allowTrustedOemStartMacros` giới hạn hẹp cho block `M622 J1 ... G29 A1 / M500 ... M623` trước Layer 0 (không nới lỏng renter upload), parse `; total estimated time:` của Bambu `marlin`, khôi phục mảng `ORCA_ARRAY_KEYS` bị nối dấu phẩy, và lưu đủ `GeometryFeatureVector` theo từng đầu in vào `config-snapshots/` khi gộp kết quả đa context.
  3. **Priority 3, 4 & 5 — Automatic Multi-Context Matrix, Live Pilot & Portable Production Kit (`multi-context-matrix.service.ts`, `offline-lab-cli.ts`, `result-package-importer.service.ts`, `offline-lab/`, `phase11_2-authoritative-registry-matrix.spec.ts`, [AUTHORITATIVE_PROFILE_AUDIT_PHASE11_2.md](./AUTHORITATIVE_PROFILE_AUDIT_PHASE11_2.md), [phase11_2-multi-context-pilot-report.json](./baselines/phase11_2-multi-context-pilot-report.json)):**
     - **Part A (29/29 Contexts Baseline trên OrcaSlicer 2.3.0 `--network none`, `47.3s`):** `29/29` đạt toàn bộ 11 trường đầu ra thực thi (`0` discrepancy, `29/29` non-null Orca time), `MINIMAL` vs `FULL` tương đương 100% (`253.8 KB` vs `2.95 MB`). Ghi nhận thực nghiệm C++ OrcaSlicer 2.3.0 chủ động clamp `machine_max_acceleration_x/y/travel` xuống `6000 mm/s²` cho `printer_model = "Bambu Lab A1"` (giữ `extruding = 12000`, `Z = 1500`).
     - **Part B (Multi-Context Adaptive Search song song `concurrency=4`, `180.4s`):** `2` STL × `4` máy × `0.4/0.6 mm` × `PLA/PETG` (`16` context × `3` candidates = `96` experiments: `80` unique effective, `64` non-baseline adaptive, `64` có `patchProvenanceDiffs` 3 tầng), **`0` lỗi profile isolation**, **`0` lỗi split leakage**, `100%` `physicalQcStatus = UNKNOWN`, `MINIMAL` (`552.5 KB`) tương đương 100% `FULL` (`54.1 MB`, gọn hơn **`98×`**).
     - **Part C (Live Staging DB Import `printfarm_v2_staging`):** Import lần 1 **`96/96`** (`0` rejected, `0` conflicted, SHA-256 hợp lệ); import lần 2 **`0` imported / `96` skipped** (idempotent 100%); production `printfarm` không bị chạm tới.
     - Đóng gói hoàn chỉnh `offline-lab/lab-config.json`, `start.bat`, `start.sh`, `OFFLINE_SETUP.md` (quy trình 6 bước Windows) và image `printfarm-offline-slicing-lab:latest`.
- **Audit 3 chiều:**
  - **Hiệu suất:** `29` context baseline chạy hết trong `47.3s` (`concurrency=4`), `96` thí nghiệm Adaptive Search đa máy trong `180.4s`; gói `MINIMAL` giảm **`98×`** dung lượng so với `FULL` mà không mất bất kỳ thông tin canonical nào.
  - **Database & N+1:** 0 thay đổi Prisma schema/migration; import giao dịch `prisma.$transaction()` idempotent `96/96` trên `printfarm_v2_staging`; production `printfarm` giữ nguyên 100%.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `--network none`, `physicalReadiness = unverified`, `physicalQcStatus = UNKNOWN`, `allowTrustedOemStartMacros` mặc định `false` cho mọi luồng renter/external, fail-closed `3/32` context lỗi OEM, không gửi G-code đến máy in thật.

### [Phase 11.1 — Automatic STL Discovery, Multi-Label Geometry Profiling, Context-Aware Planning, Direct `models/` Workflow & Pre-Flight Audit]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Loại bỏ hoàn toàn thao tác phân loại/đặt tên/cấu hình STL thủ công: người dùng chỉ cần chép toàn bộ STL tải về vào `offline-lab/models/`, chạy `start.bat scan` (dry-run) / `start.bat run` hoàn toàn offline (`--network none`) và mang `experiment-results.zip` siêu gọn về máy chính import; đồng thời xử lý dứt điểm và kiểm chứng 8 hạng mục Pre-flight Audit trước khi mở rộng quy mô batch.
- **Đã thực hiện:**
  1. **Automatic Model Discovery, Multi-Label Profiling & Grouped Split (`offline-lab/model-discovery.service.ts`, `context/geometry-analysis.service.ts`):** Quét đệ quy thư mục `models/` (hỗ trợ thư mục con, `.stl`/`.STL`, binary + ASCII), khử trùng chính xác theo SHA-256, gom biến thể scale & gần trùng thành chung `geometryFamilyId` bằng fingerprint hình dạng bất biến tỷ lệ 11 chiều, kiểm tra tính hợp lệ lưới và khổ bàn in mà không tự scale/xoay/sửa STL, công bố giả định `mm_assumed_stl_unitless` + cảnh báo kích thước bất thường (`< 3mm` / `> 1000mm`); nâng cấp `GeometryAnalysisService` thêm độ dày vỏ tương đương `2*V/A` phát hiện chính xác hộp vỏ mỏng rỗng; gắn đa nhãn 12 tag hình học (`organic_curved`, `mechanical_flat`, `mixed_geometry`, `tall_slender`, `low_wide`, `high_overhang`, `bridge_sensitive`, `thin_wall`, `fine_detail`, `shallow_slope`, `low_bed_contact`, `complex_mesh`) với `purpose/minimumStrength/dimensionalToleranceMm = 'unknown'`; chia tập `70/15/15` theo `geometryFamilyId` có seed cố định (`leakageCheckPassed: true`) và xuất `ModelCatalogSummary`.
  2. **Context-Aware Experiment Planning (`optimization/adaptive-search.service.ts`):** Bổ sung `buildContextAwareSearchPlan()` phân bổ không gian tìm kiếm động theo `GeometryFeatureVector` + máy + nhựa + hiệu chuẩn: bỏ qua thử nghiệm support trên mẫu ít/không overhang, ưu tiên `adaptive_thin_wall_arachne` cho thành mỏng, `adaptive_tall_stability_motion` cho mẫu cao mảnh, `adaptive_bridge_cooling` cho mẫu cầu dài, và ưu tiên sớm `adaptive_local_fine_z_band` cho bề mặt cong dốc thoải.
  3. **Sửa lỗi & Kiểm chứng 8 hạng mục Pre-flight Audit (`effective-config-pipeline.ts`, `headless-slicing.service.ts`, `slicer-worker/profile-builders.mjs`, `compact-result-exporter.ts`, `result-package-importer.service.ts`, `offline-lab-runner.service.ts`):**
     - Bổ sung tách lệnh rút nhựa (`retractionLengthsMm` theo `M82`/`M83`/`G92`) và kiểm chứng hiệu lực `pressure_advance` + `retraction_length` trong `verifyEffectiveGcodeConfiguration()`.
     - Sửa `profile-builders.mjs` tự bật `enable_pressure_advance = ['1']` bất cứ khi nào `pressure_advance > 0`.
     - Bổ sung `sceneSnapshotHash`, `config-snapshots/<sceneSnapshotHash>.json` (bảo toàn `layerRanges` Local Fine Z trong chế độ `MINIMAL` 0 G-code), `localFineZVerification`, trạng thái `parameterChanges[].status/evidenceIds` đầy đủ và cảnh báo `missingHostStlHashes` khi Host Importer chưa có file STL gốc.
  4. **Workflow trực tiếp từ `models/` & Bộ công cụ Windows tối giản (`offline-lab-cli.ts`, `experiment-package-exporter.service.ts`, `offline-lab/`):** Thêm lệnh `export-context` (tạo `host-context-snapshot.zip` không secrets), `scan` (dry-run 0 cắt lớp), `run` (1 chạm từ `lab-config.json`); cung cấp sẵn `offline-lab/lab-config.json`, `start.bat`, `start.sh`, `host-export-context.bat`, `host-import-results.bat`, `docker-compose.yml`, `OFFLINE_SETUP.md` và build lại image `printfarm-offline-slicing-lab:latest`.
  5. **Kiểm thử Unit + Live Practical Pilot 5 STL chưa phân loại (`phase11_1-auto-discovery-workflow.spec.ts`, `phase11_1-practical-pilot-report.json`, `phase11_1-model-catalog-summary.json`, `phase11_1-experiment-plan.json`):**
     - Chạy sống trong Docker `--network none` với 8 file lẫn lộn (`5` STL hợp lệ tên ngẫu nhiên ở thư mục con + `.STL`/`.stl`, `1` bản trùng, `1` file hỏng, `1` file quá khổ `310mm`): `scan` dry-run chạy `0` lượt cắt lớp, tách đúng `5` mẫu hợp lệ (`leakageCheckPassed: true`); `run` hoàn tất **`5/5` mẫu = `49` thực nghiệm** (`44` hiệu lực + `5` `no_op`) trong `~3m50s`.
     - Xác minh trực tiếp trên OrcaSlicer 2.3.0 thật: **`44/44` mẫu hiệu lực đạt `effectiveConfigVerified: true` với `0` sai lệch** (PA `0.036` + `enable_pressure_advance=1`, retraction `0.8mm`), **`5/5` mẫu chạy `adaptive_local_fine_z_band` đạt `effective`** (`[0.12mm]` trong vùng / `[0.20mm]` ngoài vùng, `0` rò rỉ), `23/49` ghi nhận `knowledgeReferenceIds`, `44/44` ghi nhận `evidenceIds` + `patchProvenance`, `100%` giữ `purpose=unknown` & `physicalQcStatus=UNKNOWN`.
     - Xuất gọn `MINIMAL` chỉ **`187.3 KB`** (`0` G-code, `0` STL, giữ trọn `sceneSnapshot` Local Fine Z; `SELECTIVE` = `4.77 MB`), replay sống mẫu `adaptive_local_fine_z_band` từ snapshot đã prune khớp bit-exact (`normalizedToolpathMatches=true`, `metricsMatch=true`, `3.4s`), import giao dịch vào `printfarm_v2_staging` **`49/49`** (`missingHostStlHashes: 5`), import lại lần 2 **`0` trùng**, `0` tác động bảng protected và Experience RAG truy xuất `39` mẫu `development` (chặn `10/10` mẫu `validation`, `0` rò rỉ).
- **Audit 3 chiều:**
  - **Hiệu suất:** Gói `MINIMAL` trung bình chỉ `~3.8 KB`/thực nghiệm (~`7.6 MB` cho 2.000 lượt cắt lớp); chạy song song 2 luồng hoàn tất 49 mẫu trong ~3m50s không chạm mạng ngoài.
  - **Database & N+1:** 0 thay đổi schema/migration; import giao dịch `prisma.$transaction()` idempotent trên `printfarm_v2_staging`; production `printfarm` giữ nguyên 100%.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `--network none`, chặn secrets trong `host-context-snapshot.zip`, không tự scale/xoay STL quá khổ, không suy đoán mục đích/độ bền/dung sai, không gửi G-code đến máy in thật.

### [Phase 11 Addendum — Portable Offline Virtual Slicing Lab, Local Adaptive Search, SQLite WAL & Air-Gapped 5-STL Pilot]
- **Ngày:** 2026-12-11
- **Mục tiêu:** Thay vì distributed coordinator/worker phụ thuộc mạng liên tục, xây dựng bộ thực nghiệm di động chạy độc lập hoàn toàn offline trên bất kỳ máy nào có Docker/Node 22, tái sử dụng 100% Shared Intelligence Core V2 (không viết optimizer riêng), đóng gói `experiment-package.zip` không chứa secrets, lưu SQLite WAL có khả năng phục hồi sau tắt máy/mất điện, hỗ trợ 3 mức retention (`MINIMAL`/`SELECTIVE`/`FULL`), xuất `experiment-results.zip` nhỏ gọn và import idempotent/transactional về PostgreSQL máy chính.
- **Đã thực hiện:**
  1. **Tái sử dụng Shared Intelligence Core & Adaptive Search (`slicer-worker/slice-runner.mjs`, `http-orca-worker.adapter.ts`, `optimization/adaptive-search.service.ts`, `offline-lab/shared-core-runtime.ts`):** Tách `runSliceJob()` dùng chung cho cả HTTP worker và `DirectOrcaCliAdapter` (`--network none`, 0 HTTP/socket); xây dựng `createStandaloneIntelligenceCore()` khởi tạo trực tiếp toàn bộ engine V2 không cần NestJS/PostgreSQL/mạng; triển khai `AdaptiveSearchService` (Round 0 baseline → Round 1 V2 advisors + community hypotheses → Round 2+ đột biến hướng Pareto, relief bottleneck từ time attribution, Local Fine Z và Pareto crossover).
  2. **Host Exporter & Transactional Importer (`experiment-package-exporter.service.ts`, `result-package-importer.service.ts`, `portable-zip.util.ts`, `offline-lab-contracts.ts`):** Đóng gói `experiment-package.zip` ghim chặt phiên bản engine/analyzer/optimizer/knowledge, chỉ lấy virtual experience thuộc `development`, quét đệ quy `assertNoSecretsInExport()` chặn tuyệt đối credentials/secrets và đóng dấu `checksums.sha256`. Host Importer xác thực schema + SHA-256 từng file + tương thích phiên bản + provenance + `physicalQcStatus === 'UNKNOWN'` + chống giả mạo split, lưu giao dịch `prisma.$transaction()` idempotent theo `reproducibilityKey`, cách ly bản ghi lỗi/xung đột vào `quarantine/` và không bao giờ ghi đè calibration/profile/knowledge.
  3. **SQLite WAL Store, Retention Engine, Compact Exporter & Standalone CLI (`sqlite-lab-store.ts`, `retention-manager.ts`, `compact-result-exporter.ts`, `offline-lab-runner.service.ts`, `offline-lab-cli.ts`):** Dùng `node:sqlite` (Node 22 native, `WAL` + `FULL` sync, 10 bảng trạng thái/snapshot/Pareto/checkpoint/artifact) tự phục hồi khi restart mà không chạy lại ứng viên đã commit; hỗ trợ `start`/`pause`/`resume`/`cancel`/`status`/`retention`/`export-results [--partial]`/`replay`/`serve-status`; khóa cứng không xóa artifact đang `analyzing`, chưa commit hoặc `failure_debug`; `experiment-results.zip` không đóng gói lại STL và khử trùng lặp snapshot theo content hash.
  4. **Portable Deployment Kit (`offline-lab/`):** `Dockerfile` (`printfarm-offline-slicing-lab:latest`, `985 MB`, Ubuntu 24.04 + OrcaSlicer 2.3.0 + Node 22 + Shared Core, 0 PostgreSQL), `docker-compose.yml` (`network_mode: "none"`), `start.bat`, `start.sh`, `export-offline-bundle.bat`, `export-offline-bundle.sh`, `lab-config.example.json`, `OFFLINE_SETUP.md`.
  5. **Kiểm thử sống 14/14 Acceptance Tests & Pilot 5 STL × 8 candidates (`phase11-offline-lab.spec.ts`, `phase11-offline-lab-acceptance.json`):** Chứng minh air-gap (`ifaces: ["lo"]`, `hostDbReachable: false`), dừng giữa batch ở 6 mẫu + xuất partial (`3.34 MB`) + resume trên container mới không cắt lại (`5/5` STL, `40` experiments = `35` unique effective + `5` `no_op`, `r0:5 / r1:21 / r2:14`), kiểm chứng `FULL` (`7.69 MB`) → `SELECTIVE` (`1.97 MB`) → `MINIMAL` (`38.4 KB`, giảm `99.5%`) + replay từ snapshot đã prune khớp bit-exact `normalizedToolpathHash` (`25.37g`, `190` layers), import vào `printfarm_v2_staging` (`40/40` imported, re-import `0/40` skipped `40`, `0` thay đổi bảng protected) và Experience RAG truy xuất `24/24` `development` với `0` rò rỉ `validation`/`held_out`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Chạy song song 2 model trong container `--network none`, `40` lượt cắt lớp thật hoàn tất ~3m35s; nén kết quả `MINIMAL` giảm 205×, `SELECTIVE` giảm 74.4%, `lab-state.sqlite` chỉ `1.39 MB`.
  - **Database & N+1:** Giao dịch ACID cả hai đầu (SQLite `BEGIN IMMEDIATE` ở offline lab và `prisma.$transaction()` ở host PostgreSQL); 0 thay đổi migration; production `printfarm` giữ nguyên 100%.
  - **Bảo mật & An toàn phần cứng:** Cô lập mạng cứng `--network none`, chặn secrets xuất gói, chặn giả mạo `physicalQcStatus`, chặn tự nâng virtual thành physical knowledge, không gửi G-code đến máy in thật.

### [Phase 10.6 — Slicing Performance Investigation, Time Attribution, Controlled Ablation, Local Fine Z Fix & Experiment Optimization Readiness]
- **Ngày:** 2026-12-10
- **Mục tiêu:** Điều tra khoa học nguyên nhân `V2 Baseline` trên Jesus 200mm mất `30,768s` (8h 33m) so với lịch sử (`Anycubic OEM 17,341s`, `System V1 0.20mm 17,048s`, `GPT-OPT-V1 20,262s`), triển khai Print Time Attribution Engine, chạy controlled ablation 11 nhóm trên 2 STL, sửa dứt điểm Local Fine Z trên OrcaSlicer 2.3.0 CLI, tách 3 quyền Community Hypothesis, chuẩn hóa Candidate Lifecycle 8 trạng thái + Pareto, và chuẩn bị RAG Provider Interfaces độc lập nhà cung cấp.
- **Phát hiện gốc & đã thực hiện:**
  1. **Root Cause & Machine Kinematics Fix (Task A & C — `http-orca-worker.adapter.ts`, `profile-builders.mjs`):** `HttpOrcaWorkerAdapter` trước đó chỉ gửi 4 khóa `machine`, khiến OrcaSlicer 2.3.0 rơi về động học mặc định Prusa i3 (`machine_max_acceleration_x/y = 1000`, `extruding = 1500`, `travel = 0`, `jerk_x/y = 10`, `jerk_z = 0.2`) bóp gia tốc Kobra X **10 lần**. Hợp nhất gói preset phần cứng `getBuiltInPresetsBundle(brand).machines` + giá trị mặc định theo hãng trong `profile-builders.mjs` đưa `V2 Baseline` từ **`30,768s → 18,880s`** (`-11,888s` / **`-38.6%`**), 4 chiến lược V2 giảm `-26%` đến `-32%`, và tổ hợp vật lý `combo_jesus_balanced_fast_safe` đạt **`16,852s / 101.37g`**. Replay sống trên OrcaSlicer Worker V2 xác nhận `GPT-OPT-V1` **`20,632s`** vs `20,262s` (`+1.83%`, lệch do xoay Z `+99.88°` từ `--orient 1`) và `System V1 0.20mm` **`17,588s / 117.15g`** vs `17,048s / 117.12g` (`+3.17%` thời gian, `+0.03g` khối lượng). Bác bỏ giả thuyết firmware dialect (`klipper` vs `marlin2` chỉ lệch `-0.5%`) và giả thuyết trần tốc độ danh định (`+0.1%`).
  2. **Print Time Attribution Engine (Task B — `print-time-attribution.service.ts`):** Phân tách thời gian theo 14 nhóm (`outerWall`..`otherOperations`) và 4 đại lượng tách biệt (`orcaMetadataEstimatedSec`, `naiveKinematicDFSec` không phải thời gian vật lý, `trapezoidalMotionModelSec`, `physicalPrintTimeSec: null`), báo cáo `unexplainedResidual` (`39.21% → 28.32%`) cùng 16 tín hiệu chẩn đoán.
  3. **Local Fine Z Effective Output Fix (Task D — `threemf-builder.mjs`, `candidate-evaluation.service.ts`, `headless-slicing.service.ts`):** Phát hiện OrcaSlicer 2.3.0 `_BBS_3MF_Importer` tra cứu `<object id="N">` trong `Metadata/layer_config_ranges.xml` theo chỉ mục `ModelObject` 1-based (`groupIdx + 1`), không phải `parentId` (`2`) hay `identifyId` (`101`). Sau khi sửa `threemf-builder.mjs`, rebuild Docker worker và vá bộ kiểm chứng reset `curIsObjectType` tại `;Z:` (tránh nhiễu lớp support-only), cắt lớp sống đạt `effective: true` trên cả Jesus `[145..200mm] -> 0.12mm` (**`1,183` object layers**, `[0.12]` trong vùng / `[0.20]` ngoài vùng, 0 rò rỉ) lẫn Mechanical Bracket `[26..38mm] -> 0.10mm` (**`250` object layers**, `[0.10]` trong vùng / `[0.20]` ngoài vùng); `tree(auto)` bị chặn pre-slice với trạng thái `UNSUPPORTED: ORCA_UNSUPPORTED_VARIABLE_LAYER_WITH_TREE_SUPPORT`.
  4. **Community Hypothesis Mode, Candidate Readiness & RAG Provider Interfaces (Task E, F, G, H):** Thêm `classifyKnowledgeUsagePermission()` 3 quyền (`advisory_only`, `eligible_for_virtual_hypothesis`, `eligible_for_reviewed_configuration_proposal`) và `generateKnowledgeHypothesisCandidates()` (thử nghiệm sống `overhang_3_4_speed=25mm/s`: `18,891s`, `+11s`, chặn `hardware_constraint` làm mục tiêu tối ưu); tạo `CandidateEvaluationService` phân loại 8 trạng thái lifecycle + bảo toàn tập Pareto 7 ứng viên trên 18 ứng viên hiệu lực duy nhất (loại `no_op`/`duplicate`/`unsupported`); tạo `rag-providers.ts` (`DualModeRagComparisonService` + rào chắn bảo mật LLM); thống nhất mẫu số `supportMassRatioDenominator = 'total_material_grams'` (`support + supportInterface`) trên `29/29` bundle sống, đánh dấu trung thực `M486` & `G3` là `unverifiedCommands` và giữ `physicalQcStatus = 'UNKNOWN'`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Toàn bộ đo đạc & time attribution chạy streaming file I/O trên G-code tới 84 MB; cắt lớp sống tạo 29 bundle + `.gcode.gz` lưu trong `docs/baselines/phase10_6-artifacts/` (`437.7 MB` / quota `3 GB`, tỷ lệ nén `~70%`).
  - **Database & N+1:** Tiếp tục chỉ sử dụng staging DB `printfarm_v2_staging` (0 thay đổi production `printfarm`); `DualModeRagComparisonService` chạy thật qua PostgreSQL GIN FTS (`227 ms` cold context).
  - **Bảo mật & An toàn phần cứng:** Không gửi G-code đến máy in thật; chặn tuyệt đối LLM sinh raw G-code / đụng credentials / điều khiển máy in; không hạ giới hạn an toàn phần cứng hay calibration; Backend `tsc --noEmit` PASS, `biome lint` (`198` files, `0` errors), `vitest` (`39/39` suites, `167/167` tests PASS), `nest build` PASS; Frontend `tsc --noEmit` PASS, `biome lint` (`0` errors), `vitest` (`12/12` files, `45/45` tests PASS), `vite build` PASS.

### [Phase 10.5 — Live Runtime Verification, Contract Consistency, 10-Axis Sensitivity & Live OrcaSlicer 2.3.0 Benchmark]
- **Ngày:** 2026-12-10
- **Mục tiêu:** Xác minh toàn bộ Intelligent Slicing Engine V2 hoạt động thật end-to-end trên hạ tầng sống (PostgreSQL 16.16 + Docker OrcaSlicer 2.3.0 Worker), thống nhất Single Source of Truth cho tri thức V1/V2, xử lý 9 điểm chưa nhất quán về contract, đánh giá độ nhạy 10 trục của Independent Evaluator, cắt lớp thật bộ benchmark V2 bằng OrcaSlicer 2.3.0 và chạy real experiment pilot 3 STL × 3–4 candidates lưu PostgreSQL.
- **Đã thực hiện & sửa lỗi phát hiện ở runtime thật:**
  1. **Live Infrastructure & NestJS DI (Task 1):** Backup `printfarm` production (giữ nguyên 100%), nhân bản `printfarm_v2_staging` (62 `PrintKnowledgeEntry`, 109 `SliceRecord`, 4 `Printer`, 19 `PrintJob`), chạy thành công `migration.sql` → `rollback.sql` → `migration.sql`; build lại Docker `printfarm-slicer-worker` (OrcaSlicer 2.3.0, giới hạn payload `150 MB`, timeout `300s`); phát hiện & vá lỗi DI crash lúc khởi động trên `HttpOrcaWorkerAdapter` (constructor `opts?` không có `@Optional()`) và tách `SlicingIntelligenceModule` khỏi `RentalsModule` (tự cấp `GcodeValidatorService`, không mở socket máy in LAN).
  2. **End-to-End Integration (Task 2):** Nối `SlicingIntelligenceModule` vào `PrintConfigController`/`PrintConfigService` (`POST /api/print-config/analyze-stl`, `POST /api/print-config/analyze-gcode` trả cả `report` đánh dấu `evaluatorRole: 'legacy_ui_diagnostic_only'` lẫn `intelligenceV2` chạy canonical V2 services) và hiển thị V2 Evaluation + opt-in Candidate Proposals trên `SlicerStudioView.tsx` / `SlicerPreviewHud.tsx`.
  3. **Knowledge V1/V2 Governance & Live RAG (Task 3 & 4):** Khóa Single Source of Truth về `KNOWLEDGE_SCHEMA.md` + `KNOWLEDGE_EVIDENCE_POLICY.md` (`KNOWLEDGE_SPEC_V1.md` là Compatibility Layer) qua `knowledge-v1-v2-bridge.ts` & `KnowledgeGovernanceService` trên `DatasetService`; sửa 3 lỗi thực địa trên DB 62 dòng thật (PostgreSQL GIN FTS `websearch_to_tsquery` AND → disjunctive `to_tsquery` + `ts_rank_cd`, chuẩn hóa `kobra-x`/`Kobra X`/`kobra_x`, bảo toàn material family khi có multi-material). Benchmark 8 truy vấn có nhãn trên DB thật (`phase10_5-live-rag-eval.json`): `Precision@3 = 0.417`, `Recall@5 = 0.813`, `MRR = 0.875`, latency `5.8 ms`, 10/10 case (bao gồm chặn prompt injection & offline fallback khi không có AI/Embedding API key trong `.env`).
  4. **9 Contract Consistency Fixes & 10-Axis Sensitivity (Task 5 & 6):** Phân tách `recommendedLineWidthRangeMm` (`0.9–1.4×`) vs `hardValidationLineWidthRangeMm` (`0.85–1.6×`); 7-axis Pareto constraint gating; `exposedSlopeLayers` đo full-res trước decimation; RAG `evaluationMode` khóa cứng `validation` & `held_out`; `PrinterTunedProfile` scope theo printer + nozzle + filament identity; `topologySkippedReason` + provenance trên mesh lớn; bất biến layer count (`object + supportOnly + nonObjectNonSupport === total`); genuine streaming file I/O `measureFileStream()` (`ioMode: 'file_stream_io'`); nâng giới hạn payload (`160 MB` API / `150 MB` worker / `140 MB` Zod); kiểm chứng 10 trục sensitivity trong `phase10_5-contracts-sensitivity.spec.ts`.
  5. **Live V2 OrcaSlicer 2.3.0 Benchmark (Task 7):** Phát hiện & vá lỗi `FunctionalAdvisorsService` để tri thức `community` / `hardware_constraint` không tự ghi đè thông số cốt lõi (`layer_height=0.12`, `default_acceleration=20000`) và tách rõ `reliability_conservative`. Cắt lớp thật 9 candidate trên Jesus 200mm (7 candidate gồm A/B kiểm soát `0.20mm` + `.3mf` local Z-band) và Mechanical Overhang Bracket (2 candidate), xuất đầy đủ `.gcode.gz` + `.bundle.json` + `phase10_5-v2-live-slicing-benchmark.json`; ghi nhận trung thực giới hạn OrcaSlicer CLI `.3mf` `layer_config_ranges.xml` khi `--load-settings process.json` ghi đè `layer_height` và việc không có file Bishop STL trong workspace.
  6. **Small Real Experiment Pilot (Task 8):** Phát hiện & vá lỗ hổng pre-slice safety (`HeadlessSlicingService` nay chặn cứng cả vi phạm `hardware_absolute_limit` mang mức `clamp` như `360°C > 300°C`); chạy thật 3 STL × 3–4 candidate (10 lượt: 9 thành công + 1 bị chặn an toàn & vẫn lưu `sliceFailureReason`) vào PostgreSQL `printfarm_v2_staging` (`phase10_5-real-pilot-report.json`), chứng minh 9/9 SHA-256 artifact khớp đĩa, 10/10 `physicalQcStatus = 'UNKNOWN'`, dedup thành công, phân biệt raw `gcodeSha256` (khác timestamp) vs `normalizedToolpathHash` trùng khớp 100% + 8/8 metric giống tuyệt đối, RAG chỉ lấy 6/6 `development` và chặn 3/3 `held_out`, 0 tác động phụ lên Farm Queue/Studio/Calibration.
- **Audit 3 chiều:**
  - **Hiệu suất:** Genuine file-stream I/O trên G-code 84 MB, GIN FTS DB query `5.8 ms`, G-code gzip tiết kiệm `~70%` dung lượng đĩa.
  - **Database & N+1:** Đã kiểm chứng migration + rollback trên staging clone 62 rows; 3 SQL query cố định/lượt RAG; production `printfarm` chưa bị sửa đổi.
  - **Bảo mật & An toàn phần cứng:** Đóng kín pre-slice `hardware_absolute_limit`, prompt-injection sanitization, và tách tuyệt đối khỏi điều khiển máy in thật.

### [FarmLoop Auto-Eject Preprocessor, Multi-Loop Engine & Camera Dirty-Bed Vision Analyzer]
- **Ngày:** 2026-12-07
- **Mục tiêu:** Kế thừa cơ chế đẩy mẫu bằng đầu in của FarmLoop (làm nguội bàn, tinh chỉnh lớp đáy `Bed Temp`/`Z-Offset`/`Bottom Surface Flow`, quét đẩy an toàn đa làn X, lặp 1–99 vòng, đóng gói lại `.gcode.3mf` + MD5), đồng thời bổ sung **Camera Dirty-Bed Vision Analyzer** (chụp ảnh camera soi chỗ còn dơ trên tấm PEI bằng Homography 4 góc + bù sáng, sinh G-code quét dọn đúng tọa độ vật cản + chặn kẹt `maxResweepAttempts=2`) và tích hợp Live Auto-Eject vào `QueueService`.
- **Đã thực hiện:**
  - **Prisma Schema ([schema.prisma](../prisma/schema.prisma)):** Thêm `EjectionProfile` (`EjectionStage`, `DetachmentMode`, `CooldownType`), mở rộng `Printer` (`autoEjectEnabled`, `ejectionProfileId`, `bedClearPolicy`, `bedVisionCalibrationJson`) và `PrintJob` (`loopTarget`, `loopCompleted`, `loopMode`, `ejectionProfileId`, `loopGroupId`).
  - **FarmLoop Core Engine (`src/farmloop/`):**
    - [printer-ejection-kinematics.ts](../src/farmloop/printer-ejection-kinematics.ts): Vùng an toàn XY, keep-out zones (cần cắt nhựa Bambu P/X, máng thải Kobra X, purge line Elegoo CC), tính toán làn đẩy & cảnh báo rủi ro (`< 3mm` mỏng, Brim/Raft, diện tích lớn, giới hạn Stage 1).
    - [threemf-archive.util.ts](../src/farmloop/threemf-archive.util.ts): Giải nén & đóng gói lại `.gcode.3mf` kèm zip-bomb guard và tính lại MD5 `Metadata/plate_1.gcode.md5`.
    - [gcode-section-parser.util.ts](../src/farmloop/gcode-section-parser.util.ts) & [gcode-tuning-rewriter.util.ts](../src/farmloop/gcode-tuning-rewriter.util.ts): Tách Header/Start/Body/End, ghi đè `Bed Temp`, tiêm Z-offset đúng dialect (`SET_GCODE_OFFSET`, `G29.1`, `M290`) và scale `Bottom Surface Flow` chuẩn xác trên cả `M82` lẫn `M83` mà không làm lệch retract.
    - [detachment-gcode-builder.util.ts](../src/farmloop/detachment-gcode-builder.util.ts): Chuỗi làm nguội lạnh đầu phun (`M104 S0` + `TEMPERATURE_WAIT` / `M190 S` + dwell bù Bambu / `M190 R` Anycubic), 5 bước quét đẩy gia tốc thấp (`M204 S800`, `pushHeightMm >= 2.0mm`), Dry-Run 0°C và Targeted Re-Sweep.
    - [bed-vision-analyzer.util.ts](../src/farmloop/bed-vision-analyzer.util.ts) & [bed-vision.service.ts](../src/farmloop/bed-vision.service.ts): Giải Homography 8×8, giải mã JPEG qua `jpeg-js`, lưới `16×16` chuẩn hóa phơi sáng + clustering BFS phát hiện cụm vật cản quy đổi ra mm thực, `evaluateDebrisMotion()` chống đâm lặp vào mẫu kẹt cứng, và kiểm tra an toàn nhiệt/trạng thái trước khi chạy lại.
    - [farmloop-presets.service.ts](../src/farmloop/farmloop-presets.service.ts), [farmloop-processor.service.ts](../src/farmloop/farmloop-processor.service.ts), [farmloop.controller.ts](../src/farmloop/farmloop.controller.ts), [queue.service.ts](../src/queue/queue.service.ts), [printers.service.ts](../src/printers/printers.service.ts).
  - **Frontend Studio (`frontend/src/components/farmloop/`):** `FarmLoopStudioView`, `EjectionPathVisualizer` (2D top-down + side Z-elevation + hoạt ảnh chạy thử), `BedVisionLabPanel` (kéo 4 góc PEI + upload ảnh test offline + quét & xem G-code mục tiêu), `FarmLoopSettingsPanel`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Xử lý G-code/3MF giới hạn stream bộ nhớ + zip-bomb cap (`250MB` uncompressed), vision grid `16×16` (`3×3` sub-sample) xử lý nhanh `< 50ms` không nghẽn event-loop; UI lazy-load `FarmLoopStudioView` tách chunk riêng (`50.4 kB`).
  - **Database & N+1:** Seed preset bằng `upsert`, truy vấn `Printer`/`PrintJob` dùng `select` thu gọn và index mới (`[ejectionProfileId]`, `[loopGroupId]`, `[brand, model, materialCode]`); chưa chạy `npx prisma db push` do PostgreSQL `:6432` không bật tại thời điểm verify.
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `pushHeightMm >= 2.0mm`, chặn mẫu `< 3.0mm`, tắt toàn bộ nhiệt trước khi đẩy, Dry-Run 0°C, toàn bộ đầu ra G-code đi qua `GcodeValidatorService`, giới hạn tối đa 2 lần re-sweep camera + kiểm tra dịch chuyển tâm/diện tích chống đâm lặp; `tsc --noEmit` PASS, `biome lint` **144 files, 0 errors, 0 warnings**, `vitest` **24/24 suites (97/97 tests) PASS**, `nest build` PASS.

### [Red-Team Auth & API Security Hardening (Live DB Guard, Instant WS Revocation, Strict Isolated Endpoints)]
- **Ngày:** 2026-12-06
- **Mục tiêu bảo mật:** Kiểm tra red-team toàn bộ lớp API/Guard/WebSocket để đảm bảo mọi giới hạn hiển thị trên UI (khóa vai trò khách thuê, tách tài khoản hệ thống vs khách, khóa tài khoản / hạ quyền) đều bị chặn tuyệt đối ở tầng Backend dù kẻ tấn công gọi thẳng API bằng `curl` hoặc giữ lại JWT cũ.
- **Đã phát hiện & vá triệt để:**
  1. **Vá lỗ hổng JWT cũ vượt rào khóa/hạ quyền ([auth.guard.ts](../src/auth/auth.guard.ts), [farm-ws.gateway.ts](../src/ws/farm-ws.gateway.ts)):**
     - `AuthGuard` giờ truy vấn sống `isActive` & `role` từ PostgreSQL theo khóa chính `id` trên mọi request xác thực → tài khoản bị khóa lập tức bị chặn `401 Unauthorized`, Admin bị hạ quyền lập tức mất quyền `@Roles('admin')` (`403 Forbidden`) mà không phải đợi JWT hết hạn.
     - `FarmWsGateway` kiểm tra sống DB khi bắt tay `/ws` và lắng nghe `auth.onAccessChanged()` để **đóng ngay lập tức (`4003`) mọi WebSocket đang mở** khi tài khoản bị khóa hoặc đổi vai trò.
  2. **Tách API riêng biệt & bật `.strict()` cho toàn bộ schema Zod ([auth.controller.ts](../src/auth/auth.controller.ts), [auth.service.ts](../src/auth/auth.service.ts)):**
     - Tách riêng 6 endpoint: `GET/POST/PATCH /api/auth/users/system` (chỉ chấp nhận `admin | operator`, chặn `403` nếu mục tiêu là khách) và `GET/POST/PATCH /api/auth/users/customers` (**schema `.strict()` hoàn toàn không tồn tại trường `role`**, luôn khóa `role = 'renter'` ở server → bất kỳ payload nào cố nhét `{ "role": "admin" }` đều bị từ chối `400 Bad Request`, và chặn `403` nếu nhắm vào nhân sự).
     - Bật `.strict()` trên `PATCH /api/auth/me`, `POST /api/auth/change-password`, `POST /api/auth/users`, `PATCH /api/auth/users/:id` (loại bỏ `'renter'` khỏi enum `role` trên `PATCH /api/auth/users/:id` và từ chối `403` nếu có bất kỳ trường `role` nào gửi vào tài khoản khách).
  3. **Khóa ràng buộc phiên thuê ([rentals.service.ts](../src/rentals/rentals.service.ts)):** `POST /api/rentals` bắt buộc `renter.isActive && renter.role === 'renter'`.
  4. **Kiểm thử Red-Team ([auth.service.spec.ts](../src/auth/auth.service.spec.ts)):** 5 bộ test bao phủ mass-assignment trên `/me`, tiêm `role` vào `/users/customers`, vượt biên giữa `/users/system` ↔ `/users/customers`, sự kiện cắt WS, và kiểm thử trực tiếp `AuthGuard` với JWT bị khóa / Admin bị hạ quyền.
- **Audit 3 chiều:**
  - **Hiệu suất:** Truy vấn kiểm tra sống trong `AuthGuard` đi theo PK `id` (`< 1ms` trên PostgreSQL local).
  - **Database & N+1:** 0 truy vấn N+1, 0 thay đổi migration.
  - **Bảo mật & An toàn phần cứng:** Đóng kín cả 4 vector vượt rào API/JWT/WS/Rental; `tsc --noEmit` PASS, `biome lint` **128 files, 0 errors, 0 warnings**, `vitest` **22/22 suites (84/84 tests) PASS**, `nest build` PASS.

### [Self-Service Account Profile, Password Change & Admin Member Management APIs]
- **Ngày:** 2026-12-06
- **Mục tiêu:** Bổ sung đầy đủ API cho trang Trang cá nhân & Cài đặt tài khoản (`AccountSettingsView`), cho phép mọi người dùng cập nhật tên/email, đổi mật khẩu an toàn và cho Admin quản trị tài khoản thành viên.
- **Đã thực hiện:**
  - Nâng cấp [auth.service.ts](../src/auth/auth.service.ts) & [auth.controller.ts](../src/auth/auth.controller.ts):
    - `GET /api/auth/me`: đọc trực tiếp từ PostgreSQL (`SAFE_USER_SELECT` + `createdAt`, `updatedAt`) thay vì claim JWT tĩnh, từ chối tài khoản bị vô hiệu hóa (`401`).
    - `PATCH /api/auth/me`: kiểm tra Zod, kiểm tra trùng email (`409 Conflict`), cập nhật `name`/`email` và **cấp lại JWT `accessToken` mới** chứa claim cập nhật ngay lập tức.
    - `POST /api/auth/change-password` (`@RateLimit(8, 60_000)`): xác thực `currentPassword` bằng `verifyPassword` (`scrypt`), chặn mật khẩu mới trùng mật khẩu cũ, băm và lưu `passwordHash` mới.
    - `PATCH /api/auth/users/:id` (`@Roles('admin')`): đổi vai trò/trạng thái kích hoạt cho thành viên, **chặn tuyệt đối Admin tự khóa hoặc tự hạ quyền chính mình, đồng thời khóa cứng vai trò tài khoản khách (`renter`) không cho nâng quyền lên nội bộ và không cho hạ nhân sự hệ thống thành tài khoản khách (`403 Forbidden`)**.
  - Thêm 4 unit test trong [auth.service.spec.ts](../src/auth/auth.service.spec.ts).
- **Audit 3 chiều:**
  - **Hiệu suất:** Truy vấn khóa chính / khóa duy nhất `id` & `email` (có unique index), 0 truy vấn thừa.
  - **Database & N+1:** Tận dụng nguyên bảng `User` hiện có, không phát sinh migration phá vỡ cấu trúc.
  - **Bảo mật & An toàn phần cứng:** Rate-limit riêng cho đổi mật khẩu, `SAFE_USER_SELECT` tuyệt đối không bao giờ rò `passwordHash`, khóa tự hạ quyền/tự khóa Admin; `tsc --noEmit` PASS, `biome lint` **128 files, 0 errors, 0 warnings**, `vitest` **22/22 suites (83/83 tests) PASS**, `nest build` PASS.

### [Multi-Brand File & Symbol Standardization + Extensible Brand Preset Pack Registry]
- **Ngày:** 2026-12-06
- **Mục tiêu kiến trúc:** Rà soát toàn bộ các file đặt tên theo hãng/model đơn lẻ (`elegoo-*`, `anycubic-kobra-x-*`, `bambu-a1.*`) để tách bạch tuyệt đối giữa **module nghiệp vụ dùng chung đa hãng** và **gói preset/driver riêng từng hãng** theo cùng một hợp đồng kế thừa thống nhất, giúp mở rộng hãng mới (Creality, Prusa, Qidi…) mà không phải sửa service trung tâm.
- **Đã thực hiện:**
  - **Chuẩn hóa Schema dùng chung & Brand Preset Pack Registry ([data/slicer-schema.json](../src/print-config/data/slicer-schema.json), [data/presets/preset.types.ts](../src/print-config/data/presets/preset.types.ts), [data/presets/elegoo.presets.ts](../src/print-config/data/presets/elegoo.presets.ts), [data/presets/anycubic.presets.ts](../src/print-config/data/presets/anycubic.presets.ts), [data/presets/bambu.presets.ts](../src/print-config/data/presets/bambu.presets.ts), [data/presets/index.ts](../src/print-config/data/presets/index.ts)):**
    - Đổi tên schema FFF 531 thông số dùng chung từ `elegoo-slicer-schema.json` → `slicer-schema.json`.
    - Chuẩn hóa toàn bộ preset gốc của 3 hãng vào cùng hợp đồng `BrandPresetPack<B>` / `createBrandPresetPack(...)` (`elegoo.presets.json` + `elegoo.presets.ts`, `anycubic.presets.ts` thay `anycubic-kobra-x-presets.ts`, `bambu.presets.ts` thay `bambu-presets.ts`), loại bỏ toàn bộ kiểu lặp `Anycubic*Preset` / `Bambu*Preset`.
    - Tinh gọn [print-config.service.ts](../src/print-config/print-config.service.ts) (`-54` dòng): thay hoàn toàn đoạn lọc tên bằng chuỗi (`includes('kobra')` / `includes('bambu')`) bằng `getBuiltInPresetsBundle(brand)` từ Registry; cập nhật [nest-cli.json](../nest-cli.json) sang `"print-config/data/**/*.json"` để `nest build` đóng gói đủ JSON lồng thư mục vào `dist/`.
  - **Chuẩn hóa Driver Bambu đa dòng ([bambu-lan.driver.ts](../src/adapters/bambu/drivers/bambu-lan.driver.ts), [bambu.adapter.ts](../src/adapters/bambu/bambu.adapter.ts)):**
    - Đổi `adapters/bambu/drivers/a1/bambu-a1.driver.ts` (`BambuA1Driver`) → `adapters/bambu/drivers/bambu-lan.driver.ts` (`BambuLanDriver`) phản ánh đúng nghiệp vụ driver LAN dùng chung cho toàn bộ 16 model Bambu Lab (A/P/X/H series), giữ nguyên các driver đặc thù theo model thật (`elegoo/drivers/cc1/`, `elegoo/drivers/cc2/`, `anycubic/drivers/kobra-x/`).
  - Bổ sung kiểm thử cho `getBuiltInPresetsBundle()` theo hãng trong [print-config.spec.ts](../src/print-config/print-config.spec.ts).
- **Audit 3 chiều:**
  - **Hiệu suất:** `elegoo.presets.json` được lazy-load & cache 1 lần trong bộ nhớ; 0 vòng lặp lọc chuỗi thừa ở runtime.
  - **Database & N+1:** Không thay đổi schema DB hay truy vấn Prisma, giữ nguyên 100% contract REST API.
  - **Bảo mật & An toàn phần cứng:** Không thay đổi logic điều khiển vật lý hay kết nối LAN; xác nhận `dist/print-config/data/slicer-schema.json` & `dist/print-config/data/presets/elegoo.presets.json` xuất đầy đủ khi `nest build`; `tsc --noEmit` PASS, `biome lint` **127 files, 0 errors, 0 warnings**, `vitest` **21/21 suites (79/79 tests) PASS**, `nest build` PASS.

### [Knowledge Standard v1, Controlled Vocabulary, Batch Spec Import & AI Agent Ingestion Tools]
- **Ngày:** 2026-12-06
- **Mục tiêu kiến trúc:** Giải quyết triệt để tình trạng Kho Tri thức thiếu quy chuẩn và khó nạp tay bằng **1 chuẩn thống nhất dùng chung** (`Knowledge Spec v1.0`) giữa Web UI, 3-Tier Engine (`knowledge-advisor.util.ts`) và AI Agent (`/api/agent/tools`), kèm luồng nạp AI/Import bắt buộc đi qua hàng **Chờ duyệt (`unverified`)**.
- **Đã thực hiện:**
  - Tạo module thuần Single Source of Truth [knowledge-spec.ts](../src/dataset/knowledge-spec.ts) (+ 4 unit tests [knowledge-spec.spec.ts](../src/dataset/knowledge-spec.spec.ts)) và tài liệu đặc tả [KNOWLEDGE_SPEC_V1.md](./KNOWLEDGE_SPEC_V1.md):
    - Định nghĩa **4 khuôn mẫu chuẩn** (`filament_spec`, `machine_profile`, `troubleshooting`, `quick_note`), **Từ điển kiểm soát** cho Hãng, 14 Dòng máy (kèm cờ buồng kín / Aux fan / đầu phun zin), 14 Vật liệu chuẩn (kèm cờ mài mòn / buồng kín / cấm AMS), và 38 khóa thông số đồng bộ 1:1 với `TUNABLE_PARAM_REGISTRY`.
    - Bộ chuẩn hóa alias & kiểm tra an toàn (`normalizeKnowledgeDraft`): tự chuẩn hóa lỗi gõ phổ biến (`Kobra X → kobra-x`, `PLA Dạ Quang → PLA-GLOW`, `nozzle_temp → nozzle_temperature`), tự suy ra hãng từ model, cảnh báo khóa lạ / giá trị vượt ngưỡng / xung đột ABS-ASA trên máy khung hở.
    - Bộ parse gói trao đổi (`parseKnowledgeImportPayload`) hỗ trợ cả **JSON Spec v1** và **Markdown + YAML Frontmatter** (đơn bài hoặc nhiều bài ngăn bằng `===`).
  - Mở rộng [dataset.constants.ts](../src/dataset/dataset.constants.ts), [dataset.service.ts](../src/dataset/dataset.service.ts) & [dataset.controller.ts](../src/dataset/dataset.controller.ts):
    - `GET /api/dataset/knowledge/schema`: cấp phát động toàn bộ từ điển & khuôn mẫu Spec v1 cho Frontend.
    - `POST /api/dataset/knowledge/import`: hỗ trợ `dryRun: true` (xem trước, bắt trùng DB bằng 1 batch query duy nhất không N+1, liệt kê cảnh báo) và `dryRun: false` (nạp sạch theo `onDuplicate: skip | update_draft | create_new`, **tuyệt đối không ghi đè bài đã xác thực**).
    - `PATCH /api/dataset/knowledge/:id/trust`: chuyển trạng thái tin cậy `unverified ↔ community ↔ factory_verified` 1 chạm kèm dấu thời gian duyệt.
    - Nâng cấp `GET /api/dataset/knowledge` & `GET /api/dataset/stats` trả kèm `trustCounts`, `pendingKnowledgeCount`, `template`, `isAiGenerated`, `paramCount`, `hardwareFlags`.
  - Mở rộng cổng AI Function Calling [agent-tools.catalog.ts](../src/agent-tools/agent-tools.catalog.ts), [agent-tools.service.ts](../src/agent-tools/agent-tools.service.ts) & [agent-tools.spec.ts](../src/agent-tools/agent-tools.spec.ts) lên **16 tools**:
    - `get_knowledge_spec` (`read_only`): AI lấy đúng từ điển chuẩn trước khi trích xuất PDF / ảnh bảng nhựa / video.
    - `propose_knowledge_entry` (`vision_annotator`): AI đề xuất 1–25 bài chuẩn Spec v1, **khóa cứng `trustLevel = "unverified"`** (AI không bao giờ tự xác thực lên `factory_verified`) và bảo vệ tuyệt đối bài đã duyệt.
- **Audit 3 chiều:**
  - **Hiệu suất:** `listKnowledge` gom đủ `count` + `groupBy(entryType)` + `groupBy(trustLevel)` + `findMany` trong 1 lượt `Promise.all`; `importKnowledge` kiểm tra trùng tiêu đề bằng 1 batch query `title: { in: validTitles }`.
  - **Database & N+1:** 0 truy vấn N+1, 0 thay đổi migration phá vỡ bảng cũ (tương thích 100% với 16 bài hiện có).
  - **Bảo mật & An toàn phần cứng:** Cưỡng chế `forceUnverified: true` & khóa ghi đè bài `factory_verified`/`community` với mọi nguồn AI/Import; validate chặt qua Zod (`rawText <= 500KB`, `<= 50` bài UI / `<= 25` bài AI); `tsc --noEmit` PASS, `biome lint` **123 files, 0 errors, 0 warnings**, `vitest` **21/21 suites (79/79 tests) PASS**, `nest build` PASS.

### [Modular Signal-Driven Surface Refinement Strategy Advisor (Local 0.10mm Z-Bands & 30° Statue Reorient)]
- **Ngày:** 2026-12-05
- **Mục tiêu kiến trúc:** Tích hợp 2 chiến lược trị vân bậc thang trên tượng cong (theo mẫu in thật & Tony Swift Tập 127/135) nhưng **giữ chặt biên module độc lập** — các module chỉ trao đổi qua gói tín hiệu chỉ đọc (Advisory Signal Packets), tuyệt đối không query thẳng DB hay raw map thông số của nhau, mọi patch bắt buộc đi qua Hardware Safety Gate & brand filter.
- **Đã thực hiện:**
  - Tạo module thuần độc lập [refinement-strategy-advisor.ts](../src/print-config/refinement-strategy-advisor.ts) + 5 unit tests [refinement-strategy-advisor.spec.ts](../src/print-config/refinement-strategy-advisor.spec.ts):
    - **0 import Prisma/DB**, **0 nhận raw `process`/`filament`/`machine` map** — chỉ nhận `SurfaceDiagnosticSignals`, `KnowledgeAdvisorySignals`, `SceneOrientationSignals`, `MachineEnvelope` và `BrandSchemaFilterSignal`.
    - **Chiến lược A (`local_fine_z_bands` — Mịn cục bộ `0.10mm` vùng dốc):** Tự tính lớp mỏng cục bộ bằng nửa lớp nền (`clamp(0.5 × layerHeight, minLayerH, maxLayerH)`), gắn `layer_height` cục bộ + `7` vòng đồng tâm CHỈ trên các dải Z cong (`exposedTopZones`); minh bạch đề xuất đổi Support `tree(auto) → normal(auto)` + `support_style: snug` **chỉ khi** Tree Support đang khóa lớp biến thiên (và bỏ qua nếu đang dùng Normal Support), kèm trích dẫn tri thức chỉ đọc.
    - **Chiến lược B (`tilt_statue_reorient` — Nghiêng ngửa `30°` tối ưu tượng):** Kiểm tra vật lý kích thước sau xoay `30°` so với `buildVolumeMm` (tự chặn nếu vượt khổ bàn in như A1 mini), xuất `transformIntent` khai báo (`axis: 'x', angleDeg: -30, alternateAngleDeg: 30, dropToBed: true, clearAiHeightRanges: true`) cùng patch an toàn `support_on_build_plate_only: true` và `brim_type: outer_only` + `brim_width: 6mm` (loại bỏ hoàn toàn patch thừa/no-op).
  - Mở rộng [gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts) & [print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts) (`supportStyle`, `supportOnBuildPlateOnly`, `brimType`, `support_threshold_angle` trong Hardware Safety Gate, trường `refinementStrategies` trên `PrintQualityReport` & `AgentDiagnosticSnapshot`).
  - Nối bộ điều phối duy nhất [print-config.service.ts](../src/print-config/print-config.service.ts) (validate `sceneContext` bằng Zod, rút tín hiệu chỉ đọc từ Module A/B rồi cấp cho Module D) và mở rộng cổng AI Function Calling [agent-tools.catalog.ts](../src/agent-tools/agent-tools.catalog.ts), [agent-tools.service.ts](../src/agent-tools/agent-tools.service.ts) & [agent-tools.spec.ts](../src/agent-tools/agent-tools.spec.ts).
- **Audit 3 chiều:**
  - **Hiệu suất:** Chiến lược thuần CPU chạy `< 0.5ms` trên signal snapshot có sẵn, 0 lượt quét G-code thừa.
  - **Database & N+1:** 0 truy vấn DB phát sinh thêm (tận dụng hoàn toàn dữ liệu đã nạp của Orchestrator).
  - **Bảo mật & An toàn phần cứng:** `sceneContext` được kiểm chặt qua Zod (`objectCount ∈ [1,64]`, `maxTiltDeg ∈ [0,180]`, `buildVolumeMm ∈ [80,1000]`); mọi patch đi qua `clampPatchToMachineEnvelope` + `BrandSchemaFilter`; chặn nghiêng tượng nếu vượt kích thước bàn in; `tsc --noEmit` PASS, `biome lint` **121 files, 0 errors, 0 warnings**, `vitest` **20/20 suites (74/74 tests) PASS**, `nest build` PASS.

### [Fix 3MF Z-Band Leakage (`subtype="modifier_part"` Z-Slab) & Reclaim ~1 Hour Print Time in `Nhanh & Mịn`]
- **Ngày:** 2026-12-05
- **Nguyên nhân gốc (kiểm chứng trực tiếp bằng profiler trên `sl_1796449304812_eceb36fd.gcode.gz`):**
  1. **Rò rỉ `wall_loops = 7` ra toàn bộ mô hình (`Z = 0..99 mm`):** Expat XML parser của OrcaSlicer trên `Metadata/model_settings.config` bỏ qua thẻ `<layer_ranges><layer_range>` không xác định và áp `<metadata key="wall_loops" value="7"/>` lên **cả đối tượng** (`Z=5mm, 20mm, 30mm, 70mm, 85mm` đều bị đẩy thành 7 vòng vỏ → `Inner wall` tăng vọt từ `12.6m → 44.5m`, tốn `38.69g` và `2h 29m`).
  2. **Chế độ `Nhanh & Mịn` (`balanced`) trước đó hạ toàn thân `0.20 → 0.16mm` và tăng `5` vòng vỏ toàn thân**, làm lãng phí ~35–45 phút in & ~10g nhựa trên 95% thân tượng thẳng đứng vốn không hề lỗi.
  3. **2 cảnh báo tự mâu thuẫn sau khi tối ưu:** `stair_stepping` đòi đổi ngược `wall_generator: classic → arachne` trên `organic_curved` và `pinhole_flow` đòi tăng nhiệt `203 → 208°C` khi đang bật chống tơ Support.
- **Đã thực hiện:**
  - Nâng cấp [threemf-builder.mjs](../slicer-worker/threemf-builder.mjs): gỡ bỏ hoàn toàn thẻ `<layer_ranges>` gây rò rỉ trong `Metadata/model_settings.config`, thay bằng **hộp lưới `subtype="modifier_part"` kín nước cắt đúng lát `Z ∈ [minZ, maxZ]`** gắn trong cùng `<object>` (8 đỉnh, 12 tam giác outward-CCW) để mọi tham số cục bộ (`wall_loops: 7`, `only_one_wall_top: false`, `precise_outer_wall: false`, `top_surface_pattern: concentric`, `internal_solid_infill_pattern: concentric`, `infill_wall_overlap: 30%`, `top_surface_speed: 40`) **chỉ có hiệu lực đúng dải Z `~4 mm` bị dốc** và tuyệt đối không tràn ra 95% thân tượng còn lại; chỉ giữ `Metadata/layer_config_ranges.xml` cho `layer_height` / `extruder`.
  - Tối ưu lại ngân sách thời gian trong [print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts):
    - **`Nhanh & Mịn` (`balanced`):** Giữ nhanh **`0.20mm` + `3` vòng vỏ toàn thân** + `infill_combination` + `10% cubic` + khôi phục tốc vỏ ngoài `120–135 mm/s` (nếu trước đó đang bị ghìm `60 mm/s` từ chế độ Bóng), giao toàn bộ phần gia cố 7 vỏ cho hộp `modifier_part` đúng lát Z lỗi → rút ~45–60 phút so với `2h 29m` (ngang hoặc nhanh hơn bản gốc `1h 33m`!).
    - **`Mịn 0.16` (`ultra_fine`):** Giữ `0.16mm` cho tượng cao `>70mm` + `4` vòng vỏ toàn thân + 7 vỏ cục bộ vùng Z.
    - Loại bỏ hoàn toàn 2 cảnh báo tự mâu thuẫn (`stair_stepping` không đòi `arachne` trên `organic_curved` ít Gap infill; `pinhole_flow` đồng bộ mục tiêu `203°C` khi có Support dày).
- **Audit 3 chiều:**
  - **Hiệu suất:** Tiết kiệm ~10–14g nhựa và ~45–60 phút thời gian in trên tượng Bishop; 12 tam giác hộp modifier thêm `< 1 KB` vào `.3mf`.
  - **Database & N+1:** Không thay đổi truy vấn DB.
  - **Bảo mật & An toàn phần cứng:** Đã kiểm chứng ZIP `.3mf` đầu ra có đúng `subtype="modifier_part"` + tọa độ Z `56.0000..60.8000` và `0` thẻ `<layer_ranges>` rò rỉ trong `model_settings.config`; `tsc --noEmit` PASS, `biome lint` **119 files, 0 errors, 0 warnings**, `vitest` **19/19 suites (69/69 tests) PASS**, `nest build` PASS.

### [Fix Curved-Slope Inter-Wall Pitting (`precise_outer_wall`, Classic Walls, 7-Wall Z-Band) & OrcaSlicer 3MF `layer_config_ranges.xml`]
- **Ngày:** 2026-12-05
- **Nguyên nhân gốc (kiểm chứng trên file thực tế `sl_1796444781647_cfa03af3.gcode.gz`):**
  1. `threemf-builder.mjs` chỉ ghi `<layer_ranges>` trong `Metadata/model_settings.config`, bỏ qua **`Metadata/layer_config_ranges.xml`** nên OrcaSlicer hoàn toàn không áp dụng modifier vùng Z (`wall_loops` giữ nguyên `4` thay vì tăng lên ở tay tượng).
  2. `synthesizeOptimizationPatches()` bật `precise_outer_wall = true` (hạ chồng mép vỏ ngoài–vỏ trong từ `25% → 0%`) và ép `wall_generator = arachne` (giãn nét vỏ trong lên `0.55–0.65mm` tạo khe rộng `0.83–0.91mm`) trên mô hình tượng cong, làm hở khe vỏ & lộ lõi đặc.
  3. Tại đỉnh giao cổ tay `Z = 56.84mm` có mặt phẳng ngang rộng `4.3mm` (`ΔY = 2.97mm` ở `Z = 58.12mm`), `4` vòng vỏ (`3.52mm`) chưa phủ hết nên vẫn còn 1 chấm tròn `Top surface`; đồng thời vùng `Z = 56.84mm` cách `Z = 58.60mm` 11 lớp nên bị tách lẻ và rơi khỏi `recommendedHeightRanges`.
  4. Diagnostic 4 (`stringing_crossing`) đẩy cả 3 patch vô điều kiện gây hiển thị no-op (`45→45mm/s`, `true→true`) và `propose()` không coi `0/1` tương đương `false/true`.
- **Đã thực hiện:**
  - Nâng cấp [threemf-builder.mjs](../slicer-worker/threemf-builder.mjs) xuất chuẩn **`Metadata/layer_config_ranges.xml`** (`<objects><object id=...><range min_z=... max_z=...><option opt_key=...>`) cùng `<Default Extension="xml" ContentType="text/xml"/>` trong `[Content_Types].xml`.
  - Nâng cấp [print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts) & [gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts):
    - Gom cụm `exposedTopZones` theo khoảng cách vật lý `ΔZ ≤ 2.4mm` (hợp nhất cả chấm tròn cổ tay `L355 / Z 56.84mm` và sống tay áo `L366–L369 / Z 58.60–59.08mm` thành 1 dải duy nhất `Z 56.0–59.9mm`) và giữ cả đỉnh phẳng tập trung `≥ 45` nét (`L70 / Z 11.24mm`).
    - Với `organic_curved`: tự tắt `precise_outer_wall = false`, dùng `wall_generator = classic` + `detect_thin_wall = true` + `extra_perimeters_on_overhangs = true` (tránh nét Arachne giãn `0.65mm` khi `gapInfillRatio ≤ 3%`), tăng `wall_loops = 5`, đồng bộ cả `top_surface_pattern` & `internal_solid_infill_pattern = concentric`, tăng `infill_wall_overlap = 30%`, `top_surface_flow_ratio = 1.02`.
    - Nâng cấu hình gia cố cục bộ `recommendedHeightRanges` lên **`wall_loops = 7`** (`~6.16mm` bề rộng vỏ đồng tâm, nuốt trọn chấm tròn cổ tay `4.3mm` và 2 sống tay áo `3.5–4.5mm`).
    - Loại bỏ toàn bộ patch no-op ở Diagnostic 3/4/5 và chuẩn hóa so sánh boolean `0/1` ↔ `false/true` trong `propose()`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Không tăng chi phí CPU/bộ nhớ; tăng 7 vỏ chỉ áp cục bộ trong dải Z lỗi `~4mm` thay vì toàn bộ mô hình.
  - **Database & N+1:** Không thay đổi truy vấn DB.
  - **Bảo mật & An toàn phần cứng:** Mọi XML attribute/value đều đi qua `xmlEscape()`, mọi patch qua Hardware Safety Gate; `tsc --noEmit` PASS, `biome lint` **119 files, 0 errors, 0 warnings**, `vitest` **19/19 suites (69/69 tests) PASS**, `nest build` PASS.

### [Physics-Aware Shallow-Slope AI Diagnosis, Curved-Surface Optimization & Function Calling Toolchain Upgrade]
- **Ngày:** 2026-12-05
- **Bối cảnh & Nguyên nhân gốc:** Trên các mẫu tượng cong hữu cơ có mặt dốc thoải 10°–20° (vd: hai cẳng tay khoanh của tượng Bishop tại `L284–L297 · Z 56.8–59.4mm`), ở `layer_height = 0.20mm`, bước lùi ngang giữa hai lớp là $\Delta XY = 0.20 / \tan(12^\circ) \approx 0.94\text{ mm}$ — lớn hơn gấp đôi bề rộng 1 đường `Outer wall = 0.38mm`. Khi bộ tối ưu cũ ép cứng `only_one_wall_top = true` + `outer_wall_line_width = 0.38mm` + `top_surface_pattern = monotonicline` trên mọi mô hình (vốn chỉ phù hợp cho mặt hộp phẳng cơ khí), slicer cắt bỏ toàn bộ `Inner wall` và làm lộ các mảnh ziczac `Top surface` ngắn vụn (`79.8%` nét `< 2.5mm`, TB `1.89mm`). Đồng thời khi bật `Tree Support`, OrcaSlicer khóa `adaptive_layer_height` khiến lớp vẫn kẹt ở `0.20mm`.
- **Đã thực hiện:**
  - Mở rộng [gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts) parse ngược thêm 13 khóa cấu hình mặt đỉnh & bề rộng đường in (`only_one_wall_top`, `min_width_top_surface`, `top_shell_layers`, `top_shell_thickness`, `top_surface_pattern`, `top_surface_line_width`, `outer_wall_line_width`, `inner_wall_line_width`, `line_width`, `top_surface_speed`, `top_surface_acceleration`, `top_surface_flow_ratio`, `infill_wall_overlap`).
  - Nâng cấp động cơ chẩn đoán vật lý trong [print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts):
    - Phân loại hình học mô hình (`geometryClass: 'organic_curved' | 'mechanical_flat' | 'mixed'`), quét tự động mọi dải `Top surface` lộ ở thân giữa (`exposedTopZones` với xếp hạng ưu tiên dải dốc đa lớp $\sqrt{\text{layerCount}}$), và tính trực tiếp `slopeOverlapAnalysis` (`singleWallCoveredAngleDeg`, `stepOverAt12DegMm`, `hasTreeSupport`).
    - Bổ sung chẩn đoán mới `shallow_slope_top_exposure` + tự sinh danh sách **`recommendedHeightRanges`** (vùng Z cục bộ gia cố `wall_loops: 5`, `only_one_wall_top: false`, `top_surface_pattern: 'concentric'`, `infill_wall_overlap: '25%'`, `top_surface_speed: 45`; tự loại bỏ override `layer_height` khi `hasTreeSupport` đang bật để không vi phạm ràng buộc OrcaSlicer).
    - Nâng cấp `synthesizeOptimizationPatches` phân nhánh theo vật lý hình học: với `organic_curved` tự động tắt `only_one_wall_top`, tăng `wall_loops: 4`, chuyển `top_surface_pattern: 'concentric'`, nới `outer_wall_line_width` (`0.42–0.44mm`), `infill_wall_overlap: '25%'`, `top_surface_flow_ratio: 1.01`, hạ `layer_height` (`0.16mm` ở `Nhanh & Mịn` khi Tree Support khóa lớp thích ứng, `0.12mm` ở `Mịn chi tiết`), đồng thời chặn không bao giờ đẩy ngược `outer_wall_speed` đang chậm lên nhanh hơn. Mô hình hộp phẳng (`mechanical_flat`) vẫn giữ `only_one_wall_top: true` + `monotonicline`.
    - Mở rộng **Hardware Safety Gate** (`clampPatchToMachineEnvelope`) kẹp thêm `top_surface_speed` và các khóa `*_line_width` theo đường kính vòi `[0.75×nozzle, 1.5×nozzle]`; ánh xạ `shallow_slope_top_exposure` vào [knowledge-advisor.util.ts](../src/print-config/knowledge-advisor.util.ts).
  - Nâng cấp **Function Calling Toolchain** trong [agent-tools.catalog.ts](../src/agent-tools/agent-tools.catalog.ts) & [agent-tools.service.ts](../src/agent-tools/agent-tools.service.ts): `analyze_gcode_quality` nay nhận thêm `goal` (`balanced | ultra_fine | glossy | all`), `materialCode`, `process`/`filament`/`machine` overrides, trả trực tiếp `slopeOverlapAnalysis`, `exposedTopZones`, `recommendedHeightRanges`, đầy đủ 3 tầng Tri thức/Mẫu QC Đạt và danh sách patch mục tiêu đã qua Hardware Safety Gate để AI Agent gọi lập kế hoạch sửa lỗi 1 chạm.
  - Bổ sung unit tests trong [print-config.spec.ts](../src/print-config/print-config.spec.ts) & [agent-tools.spec.ts](../src/agent-tools/agent-tools.spec.ts), và kiểm chứng trực tiếp trên file thực tế `sl_1796443048545_244dce73.gcode.gz` (chỉ chính xác vùng tay tượng `L284–L297 · Z 56.8–59.4mm` là lỗi #1, điểm chất lượng 77/100, sinh vùng gia cố `Z 56–60.2mm`).
- **Audit 3 chiều:**
  - **Hiệu suất:** Phát hiện `exposedTopZones` gom ngay trong 1 vòng quét $O(N)$ sẵn có của `extractPrintFeatures` (0 lượt lặp thừa), payload `analyze_gcode_quality` gọn sạch giữ nguyên kỷ luật không nhồi raw G-code.
  - **Database & N+1:** Không tăng số lượng truy vấn DB.
  - **Bảo mật & An toàn phần cứng:** Mọi patch đề xuất (`outer_wall_line_width`, `top_surface_speed`, `top_surface_flow_ratio`, `layer_height`, `recommendedHeightRanges`) đều đi qua Hardware Safety Gate & kiểm tra xung đột Tree Support; `tsc --noEmit` PASS, `biome lint` **119 files, 0 errors, 0 warnings**, `vitest` **19/19 suites (69/69 tests) PASS**, `nest build` PASS.

### [Fix High-Segment G-code Upper-Layer Starvation in `parseGcodeForAnalysis`]
- **Ngày:** 2026-12-05
- **Nguyên nhân gốc:** `parseGcodeForAnalysis()` ([gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts)) kẹp cứng `maxSegments = 350_000` và ngừng nạp segment sau ngưỡng đó → trên các mẫu tượng có Tree Support vượt `350,000` đoạn (vd: `KOBRA-X_obj_13_bishop_v6_PLA_0.2mm.gcode` gồm `495` lớp / `374,555` đoạn / `Z = 99.2 mm`), các lớp đỉnh `382–495` (phần đầu tượng) bị rỗng và rơi khỏi `layers[]`.
- **Đã thực hiện:**
  - Nâng ngưỡng mặc định `maxSegments` lên `800_000` và bổ sung bước pre-count + lấy mẫu đồng đều theo stride (`sampleStride`) kèm bảo toàn ít nhất 1 đoạn/lớp trên mọi lớp khi file vượt ngân sách.
  - Bổ sung test hồi quy trong [print-config.spec.ts](../src/print-config/print-config.spec.ts) và kiểm chứng trực tiếp trên file thực tế `sl_1796442561487_38b64be2.gcode.gz` (`495/495` lớp, `Z = 99 mm` kể cả khi ép trần `180,000` đoạn).
- **Audit 3 chiều:**
  - **Hiệu suất:** 1 lượt pre-count chuỗi thuần $O(N)$ (<3 ms trên 460k dòng), không phình RAM vượt ngân sách `maxSegments`.
  - **Database & N+1:** Không thay đổi truy vấn DB.
  - **Bảo mật & Chất lượng mã:** `tsc --noEmit` PASS, `biome lint` **119 files, 0 errors, 0 warnings**, `vitest` **19/19 suites (67/67 tests) PASS**, `nest build` PASS.

### [3-Tier Controlled Knowledge & QC-PASS Reference Prints Integration into `POST /api/print-config/analyze-gcode`]
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - Tạo động cơ thuần [knowledge-advisor.util.ts](../src/print-config/knowledge-advisor.util.ts) (kèm 7 unit tests tại [knowledge-advisor.spec.ts](../src/print-config/knowledge-advisor.spec.ts)) ghép Kho Tri thức (`PrintKnowledgeEntry`) và Kho Mẫu thực tế (`PrintDatasetSample`) vào báo cáo chẩn đoán theo **3 tầng ưu tiên có kiểm soát**:
    - **Tầng 1 — Cảnh báo an toàn phần cứng `factory_verified` (luôn bật):** Khớp chính xác `(brand, model, materialCode, nozzle_type, volumetricFlow)` — phát cảnh báo đỏ `critical` kèm trích dẫn bài tri thức (`entryId`, `title`) cho ABS/ASA/PC/PA trên máy khung hở (`Bambu A1 / A1 mini / P1P / Anycubic Kobra X`, không báo nhầm cho máy buồng kín `Elegoo CC1/CC2 / Bambu P1S/X1/H2`), vật liệu mài mòn (`PLA-CF / PETG-CF / PLA-GLOW Dạ Quang / *-GF`) trên vòi `stainless_steel` / `brass`, TPU 95A vượt trần lưu lượng `3.6 mm³/s` (A1) hoặc nạp qua AMS/ACE Pro.
    - **Tầng 2 — Thông số bổ sung vào Cải thiện tổng (chỉ `factory_verified` + Hardware Safety Gate):** Chuẩn hóa khóa theo vật liệu (vd: Bambu A1 PLA quạt `100/100% → 60/80%`, TPU `6.4 → 3.6 mm³/s`), kích hoạt theo lỗi phát hiện (`support_scarring`, `overhang_sag`, `gloss_matte_banding`), lọc bỏ mọi khóa phần cứng máy không có (`getBrandSchemaFilter` — không bao giờ đề xuất `additional_cooling_fan_speed` trên A1/Kobra X), kẹp cứng qua `clampPatchToMachineEnvelope` mở rộng (`maxBedTempC`, `maxVolumetricMm3S`, quạt, rút nhựa, support, bù chân voi, brim), tôn trọng thứ tự ưu tiên `Hardware Safety Gate > PrinterTunedProfile đã hiệu chuẩn > factory_verified > Goal Solver` và không bao giờ đẩy tốc độ chế độ `Bóng & Sáng` lên ngược. Toàn bộ bài mức `community` bị cô lập chỉ đọc tại `relatedReferences` (không bao giờ ghi đè thông số).
    - **Tầng 3 — Đối chiếu mẫu thực tế đã in ĐẠT:** Mở rộng `DatasetService.findSimilarReferencePrints()` ([dataset.service.ts](../src/dataset/dataset.service.ts)) hỗ trợ `outcomeOnly: 'pass'` và `strictMachineAndMaterial: true` đánh thẳng composite index `(printerBrand, printerModel, materialCode, outcome)` kéo 1–2 mẫu QC Đạt gần nhất kèm chênh lệch thực tế (`nozzleTempDeltaC`, `bedTempDeltaC`, `outerWallSpeedDeltaMmS`, `layerHeightDeltaMm`).
  - Nâng cấp [print-config.service.ts](../src/print-config/print-config.service.ts), [print-config.module.ts](../src/print-config/print-config.module.ts), [dataset.module.ts](../src/dataset/dataset.module.ts) (gỡ import thừa tránh vòng phụ thuộc), [print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts), [gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts) (bổ sung parse ngược khóa quạt/lưu lượng/vòi/support/overhang), [main.ts](../src/main.ts) (giới hạn `72mb` riêng cho `/api/print-config/analyze-gcode`), và [agent-tools.service.ts](../src/agent-tools/agent-tools.service.ts) (`analyze_gcode_quality` trả kèm đủ 3 tầng).
- **Audit 3 chiều:**
  - **Hiệu suất:** `analyzeGcode()` chạy đồng thời `tunedProfile` + `printKnowledgeEntry` (select gọn bỏ cột `content` nặng, `take: 120`) trong 1 lượt `Promise.all`, tiếp theo 1 truy vấn có index cho Tier 3 (`take: 30` → top 2); bộ ghép 3 tầng thuần CPU chạy `< 2ms`.
  - **Database & N+1:** 0 truy vấn trong vòng lặp, 0 N+1, đánh đúng composite index `(printerBrand, printerModel, materialCode, outcome)` cho mẫu QC Đạt; tách gọn `DatasetModule` → `PrintConfigModule` không có circular DI.
  - **Bảo mật & An toàn phần cứng:** Route-scoped JSON `72mb` chỉ áp trên `/api/print-config/analyze-gcode` (giữ chặt `512kb` toàn cục), Zod validate `materialCode` + map tham số, chỉ `factory_verified` được sinh patch & bắt buộc qua Hardware Safety Gate + Capability Filter (`community` và `unverified` tuyệt đối không thể ghi đè tham số). `tsc --noEmit` PASS, `biome lint` **119 files, 0 errors, 0 warnings**, `vitest` **19/19 suites (66/66 tests) PASS**, `nest build` PASS.

### [Scalable Knowledge & Samples Server-Side Pagination, Model Filter & On-Demand Detail Endpoint]
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - Nâng cấp [DatasetService](../src/dataset/dataset.service.ts) & [DatasetController](../src/dataset/dataset.controller.ts) sẵn sàng cho hàng trăm đến hàng nghìn bài tri thức & mẫu in:
    - Mở rộng `GET /api/dataset/knowledge`: bổ sung phân trang server-side (`page`, `limit <= 50`, `totalPages`), lọc chính xác theo `model` (`appliesToModels`), chế độ tải danh mục nhẹ `summaryOnly=true` (loại `content` & `parameterPatchJson` khỏi payload danh sách → giảm ~85–90% băng thông), mở rộng `search` tìm cả `defectTags` và `appliesToModels`, và trả `typeCounts` (số lượng thực theo từng phân loại qua `groupBy`).
    - Thêm endpoint `GET /api/dataset/knowledge/:id` (`getKnowledgeDetail`) để tải nội dung chi tiết & `parameterPatch` theo yêu cầu khi người dùng mở xem tài liệu.
    - Bổ sung phân trang `page` (song song `cursor` hiện có cho Agent Tools) trên `GET /api/dataset/samples`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Chế độ `summaryOnly=true` kết hợp `skip/take` giúp trang danh mục 20–50 bài chỉ nặng vài KB dù kho có 500–5,000 tài liệu; tải chi tiết theo yêu cầu 1 dòng duy nhất qua PK `id`.
  - **Database & N+1:** `listKnowledge()` chạy 3 truy vấn song song trong 1 lượt `Promise.all` (`count`, `groupBy(entryType)`, `findMany`), 0 N+1; giữ tương thích ngược 100% với `AgentToolsModule` (`search_knowledge_base`).
  - **Bảo mật:** Kẹp cứng `limit ∈ [1, 50]` & `page >= 1`, toàn bộ endpoint mới khóa sau `@Roles('admin', 'operator')`; `npm run lint` **0 errors**, `tsc --noEmit` PASS, `vitest` **18/18 files (59/59 tests) PASS**.

### [Tony Swift 179-PDF Audit, Machine-Scoped Knowledge Ingestion & Bambu 02.07.00.08 Hardware Patch]
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - **Kiểm kê & lọc trùng 179 tài liệu trong `tai-lieu-check/tony swift/`:** Xác định rõ 158 tập tham chiếu cho **Bambu Lab đầu phun 0.4 mm (Bambu Studio profile `02.07.00.08`)**, lọc bỏ 17 file trùng ở thư mục gốc (`tap-001-ep109`..`ep122`, `Tập 1`, `Tập 2`, `tap-7-kien-thuc`), trích xuất trọn vẹn bảng nhựa **CAILAB & RMERME** (`setting-nhua-cailab-rmerme.pdf`, chụp 10/11/2026) và phân tách chứng từ REACH/SDS không chứa thông số in.
  - **Nạp 16 bài Tri thức chuẩn hóa phân tách chặt theo máy vào `PrintKnowledgeEntry` (PostgreSQL):**
    - 4 bài phần cứng (`factory_verified`): Bambu Dòng A (`a1`, `a1-mini`), Bambu Dòng P/X (`p1p`..`x1e`), Bambu Dòng H (`h2s`..`h2c`), và **Bản đồ đối chiếu 3 máy thực tế tại xưởng** (`Bambu A1 3DP-039-079`, `Elegoo CC1`, `Anycubic Kobra X`).
    - 5 bài công thức nhựa (`factory_verified`): CAILAB PLA (8 dòng), CAILAB PETG (3 dòng), **CAILAB ABS/ASA (khóa `appliesToBrands: ['bambu', 'elegoo']`, loại trừ hoàn toàn máy khung hở A1/Kobra X)**, **CAILAB TPU 95A (khóa cấm AMS/ACE Pro, chỉ cuộn ngoài)**, RMERME PLA (4 dòng).
    - 7 bài quy trình & xử lý lỗi (`community`): Hiệu chuẩn 5 bước đúng thứ tự, 3DBenchy 5 điểm & nhựa ẩm, Bề mặt mịn & loang mờ-bóng, Lắp ghép khít & chân voi, Support sạch & tượng nhỏ, Đa màu AMS/ACE (loại trừ `cc1`), Độ bền cơ học & Z-banding.
    - Ghi nhận xác nhận thực tế chủ xưởng: máy **Bambu A1 (`3DP-039-079`)** dùng **vòi 0.4 mm thép không gỉ zin** → khóa cảnh báo CẤM in `PLA-CF / PETG-CF / PLA Dạ Quang Glow` trên máy này; dọn sạch raw emoji khỏi toàn bộ nội dung Markdown DB để vừa chuẩn cho AI Agent vừa sạch cho UI người đọc.
  - **Vá 5 điểm lệch phần cứng theo hồ sơ gốc Bambu Studio `02.07.00.08`:**
    - Cập nhật [bambu-presets.ts](../src/print-config/data/bambu-presets.ts): đổi `nozzle_type` của `A1`/`A1 mini` sang `stainless_steel`, chỉnh `A1 mini` max accel `20000 mm/s²`, tách riêng `P1P` (`auxiliary_fan: false`, `stainless_steel`) khỏi `P1S`, tách riêng `X1 Carbon` (`support_chamber_temp_control: false`) khỏi `X1E`, chỉnh `Bambu PLA Basic @BBL A1` quạt `60/80%` (`slow_down_layer_time: 6s`) và `Bambu TPU 95A @BBL A1` về `filament_max_volumetric_speed: 3.6`, `filament_retraction_length: 0.4`, bàn `35°C`.
    - Cập nhật [printer-capabilities.util.ts](../src/print-config/printer-capabilities.util.ts): khóa `hasAuxFan: false` cho `p1p` và `maxAccelMmS2: 20000` cho `a1-mini` (`12000` chỉ cho `a1`/`a2l`).
    - Bổ sung test hồi quy trong [print-config.spec.ts](../src/print-config/print-config.spec.ts).
- **Audit 3 chiều:**
  - **Hiệu suất:** Toàn bộ 16 bài tri thức nạp gọn qua upsert theo `title` (không trùng lặp, không phình bảng), kiểm thử truy xuất sống qua `/api/agent/tools/batch` (`search_knowledge_base`) phản hồi `~33ms`.
  - **Database & N+1:** Truy vấn lọc mảng PostgreSQL (`appliesToBrands`, `appliesToMaterials`, `defectTags`) chạy 1 query duy nhất không phát sinh N+1; xác minh `brand: "anycubic", material: "ABS"` không lọt preset ABS buồng kín và `brand: "elegoo", defectTag: "multi_color"` trả về `0`.
  - **Bảo mật & An toàn phần cứng:** Khóa đúng `stainless_steel` cho A1, `3.6 mm³/s` cho TPU 95A, tách rõ máy có/không có Aux fan & sưởi buồng; Biome `0` lỗi trên các file sửa, `vitest` PASS **18/18 files (59/59 tests)**.

### [Phase 1 AI Agent Gateway (`/api/agent/tools`), Backend PrintConfig Engine & Multimodal Dataset Hub]
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - **Schema Prisma mới (7 bảng):** `CustomPrintProfile`, `PrintDatasetSample`, `DatasetMedia`, `DatasetAnnotation`, `PrintKnowledgeEntry`, `AgentApiKey`, `AgentToolAuditLog`; đồng bộ PostgreSQL qua `npx prisma db push`.
  - **`PrintConfigModule` (`src/print-config/`):** Đưa 531 thông số schema, preset Elegoo/Anycubic/Bambu, `CustomPrintProfile` DB, bộ parse ngược `.gcode` ([gcode-analyzer.util.ts](../src/print-config/gcode-analyzer.util.ts)), bộ chẩn đoán 6 trục & **Hardware Safety Gate** ([print-quality-analyzer.ts](../src/print-config/print-quality-analyzer.ts)) lên Backend làm Single Source of Truth (`/api/print-config/*`).
  - **`DatasetModule` (`src/dataset/`):**
    - [DatasetStorageService](../src/dataset/dataset-storage.service.ts): lưu local `storage/dataset/`, nén `.gcode.gz`, kiểm tra MIME & giới hạn dung lượng, **xóa sạch vĩnh viễn thư mục & `.gcode.gz` trên ổ cứng khi QC bấm Bỏ qua (`discard`)**.
    - [CameraSnapshotService](../src/dataset/camera-snapshot.service.ts): chụp 1 khung ảnh JPEG (timeout `4.5s`) từ Bambu TLS:6000 & HTTP MJPEG.
    - [DatasetCaptureService](../src/dataset/dataset-capture.service.ts): tự lắng nghe `PrinterRegistryService` (`printing → idle/error/estop`) tạo bản nháp `draft` kèm `.gcode.gz`, `PrintFeatureVector` và ảnh camera tự chụp.
    - [DatasetService](../src/dataset/dataset.service.ts) & [DatasetController](../src/dataset/dataset.controller.ts): quy trình QC không điểm cảm tính (`pass | minor_issues | fail` + nhãn lỗi gợi ý & tag tự do không giới hạn), lưu song song **QC ↔ AI Vision** (`humanVerification`), phát video hỗ trợ HTTP `Range 206`, ranker tìm mẫu thành công tương tự (`findSimilarReferencePrints`), và `PrintKnowledgeEntry` (video/preset cộng đồng/góp ý).
  - **`AgentToolsModule` (`/api/agent/tools`):** 14 Phase-1 Function Calling tools (JSON Schema tự mô tả, gọi song song `/batch`, `detailLevel`/`include`/`limit`/`cursor`/`truncated`, không nhồi raw G-code/base64), hỗ trợ `list_samples_needing_ai_review` + `record_ai_annotation` cho **Antigravity Vision** ngay lập tức, Scoped `AgentApiKey` (SHA-256) & `AgentToolAuditLog`.
  - **Nhắc nhớ Phase 2 (`executeEnabled: false`):** Các hàm Execute (`send_printer_command`, `start_slice_and_print`, `dispatch_queue_job`, `confirm_bed_clear`, `apply_tuned_profile`) cố ý để dành Phase 2 và trả rõ trong `GET /api/agent/tools` (`deferredExecuteTools`).
- **Audit 3 chiều:**
  - **Hiệu suất:** Mọi tool có payload budget, phân trang `limit <= 50`, nén `.gcode.gz`, `ETag` 304 cho `schema`, `CameraSnapshotService` đóng socket ngay sau frame JPEG đầu tiên.
  - **Database & N+1:** Toàn bộ truy vấn `listSamples` / `getSampleDetail` / `findSimilarReferencePrints` dùng `include` & `Promise.all` (0 N+1), đầy đủ composite indexes trên `(status, createdAt)`, `(printerBrand, printerModel, materialCode, outcome)`, `(authorType, humanVerification)`.
  - **Bảo mật:** Chặn path traversal trên mọi file media/snapshot (`assertInsideRoot`), chỉ lưu SHA-256 hash của `AgentApiKey`, kẹp cứng mọi patch AI qua Hardware Safety Gate, khóa tuyệt đối nhóm Execute Phase 2. `npm run lint` (**117 files, 0 errors, 0 warnings**), `tsc --noEmit`, `vitest` (**18/18 files, 59/59 tests PASS**), `nest build` PASS.

### [Codebase Audit, Adapter Standardization, Monolith Split & Biome Lint] Kiểm toán toàn diện, chuẩn hóa cây thư mục driver, tách module lớn & thiết lập Biome lint
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - **Thiết lập Biome (`@biomejs/biome` 2.6.10):** Tạo [biome.json](../biome.json) (`preset: "recommended"`, `noExplicitAny: error`, `noUnusedImports: error`, `noUnusedVariables: error`, `unsafeParameterDecoratorsEnabled: true`), thêm script `npm run lint` / `npm run lint:fix`.
  - **Chuẩn hóa cây thư mục Adapter:** Tổ chức lại `src/adapters/bambu/` đúng quy chuẩn `drivers/a1/bambu-a1.driver.ts` + `protocol/` (`bambu-3mf.util.ts`, `bambu-camera.util.ts`, `bambu-ftps.util.ts`, `bambu-hms.util.ts`, `bambu-telemetry.util.ts`, `bambu-telemetry.spec.ts`); tách [kobra-x.protocol.ts](../src/adapters/anycubic/drivers/kobra-x/kobra-x.protocol.ts) khỏi `kobra-x.driver.ts`.
  - **Tách các file monolith:**
    - `slicer-worker/server.mjs` (**1,638 → 393 dòng**) → tách [gcode-templates.mjs](../slicer-worker/gcode-templates.mjs), [profile-builders.mjs](../slicer-worker/profile-builders.mjs), giữ [threemf-builder.mjs](../slicer-worker/threemf-builder.mjs); cập nhật [Dockerfile](../slicer-worker/Dockerfile) & chuyển `runSliceJob` sang `async` + `promisify(execFile)` (loại bỏ `noAsyncPromiseExecutor`).
    - `src/printers/printers.service.ts` (**1,210 → 837 dòng**) → tách [printers.schemas.ts](../src/printers/printers.schemas.ts) & [printer-files.service.ts](../src/printers/printer-files.service.ts).
    - `src/slicer/slicer.service.ts` (**1,144 → 740 dòng**) → tách [slicer.schemas.ts](../src/slicer/slicer.schemas.ts) & [slicer-history.service.ts](../src/slicer/slicer-history.service.ts).
    - `src/orders/orders.service.ts` (**731 → 626 dòng**) → tách [orders-analytics.util.ts](../src/orders/orders-analytics.util.ts).
  - **Dọn dead code & lỗi lint:** Xóa trường ghi-một-chiều `rejected` trong [cc2.driver.ts](../src/adapters/elegoo/drivers/cc2/cc2.driver.ts), sửa 2 phép gán trong biểu thức ở [bambu-ftps.util.ts](../src/adapters/bambu/protocol/bambu-ftps.util.ts), thêm `tai-lieu-check/` vào `.gitignore`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Không phát sinh vòng lặp hay cấp phát mới; `slicer-worker` tái triển khai lên container Docker `printfarm-slicer-worker` cắt `.3mf` 2 màu Bambu A1 thành công (`HTTP 200`, `perFilamentGrams: [14.26, 17.28]`, `toolchangeCount: 50`, `HAS_KLIPPER_LEAK: false`).
  - **Database & N+1:** Giữ nguyên hoàn toàn truy vấn Prisma và transaction; `PrinterFilesService` & `SlicerHistoryService` tái sử dụng `PrismaService` chuẩn DI không phát sinh query thừa.
  - **Bảo mật & Chất lượng mã:** `npm run lint` PASS **94 files, 0 errors, 0 warnings**; `tsc --noEmit` PASS; `npm test` PASS **15/15 files, 50/50 tests**; `nest build` PASS; 0 `any`, 0 `@ts-ignore`, 0 `console.log`.

### [Full 5-Phase Upgrade — BambuStudio & ElegooSlicer Parity + Farm Pro] Nâng cấp toàn diện Slicer `.3mf` đa màu, DeviceCore Pro & Farm Pro Automation
- **Ngày:** 2026-12-05
- **Đã thực hiện:**
  - **Phase 0 (Vá 7 lỗi ẩn):** Sửa gcode flavor Bambu A1 (`marlin`, bỏ rò rỉ Klipper `SET_PRINT_STATS_INFO`), bổ sung `runMaintenance` cho Kobra X, `uploadAndPrint` & `setFilamentSlot` cho Elegoo CC2, chuẩn hóa Temp Tower Z-steps & `layerActions`, bật `exclude_object = 1` + `gcode_label_objects = 1`.
  - **Phase 1 (Native `.3mf` Multi-Color Slicing & AMS Mapping):** Tạo [threemf-builder.mjs](../slicer-worker/threemf-builder.mjs) đóng gói PKZIP `.3mf` chuẩn BambuStudio (`Metadata/project_settings.config`, `Metadata/model_settings.config`, `3D/3dmodel.model`, mã hóa `paint_color` / `paint_supports` / `paint_seam` chuẩn `TriangleSelector.cpp`), nâng cấp [server.mjs](../slicer-worker/server.mjs) + [Dockerfile](../slicer-worker/Dockerfile) chạy OrcaSlicer `--load-filaments` với `Xvfb` headless (`plater_name=""`), trả về `perFilamentGrams` & `toolchangeCount`; mở rộng [slicer.service.ts](../src/slicer/slicer.service.ts) (tối đa 32 part, kẹp nhiệt cho từng `projectFilaments` & `tempTowerSteps`, truyền `amsMapping` + print options tới Bambu A1 & Kobra X).
  - **Phase 3 (DeviceCore Pro & WebRTC):** Tạo [bambu-hms.util.ts](../src/adapters/bambu/bambu-hms.util.ts) giải mã mã lỗi HMS kèm link Bambu Wiki; mở rộng [bambu-telemetry.util.ts](../src/adapters/bambu/bambu-telemetry.util.ts), [bambu-ftps.util.ts](../src/adapters/bambu/bambu-ftps.util.ts), [bambu-a1.driver.ts](../src/adapters/bambu/bambu-a1.driver.ts) và [printers.service.ts](../src/printers/printers.service.ts) bổ sung **Skip Objects** (`skip_objects`), **SD Card & Timelapse Browser** (`GET/DELETE/download/print /api/printers/:id/files`), **Chamber Heater**, **AMS Humidity/Temp**, **Raw G-code Terminal** (chặn renter trong [rental-policy.service.ts](../src/rentals/rental-policy.service.ts)), và nối `MediaMtxService` WebRTC/WHEP cho camera `bambu-rtsps://`.
  - **Phase 4 (Farm Pro Automation):** Cập nhật [schema.prisma](../prisma/schema.prisma) thêm `FilamentSpool` và `PrintOrder.stlStoragePath`/`bboxXMm`/`bboxYMm`/`bboxZMm`; tạo [SpoolsModule](../src/spools/spools.module.ts) (`GET/POST/PATCH/DELETE /api/spools` + tự trừ gram khi hoàn tất in); nâng cấp [queue.service.ts](../src/queue/queue.service.ts) với **Auto-Dispatcher** nền 15s (`GET/PATCH /api/queue/auto-dispatch`, mặc định OFF) & listener tự đóng `PrintJob` + trừ nhựa; nâng cấp [orders.service.ts](../src/orders/orders.service.ts) với lưu `.stl` + kích thước thật vào `PlateBatcher`, `GET /api/orders/analytics`, và `POST /api/orders/batch-slice`.
- **Kiểm chứng:**
  - `npx prisma db push` đồng bộ PostgreSQL thành công.
  - `npm run build` (`nest build`) & `npx vitest run` PASS **15/15 files, 50/50 tests** (bao gồm [spools-and-analytics.spec.ts](../src/spools/spools-and-analytics.spec.ts)).
  - Test thật trong container `printfarm-slicer-worker` cắt `.3mf` 2 màu Bambu A1 (red+blue + paint_color + Prime Tower + override infill 25%): `HTTP 200`, `perFilamentGrams: [14.26, 17.28]`, `toolchangeCount: 50`, `HAS_T0/T1/M620/EXCLUDE_OBJ: true`, `HAS_KLIPPER_LEAK: false`.

### [Target Printer Stamp & Cross-Machine Protection] Đóng dấu máy đích vào mọi `.gcode` + tiền tố tên file + chặn nạp nhầm chéo máy/model
- **Ngày:** 2026-12-03
- **Đã thực hiện:**
  - Cập nhật [slicer-worker/server.mjs](../slicer-worker/server.mjs): thêm `stampTargetPrinterMetadata()` tự gắn `; badee_target_brand = ...` và `; badee_target_model = ...` lên đầu mọi file `.gcode` sau khi cắt, đồng thời gắn tiền tố dòng máy vào tên file xuất (`KOBRA-X_...`, `ELEGOO-CC1_...`, `ELEGOO-CC2_...`).
  - Nâng cấp [gcode-validator.service.ts](../src/rentals/gcode-validator.service.ts), [printers.service.ts](../src/printers/printers.service.ts), và [slicer.service.ts](../src/slicer/slicer.service.ts): đọc dấu định danh máy đích trong `.gcode` và chặn cứng khi nạp nhầm sang máy khác hãng hoặc khác model; bổ sung unit test tại [gcode-validator.spec.ts](../src/rentals/gcode-validator.spec.ts).
- **Audit 3 chiều:**
  - **Hiệu suất:** Đọc 2 dòng comment ngay đầu file trong 1 lượt quét $O(N)$; cập nhật `specFingerprint` kèm `printerModel`.
  - **Database & N+1:** Không tác động DB; 10/10 file test (`33/33` tests) và `tsc --noEmit` PASS.
  - **Bảo mật & An toàn phần cứng:** Ngăn tuyệt đối rủi ro Export `.gcode` từ Máy A rồi upload nhầm sang Máy B.

### [Headless OrcaSlicer CLI Worker] Chuyển lõi Docker mặc định sang OrcaSlicer CLI thuần headless (không GUI) + Anycubic Kobra X Post-Processor
- **Ngày:** 2026-12-02
- **Đã thực hiện:**
  - Chuyển [slicer-worker/Dockerfile](../slicer-worker/Dockerfile) mặc định sang **OrcaSlicer 2.3.0 Linux CLI thuần headless** (`DISPLAY=""`, `WAYLAND_DISPLAY=""`, `QT_QPA_PLATFORM=offscreen`, `SLICER_ENGINE=orca-slicer`) và tự động xóa toàn bộ tài nguyên GUI không dùng (`resources/images`, `resources/web`, `resources/i18n`, `resources/calib`, `resources/fonts`, `resources/shaders`, `doc`, `man`) để tối ưu dung lượng image; giữ lại [Dockerfile.prusaslicer](../slicer-worker/Dockerfile.prusaslicer) làm fallback nhẹ.
  - Nâng cấp [slicer-worker/server.mjs](../slicer-worker/server.mjs): ép biến môi trường headless trong `execFile`, hoàn thiện `buildOrcaProfiles()` (tự tách `M6211` trên CC1 1-cuộn, merge `objectOverrides`, kẹp trần cứng Kobra X, xóa key Elegoo-only trên Kobra X) và thêm `postProcessAnycubicGcode()` gắn chuẩn `; HEADER_BLOCK_START` + `; paint_info` + `; project_info` để màn hình Kobra X & hộp ACE Pro nhận diện nhựa/màu chuẩn.
  - Cập nhật [docker-compose.yml](../docker-compose.yml) nâng `SLICER_MEM_LIMIT` mặc định lên `3g` và `SLICER_TIMEOUT_MS` lên `90000`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Không chạy `xvfb` hay tiến trình GUI nào (`--slice 0` CLI thuần), dọn sạch file tạm trong `jobDir` sau mỗi job.
  - **Database & N+1:** Stateless worker, không ảnh hưởng DB; `vitest` PASS 10 file / 32 test.
  - **Bảo mật & An toàn phần cứng:** Chạy non-root user `slicer` (`uid 10001`), giữ nguyên kẹp trần phần cứng Kobra X & bộ lọc `GcodeValidatorService` chặn macro chéo hãng.

### [Full ElegooSlicer Worker Parity & Cross-Brand Safety Gate] Đồng bộ trọn bộ Start/End G-code Elegoo CC, 90+ INI keys, OrcaSlicer CLI JSON builder & chặn macro chéo hãng
- **Ngày:** 2026-12-02
- **Đã thực hiện:**
  - Nâng cấp [slicer-worker/server.mjs](../slicer-worker/server.mjs):
    - Đưa chuẩn `CC_START_GCODE` & `CC_END_GCODE` trích trực tiếp từ ElegooSlicer gốc vào cho `elegoo:cc1` & `elegoo:cc2`: `M400`, `M220 S100`, `M221 S100`, `M104 S140`, `G28`, `M729` (lau đầu phun), quạt hút buồng `M106 P3 S255/S180` tự bật khi in PLA (chống heat creep/tắc vòi), `SET_PRESSURE_ADVANCE ADVANCE=...`, `M204`, đường purge chuẩn CC, `M749` + đỗ đầu in `X202 Y250 → Y264.5` và tắt đủ 3 quạt `M106 S0 / P2 S0 / P3 S0`; tách riêng `M6211` chỉ phát khi là `cc2` / nhiều hơn 1 slot (`totalSlots > 1`).
    - Mở rộng `buildPrusaIni()` từ ~45 lên **90+ tham số PrusaSlicer CLI** (widths, speeds, accelerations, `machine_max_feedrate_*`, `deretract_speed`, cooling/fan layers, support/tree geometry, infill overlap/angle, shell thickness, overhangs, thin walls, bridging, brim/skirt/draft shield, ironing, `before_layer_gcode`, `pause_print_gcode`) và chuẩn hóa fallback Elegoo CC (`retraction_speed = 30`, `retraction_minimum_travel = 0.8`).
    - Bổ sung `buildOrcaProfiles()` chuẩn hóa JSON `machine.json / process.json / filament.json` (ép kiểu array đúng chuẩn Orca/ElegooSlicer CLI + kẹp trần cứng cho Kobra X) sẵn sàng chạy 100% 531 thông số khi bật `SLICER_ENGINE=orca-slicer`.
  - Siết chặt [gcode-validator.service.ts](../src/rentals/gcode-validator.service.ts) + [gcode-validator.spec.ts](../src/rentals/gcode-validator.spec.ts) + [printers.service.ts](../src/printers/printers.service.ts) + [slicer.service.ts](../src/slicer/slicer.service.ts):
    - Chặn Klipper `SET_VELOCITY_LIMIT ACCEL=...` vượt trần `maxAccelMmS2`.
    - Chặn tuyệt đối macro chéo hãng (`M6211 / M729 / M749 / M106 P2 / M106 P3` trên Anycubic; `G9111` trên Elegoo).
- **Audit 3 chiều:**
  - **Hiệu suất:** Kiểm tra `GcodeValidatorService` chạy $O(N)$ một lượt đọc chuỗi (<50ms), `specFingerprint` bổ sung `printerBrand` để tách cache validation giữa các hãng.
  - **Database & N+1:** Không thay đổi schema DB; `totalSlots` đọc trực tiếp từ in-memory `driver.getState()`.
  - **Bảo mật & An toàn phần cứng:** Không thể gửi nhầm G-code Elegoo sang Kobra X hay ngược lại kể cả khi nạp file `.gcode` ngoài; khóa cứng nút `In ngay` ở Frontend khi file `.gcode` ngoài fail safety check.

### [Multi-Filament Rack Telemetry] Đọc động số khay nhựa thật (1 / 4 / 8+ slots) & nối thẳng `slotIndex` từ Slicer → Printer
- **Ngày:** 2026-12-01
- **Đã thực hiện:**
  - Mở rộng [printer-driver.interface.ts](../src/adapters/core/printer-driver.interface.ts) thêm `filamentRack` (`detectedBoxes`, `totalSlots`, `supportsSlotEdit`, `source`, `note`) và `label`/`boxId` trên từng item `filamentSlots`; mở rộng `filamentOp(op, slot?)`.
  - Nâng cấp [kobra-x.driver.ts](../src/adapters/anycubic/drivers/kobra-x/kobra-x.driver.ts) đọc toàn bộ `data.multi_color_box` (hỗ trợ `0` hộp → 1 cuộn ngoài, `1` hộp → 4 slot `A1..A4`, `2+` hộp → `8+` slot `A1..B4`), route đúng `boxId` & `localIndex` cho `setFilamentSlot`, `filamentOp`, và truyền đúng `slotIndex` vào `startPrint` / `ams_box_mapping`.
  - Cập nhật [cc1.driver.ts](../src/adapters/elegoo/drivers/cc1/cc1.driver.ts) (`totalSlots: 1`) và [cc2.driver.ts](../src/adapters/elegoo/drivers/cc2/cc2.driver.ts) (thêm `parseCanvasSlots()` đọc Canvas/AMS thật khi CC2 gửi, còn khi chưa nhận được báo 1 slot mặc định thay vì bịa 4 ô giả).
  - Mở rộng [printers.service.ts](../src/printers/printers.service.ts), [slicer.controller.ts](../src/slicer/slicer.controller.ts), [slicer.service.ts](../src/slicer/slicer.service.ts), và [queue.service.ts](../src/queue/queue.service.ts) hỗ trợ 1–16 slot (`slotIndex` `0..15`) và kiểm tra vượt biên số slot thực tế từ máy in.
  - Bổ sung unit tests trong [kobra-x-handshake.spec.ts](../src/adapters/anycubic/drivers/kobra-x/kobra-x-handshake.spec.ts) (`0`, `1`, `2` hộp ACE Pro + CC1/CC2 Canvas telemetry).
- **Audit 3 chiều:**
  - **Hiệu suất:** State snapshot `rebuildRackSnapshot()` & `parseCanvasSlots()` chạy $O(N)$ (`N <= 16` slot) trong memory mỗi lần có report MQTT.
  - **Database & N+1:** Không thay đổi schema Prisma; chỉ truyền `slotIndex` ở tầng điều phối lệnh in & queue dispatch.
  - **Bảo mật:** `PrintersService` chặn gửi lệnh `filament_slot` khi `detectedBoxes === 0` hoặc `slot > totalSlots` thực tế của máy, khóa `slotIndex` trong khoảng `[0, 15]`.

### [Slicer Worker — Anycubic Kobra X] Chuẩn hóa thông số, motion limits & macro G-code riêng cho Anycubic Kobra X
- **Ngày:** 2026-12-01
- **Đã thực hiện:**
  - Cập nhật [slicer-worker/server.mjs](../slicer-worker/server.mjs) phân tách hoàn toàn `elegoo:cc1/cc2` với `anycubic:kobra-x` trong `getMachineStartEndGcode()` và `buildPrusaIni()`.
  - Với Anycubic Kobra X: xuất chuẩn `start_gcode` (`M201 X10000 Y10000 Z1000 E6500`, `M203 X450 Y450 Z12 E250`, `M204 P6500 R6500 T10000`, `M205 X20 Y20 Z20 E1`, `M140`, `M104 S140` preheat chống chảy nhựa trước khi chạm bàn, `G9111 bedTemp=[first_layer_bed_temperature] extruderTemp=[first_layer_temperature]`, `M900 K0.036`, `M75`), `end_gcode` (`M400 / M140 S0 / M104 S0 / M107 / M84`), `layer_gcode = G92 E0`, và ánh xạ đầy đủ `extrusion_multiplier` (`0.96`), `max_volumetric_speed` (`13`), `retract_length` (`1.3`), `retract_speed` (`30`), `*_acceleration`, `machine_max_acceleration_*`, `machine_max_jerk_*`, `thumbnails = 260x260`.
  - Vá lỗi `Number(undefined) ?? fallback` (`fill_density: NaN%`, `bedTemp`, `fanPct`) khi payload thiếu các trường tùy chọn, sửa lỗi đếm trùng `layerCount`, và rebuild Docker container `printfarm-slicer-worker`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Không thay đổi luồng thực thi ngoài bổ sung tham số INI; `G92 E0` giữ nguyên chuẩn `M83` tương đối; test thực tế `/slice` trên container trả G-code 10mm cube (`50 layers`, `375s`) bình thường.
  - **Database & N+1:** Không tác động DB (`slicer-worker` chạy stateless qua HTTP/tmpfs).
  - **Bảo mật:** Kẹp cứng mọi tham số gia tốc/tốc độ/PA/nhiệt độ trong khoảng an toàn, giữ tương thích hoàn toàn với `GcodeValidatorService`, không để `M104 S220` chạy trước `G9111`.

### [Operator Console Backend] Mở rộng lệnh vận hành (`move`, `fan`, `speed_mode`, `maintenance`)
- **Ngày:** 2026-11-25
- **Đã thực hiện:** Bổ sung `move`, `setFan`, `setSpeedMode`, `runMaintenance` vào `IPrinterDriver`, `ElegooCc2Driver` (method 1027/1030/1031/1032–1035), `AnycubicKobraXDriver`, `PrintersService` và khóa chặt các lệnh này trong `RentalPolicyService` (chỉ `admin`/`operator` được phép chạy).
- **Audit 3 chiều:**
  - **Hiệu suất:** Không phát sinh query DB mới ngoài 1 dòng audit `PrinterEvent`.
  - **Bảo mật:** `deltaMm` kẹp cứng `[-50, 50]`, `speedPercent` kẹp `[0, 100]`, `renter` bị từ chối `403 Forbidden` cho cả 4 lệnh trên ở tầng `RentalPolicyService`.

### [Seed Script] Thêm `prisma/seed.mjs` (idempotent, không cần cài thêm package)
- **Ngày:** 2026-11-25
- **Đã thực hiện:** Tạo [prisma/seed.mjs](../prisma/seed.mjs) và lệnh `npm run prisma:seed` tạo sẵn 3 tài khoản mẫu (`admin`, `operator`, `renter`), 4 vật liệu (`PLA`, `PETG`, `ABS`, `TPU`), 2 máy mẫu (`Elegoo CC2` + `Anycubic Kobra X` với IP TEST-NET `192.0.2.x` ở trạng thái `isEnabled: false` để không tự dial IP giả), 2 job hàng đợi, 2 đơn On-Demand và 1 phiên thuê 24h cho `renter`.

### [Audit Remediation] Kiểm tra phản biện độc lập (Bảo mật + Hiệu suất + DB) & Vá 6 lỗi thật
- **Ngày:** 2026-11-25
- **Các lỗi thật phát hiện & đã vá ngay:**
  1. **[HIGH - Bảo mật] WebSocket Stale Authorization (`farm-ws.gateway.ts`)**: Trước đây WS chỉ kiểm tra quyền thuê lúc mới mở kết nối → phiên thuê hết hạn hoặc bị `Revoke` vẫn nhận telemetry. **Đã vá:** lưu `Map<printerId, endsAtMs>` + kiểm tra `user.exp` trên mỗi chu kỳ `flush()` (đóng socket `4002` khi hết hạn) và lắng nghe sự kiện `revoked` từ `RentalPolicyService` để cắt socket `4003` tức thì.
  2. **[HIGH - Bảo mật] Thiếu Rate Limiting trên `POST /api/auth/login` & `POST /api/public/quotes`**: Dễ bị brute-force mật khẩu hoặc spam đầy DB. **Đã vá:** thêm `src/common/rate-limit.guard.ts` (sliding-window per-IP, giới hạn bộ nhớ `10,000` key) gắn `@RateLimit(10, 60_000)` cho login và `@RateLimit(15, 300_000)` cho quotes.
  3. **[HIGH - Bảo mật Multi-tenant] Rò rỉ `events` & `jobs` của khách trước trong `PrintersService.findOne()`**: Khách thuê mới xem được 25 event cũ và hàng đợi của xưởng/khách khác. **Đã vá:** lọc `events` chỉ từ `session.startsAt` trở đi và ẩn `jobs` đối với `renter`.
  4. **[HIGH - Hiệu suất / DB Bomb] `ElegooCc2Driver` ghi spam DB ~1 lần/giây khi máy đang có mã lỗi**: `api_status` lặp lại cùng `exception_status` sẽ gọi `prisma.printerEvent.create()` liên tục. **Đã vá:** thêm `activeExceptions` Set để chỉ emit khi xuất hiện mã lỗi **mới** (transition-only).
  5. **[MEDIUM - Bảo mật] Thiếu HTTP Security Headers (`main.ts`)**: **Đã vá:** tắt `x-powered-by`, gắn `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
  6. **[MEDIUM - DB] Lỗi `P2002`/`P2025` chưa bắt trong `update()` & `confirmBedClear()`**: **Đã vá:** kiểm tra trùng IP (`409 Conflict`) và kiểm tra tồn tại (`404 Not Found`).

### [Task P3-1] Auth/RBAC (JWT + scrypt), Remote Rental Sessions & Hardware Safety Policy Filter
- **Ngày:** 2026-11-25
- **Đã thực hiện:**
  - Mở rộng `prisma/schema.prisma`: thêm `User` (`admin | operator | renter`) và `RentalSession` (kèm composite index `(renterId, status, endsAt)` và `(printerId, status, endsAt)`).
  - Xây `AuthModule` (`password.util.ts` dùng `scryptSync` + `timingSafeEqual`, `token.util.ts` HMAC-SHA256 JWT, `AuthGuard` toàn cục với `@Public()` / `@Roles()`, auto-seed tài khoản Admin từ `ADMIN_EMAIL`/`ADMIN_PASSWORD`).
  - Xây `RentalsModule` (`rental-policy.service.ts`, `rentals.service.ts`, `rentals.controller.ts`): kiểm tra phiên thuê trùng lịch trong `$transaction`, áp dụng **Policy Filter** chặn `home`, khóa chỉnh nhiệt độ hoặc ép ngưỡng `maxNozzleTemp`/`maxBedTemp` cho khách thuê (luôn cho phép `emergency_stop` khi phiên đang active).
  - Nâng cấp `FarmWsGateway` xác thực JWT qua `?token=` và cách ly multi-tenant (khách thuê chỉ nhận telemetry đúng máy mình đang thuê).
  - Thêm unit tests `src/auth/auth-crypto.spec.ts` và `src/rentals/rental-policy.spec.ts`.
- **Audit 3 chiều:**
  - **Hiệu suất:** `FarmWsGateway.flush()` serialize 1 lần duy nhất cho toàn bộ Admin/Operator, chỉ filter riêng khi có Renter kết nối; `RentalsService.create()` kiểm tra `printer`, `renter`, `overlap` song song bằng `Promise.all` trong `$transaction`.
  - **Database & N+1:** `RentalsService.list()` 1 query JOIN duy nhất (`printer` + `renter`); `PrintersService.findAll()` cho Renter dùng `where: { id: { in: allowedIds } }` (1 query duy nhất).
  - **Bảo mật:** `SAFE_USER_SELECT` không bao giờ trả `passwordHash`; mật khẩu hash bằng `scrypt` + salt ngẫu nhiên 16 byte + so sánh constant-time `timingSafeEqual`; WS đóng ngay với mã `4001` nếu token không hợp lệ; mọi endpoint quản trị đều khóa sau `@Roles('admin', 'operator')`.

### [Task P2-1] Thêm On-Demand Orders/Materials, Quote Engine & MediaMTX Gateway
- **Ngày:** 2026-11-25
- **Đã thực hiện:**
  - Mở rộng `prisma/schema.prisma`: thêm `FilamentMaterial` và `PrintOrder` (kèm composite index `(isActive, code)`, `(status, createdAt DESC)`, `(customerEmail, createdAt DESC)`).
  - Tạo `MediaModule` (`src/media/mediamtx.service.ts`) tích hợp MediaMTX Control API `:6997`.
  - Tạo `OrdersModule` (`slicer-quote.service.ts`, `orders.service.ts`, `orders.controller.ts`, `slicer-quote.spec.ts`): public endpoints cho Next.js (`/api/public/farm-summary`, `/api/public/materials`, `/api/public/quotes`) và admin endpoints (`/api/orders`, `/api/orders/:id/approve`).
  - Cập nhật `CORS_ORIGIN` cho phép thêm `landing` (`:6002`).
- **Audit 3 chiều:**
  - **Hiệu suất:** `getPublicFarmSummary()` chạy 3 `count()` song song qua `Promise.all`; `MediaMtxService.registerPath()` có `AbortController` timeout `4s`.
  - **Database & N+1:** `listOrders()` 1 query JOIN duy nhất với `material`; `approveAndEnqueue()` dùng `$transaction` + `createMany` (1 lệnh `INSERT` batch cho toàn bộ số lượng sản phẩm, không insert trong vòng lặp).
  - **Bảo mật:** `/api/public/farm-summary` không lộ IP máy in, SN hay PII khách hàng; `createQuoteOrderSchema` validate email, giới hạn khối lượng `1–5000g`, số lượng `1–500`, chặn path traversal tên file; `approveAndEnqueue` chặn tạo quá 50 job/lần.

### [Task 1–5] Khởi tạo Backend NestJS + PostgreSQL + Brand Adapters (`elegoo`, `anycubic`) + API/WS/Queue + Tách repo độc lập
- **Ngày:** 2026-11-25
- **Đã thực hiện:**
  - Thiết lập NestJS + Prisma (`Printer`, `PrintJob`, `PrinterEvent`) + `docker-compose.yml` (PostgreSQL `:6432`, MediaMTX `:6888/:6889/:6997`).
  - Xây Brand Adapter gom theo tên hãng: `adapters/elegoo/drivers/cc2/` (migrate đầy đủ MQTT bridge, `cc2.protocol.ts`, `enableVideoStreamSDCP()`) và `adapters/anycubic/drivers/kobra-x/` (LAN Mode `:18910` + mTLS MQTT `:9883` + FLV `:18088`).
  - Xây `PrintersModule`, `QueueModule` (`$transaction` kiểm tra `bedStatus === 'clean'`), `FarmWsGateway` (batch `500ms`), unit test bảo mật `src/common/security.spec.ts`.
  - Tách hoàn toàn các file vận hành & docs về bên trong repo `backend/`.
- **Audit 3 chiều:**
  - **Hiệu suất:** Telemetry WS gộp batch `500ms`; mọi timer/socket đều cleanup trong `disconnect()` và `onModuleDestroy()`; HTTP probe timeout `5s` & SDCP WS timeout `10s`.
  - **Database & N+1:** `findAll()`, `findOne()`, `queue.list()`, `onModuleInit()` đều là single query có `select`/`include` + composite index; `dispatch()` dùng `$transaction` + `Promise.all`.
  - **Bảo mật:** Credentials mã hóa AES-256-GCM và không bao giờ trả về (`SAFE_PRINTER_SELECT`); SSRF guard cho IPv4 & `cameraUrl`; chặn path traversal tên file; giới hạn ngưỡng nhiệt độ an toàn; Docker bind `127.0.0.1`.

---

## 2026-11-25 — Remote Rental G-code Safety Validator & Semi-Auto 2D Plate Batcher

### Changes
- Added `src/rentals/gcode-validator.service.ts` (+ `gcode-validator.spec.ts`): fast linear G-code scanner (<50ms, zero server-side slicing) that blocks destructive commands (`M500`, `M502`, `M303`, `M997`, `M112`, `G29`), enforces rental nozzle/bed temperature caps, checks `G0/G1` build-volume bounds, parses slicer metadata (`estimated printing time`, `filament used [g]`), and blocks prints exceeding remaining rental time.
- Added `POST /api/printers/:id/validate-gcode` in `PrintersController` / `PrintersService` with renter session enforcement.
- Added `src/orders/plate-batcher.service.ts` (+ `plate-batcher.spec.ts`): 2D Shelf Bin-Packing planner (<2ms) grouping small same-material On-Demand orders with 10mm edge margin, 8mm part gap, max 8 parts/plate, and automatic isolation of large parts (`>=45%` usable area) onto dedicated plates.
- Added `GET /api/orders/batch-plan` and `POST /api/orders/batch-approve` (`@Roles('admin', 'operator')`) supporting manual operator override (exclude any order before batch approval).
- Configured route-scoped JSON body size limits in `src/main.ts` (`12mb` only on `/api/printers/:id/validate-gcode`, `512kb` globally).

### Verification & 3-Way Audit
- **Tests:** `npm run typecheck` + `npm test` → 6/6 test suites, 18/18 tests PASS.
- **Performance:** Linear `O(N)` G-code scan (<50ms) and `O(K log K)` 2D bin packing (<2ms); zero heavy server-side slicing.
- **DB/N+1:** Single JOIN `findMany` in `getBatchPlan`; atomic `$transaction` with `updateMany` + `createMany` in `approveBatch` (zero N+1).
- **Security:** Fixed two audit findings during implementation — (1) Express default `100kb` limit would reject valid `.gcode` payloads → scoped `12mb` strictly to `/validate-gcode` while keeping `512kb` globally against DoS; (2) `approveBatch` now validates `printerId` existence & rejects `maintenance` printers inside the transaction to prevent raw Prisma `P2003` errors.

---

## 2026-11-25 — Center-Balanced 2D Plate Packing & 15mm Thermal Margin

### Changes
- Updated `src/orders/plate-batcher.service.ts`: increased default `edgeMarginMm` from `10mm` → `15mm` (avoiding cold edges & front purge strip) and added post-packing center-balancing so every shelf row is centered horizontally and the entire group bounding box is centered on `(plateW/2, plateD/2)`.
- Updated `src/orders/plate-batcher.spec.ts` to assert center-balance within `±2mm` of bed center and `>= 15mm` edge clearance.

### Verification
- `npm run typecheck` + `npm test` → 6/6 test suites, 18/18 tests PASS.

---

## 2026-11-25 — Multi-Brand LAN Auto-Discovery (Elegoo SDCP UDP + Anycubic LAN HTTP)

### Changes
- Added `src/adapters/discovery/lan-discovery.service.ts` (+ `lan-discovery.spec.ts`) and exported via `AdaptersModule`:
  - Broadcasts Elegoo SDCP `M99999` over UDP `:3000` (255.255.255.255 + local `/24` broadcast addresses).
  - Probes Anycubic LAN Mode HTTP `:18910/info` across detected private `/24` subnet(s) with concurrency cap `32`, `280ms` per-host timeout, and hard total time budget (`<= 2.6s`).
  - Strictly validates subnets to RFC1918 private LAN ranges (`10.x`, `172.16-31.x`, `192.168.x`) only.
- Added `POST /api/printers/discover` (`@Roles('admin')`, `@RateLimit(6, 60_000)`) in `PrintersController` / `PrintersService`, cross-referencing discovered printers against PostgreSQL in 1 single query (`alreadyRegistered` + `existingPrinterId`).

### Verification & 3-Way Audit
- **Tests:** `npm run typecheck` + `npm test` → 7/7 test suites, 21/21 tests PASS.
- **Security Catch:** Unit test caught that `isAllowedPrinterIp('8.8.8.10')` permitted public IPs; tightened `normalizePrivateSubnet()` to enforce strict RFC1918 private LAN ranges only so LAN discovery can never be abused as a public internet scanner.
- **DB/N+1:** Single `prisma.printer.findMany` to tag registered vs new printers (zero N+1).

---

## 2026-11-25 — Elegoo Centauri Carbon (CC1) SDCP WebSocket Driver & LAN Scanner Fixes

### Root Causes Diagnosed from Real Hardware Test
1. **Elegoo CC1 vs CC2 protocol mismatch:** Discovered `Centauri Carbon` (FW `V1.6.49`) speaks **SDCP v3 over WebSocket (`ws://<ip>:3030/websocket`)**, not CC2 MQTT `:1883`.
2. **Anycubic LAN scan missed `.207`:** Virtual Hyper-V/WSL adapter (`172.30.112.0/24`) consumed half the scan budget (`2.6s` across 508 IPs) and some Kobra firmwares return non-200 on unauthenticated `/info` while running LAN Mode on `:18910` + `:9883`.

### Changes
- Added `src/adapters/elegoo/drivers/cc1/cc1.driver.ts` (SDCP v3 WebSocket driver, camera `:3031/video`) and registered `cc1` alongside `cc2` in `ElegooAdapter`.
- Updated `src/adapters/discovery/lan-discovery.service.ts` (+ `lan-discovery.spec.ts`):
  - Properly distinguishes `Centauri Carbon` (`cc1`) vs `Centauri Carbon 2` (`cc2`).
  - Filters out virtual interfaces (`vEthernet`, `WSL`, `Docker`, `Hyper-V`, `VMware`, `VirtualBox`, `Tailscale`, `ZeroTier`) and prioritizes `192.168.x` physical LANs.
  - Increased Anycubic scan concurrency to `64`, timeout to `500ms`, budget to `4.2s`, and added TCP `:9883` fallback probe when `:18910` responds without public `/info` JSON.

### Verification
- `npm run typecheck` + `npm test` → 7/7 test suites, 21/21 tests PASS.


---

## 2026-11-29 — Badee Slicer Dual-Engine Pass-Through & 100-CCU Disk-Backed Architecture (8 vCPU / 8 GB RAM)

### Changes
- **Dual-Engine 531-Param Slicer Pass-Through (`src/slicer/slicer.service.ts`, `slicer-worker/server.mjs`):**
  - Mở rộng `slicerSettingsSchema` nhận đầy đủ `elegooProfiles` (`process` / `filament` / `machine`) vào khóa cache SHA-256 và payload worker; map 45+ khóa mở rộng vào `prusa-slicer` INI + hỗ trợ native `orca-slicer` CLI JSON (`--ensure-on-bed --arrange --slice 0`).
- **100-CCU Disk-Backed Input Spool & Gzip Output Cache (`src/slicer/slicer.controller.ts`, `src/slicer/slicer.service.ts`, `src/config/env.ts`, `docker-compose.yml`):**
  - Thêm `POST /api/slicer/jobs/upload` (`multipart/form-data` + `multer diskStorage`) stream trực tiếp `.stl` binary ra `SLICER_SPOOL_DIR/in` (0 bytes STL trên V8 Heap, giảm 33% băng thông so với Base64).
  - Nén G-code output bằng `zlib.gzip` xuống `SLICER_SPOOL_DIR/cache/<sha256>.gcode.gz` (LRU 200 files, 0 bytes `gcodeText` nằm chết trong RAM) và memoize kết quả `validateSlicedGcode` theo hardware spec fingerprint.
  - Bảo vệ job đang `queued`/`slicing` không bao giờ bị `storeJob()` evict (xóa hoàn toàn lỗi `404 JOB_EVICTED` ở >40 CCU), thêm in-flight coalescing, backpressure HTTP `429` (`MAX_PENDING_QUEUE=150`), tự hủy job `queued` cũ khi `replaceQueued=true`, và trả `queuePosition` + `estimatedWaitSec`.
  - Cập nhật `slicer-worker/server.mjs` & `docker-compose.yml`: hỗ trợ đọc file zero-copy qua shared volume `/shared/slicer-spool` (có chặn path traversal), pin `--threads ${SLICER_THREADS_PER_JOB}` chống context-switch thrashing, và tham số hóa `SLICER_CPUS` / `SLICER_MEM_LIMIT` / `SLICER_CONCURRENCY`.

### Verification & Audit 3 chiều
- **Tests & Stress Test:**
  - `npx tsc --noEmit` + `npx vitest run` → **10/10 suites, 29/29 tests PASS**.
  - Live stress test: 50 user cache-hit giảm từ `9.41s` → `0.21s` (**45× nhanh hơn**); 100 CCU multipart cache-hit đạt **100/100 (0.47s, 214.4 req/s)**; 45 user slice độc lập đồng thời tăng từ `40/45` (5 lỗi `404`) → **45/45 (100%, 0 lỗi)**.
- **Hiệu suất:** 0 MB STL/G-code lưu trong V8 Heap khi xếp hàng/cache; event-loop không còn bị block bởi re-validate G-code khi cache-hit; `prusa-slicer` bị kẹp `--threads` tránh tranh chấp CPU.
- **Database & N+1:** Mỗi request slice chỉ gọi 1 query `prisma.printer.findUnique` với `select` tối thiểu (0 N+1).
- **Bảo mật:** `slicer-worker` ép `path.resolve(filePath).startsWith(SHARED_DIR + path.sep)` chống path traversal; `FilesInterceptor` giới hạn 12 file × 20 MB, chỉ nhận `.stl`; giữ nguyên clamping nhiệt độ phần cứng (`clampSlicerSettingsToHardware`) và `GcodeValidatorService`.


---

## 2026-11-30 — Raise File Upload & Payload Limits to 50 MB Across All Routes

### Changes
- [src/main.ts](../src/main.ts): Raised route-scoped `json({ limit: '72mb' })` (to accommodate 50 MB binary `.stl` as Base64 JSON and 50 MB `.gcode` text) on `/api/printers/:id/validate-gcode`, `/api/printers/:id/upload-print`, `/api/queue`, `/api/orders/analyze-stl`, `/api/public/analyze-stl`, `/api/slicer/jobs`, while preserving strict `512kb` global limit.
- [src/slicer/slicer.controller.ts](../src/slicer/slicer.controller.ts): Raised `FilesInterceptor` `fileSize` cap from `20MB` to `50 * 1024 * 1024`.
- [src/slicer/slicer.service.ts](../src/slicer/slicer.service.ts) & [src/orders/orders.service.ts](../src/orders/orders.service.ts): Raised `stlBase64` Zod limit to `70 * 1024 * 1024` (~50 MB binary).
- [src/printers/printers.service.ts](../src/printers/printers.service.ts) & [src/queue/queue.service.ts](../src/queue/queue.service.ts): Raised `gcodeText` Zod limit from `16MB` to `50 * 1024 * 1024`.
- [slicer-worker/server.mjs](../slicer-worker/server.mjs): Raised `readJsonBody` limit to `80 * 1024 * 1024` and `execFile` `maxBuffer` to `8 * 1024 * 1024`.

### Verification & Audit 3 chiều
- **Tests:** `npx tsc --noEmit` + `npx vitest run` → **10/10 suites, 29/29 tests PASS**.
- **Hiệu suất:** Multipart route `/api/slicer/jobs/upload` streams up to 50 MB binary STL files directly to SSD (`SLICER_SPOOL_DIR/in`) without holding STL buffers in V8 Heap.
- **Bảo mật:** Global JSON body cap remains `512kb` outside upload/slice endpoints against DoS payloads.

## 2026-12-04 — Full 4-Phase Upgrade Execution (`upgrade.md`)
- **Database (`prisma/schema.prisma`)**: Added `OrderStatus.qc`, `SliceRecord`, `CalibrationRun`, `PrinterTunedProfile` (synced via `npx prisma db push`).
- **Slice & Print History + Runtime (`slicer/`, `printers/`)**: Persisted compressed `.gcode.gz` slice & print artifacts on disk + DB; added `/api/slicer/history*`, `/api/printers/:id/active-gcode`, `/api/printers/:id/history`, and batch-computed `totalPrintSeconds` / `totalPrintsCount` (`computeRuntimeFromJobs`, 2 unit tests).
- **Multi-Vendor Calibrations (`calibrations/`)**: Added `CalibrationsModule` with photo uploads (`uploads/calibrations/`, MIME + 8MB + path-traversal validation), evaluation & upsert into `PrinterTunedProfile` (`mergeTunedProfilePatch`, 2 unit tests).
- **Orders Lifecycle & Queue Controls (`orders/`, `queue/`)**: Added `PATCH /api/orders/:id/status` (6-stage state machine with `qc` & reprint, 2 unit tests) and `PATCH /api/queue/:id/priority`, `PATCH /api/queue/:id/assign`, `POST /api/queue/:id/retry`.
- **Verification**: `npx tsc --noEmit` 0 errors; `npx vitest run` 13/13 files (39/39 tests) passed.

## 2026-12-04 — Bambu Lab A1 (+ AMS Lite) Driver & SSDP Discovery
- **Database (`prisma/schema.prisma`)**: Added `bambu` to `PrinterBrand` enum (`npx prisma db push` synced).
- **Driver (`src/adapters/bambu/`)**: Implemented `BambuA1Driver` (MQTT over TLS `:8883`, Implicit FTPS `:990` with TLS session reuse, 4-slot AMS Lite telemetry/load/unload/slot-edit, speed modes 1–4, chamber light, auto bed leveling, vibration calibration), `BambuAdapter` (`a1`, `a1-mini`), and `BambuModule`.
- **LAN Discovery (`src/adapters/discovery/lan-discovery.service.ts`)**: Added Bambu SSDP UDP `:2021` listener (`parseBambuSsdpPacket`) detecting A1 (`N2S`) and A1 Mini (`N1`).
- **Specs & API (`printer-specs.ts`, `printers.service.ts`)**: Added `bambu:a1` (`256×256×256mm`) and `bambu:a1-mini` (`180×180×180mm`) specs and `serialNumber` field on printer creation.
- **Verification**: `npx tsc --noEmit` 0 errors; `npx vitest run` 14/14 files (42/42 tests, including 3 new `bambu-telemetry.spec.ts` tests) passed.

## 2026-12-04 — Full 16-Model BambuStudio Driver Suite + TLS :8883 LAN Discovery
- **16-Model Bambu Catalog (`src/adapters/bambu/bambu-catalog.ts`)**: Ported all 16 FDM printers from `BambuStudio/resources/printers/*.json` (`a1`, `a1-mini`, `a2l`, `p1p`, `p1s`, `p2s`, `p3c`, `x1`, `x1c`, `x1e`, `x2d`, `h2s`, `h2d`, `h2d-pro`, `h2c`, `h3c`) with exact `model_id`, 3-char `sn_prefix`, thermal/motion limits, and capabilities.
- **Dual LAN Discovery (`lan-discovery.service.ts`)**: Added `scanBambuTls8883` (parallel TCP+TLS `:8883` `BBL CA` certificate inspection extracting 15-char Serial Number from `subject.CN` — bypasses Wi-Fi router SSDP multicast isolation!) alongside active `M-SEARCH` SSDP on `:2021`/`:1990`.
- **`.gcode.3mf` Auto-Packager & Local 720p Camera (`bambu-3mf.util.ts`, `bambu-camera.util.ts`)**: Wraps raw `.gcode` into genuine PKZIP `.gcode.3mf` (`Metadata/plate_1.gcode` + MD5 + PNG thumbnail) for `project_file` + AMS slot mapping, and streams TLS `:6000` 720p camera frames as MJPEG via `/api/printers/:id/camera-stream`.
- **Verification**: `npx tsc --noEmit` 0 errors; `npx vitest run` 14/14 files (44/44 tests) passed.
