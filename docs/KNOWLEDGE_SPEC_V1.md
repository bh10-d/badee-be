# KNOWLEDGE_SPEC_V1.md — Quy chuẩn Kho Tri thức PrintFarm (v1.0 — V1 Compatibility Layer)

> **TRẠNG THÁI CHÍNH THỨC (Phase 10.5):** Tài liệu này được duy trì làm **V1 Compatibility Layer** (tương thích ngược cho JSON/Markdown import bundle, Controlled Vocabulary và UI legacy).  
> **Single Source of Truth chính thức (V2):**
> - Schema & vòng đời tri thức: [KNOWLEDGE_SCHEMA.md](./KNOWLEDGE_SCHEMA.md)
> - Chính sách bằng chứng & chống nâng cấp khống: [KNOWLEDGE_EVIDENCE_POLICY.md](./KNOWLEDGE_EVIDENCE_POLICY.md)
> - Cầu nối code chính thức: [knowledge-v1-v2-bridge.ts](../src/slicing-intelligence/knowledge/knowledge-v1-v2-bridge.ts) & [knowledge-governance.service.ts](../src/slicing-intelligence/knowledge/knowledge-governance.service.ts)
>
> **Quy tắc chuyển đổi bắt buộc `trustLevel` (V1) ↔ `verificationStatus` (V2):**
> - `unverified` (V1) → `unverified` (V2)
> - `community` (V1) → `pending_review` / `unverified` (V2) — **chỉ mang tính tham khảo/advisory**, không tự động trở thành quy tắc cứng hoặc vượt rào phần cứng
> - `factory_verified` (V1) → **`evidence_backed` (V2)** (bảo thủ) — **KHÔNG BAO GIỜ tự nâng cấp thành `empirical_verified` V2** nếu chưa có bản ghi `KnowledgeEvidenceRecord` chứng minh `internal_physical_verification`, `controlled_experiment`, `independent_replication` hoặc `manufacturer_documentation`.
> - Mọi đường ghi (`POST /api/dataset/knowledge`, `POST /api/dataset/knowledge/import`, `PATCH /api/dataset/knowledge/:id/trust`, AI tool `propose_knowledge_entry`) đều đi qua `KnowledgeGovernanceService` và lưu đầy đủ `missingInformation` mà **không bao giờ tự bịa dữ kiện bị thiếu**.
>
> **Single Source of Truth V1 alias/template parser:** [knowledge-spec.ts](../src/dataset/knowledge-spec.ts), được trả kèm metadata V2 tại `GET /api/dataset/knowledge/schema` và AI tool `get_knowledge_spec`.

---

## 1. 4 Khuôn mẫu chuẩn (`template`)

| `template` | Map DB `entryType` | Mục đích | Phần dữ liệu có cấu trúc bắt buộc / khuyến nghị |
| :--- | :--- | :--- | :--- |
| `filament_spec` | `community_preset` | Bảng thông số hãng nhựa (CAILAB, RMERME, eSUN…) | `appliesToMaterials`, nhiệt vòi/bàn, quạt Min/Max, lưu lượng max, nhiệt/giờ sấy, cờ phần cứng (`requiresEnclosure`, `requiresHardenedNozzle`, `forbidAms`) |
| `machine_profile` | `community_preset` | Hồ sơ & giới hạn phần cứng dòng máy | `appliesToBrands`, `appliesToModels`, `nozzle_type`, `auxiliary_fan`, `support_chamber_temp_control`, `forbiddenMaterials`, `warning` |
| `troubleshooting` | `troubleshooting` | Playbook chẩn đoán & sửa lỗi in (kéo tơ, sẹo support, sọc Z…) | `defectTags`, phạm vi máy/nhựa, thông số khắc phục chuẩn từ danh mục `parameters`, cấu trúc 3 phần (*Dấu hiệu → Nguyên nhân → Cách xử lý*) |
| `quick_note` | `tip_advice` hoặc `video_guide` | Ghi chú nhanh, mẹo thực chiến, link YouTube/FB hoặc video quay | Chỉ cần `title` + `content` (+ `sourceUrl` hoặc đính kèm media). Không cần `parameterPatchJson`. |

---

## 2. Từ điển chuẩn (Controlled Vocabulary)

Hệ thống tự động chuẩn hóa alias phổ biến (vd: `"Kobra X" → "kobra-x"`, `"PLA Dạ Quang" → "PLA-GLOW"`, `"nozzle_temp" → "nozzle_temperature"`) và trả danh sách cảnh báo rõ ràng (không âm thầm bỏ qua).

### Hãng (`appliesToBrands`)
- `bambu`, `elegoo`, `anycubic`

### Dòng máy (`appliesToModels`)
- **Bambu khung hở (KHÔNG in ABS/ASA):** `a1`, `a1-mini`, `a2l`, `p1p`
- **Bambu buồng kín:** `p1s`, `p2s`, `x1c`, `x1e` *(có sưởi)*, `h2s` *(có sưởi)*, `h2d` *(có sưởi)*, `h2c` *(có sưởi)*
- **Elegoo buồng kín:** `cc1`, `cc2`
- **Anycubic khung hở:** `kobra-x`

### Vật liệu (`appliesToMaterials`)
- Chuẩn: `PLA`, `PLA+`, `PLA MATTE`, `PLA SILK`, `PETG`
- Mài mòn *(cấm vòi `stainless_steel` / `brass`)*: `PLA-CF`, `PLA-GLOW`, `PETG-CF`, `PA-CF`
- Nhiệt cao *(chỉ máy buồng kín)*: `ABS`, `ASA`, `PA-CF`, `PC`
- Dẻo *(cấm nạp qua AMS / ACE Pro)*: `TPU`, `TPU 95A`

### Khóa thông số chạy Engine 3 tầng (`parameterPatchJson`)
- **Nhiệt & Sấy:** `nozzle_temperature`, `hot_plate_temp`, `drying_temp_c` *(tham khảo)*, `drying_hours` *(tham khảo)*
- **Quạt & Làm mát:** `fan_min_speed`, `fan_max_speed`, `additional_cooling_fan_speed`, `close_fan_the_first_x_layers`, `slow_down_layer_time`, `slow_down_min_speed`
- **Đùn & Rút nhựa:** `filament_max_volumetric_speed`, `filament_flow_ratio`, `filament_retraction_length`, `retraction_length`, `retraction_speed`, `z_hop`
- **Tốc độ & Gia tốc:** `outer_wall_speed`, `inner_wall_speed`, `sparse_infill_speed`, `default_acceleration`, `outer_wall_acceleration`, `overhang_1_4_speed`, `overhang_2_4_speed`, `overhang_3_4_speed`
- **Chất lượng & Support:** `wall_loops`, `wall_sequence`, `brim_width`, `elefant_foot_compensation`, `support_top_z_distance`, `support_interface_top_layers`, `support_interface_spacing`, `support_object_xy_distance`
- **Hậu tố theo vật liệu** *(tùy chọn cho bài hồ sơ máy đa nhựa)*: `*_pla`, `*_petg`, `*_abs`, `*_asa`, `*_tpu` (vd `fan_min_speed_pla: 60`)
- **Siêu dữ liệuSpec (`_` prefix, không bị coi là tham số slicer):** `_specVersion`, `_template`, `_requiresEnclosure`, `_requiresHardenedNozzle`, `_forbidAms`, `_forbiddenMaterials`, `_warning`, `_machineScope`, `_sourceKind`, `_sourceRef`, `_aiGenerated`

---

## 3. Vòng đời tin cậy (`trustLevel`) & Rào an toàn AI

1. **`unverified` — Chờ duyệt (Nháp):** Trạng thái mặc định cho mọi bài do AI Agent trích xuất từ PDF/ảnh/video hoặc nạp từ gói Import. **Chưa kích hoạt trong bộ chẩn đoán G-code.**
2. **`community` — Tham khảo:** Hiển thị gợi ý đọc thêm & cho AI tra cứu, **tuyệt đối không tự sửa thông số in**.
3. **`factory_verified` — Chuẩn xưởng:** Chỉ con người (Admin/Operator) được duyệt lên mức này trên Web UI. Kích hoạt Cảnh báo an toàn Tầng 1 và Đề xuất thông số an toàn Tầng 2 (luôn đi qua Hardware Safety Gate & Brand Capability Filter).

> **Quy tắc bắt buộc đối với AI Agent:** Tool `propose_knowledge_entry` **luôn cưỡng chế `trustLevel = "unverified"`** và **tuyệt đối không bao giờ ghi đè** bài đã ở trạng thái `factory_verified`.

---

## 4. Định dạng trao đổi (JSON Bundle & Markdown Frontmatter)

### A. Markdown + YAML Frontmatter (dùng cho 1 hoặc nhiều bài ngăn bởi dòng `===`)

```markdown
---
template: filament_spec
kicker: CAILAB PETG
title: Thông số in CAILAB PETG tiêu chuẩn 0.4mm
summary: Vòi 235°C, bàn 75°C, quạt 30–60%, sấy 60–65°C trong 6–8h.
author: CAILAB Datasheet
sourceKind: datasheet_image
brands: [bambu, elegoo, anycubic]
models: [a1, cc1, kobra-x]
materials: [PETG]
tags: [stringing]
params:
  nozzle_temperature: 235
  hot_plate_temp: 75
  fan_min_speed: 30
  fan_max_speed: 60
  drying_temp_c: 65
  drying_hours: 6
---
## Bảng thông số khuyến nghị (vòi 0.4 mm)
| Mục | Giá trị | Ghi chú |
| --- | --- | --- |
| Đầu phun | 235°C | Hạ 5°C nếu kéo tơ |
| Bàn nhiệt | 75°C | Dùng keo thỏi trên Smooth PEI |
```

### B. JSON Spec v1 Bundle (dùng cho Import UI hoặc `propose_knowledge_entry`)

```json
{
  "specVersion": "1.0",
  "entries": [
    {
      "template": "filament_spec",
      "kicker": "CAILAB PETG",
      "title": "Thông số in CAILAB PETG tiêu chuẩn 0.4mm",
      "summary": "Vòi 235°C, bàn 75°C, quạt 30–60%, sấy 60–65°C trong 6–8h.",
      "authorCredit": "CAILAB Datasheet",
      "sourceKind": "pdf",
      "sourceRef": "setting-nhua-cailab-rmerme.pdf",
      "appliesToBrands": ["bambu", "elegoo", "anycubic"],
      "appliesToModels": ["a1", "cc1", "kobra-x"],
      "appliesToMaterials": ["PETG"],
      "defectTags": ["stringing"],
      "parameterPatchJson": {
        "nozzle_temperature": 235,
        "hot_plate_temp": 75,
        "fan_min_speed": 30,
        "fan_max_speed": 60,
        "drying_temp_c": 65,
        "drying_hours": 6
      },
      "content": "## Bảng thông số khuyến nghị\n- Nhiệt đầu phun: `235°C`\n- Nhiệt bàn: `75°C`"
    }
  ]
}
```

---

## 5. Luồng nạp chuẩn từ PDF / Ảnh / Video bằng AI Agent

1. AI gọi `get_knowledge_spec` để lấy danh sách chính xác `brands`, `models`, `materials`, `parameters`, `suggestedDefectTags`.
2. AI đọc PDF / ảnh bảng nhựa / video / ghi chú của chủ xưởng, lọc trùng, tách riêng phạm vi máy buồng kín vs khung hở, chuẩn hóa theo 4 `template` trên.
3. AI gọi `propose_knowledge_entry` (1 bài hoặc batch tối đa 25 bài) → hệ thống tự validate, gắn cờ `_aiGenerated: true` và đặt `trustLevel: "unverified"`.
4. Chủ xưởng mở tab **Tri thức & Video → Chờ duyệt**, xem nhanh bảng thông số đã chuẩn hóa, sửa nhỏ nếu cần rồi bấm **Duyệt → Chuẩn xưởng** (hoặc **Tham khảo**).
