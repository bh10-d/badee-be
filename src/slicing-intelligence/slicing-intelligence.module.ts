import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { GcodeValidatorService } from '../rentals/gcode-validator.service';
import { AuthoritativeProfileRegistryService } from './configuration/authoritative-profile-registry.service';
import { GeometryAnalysisService } from './context/geometry-analysis.service';
import { IndependentEvaluationService } from './evaluation/independent-evaluation.service';
import { CandidateEvaluationService } from './experiments/candidate-evaluation.service';
import { ExperimentRepositoryService } from './experiments/experiment-repository.service';
import { HeadlessSlicingService } from './experiments/headless-slicing.service';
import { HttpOrcaWorkerAdapter } from './experiments/http-orca-worker.adapter';
import { KnowledgeFeedbackService } from './experiments/knowledge-feedback.service';
import { KnowledgeGovernanceService } from './knowledge/knowledge-governance.service';
import { MultiSlicerIngestionService } from './knowledge/multi-slicer-ingestion.service';
import { CanonicalGcodeMeasurementService } from './measurement/canonical-gcode-measurement.service';
import { PrintTimeAttributionService } from './measurement/print-time-attribution.service';
import { ExperimentPackageExporterService } from './offline-lab/experiment-package-exporter.service';
import { ModelDiscoveryService } from './offline-lab/model-discovery.service';
import { MultiContextMatrixService } from './offline-lab/multi-context-matrix.service';
import { ResultPackageImporterService } from './offline-lab/result-package-importer.service';
import { AdaptiveSearchService } from './optimization/adaptive-search.service';
import { CandidateProposalService } from './optimization/candidate-proposal.service';
import { CompositionalReasoningV4Service } from './optimization/compositional-reasoning-v4.service';
import { FunctionalAdvisorsService } from './optimization/functional-advisors.service';
import { QualityGuidedOptimizerService } from './optimization/quality-guided-optimizer.service';
import { RefinementStrategiesService } from './optimization/refinement-strategies.service';
import { ProcessPhysicsModelService } from './physics/process-physics-model.service';
import { DepositionSupportAnalyzerService } from './quality/deposition-support-analyzer.service';
import { FullSurfaceQualityService } from './quality/full-surface-quality.service';
import { VirtualPrintQualityService } from './quality/virtual-print-quality.service';
import { AdvancedRagService } from './retrieval/advanced-rag.service';
import { KnowledgeRelationshipGraphService } from './retrieval/knowledge-relationship-graph.service';
import { DualModeRagComparisonService } from './retrieval/rag-providers';
import { HardwareSafetyGateService } from './safety/hardware-safety-gate.service';

@Module({
  imports: [DatabaseModule],
  providers: [
    VirtualPrintQualityService,
    FullSurfaceQualityService,
    DepositionSupportAnalyzerService,
    QualityGuidedOptimizerService,
    ProcessPhysicsModelService,
    CompositionalReasoningV4Service,
    GcodeValidatorService,
    AuthoritativeProfileRegistryService,
    HardwareSafetyGateService,
    GeometryAnalysisService,
    CanonicalGcodeMeasurementService,
    PrintTimeAttributionService,
    IndependentEvaluationService,
    KnowledgeGovernanceService,
    MultiSlicerIngestionService,
    KnowledgeRelationshipGraphService,
    AdvancedRagService,
    DualModeRagComparisonService,
    FunctionalAdvisorsService,
    RefinementStrategiesService,
    CandidateProposalService,
    AdaptiveSearchService,
    CandidateEvaluationService,
    HttpOrcaWorkerAdapter,
    ExperimentRepositoryService,
    HeadlessSlicingService,
    KnowledgeFeedbackService,
    ExperimentPackageExporterService,
    ModelDiscoveryService,
    MultiContextMatrixService,
    ResultPackageImporterService,
  ],
  exports: [
    VirtualPrintQualityService,
    FullSurfaceQualityService,
    DepositionSupportAnalyzerService,
    QualityGuidedOptimizerService,
    ProcessPhysicsModelService,
    CompositionalReasoningV4Service,
    GcodeValidatorService,
    AuthoritativeProfileRegistryService,
    HardwareSafetyGateService,
    GeometryAnalysisService,
    CanonicalGcodeMeasurementService,
    PrintTimeAttributionService,
    IndependentEvaluationService,
    KnowledgeGovernanceService,
    MultiSlicerIngestionService,
    KnowledgeRelationshipGraphService,
    AdvancedRagService,
    DualModeRagComparisonService,
    FunctionalAdvisorsService,
    RefinementStrategiesService,
    CandidateProposalService,
    AdaptiveSearchService,
    CandidateEvaluationService,
    HttpOrcaWorkerAdapter,
    ExperimentRepositoryService,
    HeadlessSlicingService,
    KnowledgeFeedbackService,
    ExperimentPackageExporterService,
    ModelDiscoveryService,
    MultiContextMatrixService,
    ResultPackageImporterService,
  ],
})
export class SlicingIntelligenceModule {}
