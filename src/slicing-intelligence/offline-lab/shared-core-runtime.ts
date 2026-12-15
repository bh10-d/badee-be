import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { GcodeValidatorService } from '../../rentals/gcode-validator.service';
import { AuthoritativeProfileRegistryService } from '../configuration/authoritative-profile-registry.service';
import { GeometryAnalysisService } from '../context/geometry-analysis.service';
import { IndependentEvaluationService } from '../evaluation/independent-evaluation.service';
import { CandidateEvaluationService } from '../experiments/candidate-evaluation.service';
import {
  HeadlessSlicingService,
  type SlicerAdapterInput,
  type SlicerAdapterOutput,
  type SlicerExecutionAdapter,
} from '../experiments/headless-slicing.service';
import { buildOrcaWorkerPayload, HttpOrcaWorkerAdapter } from '../experiments/http-orca-worker.adapter';
import { KnowledgeGovernanceService } from '../knowledge/knowledge-governance.service';
import { CanonicalGcodeMeasurementService } from '../measurement/canonical-gcode-measurement.service';
import { PrintTimeAttributionService } from '../measurement/print-time-attribution.service';
import { AdaptiveSearchService } from '../optimization/adaptive-search.service';
import { CandidateProposalService } from '../optimization/candidate-proposal.service';
import { CompositionalReasoningV4Service } from '../optimization/compositional-reasoning-v4.service';
import { FunctionalAdvisorsService } from '../optimization/functional-advisors.service';
import { QualityGuidedOptimizerService } from '../optimization/quality-guided-optimizer.service';
import { RefinementStrategiesService } from '../optimization/refinement-strategies.service';
import { ProcessPhysicsModelService } from '../physics/process-physics-model.service';
import { DepositionSupportAnalyzerService } from '../quality/deposition-support-analyzer.service';
import { FullSurfaceQualityService } from '../quality/full-surface-quality.service';
import { VirtualPrintQualityService } from '../quality/virtual-print-quality.service';
import { AdvancedRagService } from '../retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from '../retrieval/knowledge-relationship-graph.service';
import { HardwareSafetyGateService } from '../safety/hardware-safety-gate.service';
import { ModelDiscoveryService } from './model-discovery.service';

/**
 * Standalone Shared Intelligence Core Runtime Factory (Phase 11 — Section 2).
 *
 * Instantiates the EXACT same V2 Intelligence Engine classes used by Slicer Studio
 * WITHOUT NestJS DI, WITHOUT PostgreSQL, WITHOUT network calls, and WITHOUT Studio UI state!
 */

export interface StandaloneIntelligenceCore {
  profileRegistry: AuthoritativeProfileRegistryService;
  geometry: GeometryAnalysisService;
  measurement: CanonicalGcodeMeasurementService;
  timeAttribution: PrintTimeAttributionService;
  evaluator: IndependentEvaluationService;
  candidateEvaluator: CandidateEvaluationService;
  governance: KnowledgeGovernanceService;
  knowledgeGraph: KnowledgeRelationshipGraphService;
  rag: AdvancedRagService;
  advisors: FunctionalAdvisorsService;
  refinementStrategies: RefinementStrategiesService;
  proposalService: CandidateProposalService;
  adaptiveSearch: AdaptiveSearchService;
  qualityGuidedOptimizer: QualityGuidedOptimizerService;
  processPhysicsModel: ProcessPhysicsModelService;
  compositionalReasoningV4: CompositionalReasoningV4Service;
  vpqeUpperEnvelope: VirtualPrintQualityService;
  vpqeFullSurface: FullSurfaceQualityService;
  vpqeSupportAnalyzer: DepositionSupportAnalyzerService;
  safetyGate: HardwareSafetyGateService;
  gcodeValidator: GcodeValidatorService;
  headlessSlicing: HeadlessSlicingService;
  modelDiscovery: ModelDiscoveryService;
}

export function createStandaloneIntelligenceCore(): StandaloneIntelligenceCore {
  const profileRegistry = new AuthoritativeProfileRegistryService();
  const geometry = new GeometryAnalysisService();
  const measurement = new CanonicalGcodeMeasurementService();
  const timeAttribution = new PrintTimeAttributionService();
  const evaluator = new IndependentEvaluationService();
  const candidateEvaluator = new CandidateEvaluationService(evaluator);
  const governance = new KnowledgeGovernanceService();
  const knowledgeGraph = new KnowledgeRelationshipGraphService();
  // Strictly offline in-memory / snapshot RAG (prisma = undefined!)
  const rag = new AdvancedRagService(governance, knowledgeGraph, undefined);
  const gcodeValidator = new GcodeValidatorService();
  const safetyGate = new HardwareSafetyGateService(gcodeValidator);
  const advisors = new FunctionalAdvisorsService();
  const refinementStrategies = new RefinementStrategiesService(safetyGate);
  const proposalService = new CandidateProposalService(
    advisors,
    refinementStrategies,
    safetyGate,
    governance,
  );
  const adaptiveSearch = new AdaptiveSearchService(proposalService);
  const qualityGuidedOptimizer = new QualityGuidedOptimizerService();
  const processPhysicsModel = new ProcessPhysicsModelService();
  const compositionalReasoningV4 = new CompositionalReasoningV4Service();
  const vpqeUpperEnvelope = new VirtualPrintQualityService();
  const vpqeFullSurface = new FullSurfaceQualityService();
  const vpqeSupportAnalyzer = new DepositionSupportAnalyzerService();
  const headlessSlicing = new HeadlessSlicingService(
    geometry,
    safetyGate,
    gcodeValidator,
    measurement,
    evaluator,
  );
  const modelDiscovery = new ModelDiscoveryService(geometry);

  return {
    profileRegistry,
    geometry,
    measurement,
    timeAttribution,
    evaluator,
    candidateEvaluator,
    governance,
    knowledgeGraph,
    rag,
    advisors,
    refinementStrategies,
    proposalService,
    adaptiveSearch,
    qualityGuidedOptimizer,
    processPhysicsModel,
    compositionalReasoningV4,
    vpqeUpperEnvelope,
    vpqeFullSurface,
    vpqeSupportAnalyzer,
    safetyGate,
    gcodeValidator,
    headlessSlicing,
    modelDiscovery,
  };
}

let globalActiveOrcaProcesses = 0;
let loadedForceStopFn: (() => number) | null = null;
let loadedActiveProcsFn:
  | (() => Array<{ pid: number; workerSlot: number | null; startedAtMs: number }>)
  | null = null;

/** Returns exact number of OrcaSlicer child processes currently executing inside this worker process. */
export function getActiveOrcaProcessCount(): number {
  return globalActiveOrcaProcesses;
}

/** Returns active OrcaSlicer child PIDs and worker slots for explicit per-worker RSS monitoring. */
export function getActiveOrcaProcesses(): Array<{
  pid: number;
  workerSlot: number | null;
  startedAtMs: number;
}> {
  return loadedActiveProcsFn ? loadedActiveProcsFn() : [];
}

/** Immediately terminates all active OrcaSlicer process groups (Force Stop). Zero orphan processes. */
export function forceStopActiveOrcaProcesses(): number {
  return loadedForceStopFn ? loadedForceStopFn() : 0;
}

/**
 * Direct Local OrcaSlicer CLI Adapter (Phase 11 — Zero HTTP, Zero Network, works in `--network none`!).
 * Reuses the exact `slicer-worker/slice-runner.mjs` (profile-builders + threemf-builder + gcode-templates).
 */
export class DirectOrcaCliAdapter implements SlicerExecutionAdapter {
  readonly adapterName = 'direct_orca_cli_offline';
  private readonly sliceRunnerModulePath: string;
  private readonly runtimeOverrides: {
    slicerBin?: string;
    threadsPerJob?: number;
    workerSlot?: number;
    cpuAffinityList?: string | null;
    timeoutMs?: number;
    workRoot?: string;
  };
  private loadedRunner:
    | ((
        payload: Record<string, unknown>,
        overrides?: Record<string, unknown>,
      ) => Promise<{
        filename: string;
        gcodeText: string;
        stats: unknown;
        timings?: {
          orcaPrepMs: number;
          orcaExecMs: number;
          gcodePostMs: number;
          centeredStlCacheHit: boolean;
        };
      }>)
    | null = null;

  constructor(opts?: {
    sliceRunnerModulePath?: string;
    slicerBin?: string;
    threadsPerJob?: number;
    workerSlot?: number;
    timeoutMs?: number;
    workRoot?: string;
  }) {
    const candidates = [
      opts?.sliceRunnerModulePath,
      process.env.OFFLINE_LAB_SLICE_RUNNER_PATH,
      '/app/slicer-worker/slice-runner.mjs',
      path.resolve(__dirname, '../../../../slicer-worker/slice-runner.mjs'),
      path.resolve(process.cwd(), 'slicer-worker/slice-runner.mjs'),
      path.resolve(process.cwd(), 'backend/slicer-worker/slice-runner.mjs'),
    ].filter((p): p is string => Boolean(p));

    const found = candidates.find((p) => fs.existsSync(p));
    this.sliceRunnerModulePath = found ?? candidates[0] ?? '/app/slicer-worker/slice-runner.mjs';
    this.runtimeOverrides = {
      slicerBin: opts?.slicerBin,
      threadsPerJob: opts?.threadsPerJob,
      workerSlot: opts?.workerSlot,
      timeoutMs: opts?.timeoutMs,
      workRoot: opts?.workRoot,
    };
  }

  /** Safe-boundary runtime adjustment (affects ONLY subsequent Orca invocations, never kills active jobs). */
  updateRuntimeOverrides(patch: {
    threadsPerJob?: number;
    workerSlot?: number;
    cpuAffinityList?: string | null;
    timeoutMs?: number;
  }): void {
    if (patch.threadsPerJob !== undefined) this.runtimeOverrides.threadsPerJob = patch.threadsPerJob;
    if (patch.workerSlot !== undefined) this.runtimeOverrides.workerSlot = patch.workerSlot;
    if (patch.cpuAffinityList !== undefined) this.runtimeOverrides.cpuAffinityList = patch.cpuAffinityList;
    if (patch.timeoutMs !== undefined) this.runtimeOverrides.timeoutMs = patch.timeoutMs;
  }

  isBinaryAvailable(): boolean {
    const bin =
      this.runtimeOverrides.slicerBin ||
      process.env.SLICER_BIN ||
      '/opt/orcaslicer/squashfs-root/bin/orca-slicer';
    return fs.existsSync(bin) && fs.existsSync(this.sliceRunnerModulePath);
  }

  async slice(input: SlicerAdapterInput): Promise<SlicerAdapterOutput> {
    globalActiveOrcaProcesses++;
    try {
      if (!this.loadedRunner) {
        // Dynamic ESM import preserved cleanly under TypeScript CJS compilation
        const dynamicImport = new Function('spec', 'return import(spec)') as (spec: string) => Promise<{
          runSliceJob: DirectOrcaCliAdapter['loadedRunner'];
          forceStopActiveSliceJobs?: () => number;
          getActiveSliceProcesses?: () => Array<{
            pid: number;
            workerSlot: number | null;
            startedAtMs: number;
          }>;
        }>;
        const mod = await dynamicImport(pathToFileURL(this.sliceRunnerModulePath).href);
        if (typeof mod.runSliceJob !== 'function') {
          throw new Error(`runSliceJob export not found in ${this.sliceRunnerModulePath}`);
        }
        this.loadedRunner = mod.runSliceJob;
        if (typeof mod.forceStopActiveSliceJobs === 'function') {
          loadedForceStopFn = mod.forceStopActiveSliceJobs;
        }
        if (typeof mod.getActiveSliceProcesses === 'function') {
          loadedActiveProcsFn = mod.getActiveSliceProcesses;
        }
      }
      const payload = buildOrcaWorkerPayload(input, { inProcessDirect: true });
      const res = await this.loadedRunner(payload, this.runtimeOverrides);
      if (!res?.gcodeText?.trim()) {
        return { ok: false, errorMessage: 'DirectOrcaCliAdapter returned empty G-code' };
      }
      return { ok: true, gcodeText: res.gcodeText, timings: res.timings };
    } catch (err) {
      const e = err as Error & { code?: string; forceStopped?: boolean };
      if (e.forceStopped || e.code === 'FORCE_STOPPED' || e.message?.includes('FORCE_STOPPED')) {
        return {
          ok: false,
          errorMessage: 'FORCE_STOPPED: Interrupted by Force Stop',
          forceStopped: true,
        };
      }
      return {
        ok: false,
        errorMessage: `DirectOrcaCliAdapter error: ${e.message}`,
      };
    } finally {
      globalActiveOrcaProcesses = Math.max(0, globalActiveOrcaProcesses - 1);
    }
  }
}

/**
 * Automatically selects DirectOrcaCliAdapter when running inside the self-contained
 * offline container (or local OrcaSlicer binary), falling back to local loopback HttpOrcaWorkerAdapter
 * only when explicitly configured via `SLICER_SERVICE_URL` on a dev host.
 */
export function resolveOfflineSlicerAdapter(opts?: {
  preferDirectCli?: boolean;
  workerUrl?: string;
  slicerBin?: string;
  threadsPerJob?: number;
  timeoutMs?: number;
  workRoot?: string;
}): SlicerExecutionAdapter {
  const direct = new DirectOrcaCliAdapter({
    slicerBin: opts?.slicerBin,
    threadsPerJob: opts?.threadsPerJob,
    timeoutMs: opts?.timeoutMs,
    workRoot: opts?.workRoot,
  });
  if (opts?.preferDirectCli !== false && direct.isBinaryAvailable()) {
    return direct;
  }
  const http = new HttpOrcaWorkerAdapter();
  http.configure({
    workerUrl: opts?.workerUrl || process.env.SLICER_SERVICE_URL || 'http://127.0.0.1:6010',
    timeoutMs: opts?.timeoutMs ?? 240_000,
  });
  return http;
}
