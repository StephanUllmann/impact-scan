import { z } from 'zod';

export const AnalyzedActorSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(['brand', 'legal_entity', 'group']).default('legal_entity'),
  legalForm: z.string().nullable().default(null),
  seat: z.string().nullable().default(null),
  companySize: z.enum(['small', 'medium', 'large', 'unknown']).default('unknown'),
  wikidataQid: z.string().nullable().default(null),
  lei: z.string().nullable().default(null),
  aliases: z.array(z.string()).default([]),
  linkConfidence: z.enum(['high', 'medium', 'low']).default('medium'),
  linkRationale: z.string().default(''),
});

export const AnalyzedParentSchema = AnalyzedActorSchema.extend({
  relationshipRole: z.enum(['owned_by', 'controlled_by']).default('controlled_by'),
  validFrom: z.string().nullable().default(null),
});

export const AnalyzedFindingSchema = z.object({
  actorTarget: z.enum(['brand_owner', 'parent_group']).default('brand_owner'),
  kind: z.enum([
    'topic_russia_war',
    'topic_far_right',
    'topic_petro',
    'political_donation',
    'environment',
    'labor',
    'lobbying',
    'info',
  ]),
  title: z.string().min(1),
  summary: z.string().min(1),
  proceduralStatus: z.enum([
    'final_ruling',
    'confirmed_violation',
    'allegation',
    'remediated',
    'official_disclosure',
    'neutral_registry',
  ]),
  isOwnerAct: z.boolean().default(false),
  occurredOn: z.string().nullable().default(null),
  periodStart: z.string().nullable().default(null),
  periodEnd: z.string().nullable().default(null),
  donationRecipient: z.string().nullable().default(null),
  donationAmountCents: z.number().int().nonnegative().nullable().default(null),
  donorKind: z.enum(['legal_entity', 'private_individual']).nullable().default(null),
  sourceName: z.string().min(1),
  sourceUrl: z.string().min(1),
  citationLocator: z.string().min(1),
});

export const CompanyAnalysisOutputSchema = z.object({
  brandOwner: AnalyzedActorSchema.nullable().default(null),
  parentGroup: AnalyzedParentSchema.nullable().default(null),
  findings: z.array(AnalyzedFindingSchema).default([]),
  checkedCriteria: z
    .array(
      z.object({
        criterion: z.string().min(1),
        outcome: z.enum(['no_findings', 'findings', 'incomplete']),
        coverageScope: z.string().min(1),
        gaps: z.array(z.string()).default([]),
      })
    )
    .default([]),
});

export type AnalyzedActor = z.infer<typeof AnalyzedActorSchema>;
export type AnalyzedParent = z.infer<typeof AnalyzedParentSchema>;
export type AnalyzedFinding = z.infer<typeof AnalyzedFindingSchema>;
export type CompanyAnalysisOutput = z.infer<typeof CompanyAnalysisOutputSchema>;
