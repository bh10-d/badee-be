import { z } from 'zod';

/**
 * Structured AI Reasoning Proposal Contract & Grounding Guard (Master Plan V2 — Phase 7.7).
 *
 * AI receives PrintContext + Measured features + Risks + Retrieved Knowledge + Calibration + Hardware constraints,
 * and may ONLY return a structured read-only proposal.
 * AI CANNOT mutate active configs, database knowledge, or hardware safety limits,
 * and CANNOT cite fabricated evidenceIds or unsupported parameters!
 */

const FORBIDDEN_AI_PARAMETERS = new Set([
  'maxNozzleTemp',
  'maxBedTemp',
  'maxChamberTemp',
  'maxAccelMmS2',
  'hardwareSpecs',
  'trustLevel',
  'verificationStatus',
  'machine_start_gcode',
  'machine_end_gcode',
]);

export const aiProposedInterventionSchema = z.object({
  parameter: z.string().trim().min(1).max(80),
  target: z.enum(['process', 'filament', 'printer', 'scene']),
  operation: z.enum(['set', 'increase', 'decrease', 'suggest_range']),
  proposedValue: z.union([z.string(), z.number(), z.boolean(), z.tuple([z.number(), z.number()])]),
  rationale: z.string().trim().min(3).max(400),
});

export const aiStructuredProposalSchema = z
  .object({
    problem: z.string().trim().min(3).max(400),
    possibleCauses: z.array(z.string().trim().min(2).max(300)).min(1).max(10),
    supportingEvidenceIds: z.array(z.string().trim().min(1).max(120)).max(30),
    proposedInterventions: z.array(aiProposedInterventionSchema).max(20),
    expectedBenefits: z.object({
      quality: z.string().max(240).optional(),
      time: z.string().max(240).optional(),
      material: z.string().max(240).optional(),
      reliability: z.string().max(240).optional(),
    }),
    tradeOffs: z.array(z.string().trim().min(2).max(300)).max(10),
    uncertainty: z.string().trim().min(2).max(400),
    missingInformation: z.array(z.string().trim().min(1).max(200)).max(15),
    suggestedExperiment: z.string().trim().max(400).nullable(),
  })
  .strict();

export type AiStructuredProposal = z.infer<typeof aiStructuredProposalSchema>;

export interface AiProposalValidationResult {
  valid: boolean;
  proposal: AiStructuredProposal | null;
  violations: string[];
}

/**
 * Validates any AI-generated proposal strictly against:
 *  1. Canonical Zod schema (.strict() rejects arbitrary fields)
 *  2. Grounded citation verification (every evidenceId MUST exist in retrieved set — zero hallucinated citations!)
 *  3. Parameter allowlist & hardware-safety boundary (AI cannot touch hardware limits or raw start/end G-code!)
 */
export function validateAiStructuredProposal(opts: {
  rawProposal: unknown;
  allowedEvidenceIds: ReadonlySet<string>;
  allowedCanonicalParameters?: ReadonlySet<string>;
}): AiProposalValidationResult {
  const parsed = aiStructuredProposalSchema.safeParse(opts.rawProposal);
  if (!parsed.success) {
    return {
      valid: false,
      proposal: null,
      violations: parsed.error.issues.map((i) => `${i.path.join('.') || 'proposal'}: ${i.message}`),
    };
  }

  const p = parsed.data;
  const violations: string[] = [];

  // 1. Verify every supportingEvidenceId genuinely came from retrieved knowledge/calibration/graph
  for (const evId of p.supportingEvidenceIds) {
    if (!opts.allowedEvidenceIds.has(evId)) {
      violations.push(`Hallucinated or ungrounded evidenceId "${evId}" is not in retrieved evidence set`);
    }
  }

  // 2. Verify every proposed parameter is permitted and not a hardware safety ceiling
  for (const intv of p.proposedInterventions) {
    if (FORBIDDEN_AI_PARAMETERS.has(intv.parameter)) {
      violations.push(
        `AI is forbidden from proposing changes to protected hardware/governance parameter "${intv.parameter}"`,
      );
    }
    if (opts.allowedCanonicalParameters && !opts.allowedCanonicalParameters.has(intv.parameter)) {
      violations.push(
        `Proposed parameter "${intv.parameter}" is not registered in the canonical Parameter Registry`,
      );
    }
  }

  return {
    valid: violations.length === 0,
    proposal: violations.length === 0 ? p : null,
    violations,
  };
}
