import { describe, expect, it } from 'vitest';
import type { EvidenceRecordV2, KnowledgeEntryV2 } from './knowledge-contracts';
import { KnowledgeGovernanceService } from './knowledge-governance.service';
import { MultiSlicerIngestionService, normalizeSlicerParameters } from './multi-slicer-ingestion.service';

describe('Phase 6 — Knowledge & Dataset Schema, Evidence Governance & Multi-Slicer Ingestion', () => {
  const governance = new KnowledgeGovernanceService();
  const ingestion = new MultiSlicerIngestionService(governance);

  it('normalizes Cura and PrusaSlicer parameters with unit conversions & semantic caveats without guessing unmapped keys', () => {
    const curaMapped = normalizeSlicerParameters('cura', {
      wall_line_count: 3,
      material_flow: 95,
      infill_sparse_density: 15,
      custom_unknown_cura_plugin_knob: 42,
    });
    expect(curaMapped.find((m) => m.sourceKey === 'wall_line_count')?.canonicalKey).toBe('wall_loops');
    expect(curaMapped.find((m) => m.sourceKey === 'material_flow')?.normalizedValue).toBe(0.95);
    expect(curaMapped.find((m) => m.sourceKey === 'infill_sparse_density')?.normalizedValue).toBe('15%');
    expect(curaMapped.find((m) => m.sourceKey === 'custom_unknown_cura_plugin_knob')?.mapped).toBe(false);

    const prusaMapped = normalizeSlicerParameters('prusa', {
      perimeters: 4,
      external_perimeter_speed: 65,
      retract_lift: 0.4,
    });
    expect(prusaMapped.find((m) => m.sourceKey === 'perimeters')?.canonicalKey).toBe('wall_loops');
    expect(prusaMapped.find((m) => m.sourceKey === 'external_perimeter_speed')?.canonicalKey).toBe(
      'outer_wall_speed',
    );
    expect(prusaMapped.find((m) => m.sourceKey === 'retract_lift')?.semanticCaveat).toContain('Spiral');
  });

  it('ingests creator knowledge into pending_review, records missing fields without fabricating, and blocks unsafe promotions', () => {
    const ingested = ingestion.ingest({
      sourceSlicer: 'cura',
      sourceUrl: 'https://example.com/video-123',
      authorCreator: 'Creator A',
      timestampOrLocation: '04:12',
      title: 'PLA Silk glossy outer wall speed tip',
      description: 'Slow down outer wall to 50mm/s and set flow 96% for glossy silk walls.',
      category: 'hardware_constraint', // Creator claim MUST be downgraded from hardware_constraint!
      evidenceType: 'creator_claim',
      defectTags: ['gloss_matte_banding'],
      reportedContext: {
        materials: ['PLA'],
        materialVariants: ['PLA SILK'],
        // Intentionally omits nozzleMm, printerModels, extruderTypes -> must be listed in missingInformation!
      },
      rawParameters: {
        speed_wall_0: 50,
        material_flow: 96,
      },
    });

    expect(ingested.entry.type).toBe('configuration_strategy');
    expect(ingested.entry.verificationStatus).toBe('pending_review');
    expect(ingested.missingContextFields).toContain('nozzleDiameterMm');
    expect(ingested.missingContextFields).toContain('printerModel');
    expect(ingested.evidence.missingInformation).toContain('nozzleDiameterMm');

    // Virtual slicing evidence MUST NOT upgrade claim to physical empirical_verified
    const virtualEv: EvidenceRecordV2 = {
      ...ingested.evidence,
      id: 'ev_virtual_1',
      evidenceType: 'virtual_slicing_evidence',
    };
    const blockedUpgrade = governance.evaluateLifecycleTransition({
      entry: ingested.entry,
      targetStatus: 'empirical_verified',
      evidences: [ingested.evidence, virtualEv],
    });
    expect(blockedUpgrade.allowed).toBe(false);
    expect(blockedUpgrade.rejectionReason).toContain('virtual slicing evidence alone is insufficient');

    // Internal physical verification unlocks empirical_verified, then human review unlocks production_eligible
    const physicalEv: EvidenceRecordV2 = {
      ...ingested.evidence,
      id: 'ev_phys_1',
      evidenceType: 'internal_physical_verification',
    };
    const allowedEmp = governance.evaluateLifecycleTransition({
      entry: ingested.entry,
      targetStatus: 'empirical_verified',
      evidences: [physicalEv],
    });
    expect(allowedEmp.allowed).toBe(true);

    const verifiedEntry: KnowledgeEntryV2 = { ...ingested.entry, verificationStatus: 'empirical_verified' };
    expect(
      governance.evaluateLifecycleTransition({
        entry: verifiedEntry,
        targetStatus: 'production_eligible',
        evidences: [physicalEv],
        humanReviewerApproved: false,
      }).allowed,
    ).toBe(false);
    expect(
      governance.evaluateLifecycleTransition({
        entry: verifiedEntry,
        targetStatus: 'production_eligible',
        evidences: [physicalEv],
        humanReviewerApproved: true,
      }).allowed,
    ).toBe(true);
  });

  it('preserves conflicting claims without averaging/deleting, separates context vs direct contradiction, and supports version rollback', () => {
    const bowdenEntry: KnowledgeEntryV2 = {
      id: 'kb_bowden_retract',
      type: 'configuration_strategy',
      title: 'Bowden PLA retraction 5mm',
      description: '5mm retraction for Bowden tube',
      defectTags: ['stringing'],
      geometryTags: [],
      applicability: { extruderTypes: ['bowden'], materials: ['PLA'] },
      exclusions: [],
      interventions: [{ parameter: 'retraction_length', target: 'printer', operation: 'set', value: 5.0 }],
      expectedEffects: {},
      sourceIds: ['src1'],
      evidenceIds: ['ev1'],
      evidenceType: 'creator_claim',
      verificationStatus: 'evidence_backed',
      confidence: 0.6,
      version: 1,
    };
    const ddEntry: KnowledgeEntryV2 = {
      ...bowdenEntry,
      id: 'kb_dd_retract',
      title: 'Direct-Drive PLA retraction 0.8mm',
      applicability: { extruderTypes: ['direct_drive'], materials: ['PLA'] },
      interventions: [{ parameter: 'retraction_length', target: 'printer', operation: 'set', value: 0.8 }],
      evidenceIds: ['ev2'],
    };
    const ddEntryAlt: KnowledgeEntryV2 = {
      ...ddEntry,
      id: 'kb_dd_retract_alt',
      title: 'Direct-Drive PLA retraction 1.2mm',
      interventions: [{ parameter: 'retraction_length', target: 'printer', operation: 'set', value: 1.2 }],
      evidenceIds: ['ev3'],
    };

    const conflicts = governance.detectConflicts([bowdenEntry, ddEntry, ddEntryAlt]);
    expect(conflicts.some((c) => c.conflictKind === 'different_applicability_context')).toBe(true);
    expect(
      conflicts.some(
        (c) => c.conflictKind === 'direct_contradiction' && c.resolutionPolicy === 'coexist_hypotheses',
      ),
    ).toBe(true);

    // Version publish & rollback
    const v1 = governance.publishVersion(ddEntry, 'Initial version');
    const v2 = governance.publishVersion(
      {
        ...ddEntry,
        interventions: [{ parameter: 'retraction_length', target: 'printer', operation: 'set', value: 0.6 }],
      },
      'Refined retraction',
    );
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    const rolledBack = governance.rollbackVersion(ddEntry.id, 1);
    expect(rolledBack?.interventions[0].value).toBe(0.8);
  });
});
