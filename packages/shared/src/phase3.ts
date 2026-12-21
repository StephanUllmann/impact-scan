import { z } from 'zod';
import {
  ActorKindSchema,
  EventCategorySchema,
  EvidenceStatusSchema,
  ProceduralStatusSchema,
  RelationshipRoleSchema,
} from './schemas.js';

// Other formats are dropped or misread (12.05. as December 5) by Date.parse and SQLite, which hides violations.
const IsoDateSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })], {
  error: 'Datum muss im ISO-Format vorliegen (z. B. 2026-05-12).',
});

export const ResearchScopeSchema = z.enum(['wikidata', 'gleif', 'lobbyregister', 'dip_donations']);
export type ResearchScope = z.infer<typeof ResearchScopeSchema>;

export const ResearchJobStatusSchema = z.enum(['queued', 'processing', 'completed', 'failed']);
export type ResearchJobStatus = z.infer<typeof ResearchJobStatusSchema>;

export const ResearchJobSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  scope: ResearchScopeSchema,
  status: ResearchJobStatusSchema,
  attempts: z.number().int().nonnegative(),
  sourceVersion: z.string().nullable(),
  resultSummary: z.string().nullable(),
  errorCode: z.string().nullable(),
  retryAfterSeconds: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type ResearchJob = z.infer<typeof ResearchJobSchema>;

// --- Wikidata & Wikipedia (Candidates only, never auto-confirmed without primary evidence) ---

export const WikidataPropertySchema = z.enum(['P176', 'P127', 'P749']);
export type WikidataProperty = z.infer<typeof WikidataPropertySchema>;

export const WikidataClaimRankSchema = z.enum(['preferred', 'normal', 'deprecated']);
export type WikidataClaimRank = z.infer<typeof WikidataClaimRankSchema>;

export const WikidataClaimCandidateSchema = z.object({
  property: WikidataPropertySchema,
  role: RelationshipRoleSchema,
  targetQid: z.string(),
  targetLabel: z.string(),
  targetIsPerson: z.boolean().optional(),
  rank: WikidataClaimRankSchema,
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  referenceCount: z.number().int().nonnegative(),
  referenceUrls: z.array(z.string()).default([]),
  hasQualifiers: z.boolean().default(false),
  isHistorical: z.boolean().default(false),
  needsPrimaryVerification: z.boolean().default(true),
  note: z.string(),
});
export type WikidataClaimCandidate = z.infer<typeof WikidataClaimCandidateSchema>;

export const WikipediaLinkReferenceSchema = z.object({
  title: z.string(),
  pageId: z.number().int().positive(),
  revisionId: z.number().int().positive(),
  url: z.string(),
  retrievedAt: z.string(),
});
export type WikipediaLinkReference = z.infer<typeof WikipediaLinkReferenceSchema>;

export const WikidataEntityCandidateSchema = z.object({
  qid: z.string(),
  revisionId: z.number().int().nonnegative(),
  label: z.string(),
  aliases: z.array(z.string()).default([]),
  claims: z.array(WikidataClaimCandidateSchema).default([]),
  wikipediaDe: WikipediaLinkReferenceSchema.nullable().default(null),
  sourceUrl: z.string(),
  retrievedAt: z.string(),
});
export type WikidataEntityCandidate = z.infer<typeof WikidataEntityCandidateSchema>;

export function mapWikidataPropertyToRole(
  property: WikidataProperty
): z.infer<typeof RelationshipRoleSchema> {
  switch (property) {
    case 'P176':
      return 'manufactured_by';
    case 'P127':
      return 'owned_by';
    case 'P749':
      return 'owned_by';
  }
}

/**
 * Evaluates raw Wikidata claims for P176/P127/P749 deterministically:
 * - Always keeps `needsPrimaryVerification = true` (Phase 0 rule: Wikidata/Wikipedia are hints,
 *   referenced primary sources must be checked separately; duplicate references count once).
 * - Flags deprecated ranks, zero references, and historical end dates explicitly.
 */
export function evaluateWikidataClaims(
  claims: Array<{
    property: WikidataProperty;
    targetQid: string;
    targetLabel: string;
    targetIsPerson?: boolean;
    rank: WikidataClaimRank;
    validFrom: string | null;
    validTo: string | null;
    referenceUrls: string[];
  }>,
  referenceNowIso: string
): WikidataClaimCandidate[] {
  const nowMs = Date.parse(referenceNowIso);
  return claims.map((claim) => {
    const dedupedUrls = Array.from(
      new Set(claim.referenceUrls.map((u) => u.trim()).filter(Boolean))
    );
    const validToMs = claim.validTo ? Date.parse(claim.validTo) : Number.NaN;
    const isHistorical =
      claim.rank === 'deprecated' ||
      (Number.isFinite(validToMs) && Number.isFinite(nowMs) && validToMs < nowMs);
    const hasQualifiers = Boolean(claim.validFrom || claim.validTo);

    const reasons: string[] = [];
    if (claim.rank === 'deprecated') {
      reasons.push('Aussage auf Wikidata als veraltet (deprecated) markiert');
    }
    if (isHistorical && claim.validTo) {
      reasons.push(`historisch (Ende ${claim.validTo.slice(0, 10)})`);
    }
    if (dedupedUrls.length === 0) {
      reasons.push('keine Referenz auf Wikidata angegeben');
    } else {
      reasons.push(`${dedupedUrls.length} Referenz(en) – Primärquelle separat prüfen`);
    }

    return {
      property: claim.property,
      role: mapWikidataPropertyToRole(claim.property),
      targetQid: claim.targetQid,
      targetLabel: claim.targetLabel,
      targetIsPerson: claim.targetIsPerson,
      rank: claim.rank,
      validFrom: claim.validFrom,
      validTo: claim.validTo,
      referenceCount: dedupedUrls.length,
      referenceUrls: dedupedUrls,
      hasQualifiers,
      isHistorical,
      needsPrimaryVerification: true,
      note: reasons.join('; '),
    };
  });
}

// --- GLEIF Level 2 (Consolidation relationships, NEVER automatic ownership inheritance) ---

export const GleifCorroborationLevelSchema = z.enum([
  'ENTITY_SUPPLIED_ONLY',
  'PARTIALLY_CORROBORATED',
  'FULLY_CORROBORATED',
  'UNKNOWN',
]);
export type GleifCorroborationLevel = z.infer<typeof GleifCorroborationLevelSchema>;

export const GleifConsolidationSchema = z.object({
  childLei: z.string(),
  childName: z.string(),
  childSeat: z.string().nullable(),
  childStatus: z.string(),
  parentLei: z.string().nullable(),
  parentName: z.string().nullable(),
  parentSeat: z.string().nullable(),
  relationshipType: z.enum([
    'IS_DIRECTLY_CONSOLIDATED_BY',
    'IS_ULTIMATELY_CONSOLIDATED_BY',
    'REPORTING_EXCEPTION',
  ]),
  relationshipStatus: z.string().nullable(),
  corroborationLevel: GleifCorroborationLevelSchema,
  isSelfReported: z.boolean(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  reportingExceptionReason: z.string().nullable(),
  sourceUrl: z.string(),
  retrievedAt: z.string(),
});
export type GleifConsolidation = z.infer<typeof GleifConsolidationSchema>;

// --- Bundestag DIP Corporate Donations (A15/A16 compliant) ---

export const DipDonationInputSchema = z
  .object({
    sourceKey: z.string().min(1).max(200),
    documentNumber: z.string().min(1).max(64), // e.g. "21/8910"
    documentVersion: z.string().min(1).max(64).default('final'), // e.g. "vorab", "final", "berichtigung-1"
    pageNumber: z.number().int().positive().nullable().default(null),
    actorId: z.string().min(1).nullable().default(null),
    donorName: z.string().min(1).max(300),
    donorKind: z.enum(['legal_entity', 'private_individual']),
    recipient: z.string().min(1).max(200),
    amountCents: z.number().int().positive(),
    currency: z.string().min(3).max(8).default('EUR'),
    reportType: z.enum(['single_major_donation', 'annual_summary']),
    donationDate: IsoDateSchema.nullable().default(null), // Eingang der Spende/Ankündigung
    noticeReceivedDate: IsoDateSchema.nullable().default(null), // Eingang der Anzeige
    publishedAt: IsoDateSchema.nullable().default(null), // Veröffentlichung
    periodStart: IsoDateSchema.nullable().default(null),
    periodEnd: IsoDateSchema.nullable().default(null),
    url: z.string().url().nullable().default(null),
    supersedesSourceKey: z.string().nullable().default(null),
    retracted: z.boolean().default(false),
  })
  .refine(
    (rec) =>
      rec.donationDate ??
      rec.noticeReceivedDate ??
      rec.publishedAt ??
      rec.periodEnd ??
      rec.periodStart,
    {
      path: ['donationDate'],
      error:
        'Datum oder Zeitraum fehlt – ohne Datum bleibt die Spende in der Bewertung unberücksichtigt.',
    }
  );
export type DipDonationInput = z.infer<typeof DipDonationInputSchema>;

export interface DeduplicatedDipResult {
  accepted: DipDonationInput[];
  skippedPrivateCount: number;
  supersededKeys: string[];
  duplicateCount: number;
}

function normalizeLookupKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function versionRank(version: string): number {
  const v = version.trim().toLowerCase();
  if (v.includes('vorab') || v.includes('draft') || v.includes('pre')) return 1;
  if (v === 'final' || v === 'amtlich') return 2;
  if (v.includes('berichtigung') || v.includes('korrektur') || v.includes('rev')) return 3;
  return 2;
}

type DipIdentity = Pick<
  DipDonationInput,
  | 'actorId'
  | 'recipient'
  | 'reportType'
  | 'periodStart'
  | 'periodEnd'
  | 'donationDate'
  | 'noticeReceivedDate'
  | 'publishedAt'
  | 'amountCents'
  | 'documentNumber'
  | 'currency'
>;

export function dipIdentity(rec: DipIdentity): string {
  const date = rec.donationDate ?? rec.noticeReceivedDate ?? rec.publishedAt;
  const precision = rec.reportType === 'annual_summary' ? 4 : 10;
  const period =
    rec.reportType === 'single_major_donation' && date
      ? date.slice(0, 10)
      : [rec.periodStart?.slice(0, precision), rec.periodEnd?.slice(0, precision)];
  return JSON.stringify([
    rec.actorId,
    normalizeLookupKey(rec.recipient),
    rec.reportType,
    period,
    rec.amountCents,
    rec.currency,
    normalizeLookupKey(rec.documentNumber),
  ]);
}

type DipVersion = Pick<DipDonationInput, 'documentVersion' | 'publishedAt' | 'retracted'>;

export function replacesDipVersion(candidate: DipVersion, current: DipVersion): boolean {
  const difference = versionRank(candidate.documentVersion) - versionRank(current.documentVersion);
  if (difference !== 0) return difference > 0;
  if (candidate.retracted !== current.retracted) return candidate.retracted;
  return (candidate.publishedAt ?? '') > (current.publishedAt ?? '');
}

/**
 * Deterministic Bundestag DIP donation deduplication (Phase 0 & A15/A16):
 * - Excludes all private individuals (`donorKind === 'private_individual'`) from company import.
 * - Preserves separate donations by the same donor on the same day to DIFFERENT recipients
 *   (e.g. Drucksache 21/8910, S. 2: two 38.150 EUR donations to different parties).
 * - Never merges `annual_summary` with `single_major_donation`.
 * - Replaces superseded / preliminary (`vorab`) versions when a newer version or correction arrives.
 */
export function deduplicateDipDonations(records: DipDonationInput[]): DeduplicatedDipResult {
  let skippedPrivateCount = 0;
  let duplicateCount = 0;
  const supersededSet = new Set<string>();

  const corporateRecords: DipDonationInput[] = [];
  for (const rec of records) {
    if (rec.donorKind === 'private_individual') {
      skippedPrivateCount++;
      continue;
    }
    if (rec.supersedesSourceKey) {
      supersededSet.add(rec.supersedesSourceKey);
    }
    corporateRecords.push(rec);
  }

  const bySemanticKey = new Map<string, DipDonationInput>();

  for (const rec of corporateRecords) {
    if (supersededSet.has(rec.sourceKey)) {
      continue;
    }

    const semanticKey = dipIdentity(rec);
    const existing = bySemanticKey.get(semanticKey);
    if (!existing) {
      bySemanticKey.set(semanticKey, rec);
      continue;
    }

    duplicateCount++;
    if (replacesDipVersion(rec, existing)) {
      supersededSet.add(existing.sourceKey);
      bySemanticKey.set(semanticKey, rec);
    } else {
      supersededSet.add(rec.sourceKey);
    }
  }

  const accepted = Array.from(bySemanticKey.values()).sort((a, b) =>
    a.sourceKey.localeCompare(b.sourceKey)
  );

  return {
    accepted,
    skippedPrivateCount,
    supersededKeys: Array.from(supersededSet).sort(),
    duplicateCount,
  };
}

// --- Lobbyregister (Targeted link + summary only, NO bulk mirror, NO person lists) ---

export const LobbyregisterRoleSchema = z.enum(['direct', 'commissioned', 'association_member']);
export type LobbyregisterRole = z.infer<typeof LobbyregisterRoleSchema>;

export const LobbyregisterEntrySummarySchema = z.object({
  registerNumber: z.string().regex(/^R\d{6}$/, 'Ungültige Lobbyregister-Nummer (z. B. R002156).'),
  entryId: z.string().min(1),
  version: z.number().int().positive(),
  organizationName: z.string().min(1),
  active: z.boolean(),
  entryDate: z.string().nullable(),
  lastUpdatedAt: z.string().nullable(),
  representationRole: LobbyregisterRoleSchema.default('direct'),
  regulatoryProjects: z.array(z.string()).max(25).default([]),
  sourceUrl: z.string().url(),
  retrievedAt: z.string(),
});
export type LobbyregisterEntrySummary = z.infer<typeof LobbyregisterEntrySummarySchema>;

// --- UBA PRTR / thru.de (Site-level neutral official disclosure, never a violation by itself) ---

export const PrtrReleaseInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  actorId: z.string().min(1),
  facilityId: z.string().min(1).max(64),
  facilityName: z.string().min(1).max(200),
  location: z.string().min(1).max(200),
  reportingYear: z.number().int().min(2007).max(2100),
  pollutant: z.string().min(1).max(200),
  quantity: z.number().nonnegative(),
  unit: z.string().min(1).max(32),
  medium: z.enum(['air', 'water', 'soil', 'waste']),
  sourceUrl: z.string().url(),
  retrievedAt: IsoDateSchema.optional(),
});
export type PrtrReleaseInput = z.infer<typeof PrtrReleaseInputSchema>;

// --- Verified Environmental / Labor Incident (Court ruling / authority decision) ---

export const EvidenceInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  sourceName: z.string().min(1).max(200),
  datasetId: z.string().max(128).nullable().optional(),
  url: z.string().url().nullable().optional(),
  documentVersion: z.string().max(128).nullable().optional(),
  citationLocator: z.string().min(1).max(500),
  publishedAt: IsoDateSchema.nullable().optional(),
  retrievedAt: IsoDateSchema.optional(),
  usageRestriction: z.string().max(500).nullable().optional(),
});
export type EvidenceInput = z.infer<typeof EvidenceInputSchema>;

export const VerifiedIncidentInputSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    actorId: z.string().min(1),
    category: z.enum(['environment', 'labor']),
    eventType: z.string().min(1).max(100),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(1000),
    location: z.string().max(200).nullable().optional(),
    caseNumber: z.string().min(1).max(120),
    authorityOrCourt: z.string().min(1).max(200),
    occurredOn: IsoDateSchema.nullable().optional(),
    periodStart: IsoDateSchema.nullable().optional(),
    periodEnd: IsoDateSchema.nullable().optional(),
    proceduralStatus: ProceduralStatusSchema,
    remediationNote: z.string().max(1000).nullable().optional(),
    retracted: z.boolean().optional().default(false),
    evidence: EvidenceInputSchema,
  })
  .refine((rec) => rec.occurredOn ?? rec.periodEnd ?? rec.periodStart, {
    path: ['occurredOn'],
    error:
      'Datum oder Zeitraum fehlt – ohne Datum bleibt der Verstoß in der Bewertung unberücksichtigt.',
  });
export type VerifiedIncidentInput = z.infer<typeof VerifiedIncidentInputSchema>;

// --- Statement Review / Conflict Handling (Confirm / Dispute / Revoke) ---

export const ReviewStatementTypeSchema = z.enum([
  'product_actor_link',
  'actor_relationship',
  'event',
  'evidence',
]);
export type ReviewStatementType = z.infer<typeof ReviewStatementTypeSchema>;

export const ReviewActionSchema = z.enum(['confirm', 'dispute', 'revoke']);
export type ReviewAction = z.infer<typeof ReviewActionSchema>;

export const StatementReviewRequestSchema = z.object({
  statementType: ReviewStatementTypeSchema,
  statementId: z.string().min(1).max(128),
  action: ReviewActionSchema,
  reason: z.string().max(500).nullable().optional(),
  evidence: EvidenceInputSchema.optional(),
});
export type StatementReviewRequest = z.infer<typeof StatementReviewRequestSchema>;

export const PendingReviewItemSchema = z.object({
  statementType: z.enum(['product_actor_link', 'actor_relationship', 'event']),
  statementId: z.string(),
  status: EvidenceStatusSchema,
  summary: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  relatedLabel: z.string().nullable(),
  roleOrCategory: z.string(),
  checkedAt: z.string().nullable(),
  evidenceCount: z.number().int().nonnegative(),
  disputeCount: z.number().int().nonnegative(),
});
export type PendingReviewItem = z.infer<typeof PendingReviewItemSchema>;

// --- Optional Vertex AI Document Extraction (Strictly approved documents only!) ---

export const ApprovedDocumentTypeSchema = z.enum([
  'dip_bundestag_pdf_excerpt',
  'official_authority_ruling',
  'court_decision_excerpt',
  'corporate_register_filing',
]);
export type ApprovedDocumentType = z.infer<typeof ApprovedDocumentTypeSchema>;

export const DocumentExtractionRequestSchema = z.object({
  requestId: z.string().min(8).max(128),
  documentType: ApprovedDocumentTypeSchema,
  sourceName: z.string().min(1).max(200),
  documentReference: z.string().min(1).max(200),
  sourceUrl: z.string().url().nullable().optional(),
  actorId: z.string().min(1).nullable().optional(),
  textExcerpt: z.string().min(20).max(24_000),
});
export type DocumentExtractionRequest = z.infer<typeof DocumentExtractionRequestSchema>;

export const ExtractedFactCandidateSchema = z.object({
  factKind: z.enum([
    'corporate_donation',
    'ownership_change',
    'environment_incident',
    'labor_incident',
  ]),
  actorName: z.string().min(1),
  summary: z.string().min(1),
  citationLocator: z.string().min(1),
  verbatimQuote: z.string().min(1),
  occurredOn: z.string().nullable().default(null),
  amountCents: z.number().int().nonnegative().nullable().default(null),
  recipient: z.string().nullable().default(null),
  caseNumber: z.string().nullable().default(null),
  proceduralStatus: ProceduralStatusSchema.nullable().default(null),
  confidence: z.enum(['high', 'medium', 'low']),
  warnings: z.array(z.string()).default([]),
});
export type ExtractedFactCandidate = z.infer<typeof ExtractedFactCandidateSchema>;

export const DocumentExtractionModelOutputSchema = z.object({
  candidates: z.array(ExtractedFactCandidateSchema).default([]),
  documentWarnings: z.array(z.string()).default([]),
});
export type DocumentExtractionModelOutput = z.infer<typeof DocumentExtractionModelOutputSchema>;

export const DocumentExtractionResponseSchema = z.object({
  requestId: z.string(),
  status: z.enum(['queued', 'processing', 'completed', 'failed']),
  candidates: z.array(ExtractedFactCandidateSchema).default([]),
  documentWarnings: z.array(z.string()).default([]),
  requiresManualConfirmation: z.literal(true),
  errorCode: z.string().nullable(),
  message: z.string().nullable(),
  retryAfterSeconds: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type DocumentExtractionResponse = z.infer<typeof DocumentExtractionResponseSchema>;

// --- Import Validation Guardrail (Never publish an empty/broken batch!) ---

export interface ImportBatchValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateImportBatch(params: {
  sourceName: string;
  importVersion: string;
  recordCount: number;
  allowEmptyConfirmedZero?: boolean;
}): ImportBatchValidationResult {
  const errors: string[] = [];
  if (!params.sourceName.trim()) {
    errors.push('Quellenname fehlt.');
  }
  if (!params.importVersion.trim()) {
    errors.push('Importversion fehlt.');
  }
  if (!Number.isInteger(params.recordCount) || params.recordCount < 0) {
    errors.push('Ungültige Datensatzanzahl.');
  } else if (params.recordCount === 0 && !params.allowEmptyConfirmedZero) {
    errors.push('Leerer Import abgelehnt – bestehender Datenbestand bleibt unverändert.');
  }
  return { valid: errors.length === 0, errors };
}

export const DipImportBatchRequestSchema = z.object({
  importVersion: z.string().min(1).max(128),
  checkedPeriod: z.string().min(1).max(128),
  sourceVersion: z.string().max(128).nullable().optional(),
  checkedActorIds: z.array(z.string().min(1)).default([]),
  periodStart: IsoDateSchema.nullable().optional(),
  periodEnd: IsoDateSchema.nullable().optional(),
  allowEmptyConfirmedZero: z.boolean().optional().default(false),
  records: z.array(DipDonationInputSchema),
});
export type DipImportBatchRequest = z.infer<typeof DipImportBatchRequestSchema>;

export const PrtrImportBatchRequestSchema = z.object({
  importVersion: z.string().min(1).max(128),
  checkedPeriod: z.string().min(1).max(128),
  sourceVersion: z.string().max(128).nullable().optional(),
  records: z.array(PrtrReleaseInputSchema),
});
export type PrtrImportBatchRequest = z.infer<typeof PrtrImportBatchRequestSchema>;

export const VerifiedIncidentBatchRequestSchema = z.object({
  importVersion: z.string().min(1).max(128),
  checkedPeriod: z.string().min(1).max(128),
  sourceVersion: z.string().max(128).nullable().optional(),
  records: z.array(VerifiedIncidentInputSchema),
});
export type VerifiedIncidentBatchRequest = z.infer<typeof VerifiedIncidentBatchRequestSchema>;

export const ActorResearchRequestSchema = z.object({
  scopes: z.array(ResearchScopeSchema).min(1).max(4),
  wikidataQid: z
    .string()
    .regex(/^Q\d+$/)
    .optional(),
  lei: z
    .string()
    .regex(/^[A-Z0-9]{20}$/)
    .optional(),
  lobbyregisterNumber: z
    .string()
    .regex(/^R\d{6}$/)
    .optional(),
  lobbyregisterEntryId: z.string().min(1).max(32).optional(),
  forceRefresh: z.boolean().optional().default(false),
});
export type ActorResearchRequest = z.infer<typeof ActorResearchRequestSchema>;

export const ActorUpsertInputSchema = z.object({
  id: z.string().min(1).max(128),
  kind: ActorKindSchema,
  name: z.string().min(1).max(300),
  legalForm: z.string().max(64).nullable().optional(),
  seat: z.string().max(200).nullable().optional(),
  externalIds: z.record(z.string(), z.string()).optional(),
  aliases: z.array(z.string()).optional(),
});
export type ActorUpsertInput = z.infer<typeof ActorUpsertInputSchema>;

export const COVERAGE_CATEGORIES = [
  'environment',
  'labor',
  'political_donation',
  'lobbying',
] as const;
export type CoverageCategory = (typeof COVERAGE_CATEGORIES)[number];

export function formatCategoryDe(category: z.infer<typeof EventCategorySchema> | string): string {
  switch (category) {
    case 'environment':
      return 'Umwelt';
    case 'labor':
      return 'Arbeit & Soziales';
    case 'political_donation':
    case 'political_donation:major_35k':
      return 'Parteispenden';
    case 'lobbying':
      return 'Lobbyregister';
    default:
      return category;
  }
}

// A reviewed, public record. The identifier must be stable across editions and imports.
const OwnershipId = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const OwnershipProof = EvidenceInputSchema.extend({
  id: OwnershipId,
  url: z.url({ protocol: /^https$/ }),
  sourceName: z.string().trim().min(1).max(200),
  citationLocator: z.string().trim().min(1).max(500),
});
const OwnerNode = z.object({
  id: OwnershipId,
  name: z.string().trim().min(1).max(200),
  validFrom: z.iso.date(),
  validTo: z.iso.date().nullable().optional(),
  evidence: OwnershipProof,
});
export const OwnershipReportSchema = z
  .object({
    gtin: z.string(),
    publisher: OwnerNode,
    group: OwnerNode.optional(),
    person: OwnerNode.extend({
      control: z.enum(['voting_majority', 'sole_owner', 'control_agreement']),
    }),
    action: z
      .object({
        id: OwnershipId,
        country: z.string().regex(/^[A-Z]{2}$/),
        recipient: z.string().trim().min(1).max(200),
        kind: z.enum(['donation', 'material_support', 'organizational_support']),
        classificationTopic: z.literal('far_right'),
        proceduralStatus: z.enum(['official_disclosure', 'confirmed_violation', 'final_ruling']),
        occurredOn: z.iso.date(),
        evidence: OwnershipProof,
        classification: OwnershipProof,
      })
      .strict()
      .optional(),
  })
  .strict();
export type OwnershipReport = z.infer<typeof OwnershipReportSchema>;
