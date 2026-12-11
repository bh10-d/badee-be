# ARCHITECTURE.md — PrintFarm Backend

## 1. Cấu trúc module (`src/`)
- `config/env.ts`: Validate toàn bộ biến môi trường qua Zod (`API_PORT >= 6000`, `DATABASE_URL`, `CREDENTIALS_ENCRYPTION_KEY`).
- `common/`: `crypto.util.ts` (AES-256-GCM credentials), `network.util.ts` (IPv4 + chống SSRF), `rate-limit.guard.ts`.
- `database/`: `PrismaService` + `DatabaseModule` kết nối PostgreSQL.
- `auth/`: `AuthModule` (global `AuthGuard` kiểm tra sống `isActive` + `role` từ DB mỗi request ngăn JWT cũ vượt rào, `@Public()`, `@Roles()`, `scrypt` password hashing, HMAC-SHA256 JWT, auto-seed Admin, `GET/PATCH /api/auth/me` Zod `.strict()` tự cấp mới JWT, `POST /api/auth/change-password` có rate-limit, và bộ API tách biệt tuyệt đối cho nhân sự `/api/auth/users/system` vs khách hàng `/api/auth/users/customers` không hề có trường `role` + phát sự kiện cắt WebSocket tức thì).
- `rentals/`: `RentalsModule`, `RentalPolicyService` (khóa lệnh nguy hiểm, giới hạn nhiệt & chặn raw G-code cho renter), `GcodeValidatorService`.
- `adapters/`: Gom chuẩn hóa theo **tên hãng (`<brand>/drivers/<model>/` + `protocol/`)**:
  - `adapters/core/`: `IPrinterDriver`, `IBrandAdapter`, `UnifiedPrinterState`, `PrinterRegistryService`, `printer-specs.ts`.
  - `adapters/discovery/`: `LanDiscoveryService` (SDCP, Anycubic LAN, Bambu SSDP/TLS:8883).
  - `adapters/elegoo/`: `ElegooAdapter` → `drivers/cc1/cc1.driver.ts`, `drivers/cc2/` (`cc2.driver.ts`, `cc2.protocol.ts`).
  - `adapters/anycubic/`: `AnycubicAdapter` → `drivers/kobra-x/` (`kobra-x.driver.ts`, `kobra-x.protocol.ts`, `kobra-x-handshake.spec.ts`).
  - `adapters/bambu/`: `BambuAdapter`, `bambu-catalog.ts` → `drivers/bambu-lan.driver.ts` (`BambuLanDriver`, driver LAN dùng chung cho 16 dòng A/P/X/H) + `protocol/` (`bambu-3mf.util.ts`, `bambu-camera.util.ts`, `bambu-ftps.util.ts`, `bambu-hms.util.ts`, `bambu-telemetry.util.ts`, `bambu-telemetry.spec.ts`).
- `printers/`: `PrintersController`, `PrintersService` (CRUD, telemetry, lệnh điều khiển), `PrinterFilesService` (SD card & timelapse browser, upload/download/delete), `printers.schemas.ts` (Zod DTOs).
- `queue/`: Hàng đợi in + atomic `$transaction` kiểm tra `bedStatus === 'clean'` + Auto-Dispatcher nền 15s (mặc định OFF) + hỗ trợ chu kỳ lặp `loopTarget`/`loopMode` (`single_file` | `queue_cycle`) & kích hoạt quét camera hậu đẩy mẫu theo `bedClearPolicy`.
- `farmloop/`: **Hệ thống Tự động Đẩy mẫu, Lặp vòng 24/7 & Phân tích Camera Bàn sạch** (`farmloop-processor.service.ts` tiền xử lý `.gcode`/`.gcode.3mf` lặp `1–99` vòng kèm cập nhật MD5, `printer-ejection-kinematics.ts` vùng an toàn & keep-out theo hãng/model, `gcode-section-parser.util.ts`, `gcode-tuning-rewriter.util.ts` ghi đè `Bed Temp`/`Z-Offset`/`Bottom Surface Flow` chuẩn xác trên cả `M82`/`M83`, `detachment-gcode-builder.util.ts` sinh chuỗi nguội + đẩy 5 bước gia tốc thấp + Dry-Run 0°C + Targeted Re-Sweep, `bed-vision-analyzer.util.ts` & `bed-vision.service.ts` tính Homography 4 góc PEI + trừ nền bù sáng `16×16` + phát hiện vùng dơ + chặn kẹt `maxResweepAttempts=2`, `farmloop-presets.service.ts` seed 6 preset chuẩn hệ thống).
- `spools/`: Quản lý kho cuộn nhựa `FilamentSpool`, gán khe AMS/ACE và tự động trừ gram sau khi hoàn tất in.
- `calibrations/`: Lưu/nạp profile hiệu chuẩn đã tinh chỉnh theo máy & vật liệu.
- `print-config/`: **Single Source of Truth** cho thông số in & chẩn đoán (`data/slicer-schema.json` chứa 531 thông số FFF dùng chung + `data/presets/` chuẩn **Brand Preset Pack Registry** gồm `preset.types.ts`, `elegoo.presets.ts`/`.json`, `anycubic.presets.ts`, `bambu.presets.ts`, `index.ts`; `CustomPrintProfile` lưu PostgreSQL). Từ Phase 10.5, `PrintConfigController` bổ sung `POST /api/print-config/analyze-stl` (gọi `GeometryAnalysisService`) và `POST /api/print-config/analyze-gcode` (trần Zod `140 MB`, Express JSON `160 MB`) chạy song song đường legacy UI (`evaluatorRole: 'legacy_ui_diagnostic_only'`, `exposedSlopeLayers` đã đo full-res trước decimation) và **canonical Intelligence Engine V2** (`intelligenceV2`: `CanonicalGcodeMeasurementService` → `buildPrintContext` → `AdvancedRagService.retrieveFromDatabase` → `IndependentEvaluationService` → `CandidateProposalService`).
- `slicing-intelligence/`: **Intelligent Slicing Engine V2** (tách biệt hoàn toàn khỏi `RentalsModule`/`AdaptersModule`, chỉ phụ thuộc `DatabaseModule` và tự cung cấp `GcodeValidatorService` thuần):
  - `context/`: `GeometryAnalysisService` (pre-slicing STL analysis, manifold/watertight có `topologySkippedReason` + provenance), `print-context.ts` (tách `recommendedLineWidthRangeMm` `0.9–1.4×` vs `hardValidationLineWidthRangeMm` `0.85–1.6×`, scope `CalibrationContext` theo printer instance + nozzle + filament identity).
  - `configuration/`: `config-resolver.ts` (9 lớp ưu tiên bảo vệ giới hạn phần cứng & calibration), `patch-provenance.ts`, `state-isolation.ts`, `conflict-resolver.ts`, `effective-config-pipeline.ts`.
  - `measurement/`: `CanonicalGcodeMeasurementService` (đo full-resolution tách biệt hoàn toàn với preview decimation, hỗ trợ genuine streaming `measureFileStream()` qua `fs.createReadStream`/`zlib.createGunzip`/`readline` với `ioMode`, tách `objectLayerCount`/`supportOnlyLayerCount`/`nonObjectNonSupportLayerCount`, tính `normalizedToolpathHash`).
  - `evaluation/`: `IndependentEvaluationService` (tách độc lập với advisor, `physicalQc.status = 'UNKNOWN'` khi chưa in thật, 7-axis Pareto constraint feasibility gating).
  - `knowledge/`: `KnowledgeGovernanceService`, `MultiSlicerIngestionService`, `knowledge-v1-v2-bridge.ts` (single source of truth mapping V1 ↔ V2).
  - `retrieval/`: `AdvancedRagService` (11 tầng truy xuất trên PostgreSQL dùng GIN FTS index `PrintKnowledgeEntry_fts_gin_idx` với disjunctive `to_tsquery` + `ts_rank_cd`, kiểm tra tương thích ngữ cảnh, làm sạch prompt injection, chính sách chống rò rỉ `evaluationMode` khóa cứng `validation` & `held_out`), `KnowledgeRelationshipGraphService`, `ai-reasoning-contract.ts` (Zod `.strict()` grounded proposal).
  - `optimization/`: `parameter-registry.ts`, `FunctionalAdvisorsService` (chỉ áp dụng tri thức đã kiểm chứng, giữ community ở mức advisory), `RefinementStrategiesService`, `CandidateProposalService`.
  - `safety/`: `HardwareSafetyGateService` (3 tầng Parameter / Cross-parameter / Final G-code), `firmware-capability-registry.ts`.
  - `experiments/`: `HeadlessSlicingService` (chặn cứng vi phạm `hardware_absolute_limit` trước khi gọi OrcaSlicer), `HttpOrcaWorkerAdapter` (HTTP production tới Docker OrcaSlicer 2.3.0 `:6010`, hỗ trợ `.3mf` `layerRanges`), `ExperimentRepositoryService` (lưu `VirtualExperimentRecord` + `normalizedToolpathHash` vào PostgreSQL), `ExperimentArtifactStorageService` (SHA-256 gzip deduplication), `KnowledgeFeedbackService`.
- `dataset/`: **Kho Dataset Mẫu in & Tri thức Đa phương tiện** (`DatasetStorageService`, `CameraSnapshotService`, `DatasetCaptureService`, `knowledge-spec.ts` V1 compatibility parser, `DatasetService` tích hợp bắt buộc `KnowledgeGovernanceService` trên `createKnowledge`, `importKnowledge`, `updateKnowledgeTrust` và `getKnowledgeSchema` trỏ Single Source of Truth sang `KNOWLEDGE_SCHEMA.md` + `KNOWLEDGE_EVIDENCE_POLICY.md`).
- `agent-tools/`: **Cổng Function Calling `/api/agent/tools`** (`GET /api/agent/tools` JSON Schema + `POST /api/agent/tools/:toolName` + `POST /api/agent/tools/batch`), 16 Phase-1 tools (bao gồm `get_knowledge_spec` & `propose_knowledge_entry` khóa cứng `unverified`) có kỷ luật payload (`detailLevel`, `include[]`, `limit`, `cursor`, `truncated`), xác thực Scoped `AgentApiKey` (`read_only | vision_annotator | advisor`) + `AgentToolAuditLog`.
  - **Nhắc nhớ Phase 2 (`executeEnabled: false`):** Các hàm **Execute** (`send_printer_command`, `start_slice_and_print`, `dispatch_queue_job`, `confirm_bed_clear`, `apply_tuned_profile`) **CHƯA bật ở Phase 1** và được liệt kê rõ trong `deferredExecuteTools`.
- `media/`: `MediaMtxService` đăng ký path stream camera (CC2 MJPEG / Kobra X HTTP-FLV / Bambu RTSPS → WebRTC/WHEP) vào MediaMTX `:6997`.
- `orders/`: `OrdersController`, `OrdersService`, `orders-analytics.util.ts`, `SlicerQuoteService`, `StlAnalyzerService`, `PlateBatcherService`.
- `ws/`: `FarmWsGateway` (`/ws`) gom batch telemetry theo chu kỳ `WS_BROADCAST_INTERVAL_MS` (`500ms`) + kiểm tra hết hạn/revoke phiên thuê.
- `slicer/`: `SlicerController`, `SlicerService`, `SlicerHistoryService` (SQLite/PostgreSQL lịch sử cắt lớp), `slicer.schemas.ts` (Zod DTOs) + Docker sidecar `slicer-worker/` (port `6010`, tách 4 module):
  - `slicer-worker/server.mjs`: HTTP server, điều phối CLI OrcaSlicer/PrusaSlicer & post-processing.
  - `slicer-worker/gcode-templates.mjs`: Start/End/Layer G-code chuẩn Elegoo CC1/CC2, Anycubic Kobra X, Bambu A1.
  - `slicer-worker/profile-builders.mjs`: Bộ build JSON OrcaSlicer 531 thông số & INI PrusaSlicer 90+ thông số + kẹp trần phần cứng.
  - `slicer-worker/threemf-builder.mjs`: Đóng gói PKZIP `.3mf` đa màu chuẩn BambuStudio (`paint_color`/`paint_supports`/`paint_seam`).

## 2. Chất lượng mã nguồn & Kiểm thử
- **Linter:** Biome (`biome.json`, `npm run lint` — `noExplicitAny: error`, `noUnusedImports: error`, `noUnusedVariables: error`).
- **Unit & Integration Tests:** Vitest (`npm test` — 38 suites / 162 tests, bao gồm toàn bộ Phase 0–10.5 regression, golden benchmark, contract consistency & 10-axis evaluator sensitivity).
- **Payload Limits (G-code 40–84 MB):** Express JSON route limit `160 MB` (`src/main.ts`), Zod `analyzeGcodeRequestSchema.gcodeText` `140 MB`, Docker Slicer Worker HTTP body `150 MB` (`TIMEOUT_MS` max `300s`).

## 3. Bản đồ Port (`.env`)
- `API_PORT=6001`, `POSTGRES_PORT=6432`, `MEDIAMTX_HLS_PORT=6888`, `MEDIAMTX_WEBRTC_PORT=6889`, `MEDIAMTX_API_PORT=6997`, `SLICER_PORT=6010`.

## 4. Schema PostgreSQL (`prisma/schema.prisma`)
- `Printer` (unique `ip`, index `(brand, model)`, `(mode, bedStatus)`, `isEnabled`).
- `PrintJob` (index `(printerId, status, priority DESC, createdAt ASC)`, `(status, createdAt ASC)`).
- `PrinterEvent` (index `(printerId, createdAt DESC)`, `(level, createdAt DESC)`).
- `FilamentSpool`, `PrintOrder`, `RentalSession`, `User`, `PrinterTunedProfile`, `SliceRecord`, `CalibrationRun`.
- `CustomPrintProfile`, `PrintDatasetSample`, `DatasetMedia`, `DatasetAnnotation`, `PrintKnowledgeEntry` (mở rộng cột V2 + GIN FTS `PrintKnowledgeEntry_fts_gin_idx`), `KnowledgeEvidenceRecord`, `KnowledgeRelationship`, `KnowledgeVersionSnapshot`, `VirtualExperimentRecord` (kèm `normalizedToolpathHash` & unique `reproducibilityKey`), `AgentApiKey`, `AgentToolAuditLog`.
- `PrinterTunedProfile` mở rộng khóa phạm vi hiệu chuẩn (`nozzleDiameterMm`, `filamentId`, `filamentBrand`, `materialVariant`).
- `EjectionProfile` (`@@unique([brand, model, name])`, `@@index([brand, model, materialCode])`), `Printer` mở rộng (`autoEjectEnabled`, `ejectionProfileId`, `bedClearPolicy`, `bedVisionCalibrationJson`), `PrintJob` mở rộng (`loopTarget`, `loopCompleted`, `loopMode`, `ejectionProfileId`, `loopGroupId`).
