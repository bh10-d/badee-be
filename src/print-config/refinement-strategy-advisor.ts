import {
  clampPatchToMachineEnvelope,
  type ExposedTopSlopeZone,
  type MachineEnvelope,
  type PrintQualityReport,
  type QualityParamPatch,
  type RecommendedHeightRange,
  type SlopeOverlapAnalysis,
} from './print-quality-analyzer';

/**
 * ============================================================================
 * INDEPENDENT MODULE: Surface Refinement Strategy Advisor
 * ============================================================================
 * Architectural Boundary Contract:
 * - ZERO database / Prisma imports.
 * - ZERO direct querying of raw slicer parameter maps (`process`, `filament`, `machine`).
 * - Consumes ONLY frozen, read-only Advisory Signal Packets emitted by independent
 *   producer modules (G-code Physics Analyzer, Knowledge Advisor, Scene Orientation,
 *   Machine Capability Envelope).
 * - Emits declarative, opt-in `RefinementStrategyProposal` intents whose parameter
 *   patches ALWAYS pass through the Hardware Safety Gate (`clampPatchToMachineEnvelope`)
 *   and brand schema capability filter before leaving this module.
 */

export interface SurfaceDiagnosticSignals {
  readonly geometryClass: 'organic_curved' | 'mechanical_flat' | 'mixed';
  readonly layerHeightMm: number;
  readonly wallLoops: number;
  readonly sizeMm: { readonly x: number; readonly y: number; readonly z: number };
  readonly slendernessRatio: number;
  readonly supportRatio: number;
  readonly hasTreeSupport: boolean;
  readonly supportStyle: string;
  readonly supportOnBuildPlateOnly: boolean;
  readonly supportTopZDistanceMm: number;
  readonly brimType: string;
  readonly brimWidthMm: number;
  readonly onlyOneWallTop: boolean;
  readonly preciseOuterWall: boolean;
  readonly topSurfacePattern: string;
  readonly infillWallOverlapPct: number;
  readonly exposedMidTopSurfaceLayers: number;
  readonly midTopSurfaceSegCount: number;
  readonly midTopShortStrokeRatio: number;
  readonly exposedTopZones: readonly ExposedTopSlopeZone[];
  readonly slopeOverlapAnalysis: SlopeOverlapAnalysis;
  readonly activeIssueCategories: readonly string[];
}

export interface KnowledgeCitationSignal {
  readonly entryId: string;
  readonly title: string;
  readonly trustLevel: 'community' | 'factory_verified';
  readonly matchedTags: readonly string[];
}

export interface KnowledgeAdvisorySignals {
  readonly hasCriticalHardwareAlerts: boolean;
  readonly citations: readonly KnowledgeCitationSignal[];
}

export interface SceneOrientationSignals {
  readonly objectCount: number;
  readonly maxTiltDeg: number;
  readonly buildVolumeMm: { readonly x: number; readonly y: number; readonly z: number };
  readonly activeStrategyIds: readonly string[];
}

export type KeyCollection = ReadonlySet<string> | readonly string[];

export interface BrandSchemaFilterSignal {
  readonly process: KeyCollection;
  readonly filament: KeyCollection;
  readonly machine: KeyCollection;
}

export interface StrategyTransformIntent {
  readonly mode: 'tilt_back';
  readonly axis: 'x';
  readonly angleDeg: number;
  readonly alternateAngleDeg?: number;
  readonly dropToBed: boolean;
  readonly clearAiHeightRanges: boolean;
}

export interface RefinementStrategyProposal {
  readonly id: 'local_fine_z_bands' | 'tilt_statue_reorient';
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly tradeoff: string;
  readonly estimatedTimeImpactLabel: string;
  readonly requiresSupportSwitch: boolean;
  readonly applied: boolean;
  readonly safetyGatePassed: boolean;
  readonly safetyNotes: readonly string[];
  readonly parameterPatches: readonly QualityParamPatch[];
  readonly heightRanges: readonly RecommendedHeightRange[];
  readonly transformIntent: StrategyTransformIntent | null;
  readonly citations: readonly KnowledgeCitationSignal[];
}

export interface RefinementStrategyAdvisorInput {
  readonly surfaceSignals: SurfaceDiagnosticSignals;
  readonly knowledgeSignals: KnowledgeAdvisorySignals;
  readonly sceneSignals: SceneOrientationSignals;
  readonly machineEnvelope: MachineEnvelope;
  readonly hiddenKeysFilter?: BrandSchemaFilterSignal | null;
  readonly lang: 'vi' | 'en';
}

const DEFAULT_BUILD_VOLUME = { x: 256, y: 256, z: 256 } as const;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Pure read-only signal extractor from Module A (`PrintQualityReport`).
 * Isolates downstream strategy advisors from ever touching raw G-code or raw parameter maps.
 */
export function extractSurfaceAdvisorySignals(
  report: Pick<PrintQualityReport, 'features' | 'slopeOverlapAnalysis' | 'issues'>,
): SurfaceDiagnosticSignals {
  const f = report.features;
  return {
    geometryClass: f.geometryClass,
    layerHeightMm: f.layerHeightMm,
    wallLoops: f.wallLoops,
    sizeMm: { x: f.sizeMm.x, y: f.sizeMm.y, z: f.sizeMm.z },
    slendernessRatio: f.slendernessRatio,
    supportRatio: f.supportRatio,
    hasTreeSupport: f.hasTreeSupport,
    supportStyle: f.supportStyle,
    supportOnBuildPlateOnly: f.supportOnBuildPlateOnly,
    supportTopZDistanceMm: f.supportTopZDistanceMm,
    brimType: f.brimType,
    brimWidthMm: f.brimWidthMm,
    onlyOneWallTop: f.onlyOneWallTop,
    preciseOuterWall: f.preciseOuterWall,
    topSurfacePattern: f.topSurfacePattern,
    infillWallOverlapPct: f.infillWallOverlapPct,
    exposedMidTopSurfaceLayers: f.exposedMidTopSurfaceLayers,
    midTopSurfaceSegCount: f.midTopSurfaceSegCount,
    midTopShortStrokeRatio: f.midTopShortStrokeRatio,
    exposedTopZones: f.exposedTopZones,
    slopeOverlapAnalysis: report.slopeOverlapAnalysis,
    activeIssueCategories: report.issues.map((i) => i.category),
  };
}

/**
 * Pure read-only signal extractor from Module B (Knowledge Advisor outputs on `PrintQualityReport`).
 * Transfers only citation metadata & safety flag — zero DB queries.
 */
export function extractKnowledgeAdvisorySignals(
  report: Pick<PrintQualityReport, 'safetyAlerts' | 'relatedReferences'>,
): KnowledgeAdvisorySignals {
  const citations: KnowledgeCitationSignal[] = (report.relatedReferences ?? []).map((ref) => ({
    entryId: ref.id,
    title: ref.title,
    trustLevel: ref.trustLevel,
    matchedTags: ref.matchedTags,
  }));
  return {
    hasCriticalHardwareAlerts: (report.safetyAlerts ?? []).some((a) => a.severity === 'critical'),
    citations,
  };
}

export function normalizeSceneOrientationSignals(raw?: {
  objectCount?: number;
  maxTiltDeg?: number;
  buildVolumeMm?: { x?: number; y?: number; z?: number };
  activeStrategyIds?: string[];
}): SceneOrientationSignals {
  const bx = Number(raw?.buildVolumeMm?.x);
  const by = Number(raw?.buildVolumeMm?.y);
  const bz = Number(raw?.buildVolumeMm?.z);
  return {
    objectCount: Math.max(1, Math.min(64, Math.round(Number(raw?.objectCount) || 1))),
    maxTiltDeg: Math.max(0, Math.min(180, Number(raw?.maxTiltDeg) || 0)),
    buildVolumeMm: {
      x: Number.isFinite(bx) && bx >= 80 ? bx : DEFAULT_BUILD_VOLUME.x,
      y: Number.isFinite(by) && by >= 80 ? by : DEFAULT_BUILD_VOLUME.y,
      z: Number.isFinite(bz) && bz >= 80 ? bz : DEFAULT_BUILD_VOLUME.z,
    },
    activeStrategyIds: Array.isArray(raw?.activeStrategyIds)
      ? raw.activeStrategyIds.filter((s): s is string => typeof s === 'string').slice(0, 8)
      : [],
  };
}

function hasHiddenKey(collection: KeyCollection | undefined, key: string): boolean {
  if (!collection) return false;
  return Array.isArray(collection) ? collection.includes(key) : (collection as ReadonlySet<string>).has(key);
}

function gateAndFilterPatches(
  patches: QualityParamPatch[],
  envelope: MachineEnvelope,
  hiddenFilter: BrandSchemaFilterSignal | null | undefined,
): { safePatches: QualityParamPatch[]; safetyNotes: string[] } {
  const safePatches: QualityParamPatch[] = [];
  const safetyNotes: string[] = [];

  for (const raw of patches) {
    const scopeHidden =
      raw.scope === 'process'
        ? hiddenFilter?.process
        : raw.scope === 'filament'
          ? hiddenFilter?.filament
          : hiddenFilter?.machine;
    if (hasHiddenKey(scopeHidden, raw.key)) {
      safetyNotes.push(`Filtered unsupported key ${raw.scope}.${raw.key} for ${envelope.machineLabel}`);
      continue;
    }
    const clamped = clampPatchToMachineEnvelope(raw, envelope);
    if (clamped.to !== raw.to) {
      safetyNotes.push(
        `Clamped ${raw.scope}.${raw.key}: ${String(raw.to)} -> ${String(clamped.to)} (${envelope.machineLabel})`,
      );
    }
    safePatches.push(clamped);
  }
  return { safePatches, safetyNotes };
}

function pickCitationsByKeywords(
  citations: readonly KnowledgeCitationSignal[],
  pattern: RegExp,
  tagKeywords: readonly string[],
): KnowledgeCitationSignal[] {
  return citations
    .filter((c) => {
      if (pattern.test(c.title)) return true;
      return c.matchedTags.some((t) => tagKeywords.includes(t.toLowerCase()));
    })
    .slice(0, 2);
}

/**
 * Pure, controlled Strategy Advisor.
 * Synthesizes opt-in high-leverage surface refinement strategies strictly from read-only
 * cross-module signal packets:
 *   A. `local_fine_z_bands` — Localized 0.10mm (half-layer) Z-bands + 7 concentric walls
 *      (transparently proposes Normal · Snug support switch only when Tree Support locks variable layer height).
 *   B. `tilt_statue_reorient` — Declarative -30° X-axis recline + bed-fit safety check + back-only supports + 6mm brim.
 */
export function synthesizeRefinementStrategies(
  input: RefinementStrategyAdvisorInput,
): RefinementStrategyProposal[] {
  const {
    surfaceSignals: s,
    knowledgeSignals: k,
    sceneSignals: sc,
    machineEnvelope: env,
    hiddenKeysFilter,
    lang,
  } = input;
  const isVi = lang === 'vi';
  const proposals: RefinementStrategyProposal[] = [];

  const eligibleZones = s.exposedTopZones
    .filter(
      (z) => (z.layerCount >= 2 || z.topSegments >= 40) && z.topSegments >= 25 && z.shortStrokeRatio >= 0.35,
    )
    .slice(0, 3);

  const hasShallowCurvedSlopes =
    eligibleZones.length > 0 &&
    (s.geometryClass === 'organic_curved' ||
      s.exposedMidTopSurfaceLayers >= 3 ||
      s.activeIssueCategories.includes('shallow_slope_top_exposure'));

  // --------------------------------------------------------------------------
  // STRATEGY A: Localized Fine Z-Bands (Variable Layer Height on Shallow Slopes)
  // --------------------------------------------------------------------------
  const localFineLayerH = round2(clamp(s.layerHeightMm * 0.5, env.minLayerH, env.maxLayerH));
  const localFineAlreadyActive = sc.activeStrategyIds.includes('local_fine_z_bands') && !s.hasTreeSupport;

  if (
    hasShallowCurvedSlopes &&
    s.layerHeightMm >= env.minLayerH + 0.04 &&
    localFineLayerH < s.layerHeightMm - 0.02
  ) {
    const rawPatches: QualityParamPatch[] = [];
    const requiresSupportSwitch = s.hasTreeSupport;

    if (requiresSupportSwitch) {
      rawPatches.push({
        scope: 'process',
        key: 'support_type',
        label: isVi ? 'Kiểu Support' : 'Support type',
        from: 'tree(auto)',
        to: 'normal(auto)',
        reason: isVi
          ? 'OrcaSlicer khóa chiều cao lớp biến thiên khi bật Tree Support — chuyển sang Normal để mở khóa lớp mỏng cục bộ'
          : 'OrcaSlicer locks variable layer height under Tree Support — switch to Normal to unlock local fine Z-bands',
        source: 'solver',
      });
      if (s.supportStyle !== 'snug') {
        rawPatches.push({
          scope: 'process',
          key: 'support_style',
          label: isVi ? 'Dáng Support' : 'Support style',
          from: s.supportStyle || 'default',
          to: 'snug',
          reason: isVi
            ? 'Normal Snug ôm sát vùng treo, dễ bóc, ít sẹo hơn Grid mặc định và tương thích 100% lớp biến thiên'
            : 'Normal Snug hugs overhangs tightly with less scarring than Grid and fully supports variable layer height',
          source: 'solver',
        });
      }
      if (s.supportTopZDistanceMm < 0.22) {
        rawPatches.push({
          scope: 'process',
          key: 'support_top_z_distance',
          label: isVi ? 'Khe Z đỉnh Support' : 'Support Top Z distance',
          from: s.supportTopZDistanceMm,
          to: 0.24,
          unit: 'mm',
          reason: isVi
            ? 'Giữ khe bóc 0.24mm sạch cho Normal Snug khi chuyển từ Tree Support'
            : 'Keeps clean 0.24mm breakaway gap on Normal Snug support',
          source: 'solver',
        });
      }
    }

    if (s.onlyOneWallTop) {
      rawPatches.push({
        scope: 'process',
        key: 'only_one_wall_top',
        label: isVi ? '1 vỏ mặt đỉnh' : 'One wall on top',
        from: true,
        to: false,
        source: 'solver',
      });
    }
    if (s.preciseOuterWall && s.geometryClass === 'organic_curved') {
      rawPatches.push({
        scope: 'process',
        key: 'precise_outer_wall',
        label: isVi ? 'Vỏ ngoài chính xác' : 'Precise wall',
        from: true,
        to: false,
        source: 'solver',
      });
    }
    if (s.topSurfacePattern !== 'concentric') {
      rawPatches.push({
        scope: 'process',
        key: 'top_surface_pattern',
        label: isVi ? 'Đan mặt đỉnh' : 'Top pattern',
        from: s.topSurfacePattern,
        to: 'concentric',
        source: 'solver',
      });
    }
    if (s.infillWallOverlapPct < 30) {
      rawPatches.push({
        scope: 'process',
        key: 'infill_wall_overlap',
        label: isVi ? 'Chồng mép vỏ–đỉnh' : 'Infill/wall overlap',
        from: `${s.infillWallOverlapPct}%`,
        to: '30%',
        source: 'solver',
      });
    }

    const { safePatches, safetyNotes } = gateAndFilterPatches(rawPatches, env, hiddenKeysFilter);

    // Clamp localized Z-band height ranges safely inside model height & machine nozzle bounds
    const totalHeightMm = Math.max(10, s.sizeMm.z || 100);
    const heightRanges: RecommendedHeightRange[] = eligibleZones.map((z) => {
      const minZMm = Math.max(0.4, Math.round((z.zStartMm - 1.0) * 10) / 10);
      const maxZMm = Math.min(totalHeightMm, Math.round((z.zEndMm + 1.0) * 10) / 10);
      return {
        minZMm,
        maxZMm: Math.max(minZMm + 0.6, maxZMm),
        startLayer: z.startLayer,
        endLayer: z.endLayer,
        reason: isVi
          ? `Lớp mịn cục bộ ${localFineLayerH}mm + 7 vòng đồng tâm tại Z ${minZMm}–${Math.max(minZMm + 0.6, maxZMm)}mm (L${z.startLayer}–L${z.endLayer})`
          : `Local fine ${localFineLayerH}mm layer + 7 concentric walls on Z ${minZMm}–${Math.max(minZMm + 0.6, maxZMm)}mm (L${z.startLayer}–L${z.endLayer})`,
        overrides: {
          layer_height: localFineLayerH,
          wall_loops: Math.min(8, Math.max(5, 7)),
          only_one_wall_top: false,
          precise_outer_wall: false,
          top_surface_pattern: 'concentric',
          internal_solid_infill_pattern: 'concentric',
          infill_wall_overlap: '30%',
          top_surface_flow_ratio: 1.02,
          top_surface_speed: Math.min(env.maxOuterSpeedMmS, 40),
        },
      };
    });

    const totalFineSpanMm = heightRanges.reduce((acc, hr) => acc + (hr.maxZMm - hr.minZMm), 0);
    const estExtraMin = Math.max(5, Math.min(25, Math.round(totalFineSpanMm * 1.4)));
    const citations = pickCitationsByKeywords(k.citations, /bề mặt mịn|lớp thay đổi|135|variable|smooth/i, [
      'stair_stepping',
      'shallow_slope_top_exposure',
      'surface_quality',
      'layer_lines',
    ]);

    proposals.push({
      id: 'local_fine_z_bands',
      title: isVi
        ? `Mịn cục bộ ${localFineLayerH}mm vùng dốc`
        : `Local Fine ${localFineLayerH}mm Slope Bands`,
      badge: isVi ? `Giữ thân ${s.layerHeightMm}mm` : `Body stays ${s.layerHeightMm}mm`,
      summary: isVi
        ? `Hạ lớp xuống ${localFineLayerH}mm + 7 vỏ đồng tâm CHỈ ở ${heightRanges.length} dải Z cong (${heightRanges.map((r) => `${r.minZMm}–${r.maxZMm}mm`).join(', ')}) — giảm một nửa bước bậc thang ΔXY mà không làm chậm 90% thân tượng.`
        : `Drops layer height to ${localFineLayerH}mm + 7 concentric walls ONLY across ${heightRanges.length} curved Z-band(s) (${heightRanges.map((r) => `${r.minZMm}–${r.maxZMm}mm`).join(', ')}), halving stair-step width without slowing the rest of the print.`,
      tradeoff: requiresSupportSwitch
        ? isVi
          ? 'Tự đổi Support từ Tree sang Normal · Snug để OrcaSlicer mở khóa lớp biến thiên theo Z (hỗ trợ Hoàn tác 1 chạm).'
          : 'Switches Support from Tree to Normal · Snug so OrcaSlicer unlocks per-Z variable layer height (1-click Undo supported).'
        : isVi
          ? 'Đã dùng Normal Support nên mở khóa ngay lớp mịn cục bộ mà không đổi kiểu Support.'
          : 'Normal Support is already active — unlocks local variable layer height without changing support type.',
      estimatedTimeImpactLabel: isVi ? `+${estExtraMin} phút` : `+${estExtraMin} min`,
      requiresSupportSwitch,
      applied: localFineAlreadyActive,
      safetyGatePassed: true,
      safetyNotes,
      parameterPatches: safePatches,
      heightRanges,
      transformIntent: null,
      citations,
    });
  }

  // --------------------------------------------------------------------------
  // STRATEGY B: Tilt Statue Back 30° (Reorient Shallow Slopes + Move Supports to Back)
  // --------------------------------------------------------------------------
  const tiltDeg = -30;
  const rad = (Math.abs(tiltDeg) * Math.PI) / 180;
  const rawHeight = s.sizeMm.z || 0;
  const rawDepth = Math.max(s.sizeMm.y || 0, s.sizeMm.x || 0);
  const projectedHeightMm = round2(rawHeight * Math.cos(rad) + rawDepth * Math.sin(rad));
  const projectedDepthMm = round2(rawDepth * Math.cos(rad) + rawHeight * Math.sin(rad));
  const fitsBuildVolume =
    projectedHeightMm <= sc.buildVolumeMm.z - 8 && projectedDepthMm <= sc.buildVolumeMm.y - 16;

  const isTiltedNow = sc.maxTiltDeg >= 15 || sc.activeStrategyIds.includes('tilt_statue_reorient');
  const isStatueCandidate =
    rawHeight >= 35 &&
    sc.objectCount <= 4 &&
    (s.geometryClass === 'organic_curved' || hasShallowCurvedSlopes) &&
    (hasShallowCurvedSlopes || s.supportRatio >= 0.03);

  if (isStatueCandidate && (isTiltedNow || fitsBuildVolume)) {
    const rawPatches: QualityParamPatch[] = [];
    if (s.supportRatio < 0.005) {
      rawPatches.push({
        scope: 'process',
        key: 'enable_support',
        label: isVi ? 'Bật Support đỡ lưng' : 'Enable back support',
        from: false,
        to: true,
        reason: isVi
          ? 'Tượng nghiêng ngửa 30° cần Support đỡ phía sau lưng để giữ vững khi in'
          : 'Tilted 30° statue requires rear support for overhang stability',
        source: 'solver',
      });
    }
    if (!s.supportOnBuildPlateOnly) {
      rawPatches.push({
        scope: 'process',
        key: 'support_on_build_plate_only',
        label: isVi ? 'Support chỉ từ bàn in' : 'Build plate only support',
        from: false,
        to: true,
        reason: isVi
          ? 'Giữ Support chỉ mọc từ mặt bàn lên lưng tượng, không bám lên mặt trước/tay áo'
          : 'Restricts supports strictly from build plate onto the back of the statue',
        source: 'solver',
      });
    }
    if (s.brimWidthMm < 6 || s.brimType === 'no_brim') {
      if (s.brimType !== 'outer_only' && s.brimType !== 'outer_and_inner') {
        rawPatches.push({
          scope: 'process',
          key: 'brim_type',
          label: isVi ? 'Kiểu viền Brim' : 'Brim type',
          from: s.brimType || 'no_brim',
          to: 'outer_only',
          reason: isVi
            ? 'Cố định chân đế khi nghiêng tượng 30° tránh bật bàn'
            : 'Anchors reduced angled base footprint against bed detachment',
          source: 'solver',
        });
      }
      if (s.brimWidthMm < 6) {
        rawPatches.push({
          scope: 'process',
          key: 'brim_width',
          label: isVi ? 'Viền Brim giữ đế' : 'Base brim width',
          from: s.brimWidthMm,
          to: 6,
          unit: 'mm',
          reason: isVi
            ? 'Tăng diện tích bám bàn lên 6mm cho phần mép đế nghiêng 30°'
            : 'Expands bed adhesion skirt to 6mm for angled base stability',
          source: 'solver',
        });
      }
    }

    const { safePatches, safetyNotes } = gateAndFilterPatches(rawPatches, env, hiddenKeysFilter);
    const citations = pickCitationsByKeywords(k.citations, /support sạch|tượng nhỏ|127|nghiêng|overhang/i, [
      'support_scarring',
      'overhang_sag',
      'stringing',
    ]);

    proposals.push({
      id: 'tilt_statue_reorient',
      title: isVi ? 'Nghiêng ngửa 30° tối ưu tượng' : 'Tilt Statue Back 30°',
      badge: isVi ? 'Đẩy Support ra lưng' : 'Moves Support to Back',
      summary: isVi
        ? `Xoay tượng ngửa -30° quanh trục X & tự đặt chạm bàn (kích thước sau nghiêng ~${projectedDepthMm}×${projectedHeightMm}mm). Mặt dốc tay áo/vai dựng thành 30°–45° xóa hẳn vân bậc thang và đẩy toàn bộ Support ra sau lưng.`
        : `Reclines model -30° around X and re-seats on bed (~${projectedDepthMm}×${projectedHeightMm}mm envelope). Converts shallow front sleeve/shoulder slopes into clean 30°–45° walls and moves all supports onto the back.`,
      tradeoff: isVi
        ? 'Giữ nguyên Tree Support & lớp 0.20mm nên thời gian gần như không đổi; tự gắn Brim 6mm giữ đế và gỡ vùng Z cũ (vì cao độ Z đổi sau khi nghiêng). Có nút đổi chiều +30° nếu tượng quay lưng.'
        : 'Keeps fast 0.20mm + Tree Support with minimal time impact; adds 6mm outer brim for stability and clears old upright Z-bands. Includes +30° flip if model faces backward.',
      estimatedTimeImpactLabel: isVi ? '≈ giữ nguyên' : '≈ neutral',
      requiresSupportSwitch: false,
      applied: isTiltedNow,
      safetyGatePassed: fitsBuildVolume || isTiltedNow,
      safetyNotes,
      parameterPatches: safePatches,
      heightRanges: [],
      transformIntent: {
        mode: 'tilt_back',
        axis: 'x',
        angleDeg: tiltDeg,
        alternateAngleDeg: Math.abs(tiltDeg),
        dropToBed: true,
        clearAiHeightRanges: true,
      },
      citations,
    });
  }

  return proposals;
}
