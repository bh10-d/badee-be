-- Safe Rollback Script for 20261210_slicing_intelligence_v2
-- Drops only new V2 tables and additive columns; leaves all pre-existing data intact.

DROP TABLE IF EXISTS "VirtualExperimentRecord";
DROP TABLE IF EXISTS "KnowledgeVersionSnapshot";
DROP TABLE IF EXISTS "KnowledgeRelationship";
DROP TABLE IF EXISTS "KnowledgeEvidenceRecord";

DROP INDEX IF EXISTS "PrintKnowledgeEntry_fts_gin_idx";
DROP INDEX IF EXISTS "PrintKnowledgeEntry_defectTags_gin_idx";
DROP INDEX IF EXISTS "PrintKnowledgeEntry_materials_gin_idx";
DROP INDEX IF EXISTS "PrintKnowledgeEntry_category_lifecycle_idx";

ALTER TABLE "PrinterTunedProfile"
  DROP COLUMN IF EXISTS "nozzleDiameterMm",
  DROP COLUMN IF EXISTS "filamentId",
  DROP COLUMN IF EXISTS "filamentBrand",
  DROP COLUMN IF EXISTS "materialVariant";

ALTER TABLE "PrintKnowledgeEntry"
  DROP COLUMN IF EXISTS "knowledgeCategory",
  DROP COLUMN IF EXISTS "geometryTags",
  DROP COLUMN IF EXISTS "applicabilityJson",
  DROP COLUMN IF EXISTS "exclusionsJson",
  DROP COLUMN IF EXISTS "interventionsJson",
  DROP COLUMN IF EXISTS "expectedEffectsJson",
  DROP COLUMN IF EXISTS "evidenceType",
  DROP COLUMN IF EXISTS "lifecycleStatus",
  DROP COLUMN IF EXISTS "confidence",
  DROP COLUMN IF EXISTS "version",
  DROP COLUMN IF EXISTS "supersedesId";

DROP TYPE IF EXISTS "PhysicalQcStatusEnum";
DROP TYPE IF EXISTS "ExperimentDatasetSplit";
DROP TYPE IF EXISTS "KnowledgeEvidenceType";
DROP TYPE IF EXISTS "KnowledgeLifecycleStatus";
DROP TYPE IF EXISTS "KnowledgeCategoryV2";
