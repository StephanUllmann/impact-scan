import { z } from 'zod';

export const RULE_VERSION = '2026-12-evidence-v5';

export const ActorKindSchema = z.enum(['brand', 'facility', 'legal_entity', 'group', 'person']);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const CompanySizeSchema = z.enum(['small', 'medium', 'large', 'unknown']);
export type CompanySize = z.infer<typeof CompanySizeSchema>;

export const RelationshipRoleSchema = z.enum([
  'published_by',
  'brand_owned_by',
  'manufactured_by',
  'packaged_by',
  'last_handled_by',
  'distributed_by',
  'operated_by',
  'owned_by',
  'controlled_by',
  'consolidated_by',
]);
export type RelationshipRole = z.infer<typeof RelationshipRoleSchema>;

export const EvidenceStatusSchema = z.enum(['confirmed', 'candidate', 'disputed', 'revoked']);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const ReadMethodSchema = z.enum(['barcode_only', 'manual_mark', 'off_candidate', 'ocr']);
export type ReadMethod = z.infer<typeof ReadMethodSchema>;

export const ConfirmationStatusSchema = z.enum([
  'unconfirmed',
  'confirmed',
  'disputed',
  'rejected',
]);
export type ConfirmationStatus = z.infer<typeof ConfirmationStatusSchema>;

export const EventCategorySchema = z.enum([
  'environment',
  'labor',
  'political_donation',
  'lobbying',
  'other',
]);
export type EventCategory = z.infer<typeof EventCategorySchema>;

export const ProceduralStatusSchema = z.enum([
  'final_ruling',
  'confirmed_violation',
  'allegation',
  'remediated',
  'overturned',
  'official_disclosure',
  'neutral_registry',
]);
export type ProceduralStatus = z.infer<typeof ProceduralStatusSchema>;

export const CheckOutcomeSchema = z.enum(['no_findings', 'findings', 'incomplete', 'failed']);
export type CheckOutcome = z.infer<typeof CheckOutcomeSchema>;

export const EvaluationStatusSchema = z.enum(['avoid', 'concern', 'stale', 'unknown', 'clear']);
export type EvaluationStatus = z.infer<typeof EvaluationStatusSchema>;

export const ProductTypeSchema = z.enum([
  'food',
  'book',
  'beauty',
  'petfood',
  'product',
  'electronics',
]);
export type ProductType = z.infer<typeof ProductTypeSchema>;
export const ManualProductSchema = z.object({
  name: z.string().trim().min(1).max(200),
  brandText: z.string().trim().max(200).nullable(),
  productType: ProductTypeSchema,
});
export type ManualProduct = z.infer<typeof ManualProductSchema>;
export const ProductSchema = z.object({
  id: z.string(),
  gtin: z.string(),
  name: z.string(),
  brandText: z.string().nullable(),
  productType: ProductTypeSchema.optional(),
  sourceUrl: z.string().nullable().optional(),
  source: z.string(),
  sourceUpdatedAt: z.string().nullable(),
});
export type Product = z.infer<typeof ProductSchema>;

export const PackObservationSchema = z.object({
  id: z.string(),
  productId: z.string(),
  gtin: z.string(),
  observedAt: z.string(),
  rawMark: z.string().nullable(),
  normalizedMark: z.string().nullable(),
  countryCode: z.string().nullable(),
  establishmentCode: z.string().nullable(),
  readMethod: ReadMethodSchema,
  confirmationStatus: ConfirmationStatusSchema,
  resolvedActorId: z.string().nullable(),
  ambiguousCandidateActorIds: z.array(z.string()).default([]),
  notes: z.string().nullable(),
});
export type PackObservation = z.infer<typeof PackObservationSchema>;

export const ActorSchema = z.object({
  id: z.string(),
  kind: ActorKindSchema,
  name: z.string(),
  legalForm: z.string().nullable(),
  seat: z.string().nullable(),
  companySize: CompanySizeSchema.default('unknown'),
  externalIds: z.record(z.string(), z.string()).default({}),
  aliases: z.array(z.string()).default([]),
});
export type Actor = z.infer<typeof ActorSchema>;

export const ProductActorLinkSchema = z.object({
  id: z.string(),
  productId: z.string(),
  observationId: z.string().nullable(),
  actorId: z.string(),
  role: RelationshipRoleSchema,
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  checkedAt: z.string(),
  recheckBy: z.string().nullable(),
  evidenceStatus: EvidenceStatusSchema,
});
export type ProductActorLink = z.infer<typeof ProductActorLinkSchema>;

export const ActorRelationshipSchema = z.object({
  id: z.string(),
  sourceActorId: z.string(),
  controlBasis: z.string().nullable().optional(),
  role: RelationshipRoleSchema,
  targetActorId: z.string(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  checkedAt: z.string(),
  recheckBy: z.string().nullable(),
  evidenceStatus: EvidenceStatusSchema,
});
export type ActorRelationship = z.infer<typeof ActorRelationshipSchema>;

export const DonationDataSchema = z.object({
  amountCents: z.number().int().nonnegative(),
  currency: z.string().default('EUR'),
  recipient: z.string(),
  reportType: z.enum(['single_major_donation', 'annual_summary']),
  sourceKey: z.string(),
  donorKind: z.enum(['legal_entity', 'private_individual']).default('legal_entity'),
});
export type DonationData = z.infer<typeof DonationDataSchema>;

export const EventRecordSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  category: EventCategorySchema,
  eventType: z.string(),
  supportProof: z
    .object({ action: z.string(), classification: z.string(), recipient: z.string() })
    .nullable()
    .optional(),
  title: z.string(),
  summary: z.string(),
  location: z.string().nullable(),
  occurredOn: z.string().nullable(),
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
  proceduralStatus: ProceduralStatusSchema,
  remediationNote: z.string().nullable(),
  donation: DonationDataSchema.nullable().default(null),
  retractedAt: z.string().nullable().default(null),
});
export type EventRecord = z.infer<typeof EventRecordSchema>;

export const EvidenceRecordSchema = z.object({
  id: z.string(),
  sourceName: z.string(),
  datasetId: z.string().nullable(),
  url: z.string().nullable(),
  documentVersion: z.string().nullable(),
  citationLocator: z.string(),
  publishedAt: z.string().nullable(),
  retrievedAt: z.string(),
  usageRestriction: z.string().nullable(),
  retractedAt: z.string().nullable().default(null),
});
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

export const StatementTypeSchema = z.enum([
  'product_actor_link',
  'actor_relationship',
  'event',
  'check_record',
  'pack_observation',
]);
export type StatementType = z.infer<typeof StatementTypeSchema>;

export const StatementEvidenceLinkSchema = z.object({
  statementType: StatementTypeSchema,
  statementId: z.string(),
  evidenceId: z.string(),
  stance: z.enum(['supports', 'disputes']),
});
export type StatementEvidenceLink = z.infer<typeof StatementEvidenceLinkSchema>;

export const CheckRecordSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  criterion: z.string(), // e.g. 'environment', 'labor', 'political_donation:major_35k'
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
  sourceVersion: z.string().nullable(),
  coverageScope: z.string(),
  gaps: z.array(z.string()).default([]),
  outcome: CheckOutcomeSchema,
  checkedAt: z.string(),
  recheckBy: z.string().nullable(),
});
export type CheckRecord = z.infer<typeof CheckRecordSchema>;

export const DonationExclusionRuleSchema = z.object({
  id: z.string(),
  recipient: z.string(),
  minAmountCents: z.number().int().nonnegative().default(1),
  lookbackMonths: z.number().int().positive().default(60),
  roles: z.array(RelationshipRoleSchema).max(9).optional(),
});
export type DonationExclusionRule = z.infer<typeof DonationExclusionRuleSchema>;

/** A cause the user does not want to fund. Active while `topic:<id>` is in `activeCriteria`. */
export const TopicSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Documented donations to these recipients are a hit. */
  donationRecipients: z.array(z.string()).default([]),
  /** Companies the user assigned to this topic. */
  actorIds: z.array(z.string()).default([]),
});
export type Topic = z.infer<typeof TopicSchema>;

export const DEFAULT_TOPICS: Topic[] = [
  {
    id: 'far_right',
    label: 'Rechtsextremismus und dessen Unterstützung',
    donationRecipients: [
      'AfD',
      'Alternative für Deutschland',
      'Die Heimat',
      'NPD',
      'Der III. Weg',
      'Die Rechte',
      'Freie Sachsen',
      'WerteUnion',
      'Bündnis Deutschland',
    ],
    actorIds: [],
  },
  {
    id: 'russia_war',
    label: 'Russische Kriegsanstrengungen',
    donationRecipients: [],
    actorIds: [],
  },
  { id: 'petro', label: 'Petrokonzerne', donationRecipients: [], actorIds: [] },
];
const DEFAULT_CRITERIA = [...DEFAULT_TOPICS.map((t) => `topic:${t.id}`), 'environment', 'labor'];

export const RuleProfileSchema = z.object({
  ruleVersion: z.string().default(RULE_VERSION),
  activeCriteria: z.array(z.string()).default(DEFAULT_CRITERIA),
  topics: z.array(TopicSchema).default(DEFAULT_TOPICS),
  violationLookbackMonths: z.number().int().positive().default(36),
  excludedActorIds: z.array(z.string()).default([]),
  donationExclusions: z.array(DonationExclusionRuleSchema).default([]),
});
export type RuleProfile = z.infer<typeof RuleProfileSchema>;

export const DEFAULT_RULE_PROFILE: RuleProfile = {
  ruleVersion: RULE_VERSION,
  activeCriteria: DEFAULT_CRITERIA,
  topics: DEFAULT_TOPICS,
  violationLookbackMonths: 36,
  excludedActorIds: [],
  donationExclusions: [],
};

export const PersonalDecisionKindSchema = z.enum([
  'override_status',
  'exclusion_actor',
  'exclusion_donation',
  'note',
]);
export type PersonalDecisionKind = z.infer<typeof PersonalDecisionKindSchema>;

export const PersonalDecisionSchema = z.object({
  id: z.string(),
  targetType: z.enum(['product', 'actor', 'rule']),
  targetId: z.string(), // GTIN for product, actorId for actor, ruleId for rule
  decisionKind: PersonalDecisionKindSchema,
  overrideStatus: EvaluationStatusSchema.nullable().default(null),
  donationRule: DonationExclusionRuleSchema.nullable().default(null),
  note: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PersonalDecision = z.infer<typeof PersonalDecisionSchema>;

export const ControlPathStepSchema = z.object({
  actorId: z.string(),
  actorName: z.string(),
  role: RelationshipRoleSchema,
  relationshipId: z.string(),
});
export type ControlPathStep = z.infer<typeof ControlPathStepSchema>;

export const EvaluationHitSchema = z.object({
  severity: z.enum(['avoid', 'concern', 'info']),
  ruleId: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  directRole: RelationshipRoleSchema,
  isDirect: z.boolean(),
  eventId: z.string().nullable(),
  eventDate: z.string().nullable(),
  summary: z.string(),
  remediationNote: z.string().nullable(),
  path: z.array(ControlPathStepSchema),
  evidenceIds: z.array(z.string()),
});
export type EvaluationHit = z.infer<typeof EvaluationHitSchema>;

export const InvolvedActorSummarySchema = z.object({
  actorId: z.string(),
  actorName: z.string(),
  kind: ActorKindSchema,
  companySize: CompanySizeSchema,
  role: RelationshipRoleSchema,
  isDirect: z.boolean(),
  evidenceStatus: EvidenceStatusSchema,
  isHistoricalOnly: z.boolean().default(false),
  path: z.array(ControlPathStepSchema),
  evidenceIds: z.array(z.string()),
});
export type InvolvedActorSummary = z.infer<typeof InvolvedActorSummarySchema>;

export const EvaluationResultSchema = z.object({
  gtin: z.string(),
  productName: z.string().nullable(),
  effectiveStatus: EvaluationStatusSchema,
  automaticStatus: EvaluationStatusSchema,
  isPersonalOverride: z.boolean(),
  personalOverrideNote: z.string().nullable(),
  primaryReason: z.string(),
  hits: z.array(EvaluationHitSchema),
  infoNotes: z.array(EvaluationHitSchema),
  gaps: z.array(z.string()),
  involvedActors: z.array(InvolvedActorSummarySchema),
  evidenceIds: z.array(z.string()),
  checkedScope: z.array(z.string()),
  earliestExpiry: z.string().nullable(),
  stalePriorStatus: EvaluationStatusSchema.nullable(),
  staleLastCheckedAt: z.string().nullable(),
  needsOvalHint: z.boolean(),
  ruleVersion: z.string(),
  evaluatedAt: z.string(),
});
export type EvaluationResult = z.infer<typeof EvaluationResultSchema>;

export const SnapshotMetaSchema = z.object({
  version: z.string(),
  publishedAt: z.string(),
  ruleVersion: z.string(),
  sha256: z.string(),
  counts: z.object({
    products: z.number().int().nonnegative(),
    observations: z.number().int().nonnegative(),
    actors: z.number().int().nonnegative(),
    events: z.number().int().nonnegative(),
    evidence: z.number().int().nonnegative(),
  }),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

export const ImportRunOutcomeSchema = z.enum(['success', 'partial', 'failed']);
export type ImportRunOutcome = z.infer<typeof ImportRunOutcomeSchema>;

export const ImportRunSchema = z.object({
  id: z.string(),
  sourceName: z.string(),
  sourceVersion: z.string().nullable(),
  checkedPeriod: z.string().nullable(),
  fetchedAt: z.string(),
  outcome: ImportRunOutcomeSchema,
  importVersion: z.string(),
  usageRestriction: z.string().nullable(),
  notes: z.string().nullable(),
});
export type ImportRun = z.infer<typeof ImportRunSchema>;

export const SnapshotDataSchema = z.object({
  products: z.array(ProductSchema),
  observations: z.array(PackObservationSchema),
  actors: z.array(ActorSchema),
  productActorLinks: z.array(ProductActorLinkSchema),
  actorRelationships: z.array(ActorRelationshipSchema),
  events: z.array(EventRecordSchema),
  evidence: z.array(EvidenceRecordSchema),
  statementEvidence: z.array(StatementEvidenceLinkSchema),
  checkRecords: z.array(CheckRecordSchema),
  catalogChecks: z
    .array(
      z.object({
        gtin: z.string(),
        scope: z.string().optional(),
        found: z.boolean(),
        nextCheckAt: z.iso.datetime(),
      })
    )
    .optional(),
  importRuns: z.array(ImportRunSchema).optional(),
});
export type SnapshotData = z.infer<typeof SnapshotDataSchema>;

export const SnapshotPayloadSchema = z.object({
  meta: SnapshotMetaSchema,
  data: SnapshotDataSchema,
});
export type SnapshotPayload = z.infer<typeof SnapshotPayloadSchema>;

// API Contracts
export const CreateScanRequestSchema = z.object({
  id: z.string().min(8).max(128),
  gtin: z.string(),
  scannedAt: z.string(),
  rawMark: z.string().max(120).nullable().optional(),
  readMethod: ReadMethodSchema.optional().default('barcode_only'),
});
export type CreateScanRequest = z.infer<typeof CreateScanRequestSchema>;

export const ScanJobStatusSchema = z.enum(['queued', 'processing', 'completed', 'failed']);
export type ScanJobStatus = z.infer<typeof ScanJobStatusSchema>;

export const ScanJobResponseSchema = z.object({
  id: z.string(),
  gtin: z.string(),
  rawMark: z.string().nullable(),
  scannedAt: z.string(),
  status: ScanJobStatusSchema,
  catalogLookupStatus: z.enum(['local_hit', 'off_hit', 'off_not_found', 'off_deferred', 'skipped']),
  evaluation: EvaluationResultSchema.nullable(),
  product: ProductSchema.nullable(),
  evidence: z.array(EvidenceRecordSchema),
  errorCode: z.string().nullable(),
  retryAfterSeconds: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type ScanJobResponse = z.infer<typeof ScanJobResponseSchema>;

export const LookupResponseSchema = z.object({
  found: z.boolean(),
  gtin: z.string(),
  product: ProductSchema.nullable(),
  observations: z.array(PackObservationSchema),
  evaluation: EvaluationResultSchema,
  evidence: z.array(EvidenceRecordSchema),
  snapshotVersion: z.string(),
});
export type LookupResponse = z.infer<typeof LookupResponseSchema>;

export const DecisionUpsertRequestSchema = z.object({
  targetType: z.enum(['product', 'actor', 'rule']),
  targetId: z.string().min(1),
  decisionKind: PersonalDecisionKindSchema,
  overrideStatus: EvaluationStatusSchema.nullable().optional(),
  donationRule: DonationExclusionRuleSchema.nullable().optional(),
  note: z.string().max(2000).nullable().optional(),
});
export type DecisionUpsertRequest = z.infer<typeof DecisionUpsertRequestSchema>;

export const UserSchema = z.object({ id: z.string().min(1), role: z.enum(['admin', 'friend']) });
export type User = z.infer<typeof UserSchema>;

export const LoginRequestSchema = z.object({
  code: z.string().trim().min(1).max(128),
  /** The person whose data is on the device. Another person is not signed in before it is cleared. */
  deviceUserId: z.string().max(128).nullable(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const LoginResponseSchema = z.object({ user: UserSchema, signedIn: z.boolean() });
export type LoginResponse = z.infer<typeof LoginResponseSchema>;
