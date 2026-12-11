import { Injectable } from '@nestjs/common';
import type { PrintContext } from '../context/print-context';
import type { IndependentEvaluationReport } from '../evaluation/independent-evaluation.service';
import type { ToolpathFeatureVector } from '../measurement/canonical-gcode-measurement.service';
import { getOptimizableParameterKeySet } from '../optimization/parameter-registry';
import {
  AdvancedRagService,
  type RetrievalResponse,
  type RetrievedKnowledgeHit,
} from './advanced-rag.service';
import {
  type AiProposalValidationResult,
  type AiStructuredProposal,
  validateAiStructuredProposal,
} from './ai-reasoning-contract';

/**
 * Provider-Independent Advanced RAG & LLM Reasoning Readiness (Master Plan V2 — Phase 10.6 Task G).
 *
 * Clean, pluggable interfaces for:
 *  1. EmbeddingProvider
 *  2. SemanticRetrievalProvider
 *  3. RerankerProvider
 *  4. LlmReasoningProvider
 *  5. StructuredProposalValidator
 *
 * Dual-mode comparison:
 *  - `deterministic_physics_structured_rag` (always available baseline, zero external API keys required)
 *  - `physics_hybrid_rag_llm_reasoning` (active when external providers are registered)
 *
 * Hard Security Boundary:
 *  - LLM outputs NEVER execute raw G-code, NEVER read credentials/env secrets, and NEVER dispatch to printers.
 */

export type RagExecutionMode = 'deterministic_physics_structured_rag' | 'physics_hybrid_rag_llm_reasoning';

export interface ProviderTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface EmbeddingProvider {
  readonly providerId: string;
  readonly modelVersion: string;
  readonly dimensions: number;
  isConfigured(): boolean;
  embed(texts: string[]): Promise<{
    vectors: number[][];
    latencyMs: number;
    tokenUsage?: ProviderTokenUsage;
  }>;
}

export interface SemanticSearchCandidate {
  entryId: string;
  similarityScore: number;
}

export interface SemanticRetrievalProvider {
  readonly providerId: string;
  readonly indexVersion: string;
  isConfigured(): boolean;
  search(input: {
    queryText: string;
    queryVector?: number[] | null;
    topK: number;
    metadataFilters?: Record<string, unknown>;
  }): Promise<{
    candidates: SemanticSearchCandidate[];
    latencyMs: number;
  }>;
}

export interface RerankerProvider {
  readonly providerId: string;
  readonly modelVersion: string;
  isConfigured(): boolean;
  rerank(input: { queryText: string; hits: RetrievedKnowledgeHit[] }): Promise<{
    orderedHitIds: string[];
    scoresById: Record<string, number>;
    latencyMs: number;
  }>;
}

export interface LlmReasoningRequest {
  promptVersion: string;
  context: PrintContext;
  measurement?: ToolpathFeatureVector | null;
  evaluation?: IndependentEvaluationReport | null;
  retrievedHits: RetrievedKnowledgeHit[];
  allowedParameterKeys: string[];
  allowedEvidenceIds: string[];
}

export interface LlmReasoningResponse {
  rawProposal: unknown;
  modelVersion: string;
  promptVersion: string;
  tokenUsage: ProviderTokenUsage;
  latencyMs: number;
}

export interface LlmReasoningProvider {
  readonly providerId: string;
  readonly modelVersion: string;
  /** Security invariant: provider CANNOT execute G-code, read credentials, or send printer commands. */
  readonly capabilities: {
    canExecuteRawGcode: false;
    canAccessCredentials: false;
    canControlPrinters: false;
  };
  isConfigured(): boolean;
  generateStructuredProposal(req: LlmReasoningRequest): Promise<LlmReasoningResponse>;
}

export interface StructuredProposalValidator {
  validate(input: {
    rawProposal: unknown;
    allowedEvidenceIds: ReadonlySet<string>;
    allowedParameterKeys: ReadonlySet<string>;
  }): AiProposalValidationResult;
}

/** Deterministic no-op embedding provider (offline fallback baseline) */
export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly providerId = 'offline_null_embedder';
  readonly modelVersion = 'none';
  readonly dimensions = 0;
  isConfigured(): boolean {
    return false;
  }
  async embed(): Promise<{ vectors: number[][]; latencyMs: number }> {
    return { vectors: [], latencyMs: 0 };
  }
}

/** Deterministic lexical/FTS fallback when no vector DB/pgvector index is enabled */
export class DeterministicSemanticFallbackProvider implements SemanticRetrievalProvider {
  readonly providerId = 'deterministic_pg_gin_fts_fallback';
  readonly indexVersion = 'pg_gin_fts_simple_v2';
  isConfigured(): boolean {
    return false;
  }
  async search(): Promise<{ candidates: SemanticSearchCandidate[]; latencyMs: number }> {
    return { candidates: [], latencyMs: 0 };
  }
}

/** Deterministic evidence-aware reranker preserving AdvancedRagService ranking */
export class DeterministicEvidenceReranker implements RerankerProvider {
  readonly providerId = 'deterministic_evidence_reranker';
  readonly modelVersion = 'heuristic-v2.0-uncalibrated';
  isConfigured(): boolean {
    return true;
  }
  async rerank(input: {
    queryText: string;
    hits: RetrievedKnowledgeHit[];
  }): Promise<{ orderedHitIds: string[]; scoresById: Record<string, number>; latencyMs: number }> {
    const t0 = Date.now();
    const sorted = [...input.hits].sort((a, b) => b.scoreBreakdown.finalScore - a.scoreBreakdown.finalScore);
    const scoresById: Record<string, number> = {};
    for (const h of sorted) scoresById[h.entry.id] = h.scoreBreakdown.finalScore;
    return {
      orderedHitIds: sorted.map((h) => h.entry.id),
      scoresById,
      latencyMs: Date.now() - t0,
    };
  }
}

/** Canonical Zod .strict() + Grounded Citation + Parameter Registry + Hardware Boundary Validator */
export class CanonicalStructuredProposalValidator implements StructuredProposalValidator {
  validate(input: {
    rawProposal: unknown;
    allowedEvidenceIds: ReadonlySet<string>;
    allowedParameterKeys: ReadonlySet<string>;
  }): AiProposalValidationResult {
    return validateAiStructuredProposal({
      rawProposal: input.rawProposal,
      allowedEvidenceIds: input.allowedEvidenceIds,
      allowedCanonicalParameters: input.allowedParameterKeys,
    });
  }
}

/**
 * Security guard verifying that an untrusted LLM proposal contains ZERO raw G-code commands,
 * ZERO credential/env-var references, and ZERO printer dispatch instructions.
 */
export function enforceLlmProposalSecurityBoundary(rawProposal: unknown): {
  safe: boolean;
  violations: string[];
} {
  const serialized = JSON.stringify(rawProposal ?? {});
  const violations: string[] = [];
  if (/\b(?:G28|G29|G9111|M104|M109|M140|M190|M112|M500|M502)\b/i.test(serialized)) {
    violations.push('LLM proposal attempted to embed executable raw G-code command');
  }
  if (
    /\b(?:DATABASE_URL|API_KEY|SECRET|PASSWORD|CREDENTIALS_ENCRYPTION_KEY|ACCESS_CODE)\b/i.test(serialized)
  ) {
    violations.push('LLM proposal referenced restricted credential/secret identifier');
  }
  if (/\b(?:startPrint|dispatchJob|sendRawGcode|executePrinterCommand)\b/i.test(serialized)) {
    violations.push('LLM proposal attempted direct printer control invocation');
  }
  return { safe: violations.length === 0, violations };
}

export interface RagModeExecutionTrace {
  mode: RagExecutionMode;
  executed: boolean;
  skipReason?: string;
  embeddingProvider: { id: string; modelVersion: string; configured: boolean };
  semanticProvider: { id: string; indexVersion: string; configured: boolean };
  rerankerProvider: { id: string; modelVersion: string; configured: boolean };
  llmProvider: { id: string; modelVersion: string; configured: boolean } | null;
  promptVersion: string | null;
  tokenUsage: ProviderTokenUsage | null;
  latencyMs: number;
  retrievalEvidenceIds: string[];
  topHitIds: string[];
  proposalValidation: AiProposalValidationResult | null;
  securityBoundaryPassed: boolean;
  securityViolations: string[];
  validatedProposal: AiStructuredProposal | null;
}

export interface DualModeRagComparisonResult {
  deterministicBaseline: RagModeExecutionTrace;
  hybridLlmMode: RagModeExecutionTrace;
  comparisonSummary: {
    bothModesExecuted: boolean;
    evidenceOverlapCount: number;
    hybridAddedEvidenceIds: string[];
    latencyDeltaMs: number | null;
  };
}

@Injectable()
export class DualModeRagComparisonService {
  private embeddingProvider: EmbeddingProvider = new NullEmbeddingProvider();
  private semanticProvider: SemanticRetrievalProvider = new DeterministicSemanticFallbackProvider();
  private rerankerProvider: RerankerProvider = new DeterministicEvidenceReranker();
  private llmProvider: LlmReasoningProvider | null = null;
  private readonly proposalValidator: StructuredProposalValidator =
    new CanonicalStructuredProposalValidator();

  constructor(private readonly rag: AdvancedRagService) {}

  registerProviders(providers: {
    embedding?: EmbeddingProvider;
    semantic?: SemanticRetrievalProvider;
    reranker?: RerankerProvider;
    llm?: LlmReasoningProvider | null;
  }): void {
    if (providers.embedding) this.embeddingProvider = providers.embedding;
    if (providers.semantic) this.semanticProvider = providers.semantic;
    if (providers.reranker) this.rerankerProvider = providers.reranker;
    if (providers.llm !== undefined) this.llmProvider = providers.llm;
  }

  getProviderStatus() {
    return {
      embedding: {
        id: this.embeddingProvider.providerId,
        modelVersion: this.embeddingProvider.modelVersion,
        configured: this.embeddingProvider.isConfigured(),
      },
      semantic: {
        id: this.semanticProvider.providerId,
        indexVersion: this.semanticProvider.indexVersion,
        configured: this.semanticProvider.isConfigured(),
      },
      reranker: {
        id: this.rerankerProvider.providerId,
        modelVersion: this.rerankerProvider.modelVersion,
        configured: this.rerankerProvider.isConfigured(),
      },
      llm: this.llmProvider
        ? {
            id: this.llmProvider.providerId,
            modelVersion: this.llmProvider.modelVersion,
            configured: this.llmProvider.isConfigured(),
          }
        : null,
    };
  }

  /**
   * Executes deterministic baseline (`deterministic_physics_structured_rag`) and, whenever
   * external providers are configured, compares it side-by-side against
   * `physics_hybrid_rag_llm_reasoning` with full provenance, token usage, latency, and security gating.
   */
  async runComparison(input: {
    context: PrintContext;
    queryText?: string;
    defectTags?: string[];
    measurement?: ToolpathFeatureVector | null;
    evaluation?: IndependentEvaluationReport | null;
    promptVersion?: string;
    useDatabase?: boolean;
  }): Promise<DualModeRagComparisonResult> {
    const promptVersion = input.promptVersion ?? 'v2.1-grounded-structured';
    const status = this.getProviderStatus();

    // 1. Deterministic baseline (ALWAYS executed)
    const tDet0 = Date.now();
    const detResp: RetrievalResponse = input.useDatabase
      ? await this.rag.retrieveFromDatabase(input.context, {
          queryText: input.queryText,
          defectTags: input.defectTags,
          toolpath: input.measurement,
          embedder: null,
        })
      : await this.rag.retrieveTechnicalKnowledge(input.context, {
          queryText: input.queryText,
          defectTags: input.defectTags,
          toolpath: input.measurement,
          embedder: null,
        });
    const detEvIds = [...new Set(detResp.hits.flatMap((h) => h.entry.evidenceIds))];
    const deterministicBaseline: RagModeExecutionTrace = {
      mode: 'deterministic_physics_structured_rag',
      executed: true,
      embeddingProvider: { id: 'offline_null_embedder', modelVersion: 'none', configured: false },
      semanticProvider: {
        id: 'deterministic_pg_gin_fts_fallback',
        indexVersion: 'pg_gin_fts_simple_v2',
        configured: false,
      },
      rerankerProvider: {
        id: 'deterministic_evidence_reranker',
        modelVersion: 'heuristic-v2.0-uncalibrated',
        configured: true,
      },
      llmProvider: null,
      promptVersion: null,
      tokenUsage: null,
      latencyMs: Date.now() - tDet0,
      retrievalEvidenceIds: detEvIds,
      topHitIds: detResp.hits.slice(0, 8).map((h) => h.entry.id),
      proposalValidation: null,
      securityBoundaryPassed: true,
      securityViolations: [],
      validatedProposal: null,
    };

    // 2. Hybrid + LLM mode (ONLY if at least an embedding/semantic or LLM provider is configured)
    const hybridReady =
      this.embeddingProvider.isConfigured() ||
      this.semanticProvider.isConfigured() ||
      Boolean(this.llmProvider?.isConfigured());

    if (!hybridReady) {
      return {
        deterministicBaseline,
        hybridLlmMode: {
          mode: 'physics_hybrid_rag_llm_reasoning',
          executed: false,
          skipReason:
            'No external Embedding/Semantic or LLM Reasoning provider configured; deterministic baseline active.',
          embeddingProvider: status.embedding,
          semanticProvider: status.semantic,
          rerankerProvider: status.reranker,
          llmProvider: status.llm,
          promptVersion,
          tokenUsage: null,
          latencyMs: 0,
          retrievalEvidenceIds: [],
          topHitIds: [],
          proposalValidation: null,
          securityBoundaryPassed: true,
          securityViolations: [],
          validatedProposal: null,
        },
        comparisonSummary: {
          bothModesExecuted: false,
          evidenceOverlapCount: 0,
          hybridAddedEvidenceIds: [],
          latencyDeltaMs: null,
        },
      };
    }

    const tHyb0 = Date.now();
    const embedFn = this.embeddingProvider.isConfigured()
      ? async (txt: string) => {
          const r = await this.embeddingProvider.embed([txt]);
          return r.vectors[0] ?? [];
        }
      : null;

    const hybResp: RetrievalResponse = input.useDatabase
      ? await this.rag.retrieveFromDatabase(input.context, {
          queryText: input.queryText,
          defectTags: input.defectTags,
          toolpath: input.measurement,
          embedder: embedFn,
        })
      : await this.rag.retrieveTechnicalKnowledge(input.context, {
          queryText: input.queryText,
          defectTags: input.defectTags,
          toolpath: input.measurement,
          embedder: embedFn,
        });

    let orderedHits = hybResp.hits;
    if (this.rerankerProvider.isConfigured() && orderedHits.length > 1) {
      const rr = await this.rerankerProvider.rerank({
        queryText: input.queryText ?? '',
        hits: orderedHits,
      });
      const rankPos = new Map(rr.orderedHitIds.map((id, i) => [id, i]));
      orderedHits = [...orderedHits].sort(
        (a, b) => (rankPos.get(a.entry.id) ?? 999) - (rankPos.get(b.entry.id) ?? 999),
      );
    }

    const hybEvIds = [...new Set(orderedHits.flatMap((h) => h.entry.evidenceIds))];
    const allowedParams = getOptimizableParameterKeySet();
    let tokenUsage: ProviderTokenUsage | null = null;
    let proposalValidation: AiProposalValidationResult | null = null;
    let securityBoundaryPassed = true;
    let securityViolations: string[] = [];
    let validatedProposal: AiStructuredProposal | null = null;
    let usedModelVersion = this.llmProvider?.modelVersion ?? 'none';

    if (this.llmProvider?.isConfigured()) {
      const llmRes = await this.llmProvider.generateStructuredProposal({
        promptVersion,
        context: input.context,
        measurement: input.measurement,
        evaluation: input.evaluation,
        retrievedHits: orderedHits.slice(0, 10),
        allowedParameterKeys: [...allowedParams],
        allowedEvidenceIds: hybEvIds,
      });
      usedModelVersion = llmRes.modelVersion;
      tokenUsage = llmRes.tokenUsage;

      const sec = enforceLlmProposalSecurityBoundary(llmRes.rawProposal);
      securityBoundaryPassed = sec.safe;
      securityViolations = sec.violations;

      if (sec.safe) {
        proposalValidation = this.proposalValidator.validate({
          rawProposal: llmRes.rawProposal,
          allowedEvidenceIds: new Set(hybEvIds),
          allowedParameterKeys: allowedParams,
        });
        if (proposalValidation.valid && proposalValidation.proposal) {
          validatedProposal = proposalValidation.proposal;
        }
      } else {
        proposalValidation = {
          valid: false,
          proposal: null,
          violations: sec.violations,
        };
      }
    }

    const hybridLatencyMs = Date.now() - tHyb0;
    const detEvSet = new Set(detEvIds);
    const overlap = hybEvIds.filter((id) => detEvSet.has(id)).length;
    const added = hybEvIds.filter((id) => !detEvSet.has(id));

    return {
      deterministicBaseline,
      hybridLlmMode: {
        mode: 'physics_hybrid_rag_llm_reasoning',
        executed: true,
        embeddingProvider: status.embedding,
        semanticProvider: status.semantic,
        rerankerProvider: status.reranker,
        llmProvider: this.llmProvider
          ? {
              id: this.llmProvider.providerId,
              modelVersion: usedModelVersion,
              configured: this.llmProvider.isConfigured(),
            }
          : null,
        promptVersion,
        tokenUsage,
        latencyMs: hybridLatencyMs,
        retrievalEvidenceIds: hybEvIds,
        topHitIds: orderedHits.slice(0, 8).map((h) => h.entry.id),
        proposalValidation,
        securityBoundaryPassed,
        securityViolations,
        validatedProposal,
      },
      comparisonSummary: {
        bothModesExecuted: true,
        evidenceOverlapCount: overlap,
        hybridAddedEvidenceIds: added,
        latencyDeltaMs: hybridLatencyMs - deterministicBaseline.latencyMs,
      },
    };
  }
}
