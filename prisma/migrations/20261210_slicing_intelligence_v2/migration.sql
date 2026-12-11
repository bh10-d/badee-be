-- Forward Migration: Intelligent Slicing Engine Standardization V2 (Phases 6 & 9)
-- Backward-compatible additive migration: preserves all existing rows in PrintKnowledgeEntry and PrintDatasetSample.

DO $$ BEGIN
  CREATE TYPE "KnowledgeCategoryV2" AS ENUM (
    'hardware_constraint', 'material_property', 'parameter_semantics',
    'defect_diagnosis', 'parameter_relationship', 'configuration_strategy',
    'experimental_observation'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "KnowledgeLifecycleStatus" AS ENUM (
    'imported', 'extracted', 'pending_review', 'unverified', 'evidence_backed',
    'experimental', 'empirical_verified', 'production_eligible', 'disputed', 'deprecated'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "KnowledgeEvidenceType" AS ENUM (
    'manufacturer_documentation', 'creator_claim', 'physical_print_observation',
    'before_after_comparison', 'controlled_experiment', 'independent_replication',
    'virtual_slicing_evidence', 'internal_physical_verification'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "ExperimentDatasetSplit" AS ENUM ('development', 'validation', 'held_out');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "PhysicalQcStatusEnum" AS ENUM ('PASS', 'FAIL', 'PARTIAL', 'UNKNOWN');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "PrintKnowledgeEntry"
  ADD COLUMN IF NOT EXISTS "knowledgeCategory" "KnowledgeCategoryV2" NOT NULL DEFAULT 'configuration_strategy',
  ADD COLUMN IF NOT EXISTS "geometryTags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "applicabilityJson" JSONB,
  ADD COLUMN IF NOT EXISTS "exclusionsJson" JSONB,
  ADD COLUMN IF NOT EXISTS "interventionsJson" JSONB,
  ADD COLUMN IF NOT EXISTS "expectedEffectsJson" JSONB,
  ADD COLUMN IF NOT EXISTS "evidenceType" "KnowledgeEvidenceType" NOT NULL DEFAULT 'creator_claim',
  ADD COLUMN IF NOT EXISTS "lifecycleStatus" "KnowledgeLifecycleStatus" NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS "confidence" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "supersedesId" VARCHAR(64);

ALTER TABLE "PrinterTunedProfile"
  ADD COLUMN IF NOT EXISTS "nozzleDiameterMm" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "filamentId" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "filamentBrand" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "materialVariant" VARCHAR(48);

CREATE INDEX IF NOT EXISTS "PrintKnowledgeEntry_category_lifecycle_idx"
  ON "PrintKnowledgeEntry" ("knowledgeCategory", "lifecycleStatus");

CREATE INDEX IF NOT EXISTS "PrintKnowledgeEntry_fts_gin_idx"
  ON "PrintKnowledgeEntry"
  USING GIN (to_tsvector('simple', coalesce("title", '') || ' ' || coalesce("summary", '') || ' ' || coalesce("content", '')));

CREATE INDEX IF NOT EXISTS "PrintKnowledgeEntry_defectTags_gin_idx"
  ON "PrintKnowledgeEntry" USING GIN ("defectTags");

CREATE INDEX IF NOT EXISTS "PrintKnowledgeEntry_materials_gin_idx"
  ON "PrintKnowledgeEntry" USING GIN ("appliesToMaterials");

CREATE TABLE IF NOT EXISTS "KnowledgeEvidenceRecord" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "knowledgeEntryId" TEXT NOT NULL REFERENCES "PrintKnowledgeEntry"("id") ON DELETE CASCADE,
  "evidenceType" "KnowledgeEvidenceType" NOT NULL DEFAULT 'creator_claim',
  "sourceUrl" VARCHAR(512),
  "authorCreator" VARCHAR(120) NOT NULL DEFAULT '',
  "publicationDate" VARCHAR(32),
  "timestampOrLocation" VARCHAR(120),
  "extractedClaim" TEXT NOT NULL,
  "originalReportedConfigJson" JSONB,
  "observedOutcome" TEXT,
  "missingInformation" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "extractionVersion" VARCHAR(32) NOT NULL DEFAULT '2.0.0',
  "isIndependentReplication" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "KnowledgeEvidenceRecord_entry_type_idx"
  ON "KnowledgeEvidenceRecord" ("knowledgeEntryId", "evidenceType");

CREATE TABLE IF NOT EXISTS "KnowledgeRelationship" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "knowledgeEntryId" TEXT REFERENCES "PrintKnowledgeEntry"("id") ON DELETE SET NULL,
  "defectTag" VARCHAR(80) NOT NULL,
  "possibleCause" VARCHAR(200) NOT NULL,
  "relevantParameter" VARCHAR(120) NOT NULL,
  "intervention" TEXT NOT NULL,
  "expectedEffect" TEXT NOT NULL,
  "tradeoff" TEXT,
  "evidenceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "confidence" DOUBLE PRECISION,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "KnowledgeRelationship_defect_param_idx"
  ON "KnowledgeRelationship" ("defectTag", "relevantParameter");

CREATE TABLE IF NOT EXISTS "KnowledgeVersionSnapshot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "knowledgeEntryId" TEXT NOT NULL REFERENCES "PrintKnowledgeEntry"("id") ON DELETE CASCADE,
  "version" INTEGER NOT NULL,
  "snapshotJson" JSONB NOT NULL,
  "changeReason" VARCHAR(400) NOT NULL,
  "authorId" VARCHAR(80),
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("knowledgeEntryId", "version")
);

CREATE TABLE IF NOT EXISTS "VirtualExperimentRecord" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "batchId" VARCHAR(64),
  "modelId" VARCHAR(80),
  "modelHash" VARCHAR(64) NOT NULL,
  "modelFamily" VARCHAR(80) NOT NULL,
  "modelLicense" VARCHAR(120),
  "modelSource" VARCHAR(255),
  "datasetSplit" "ExperimentDatasetSplit" NOT NULL DEFAULT 'development',
  "geometryFeatureJson" JSONB NOT NULL,
  "printContextJson" JSONB NOT NULL,
  "baselineConfigJson" JSONB NOT NULL,
  "requestedConfigJson" JSONB NOT NULL,
  "effectiveConfigJson" JSONB,
  "candidateProposalJson" JSONB,
  "parentCandidateId" VARCHAR(64),
  "candidateHash" VARCHAR(64) NOT NULL,
  "reproducibilityKey" VARCHAR(64) NOT NULL UNIQUE,
  "engineVersion" VARCHAR(48) NOT NULL,
  "analyzerVersion" VARCHAR(32) NOT NULL,
  "optimizerVersion" VARCHAR(32) NOT NULL,
  "knowledgeSnapshotVersion" VARCHAR(64) NOT NULL,
  "retrievalVersion" VARCHAR(32),
  "aiModelVersion" VARCHAR(64),
  "randomSeed" INTEGER,
  "gcodeArtifactPath" VARCHAR(512),
  "gcodeSha256" VARCHAR(64),
  "normalizedToolpathHash" VARCHAR(64),
  "measurementReportJson" JSONB,
  "evaluationReportJson" JSONB,
  "validationResultJson" JSONB,
  "sliceFailureReason" TEXT,
  "executionDurationMs" INTEGER NOT NULL DEFAULT 0,
  "resourceUsageJson" JSONB,
  "physicalQcStatus" "PhysicalQcStatusEnum" NOT NULL DEFAULT 'UNKNOWN',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "VirtualExperimentRecord_model_split_idx"
  ON "VirtualExperimentRecord" ("modelHash", "datasetSplit");
CREATE INDEX IF NOT EXISTS "VirtualExperimentRecord_family_split_idx"
  ON "VirtualExperimentRecord" ("modelFamily", "datasetSplit");
CREATE INDEX IF NOT EXISTS "VirtualExperimentRecord_batch_created_idx"
  ON "VirtualExperimentRecord" ("batchId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "VirtualExperimentRecord_gcodeSha256_idx"
  ON "VirtualExperimentRecord" ("gcodeSha256");
