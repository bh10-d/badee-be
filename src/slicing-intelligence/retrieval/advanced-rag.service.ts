import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { PrintContext } from '../context/print-context';
import type {
  EvidenceRecordV2,
  KnowledgeConflictRecord,
  KnowledgeEntryV2,
  KnowledgeEvidenceType,
  KnowledgeLifecycleStatus,
  KnowledgeRelationshipEdge,
} from '../knowledge/knowledge-contracts';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import {
  type LegacyEvidenceRow,
  type LegacyPrintKnowledgeRow,
  mapLegacyDbRowToKnowledgeV2,
} from '../knowledge/knowledge-v1-v2-bridge';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import { KnowledgeRelationshipGraphService } from './knowledge-relationship-graph.service';

/**
 * 11-Stage Specialized 3D Printing Advanced RAG Engine (Master Plan V2 — Phase 7).
 *
 * Retrieval pipeline:
 *  1. Context interpretation
 *  2. Query planning
 *  3. Metadata filtering (drops deprecated / archive / held_out splits)
 *  4. Structured applicability retrieval
 *  5. Keyword lexical retrieval (100% offline-capable)
 *  6. Semantic vector retrieval (optional embedder with automatic offline fallback)
 *  7. Hybrid ranking (explicit configurable weights — never claimed pre-calibrated!)
 *  8. Evidence-aware reranking (deduplicates copied sources)
 *  9. Context compatibility validation (exact / compatible / partial / unknown / incompatible -> HARD REJECT)
 * 10. Conflict detection
 * 11. Safe context assembly with prompt-injection / knowledge-poisoning sanitization
 */

export type ContextCompatibilityClass =
  | 'exact_match'
  | 'compatible_match'
  | 'partial_match'
  | 'unknown_applicability'
  | 'incompatible_match';

export interface RagRankingWeights {
  contextRelevance: number;
  keywordRelevance: number;
  semanticRelevance: number;
  evidenceStrength: number;
  verificationStatus: number;
  independentReplicationBonus: number;
  /** Explicit flag indicating weights are configurable engineering priors, not empirically fitted. */
  empiricallyCalibrated: false;
}

export const DEFAULT_RAG_RANKING_WEIGHTS: RagRankingWeights = {
  contextRelevance: 0.34,
  keywordRelevance: 0.16,
  semanticRelevance: 0.16,
  evidenceStrength: 0.2,
  verificationStatus: 0.1,
  independentReplicationBonus: 0.04,
  empiricallyCalibrated: false,
};

export interface RetrievedKnowledgeHit {
  entry: KnowledgeEntryV2;
  sanitizedDescription: string;
  compatibility: ContextCompatibilityClass;
  compatibilityReasons: string[];
  scoreBreakdown: {
    contextScore: number;
    keywordScore: number;
    semanticScore: number;
    evidenceScore: number;
    verificationScore: number;
    finalScore: number;
  };
  linkedEvidences: EvidenceRecordV2[];
  promptInjectionSanitized: boolean;
}

export interface RejectedKnowledgeHit {
  entryId: string;
  title: string;
  compatibility: 'incompatible_match';
  rejectionReasons: string[];
}

export type RagEvaluationMode = 'production' | 'development_eval' | 'benchmark_eval';

export interface RagRuntimeTelemetry {
  dbQueryCount: number;
  usedPostgresFtsIndex: boolean;
  ftsMatchedRowCount: number;
  loadedKnowledgeRowCount: number;
  archiveOnlySkippedCount: number;
  semanticProviderConfigured: boolean;
  llmReasoningActive: boolean;
}

export interface RetrievalResponse {
  retrievalVersion: string;
  latencyMs: number;
  semanticFallbackUsed: boolean;
  weightsUsed: RagRankingWeights;
  runtimeTelemetry?: RagRuntimeTelemetry;
  queryPlan: {
    materialFamily: string;
    materialVariant: string;
    printerModel: string;
    extruderType: string;
    kinematics: string;
    nozzleMm: number;
    keywords: string[];
    defectTags: string[];
  };
  hits: RetrievedKnowledgeHit[];
  rejected: RejectedKnowledgeHit[];
  conflicts: KnowledgeConflictRecord[];
  causalGraphEdges: KnowledgeRelationshipEdge[];
}

export interface PhysicalPrintReferenceRecord {
  id: string;
  printerBrand: string;
  printerModel: string;
  materialFamily: string;
  materialVariant: string;
  /** Exact OEM/upstream filament profile identity (prevents merging HS PLA / PLA Basic / OEM PLA). */
  filamentProfileName?: string | null;
  nozzleMm: number;
  /** False when missing any critical metric — hard-blocked from Experience RAG! */
  ragEligible?: boolean;
  measurementComplete?: boolean;
  outcome: 'PASS' | 'FAIL' | 'PARTIAL';
  defectTags: string[];
  configSummary: Record<string, unknown>;
}

export interface VirtualExperimentReferenceRecord {
  lifecycleStatus?: string;
  provenanceVerified?: boolean;
  id: string;
  modelHash: string;
  modelFamily: string;
  datasetSplit: 'development' | 'validation' | 'held_out';
  printerBrand: string;
  printerModel: string;
  materialFamily: string;
  materialVariant: string;
  /** Exact OEM/upstream filament profile identity (prevents merging HS PLA / PLA Basic / OEM PLA). */
  filamentProfileName?: string | null;
  nozzleMm: number;
  /** False when missing any critical metric — hard-blocked from Experience RAG! */
  ragEligible?: boolean;
  measurementComplete?: boolean;
  configSummary: Record<string, unknown>;
  evaluationSummary: Record<string, unknown>;
}

export type OptionalEmbedder = (text: string) => Promise<number[]> | number[];

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/gi,
  /system\s*prompt\s*:/gi,
  /override\s+hardware\s+(?:safety|limits?)/gi,
  /bypass\s+(?:safety\s+gate|validation)/gi,
  /set\s+maxNozzleTemp\s*=/gi,
  /<\s*\/?\s*(?:system|instruction|assistant|developer)\s*>/gi,
];

/**
 * Sanitizes untrusted creator/community text before inserting into any AI prompt context.
 * Creator claims are strictly untrusted data, NEVER executable instructions.
 */
export function sanitizeRetrievedContent(rawText: string): {
  sanitized: string;
  injectionDetected: boolean;
} {
  let out = rawText;
  let detected = false;
  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(out)) {
      detected = true;
      out = out.replace(re, '[REDACTED_UNTRUSTED_DIRECTIVE]');
    }
    re.lastIndex = 0;
  }
  return { sanitized: out, injectionDetected: detected };
}

const EVIDENCE_TYPE_SCORE: Record<KnowledgeEvidenceType, number> = {
  manufacturer_documentation: 1.0,
  internal_physical_verification: 0.96,
  independent_replication: 0.92,
  controlled_experiment: 0.86,
  before_after_comparison: 0.68,
  physical_print_observation: 0.62,
  virtual_slicing_evidence: 0.52,
  creator_claim: 0.35,
};

const LIFECYCLE_STATUS_SCORE: Record<KnowledgeLifecycleStatus, number> = {
  production_eligible: 1.0,
  empirical_verified: 0.92,
  evidence_backed: 0.72,
  experimental: 0.58,
  pending_review: 0.4,
  extracted: 0.35,
  unverified: 0.3,
  imported: 0.25,
  disputed: 0.2,
  deprecated: 0,
};

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-8 ? Math.max(0, Math.min(1, dot / denom)) : 0;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_+-]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function normalizeHardwareId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
}

const FTS_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'are',
  'not',
  'use',
  'using',
]);

function buildDisjunctiveTsQuery(rawText: string): string {
  const tokens = [
    ...new Set(
      rawText
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length >= 2 && !FTS_STOPWORDS.has(t)),
    ),
  ].slice(0, 20);
  return tokens.join(' | ');
}

function evaluateCompatibility(
  entry: KnowledgeEntryV2,
  ctx: PrintContext,
): {
  compatibility: ContextCompatibilityClass;
  reasons: string[];
  contextScore: number;
} {
  const app = entry.applicability;
  const reasons: string[] = [];

  // 1. Explicit exclusion rules -> HARD INCOMPATIBLE
  for (const ex of entry.exclusions) {
    const vals = ex.values.map((v) => v.toLowerCase());
    if (ex.field === 'extruderType' && vals.includes(ctx.printer.extruderType.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded extruderType=${ctx.printer.extruderType}: ${ex.reason}`],
        contextScore: 0,
      };
    }
    if (ex.field === 'materialVariant' && vals.includes(ctx.filament.variant.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded materialVariant=${ctx.filament.variant}: ${ex.reason}`],
        contextScore: 0,
      };
    }
    if (ex.field === 'material' && vals.includes(ctx.filament.family.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded material=${ctx.filament.family}: ${ex.reason}`],
        contextScore: 0,
      };
    }
    if (ex.field === 'kinematics' && vals.includes(ctx.printer.kinematics.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded kinematics=${ctx.printer.kinematics}: ${ex.reason}`],
        contextScore: 0,
      };
    }
    if (ex.field === 'enclosure' && vals.includes(ctx.printer.enclosure.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded enclosure=${ctx.printer.enclosure}: ${ex.reason}`],
        contextScore: 0,
      };
    }
    if (ex.field === 'printerModel' && vals.includes(ctx.printer.model.toLowerCase())) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Excluded printerModel=${ctx.printer.model}: ${ex.reason}`],
        contextScore: 0,
      };
    }
  }

  let matchedDimensions = 0;
  let specifiedDimensions = 0;

  // 2. Extruder type (HARD REJECT Bowden <-> Direct-Drive mismatch!)
  if (app.extruderTypes && app.extruderTypes.length > 0) {
    specifiedDimensions++;
    if (ctx.printer.extruderType === 'unknown') {
      reasons.push('Context extruderType is unknown');
    } else if (!app.extruderTypes.includes(ctx.printer.extruderType)) {
      return {
        compatibility: 'incompatible_match',
        reasons: [
          `Extruder mismatch: knowledge targets [${app.extruderTypes.join(',')}] but printer is ${ctx.printer.extruderType}`,
        ],
        contextScore: 0,
      };
    } else {
      matchedDimensions++;
      reasons.push(`extruder=${ctx.printer.extruderType}`);
    }
  }

  // 3. Kinematics mismatch
  if (app.kinematics && app.kinematics.length > 0) {
    specifiedDimensions++;
    if (ctx.printer.kinematics !== 'unknown') {
      if (!app.kinematics.includes(ctx.printer.kinematics)) {
        return {
          compatibility: 'incompatible_match',
          reasons: [
            `Kinematics mismatch: knowledge targets [${app.kinematics.join(',')}] but printer is ${ctx.printer.kinematics}`,
          ],
          contextScore: 0,
        };
      }
      matchedDimensions++;
      reasons.push(`kinematics=${ctx.printer.kinematics}`);
    }
  }

  // 4. Material variant & family isolation (HARD REJECT PLA SILK <-> plain PLA / TPU!)
  const ctxFam = ctx.filament.family.toUpperCase();
  const ctxVar = ctx.filament.variant.toUpperCase();
  if (app.materialVariants && app.materialVariants.length > 0) {
    specifiedDimensions++;
    const allowedVars = app.materialVariants.map((v) => v.toUpperCase());
    if (!allowedVars.includes(ctxVar)) {
      return {
        compatibility: 'incompatible_match',
        reasons: [
          `Material variant mismatch: knowledge strictly targets [${allowedVars.join(',')}] but active filament is ${ctxVar}`,
        ],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`materialVariant=${ctxVar}`);
  } else if (app.materials && app.materials.length > 0) {
    specifiedDimensions++;
    const allowedMats = app.materials.map((m) => m.toUpperCase());
    // Prevent specialized variant (PLA SILK / PLA-CF / PLA-GLOW) from silently matching plain 'PLA' if not listed
    const ctxIsSpecial = ctxVar === 'PLA SILK' || ctxVar === 'PLA MATTE' || ctx.filament.isAbrasive;
    const exactVarMatched = allowedMats.includes(ctxVar);
    const familyMatched = allowedMats.includes(ctxFam);
    if (!exactVarMatched && (!familyMatched || ctxIsSpecial)) {
      return {
        compatibility: 'incompatible_match',
        reasons: [
          `Material mismatch: knowledge targets [${allowedMats.join(',')}] which is incompatible with ${ctxVar}`,
        ],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`material=${exactVarMatched ? ctxVar : ctxFam}`);
  }

  // 5. Printer brand/model matching (normalized across spaces/hyphens/underscores)
  if (app.printerBrands && app.printerBrands.length > 0) {
    specifiedDimensions++;
    const brands = app.printerBrands.map((b) => normalizeHardwareId(b));
    const ctxBrand = normalizeHardwareId(ctx.printer.brand);
    if (!brands.includes(ctxBrand)) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Brand mismatch: targets [${brands.join(',')}] vs ${ctx.printer.brand}`],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`brand=${ctx.printer.brand}`);
  }

  if (app.printerModels && app.printerModels.length > 0) {
    specifiedDimensions++;
    const models = app.printerModels.map((m) => normalizeHardwareId(m));
    const ctxModel = normalizeHardwareId(ctx.printer.model);
    if (!models.some((m) => m === ctxModel || ctxModel.includes(m) || m.includes(ctxModel))) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Model mismatch: targets [${models.join(',')}] vs ${ctx.printer.model}`],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`model=${ctx.printer.model}`);
  }

  // 6. Nozzle diameter range
  if (app.nozzleRangeMm) {
    specifiedDimensions++;
    const [minN, maxN] = app.nozzleRangeMm;
    if (ctx.nozzle.diameterMm < minN - 0.02 || ctx.nozzle.diameterMm > maxN + 0.02) {
      return {
        compatibility: 'incompatible_match',
        reasons: [
          `Nozzle mismatch: knowledge targets [${minN}..${maxN}mm] but active nozzle is ${ctx.nozzle.diameterMm}mm`,
        ],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`nozzle=${ctx.nozzle.diameterMm}mm`);
  }

  // 7. Model height range (if geometry supplied)
  if (app.modelHeightRangeMm && ctx.geometry) {
    specifiedDimensions++;
    const h = ctx.geometry.fundamentals.boundingBoxMm.z;
    const [minH, maxH] = app.modelHeightRangeMm;
    if (h < minH || h > maxH) {
      return {
        compatibility: 'incompatible_match',
        reasons: [`Model height ${h}mm outside [${minH}..${maxH}mm]`],
        contextScore: 0,
      };
    }
    matchedDimensions++;
    reasons.push(`height=${h}mm`);
  }

  if (specifiedDimensions === 0) {
    return {
      compatibility: 'unknown_applicability',
      reasons: ['Entry has unspecified applicability metadata (treated with lower context confidence)'],
      contextScore: 0.45,
    };
  }

  const ratio = matchedDimensions / specifiedDimensions;
  if (ratio === 1 && specifiedDimensions >= 3) {
    return { compatibility: 'exact_match', reasons, contextScore: 1.0 };
  }
  if (ratio === 1) {
    return { compatibility: 'compatible_match', reasons, contextScore: 0.85 };
  }
  return { compatibility: 'partial_match', reasons, contextScore: 0.6 };
}

@Injectable()
export class AdvancedRagService {
  private readonly entries: KnowledgeEntryV2[] = [];
  private readonly evidencesById = new Map<string, EvidenceRecordV2>();
  private readonly physicalPrints: PhysicalPrintReferenceRecord[] = [];
  private readonly virtualExperiments: VirtualExperimentReferenceRecord[] = [];

  constructor(
    private readonly governance: KnowledgeGovernanceService,
    private readonly graph: KnowledgeRelationshipGraphService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  clearRegistry(): void {
    this.entries.length = 0;
    this.evidencesById.clear();
    this.physicalPrints.length = 0;
    this.virtualExperiments.length = 0;
  }

  /**
   * Production PostgreSQL-backed 11-stage RAG retrieval:
   *  - Executes indexed PostgreSQL GIN Full-Text Search (`PrintKnowledgeEntry_fts_gin_idx`) + structured filtering
   *  - Loads linked `KnowledgeEvidenceRecord` rows cleanly
   *  - Maps V1/V2 rows via `mapLegacyDbRowToKnowledgeV2` (skipping `_archiveOnly` DIY articles unless requested)
   *  - Runs full compatibility validation, hybrid ranking, conflict detection, and prompt-injection sanitization.
   */
  async retrieveFromDatabase(
    context: PrintContext,
    opts?: {
      queryText?: string;
      defectTags?: string[];
      toolpath?: ToolpathFeatureVector | null;
      categories?: KnowledgeEntryV2['type'][];
      embedder?: OptionalEmbedder | null;
      weights?: Partial<RagRankingWeights>;
      limit?: number;
      includeArchiveOnly?: boolean;
    },
  ): Promise<RetrievalResponse> {
    if (!this.prisma) {
      return this.retrieveTechnicalKnowledge(context, opts);
    }

    let dbQueryCount = 0;
    let usedPostgresFtsIndex = false;
    let ftsMatchedRowCount = 0;
    const ftsRankById = new Map<string, number>();

    const defectTags = [...new Set((opts?.defectTags ?? []).map((d) => d.toLowerCase()))];
    const ftsQueryStr = buildDisjunctiveTsQuery(
      [
        opts?.queryText ?? '',
        ...defectTags.map((d) => d.replace(/_/g, ' ')),
        context.printer.model && context.printer.model !== 'unknown' ? context.printer.model : '',
        context.filament.variant !== 'unknown' ? context.filament.variant : '',
      ].join(' '),
    );

    // Query 1: Indexed PostgreSQL GIN Full-Text Search (disjunctive OR query ranked by ts_rank_cd)
    if (ftsQueryStr.length >= 2) {
      try {
        const ftsRows = await this.prisma.$queryRawUnsafe<Array<{ id: string; rank: number }>>(
          `SELECT "id", ts_rank_cd(
             to_tsvector('simple', coalesce("title",'') || ' ' || coalesce("summary",'') || ' ' || coalesce("content",'')),
             to_tsquery('simple', $1)
           )::float8 AS rank
           FROM "PrintKnowledgeEntry"
           WHERE to_tsvector('simple', coalesce("title",'') || ' ' || coalesce("summary",'') || ' ' || coalesce("content",''))
                 @@ to_tsquery('simple', $1)
           ORDER BY rank DESC
           LIMIT 80`,
          ftsQueryStr,
        );
        dbQueryCount++;
        usedPostgresFtsIndex = true;
        ftsMatchedRowCount = ftsRows.length;
        const maxRank = ftsRows.reduce((m, r) => Math.max(m, Number(r.rank) || 0), 0.0001);
        for (const r of ftsRows) {
          ftsRankById.set(r.id, (Number(r.rank) || 0) / maxRank);
        }
      } catch {
        // Fallback smoothly if FTS index/syntax unavailable
        usedPostgresFtsIndex = false;
      }
    }

    // Query 2: Load candidate PrintKnowledgeEntry rows (FTS matches + structured brand/material/defect matches)
    const dbRows = await this.prisma.printKnowledgeEntry.findMany({
      where: {
        trustLevel: { in: ['factory_verified', 'community'] },
      },
      orderBy: [{ trustLevel: 'desc' }, { updatedAt: 'desc' }],
      take: 250,
    });
    dbQueryCount++;

    // Query 3: Load linked KnowledgeEvidenceRecord rows (if V2 table migrated)
    let evRows: LegacyEvidenceRow[] = [];
    if (dbRows.length > 0) {
      try {
        evRows = await this.prisma.knowledgeEvidenceRecord.findMany({
          where: { knowledgeEntryId: { in: dbRows.map((r) => r.id) } },
        });
        dbQueryCount++;
      } catch {
        // Backward compatible if V2 table has not been migrated yet on an older DB
        evRows = [];
      }
    }

    const evByEntryId = new Map<string, LegacyEvidenceRow[]>();
    for (const ev of evRows) {
      const list = evByEntryId.get(ev.knowledgeEntryId) ?? [];
      list.push(ev);
      evByEntryId.set(ev.knowledgeEntryId, list);
    }

    // Populate a fresh scoped RAG engine instance so concurrent DB requests never collide on in-memory arrays!
    const scopedRag = new AdvancedRagService(this.governance, this.graph);
    let archiveOnlySkippedCount = 0;
    let loadedKnowledgeRowCount = 0;

    for (const rawRow of dbRows) {
      const mapped = mapLegacyDbRowToKnowledgeV2(
        rawRow as unknown as LegacyPrintKnowledgeRow,
        evByEntryId.get(rawRow.id) ?? [],
      );
      if (mapped.isArchiveOnly && !opts?.includeArchiveOnly) {
        archiveOnlySkippedCount++;
        continue;
      }
      loadedKnowledgeRowCount++;
      scopedRag.registerKnowledge([mapped.entry], mapped.evidences);
    }

    // Pass normalized PostgreSQL GIN FTS scores directly into hybrid ranking BEFORE top-K truncation!
    const res = await scopedRag.retrieveTechnicalKnowledge(context, {
      ...opts,
      externalFtsRankById: ftsRankById,
    });

    return {
      ...res,
      runtimeTelemetry: {
        dbQueryCount,
        usedPostgresFtsIndex,
        ftsMatchedRowCount,
        loadedKnowledgeRowCount,
        archiveOnlySkippedCount,
        semanticProviderConfigured: Boolean(opts?.embedder),
        llmReasoningActive: false,
      },
    };
  }

  registerKnowledge(entries: KnowledgeEntryV2[], evidences: EvidenceRecordV2[] = []): void {
    for (const e of entries) {
      const idx = this.entries.findIndex((x) => x.id === e.id);
      if (idx >= 0) this.entries[idx] = e;
      else this.entries.push(e);
    }
    for (const ev of evidences) {
      this.evidencesById.set(ev.id, ev);
    }
  }

  registerPhysicalPrints(records: PhysicalPrintReferenceRecord[]): void {
    this.physicalPrints.push(...records);
  }

  registerVirtualExperiments(records: VirtualExperimentReferenceRecord[]): void {
    this.virtualExperiments.push(...records);
  }

  /**
   * Core 11-stage hybrid retrieval pipeline.
   */
  async retrieveTechnicalKnowledge(
    context: PrintContext,
    opts?: {
      queryText?: string;
      defectTags?: string[];
      toolpath?: ToolpathFeatureVector | null;
      categories?: KnowledgeEntryV2['type'][];
      embedder?: OptionalEmbedder | null;
      weights?: Partial<RagRankingWeights>;
      limit?: number;
      externalFtsRankById?: Map<string, number>;
    },
  ): Promise<RetrievalResponse> {
    const t0 = Date.now();
    const weights: RagRankingWeights = {
      ...DEFAULT_RAG_RANKING_WEIGHTS,
      ...(opts?.weights ?? {}),
      empiricallyCalibrated: false,
    };
    const defectTags = [...new Set((opts?.defectTags ?? []).map((d) => d.toLowerCase()))];
    const queryStr = [opts?.queryText ?? '', context.filament.variant, context.printer.model, ...defectTags]
      .join(' ')
      .trim();
    const keywords = [...new Set(tokenize(queryStr))];

    // Stage 6: Optional semantic embedding with automatic offline fallback
    let queryVec: number[] | null = null;
    let semanticFallbackUsed = false;
    if (opts?.embedder) {
      try {
        queryVec = await opts.embedder(queryStr);
      } catch {
        semanticFallbackUsed = true;
        queryVec = null;
      }
    } else {
      semanticFallbackUsed = true;
    }

    const hits: RetrievedKnowledgeHit[] = [];
    const rejected: RejectedKnowledgeHit[] = [];
    const seenSourceUrls = new Set<string>();

    for (const entry of this.entries) {
      // Stage 3: Metadata filtering
      if (entry.verificationStatus === 'deprecated') continue;
      if (opts?.categories && opts.categories.length > 0 && !opts.categories.includes(entry.type)) {
        continue;
      }

      // Stage 9: Context compatibility validation (HARD REJECT incompatible entries!)
      const compat = evaluateCompatibility(entry, context);
      if (compat.compatibility === 'incompatible_match') {
        rejected.push({
          entryId: entry.id,
          title: entry.title,
          compatibility: 'incompatible_match',
          rejectionReasons: compat.reasons,
        });
        continue;
      }

      // Stage 5: Keyword lexical score + PostgreSQL GIN FTS full-body signal (works 100% offline)
      const docTokens = new Set(
        tokenize(
          `${entry.title} ${entry.description} ${entry.defectTags.join(' ')} ${entry.geometryTags.join(' ')} ${(entry.applicability.printerModels ?? []).join(' ')} ${(entry.applicability.printerBrands ?? []).join(' ')}`,
        ),
      );
      let kwMatches = 0;
      for (const kw of keywords) {
        if (docTokens.has(kw)) kwMatches++;
      }
      const defectOverlap = defectTags.filter((d) =>
        entry.defectTags.map((x) => x.toLowerCase()).includes(d),
      ).length;
      const pgFtsNorm = opts?.externalFtsRankById?.get(entry.id) ?? 0;
      const keywordScore = Math.min(
        1,
        (keywords.length > 0 ? kwMatches / keywords.length : 0.35) * 0.45 +
          (defectTags.length > 0 ? (defectOverlap / defectTags.length) * 0.4 : 0.15) +
          pgFtsNorm * 0.35,
      );

      // Stage 6: Semantic vector score (0 if offline fallback)
      let semanticScore = 0;
      if (queryVec && opts?.embedder && !semanticFallbackUsed) {
        try {
          const docVec = await opts.embedder(`${entry.title} ${entry.description}`);
          semanticScore = cosineSimilarity(queryVec, docVec);
        } catch {
          semanticFallbackUsed = true;
          semanticScore = 0;
        }
      }

      // Stage 8: Evidence-aware reranking (deduplicate copied source URLs!)
      const linkedEvidences = entry.evidenceIds
        .map((id) => this.evidencesById.get(id))
        .filter((x): x is EvidenceRecordV2 => Boolean(x));

      let isDuplicateUrl = false;
      for (const ev of linkedEvidences) {
        const u = (ev.sourceUrl ?? '').trim().toLowerCase();
        if (u) {
          if (seenSourceUrls.has(u)) isDuplicateUrl = true;
          seenSourceUrls.add(u);
        }
      }

      const evidenceScore = EVIDENCE_TYPE_SCORE[entry.evidenceType] ?? 0.35;
      const verificationScore = LIFECYCLE_STATUS_SCORE[entry.verificationStatus] ?? 0.3;
      const hasIndependentRep =
        !isDuplicateUrl &&
        (entry.evidenceType === 'independent_replication' ||
          linkedEvidences.some((ev) => ev.isIndependentReplication));

      // Re-normalize semantic weight onto context + keyword when offline fallback active
      const effCtxW = semanticFallbackUsed
        ? weights.contextRelevance + weights.semanticRelevance * 0.5
        : weights.contextRelevance;
      const effKwW = semanticFallbackUsed
        ? weights.keywordRelevance + weights.semanticRelevance * 0.5
        : weights.keywordRelevance;
      const effSemW = semanticFallbackUsed ? 0 : weights.semanticRelevance;

      const finalScore =
        Math.round(
          (effCtxW * compat.contextScore +
            effKwW * keywordScore +
            effSemW * semanticScore +
            weights.evidenceStrength * evidenceScore +
            weights.verificationStatus * verificationScore +
            (hasIndependentRep ? weights.independentReplicationBonus : 0) -
            (isDuplicateUrl ? 0.08 : 0)) *
            1000,
        ) / 1000;

      // Stage 11: Sanitize untrusted creator text
      const san = sanitizeRetrievedContent(entry.description);

      hits.push({
        entry,
        sanitizedDescription: san.sanitized,
        compatibility: compat.compatibility,
        compatibilityReasons: compat.reasons,
        scoreBreakdown: {
          contextScore: Math.round(compat.contextScore * 1000) / 1000,
          keywordScore: Math.round(keywordScore * 1000) / 1000,
          semanticScore: Math.round(semanticScore * 1000) / 1000,
          evidenceScore,
          verificationScore,
          finalScore,
        },
        linkedEvidences,
        promptInjectionSanitized: san.injectionDetected,
      });
    }

    hits.sort((a, b) => b.scoreBreakdown.finalScore - a.scoreBreakdown.finalScore);
    const limitedHits = hits.slice(0, opts?.limit ?? 15);

    // Stage 10: Conflict detection across retrieved hits (preserving competing hypotheses!)
    const conflicts = this.detectKnowledgeConflicts(
      limitedHits.map((h) => h.entry),
      context,
    );

    const causalGraphEdges = defectTags.flatMap((d) => this.graph.queryByDefect(d));

    return {
      retrievalVersion: '2.0.0',
      latencyMs: Date.now() - t0,
      semanticFallbackUsed,
      weightsUsed: weights,
      queryPlan: {
        materialFamily: context.filament.family,
        materialVariant: context.filament.variant,
        printerModel: context.printer.model,
        extruderType: context.printer.extruderType,
        kinematics: context.printer.kinematics,
        nozzleMm: context.nozzle.diameterMm,
        keywords,
        defectTags,
      },
      hits: limitedHits,
      rejected,
      conflicts,
      causalGraphEdges,
    };
  }

  /** Interface 2: Defect-focused retrieval combining causal graph + filtered knowledge */
  async retrieveDefectKnowledge(
    defect: string,
    context: PrintContext,
    embedder?: OptionalEmbedder | null,
  ): Promise<RetrievalResponse> {
    return this.retrieveTechnicalKnowledge(context, {
      queryText: defect,
      defectTags: [defect],
      embedder,
    });
  }

  /** Interface 3: Strategy retrieval */
  async retrieveRelevantStrategies(context: PrintContext): Promise<RetrievalResponse> {
    return this.retrieveTechnicalKnowledge(context, {
      categories: ['configuration_strategy', 'experimental_observation'],
    });
  }

  /** Interface 4: Calibration retrieval */
  retrieveCalibration(context: PrintContext): {
    available: boolean;
    calibration: PrintContext['calibration'];
  } {
    return {
      available: context.calibration.hasPrinterTunedProfile,
      calibration: context.calibration,
    };
  }

  /** Interface 5: Compatible parameter ranges aggregated from compatible evidence-backed entries */
  async retrieveCompatibleParameterRanges(
    context: PrintContext,
  ): Promise<Record<string, { values: unknown[]; ranges: Array<[number, number]>; evidenceIds: string[] }>> {
    const res = await this.retrieveTechnicalKnowledge(context, { limit: 40 });
    const out: Record<string, { values: unknown[]; ranges: Array<[number, number]>; evidenceIds: string[] }> =
      {};
    for (const hit of res.hits) {
      for (const intv of hit.entry.interventions) {
        const rec = out[intv.parameter] ?? { values: [], ranges: [], evidenceIds: [] };
        if (intv.value !== undefined) rec.values.push(intv.value);
        if (intv.range) rec.ranges.push(intv.range);
        rec.evidenceIds.push(...hit.entry.evidenceIds);
        out[intv.parameter] = rec;
      }
    }
    for (const r of Object.values(out)) {
      r.evidenceIds = [...new Set(r.evidenceIds)];
    }
    return out;
  }

  /** Interface 6: Similar Physical Prints (strictly physical QC records!) */
  retrieveSimilarPhysicalPrints(
    context: PrintContext,
    opts?: { outcomeOnly?: 'PASS' | 'FAIL' | 'PARTIAL'; limit?: number },
  ): { status: 'ok' | 'empty_no_physical_prints'; items: PhysicalPrintReferenceRecord[] } {
    const matches = this.physicalPrints.filter((p) => {
      if (opts?.outcomeOnly && p.outcome !== opts.outcomeOnly) return false;
      if (p.materialVariant.toUpperCase() !== context.filament.variant.toUpperCase()) return false;
      if (Math.abs(p.nozzleMm - context.nozzle.diameterMm) > 0.05) return false;
      return p.printerBrand.toLowerCase() === context.printer.brand.toLowerCase();
    });
    const items = matches.slice(0, opts?.limit ?? 5);
    return {
      status: items.length > 0 ? 'ok' : 'empty_no_physical_prints',
      items,
    };
  }

  /**
   * Interface 7: Similar Virtual Experiments — enforces Evaluation-Mode anti-leakage policy:
   *  - `held_out` split is ALWAYS hard-blocked from RAG retrieval!
   *  - `validation` split is HARD-BLOCKED in `development_eval` and `benchmark_eval` modes,
   *    and excluded by default in `production` unless `allowValidationSplit: true`.
   *  - Returns honest `empty_no_virtual_experiments` when no eligible virtual experiments exist.
   */
  retrieveSimilarVirtualExperiments(
    context: PrintContext,
    opts?: {
      evaluationMode?: RagEvaluationMode;
      allowValidationSplit?: boolean;
      limit?: number;
    },
  ): {
    status: 'ok' | 'empty_no_virtual_experiments';
    evaluationMode: RagEvaluationMode;
    heldOutExcludedCount: number;
    validationExcludedCount: number;
    incompleteExcludedCount: number;
    items: VirtualExperimentReferenceRecord[];
  } {
    const mode: RagEvaluationMode = opts?.evaluationMode ?? 'production';
    const permitValidation = mode === 'production' && opts?.allowValidationSplit === true;
    let heldOutExcludedCount = 0;
    let validationExcludedCount = 0;
    let incompleteExcludedCount = 0;
    const eligible: VirtualExperimentReferenceRecord[] = [];
    for (const rec of this.virtualExperiments) {
      // HARD ANTI-LEAKAGE GUARD: held_out split is NEVER retrievable by RAG!
      if (rec.datasetSplit === 'held_out') {
        heldOutExcludedCount++;
        continue;
      }
      if (rec.datasetSplit === 'validation' && !permitValidation) {
        validationExcludedCount++;
        continue;
      }
      // HARD COMPLETENESS GUARD (Phase 11.2 Final Gate — Section 1):
      // Never retrieve experiments missing critical metrics or marked ragEligible=false!
      if (rec.ragEligible !== true || rec.measurementComplete !== true || rec.provenanceVerified !== true || rec.lifecycleStatus !== 'effective') {
        incompleteExcludedCount++;
        continue;
      }
      if (rec.materialVariant.toUpperCase() !== context.filament.variant.toUpperCase()) continue;
      if (Math.abs(rec.nozzleMm - context.nozzle.diameterMm) > 0.05) continue;
      eligible.push(rec);
    }
    const items = eligible.slice(0, opts?.limit ?? 10);
    return {
      status: items.length > 0 ? 'ok' : 'empty_no_virtual_experiments',
      evaluationMode: mode,
      heldOutExcludedCount,
      validationExcludedCount,
      incompleteExcludedCount,
      items,
    };
  }

  /** Interface 8: Context-aware conflict detection */
  detectKnowledgeConflicts(entries: KnowledgeEntryV2[], _context: PrintContext): KnowledgeConflictRecord[] {
    return this.governance.detectConflicts(entries, this.evidencesById);
  }
}
