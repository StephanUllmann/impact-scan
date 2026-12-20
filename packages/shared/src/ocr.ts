import { z } from 'zod';
import {
  findActorsForHealthMark,
  parseHealthMark,
  type HealthMarkFormatKind,
} from './healthMark.js';
import { ScanJobResponseSchema, type Actor } from './schemas.js';

export const OcrConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type OcrConfidence = z.infer<typeof OcrConfidenceSchema>;

export const OcrImageIssueSchema = z.enum([
  'reflection',
  'blur',
  'curved_surface',
  'partial_occlusion',
  'low_contrast',
  'multiple_ovals',
  'uncertain_digit',
]);
export type OcrImageIssue = z.infer<typeof OcrImageIssueSchema>;

export const OcrAmbiguousCharSchema = z.object({
  position: z.number().int().nonnegative().optional(),
  readChar: z.string().min(1).max(8),
  alternatives: z.array(z.string().min(1).max(8)).default([]),
  reason: z.string().max(200).optional(),
});
export type OcrAmbiguousChar = z.infer<typeof OcrAmbiguousCharSchema>;

export const OcrModelMarkSchema = z.object({
  rawText: z.string().min(1).max(120),
  confidence: OcrConfidenceSchema,
  alternativeReadings: z.array(z.string().min(1).max(120)).default([]),
  ambiguousChars: z.array(OcrAmbiguousCharSchema).default([]),
  issues: z.array(OcrImageIssueSchema).default([]),
});
export type OcrModelMark = z.infer<typeof OcrModelMarkSchema>;

export const OcrModelExtractionSchema = z.object({
  marks: z.array(OcrModelMarkSchema).max(10).default([]),
  brandText: z.string().max(200).nullable().default(null),
  productName: z.string().max(200).nullable().default(null),
  manufacturerText: z.string().max(400).nullable().default(null),
  imageIssues: z.array(OcrImageIssueSchema).default([]),
});
export type OcrModelExtraction = z.infer<typeof OcrModelExtractionSchema>;

export const OcrMatchedActorSchema = z.object({
  id: z.string(),
  name: z.string(),
  seat: z.string().nullable(),
});
export type OcrMatchedActor = z.infer<typeof OcrMatchedActorSchema>;

export const HealthMarkFormatKindSchema = z.enum(['de_state', 'de_legacy_category', 'eu_other']);

export const OcrMarkCandidateSchema = z.object({
  rawText: z.string(),
  normalizedMark: z.string(),
  matchKey: z.string(),
  countryCode: z.string(),
  establishmentCode: z.string(),
  formatKind: HealthMarkFormatKindSchema,
  confidence: OcrConfidenceSchema,
  isAlternative: z.boolean(),
  matchedActors: z.array(OcrMatchedActorSchema),
  warnings: z.array(z.string()),
});
export type OcrMarkCandidate = z.infer<typeof OcrMarkCandidateSchema>;

export const OcrOutcomeSchema = z.enum([
  'clear_proposal',
  'ambiguous_proposal',
  'unmatched_mark',
  'no_mark_found',
]);
export type OcrOutcome = z.infer<typeof OcrOutcomeSchema>;

export const OcrAnalysisResultSchema = z.object({
  outcome: OcrOutcomeSchema,
  isUncertain: z.boolean(),
  primaryReading: OcrMarkCandidateSchema.nullable(),
  candidates: z.array(OcrMarkCandidateSchema),
  ignoredRawMarks: z.array(z.string()),
  issues: z.array(OcrImageIssueSchema),
  brandText: z.string().nullable(),
  productName: z.string().nullable(),
  manufacturerText: z.string().nullable(),
  summaryMessage: z.string(),
});
export type OcrAnalysisResult = z.infer<typeof OcrAnalysisResultSchema>;

export const OcrJobStatusSchema = z.enum(['queued', 'processing', 'completed', 'failed']);
export type OcrJobStatus = z.infer<typeof OcrJobStatusSchema>;

export const OcrTokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thoughtsTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  estimatedCostMicroUsd: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  model: z.string(),
});
export type OcrTokenUsage = z.infer<typeof OcrTokenUsageSchema>;

export const OcrJobResponseSchema = z.object({
  requestId: z.string(),
  scanId: z.string(),
  gtin: z.string(),
  status: OcrJobStatusSchema,
  analysis: OcrAnalysisResultSchema.nullable(),
  usage: OcrTokenUsageSchema.nullable(),
  errorCode: z.string().nullable(),
  message: z.string().nullable(),
  retryAfterSeconds: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type OcrJobResponse = z.infer<typeof OcrJobResponseSchema>;

export const ConfirmScanObservationRequestSchema = z.object({
  gtin: z.string().min(8).max(18),
  action: z.enum(['confirm', 'reject']),
  rawMark: z.string().max(120).nullable().optional(),
  readMethod: z.enum(['ocr', 'manual_mark']).optional().default('manual_mark'),
  ocrRequestId: z.string().max(128).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});
export type ConfirmScanObservationRequest = z.infer<typeof ConfirmScanObservationRequestSchema>;

export const ConfirmScanObservationResponseSchema = z.object({
  scan: ScanJobResponseSchema,
  observationId: z.string().nullable(),
  action: z.enum(['confirm', 'reject']),
});
export type ConfirmScanObservationResponse = z.infer<typeof ConfirmScanObservationResponseSchema>;

export const AiUsageFeatureSummarySchema = z.object({
  feature: z.enum(['ocr', 'document_extraction']),
  usageDate: z.string(),
  reservedCount: z.number().int().nonnegative(),
  dailyLimit: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thoughtsTokens: z.number().int().nonnegative(),
  estimatedCostMicroUsd: z.number().int().nonnegative(),
  successfulAssignments: z.number().int().nonnegative(),
  costPerAssignmentMicroUsd: z.number().int().nonnegative().nullable(),
});
export type AiUsageFeatureSummary = z.infer<typeof AiUsageFeatureSummarySchema>;

export const AiUsageSummarySchema = z.object({
  configured: z.boolean(),
  model: z.string().nullable(),
  location: z.string().nullable(),
  today: z.string(),
  features: z.array(AiUsageFeatureSummarySchema),
});
export type AiUsageSummary = z.infer<typeof AiUsageSummarySchema>;

export function formatOcrIssueDe(issue: OcrImageIssue): string {
  switch (issue) {
    case 'reflection':
      return 'Reflexion / Glanzstelle';
    case 'blur':
      return 'Unschärfe';
    case 'curved_surface':
      return 'Gewölbte Verpackung';
    case 'partial_occlusion':
      return 'Teilweise verdeckt';
    case 'low_contrast':
      return 'Geringer Kontrast';
    case 'multiple_ovals':
      return 'Mehrere Kennzeichen auf der Packung';
    case 'uncertain_digit':
      return 'Unsichere Ziffer oder Zeichenverwechslung';
  }
}

/**
 * Deterministic post-OCR validation and candidate matching.
 * Rules (Phase 0 & Phase 2):
 * - Non-health-mark strings (FSC, EMB, LOT, MHD) are filtered out strictly.
 * - Any uncertainty (confidence < high, glare/blur/curvature, ambiguous chars,
 *   alternative readings, multiple ovals, or >1 matching actor) marks `isUncertain = true`.
 * - A database match for one digit reading NEVER proves the OCR reading when another
 *   reading is plausible (A08).
 * - Never writes or confirms anything automatically; always yields a reviewable proposal.
 */
export function evaluateOcrResult(
  extraction: OcrModelExtraction,
  actors: Actor[]
): OcrAnalysisResult {
  const issuesSet = new Set<OcrImageIssue>(extraction.imageIssues ?? []);
  const ignoredRawMarks: string[] = [];
  const candidates: OcrMarkCandidate[] = [];
  const seenNormalized = new Set<string>();
  const primaryMarkKeys = new Set<string>();

  let hasModelUncertainty = false;

  function addCandidate(params: {
    rawText: string;
    confidence: OcrConfidence;
    isAlternative: boolean;
    warnings: string[];
  }): boolean {
    const parsed = parseHealthMark(params.rawText);
    if (!parsed.ok) {
      ignoredRawMarks.push(params.rawText);
      return false;
    }

    if (seenNormalized.has(parsed.mark.normalized)) {
      return true;
    }
    seenNormalized.add(parsed.mark.normalized);

    const matchedActors: OcrMatchedActor[] = findActorsForHealthMark(actors, parsed.mark).map(
      (a) => ({
        id: a.id,
        name: a.name,
        seat: a.seat,
      })
    );

    const warnings = [...params.warnings];
    if (matchedActors.length > 1) {
      warnings.push('Kennzeichen ist mehreren Betrieben im Bestand zugeordnet.');
      hasModelUncertainty = true;
    }

    candidates.push({
      rawText: parsed.mark.raw,
      normalizedMark: parsed.mark.normalized,
      matchKey: parsed.mark.matchKey,
      countryCode: parsed.mark.countryCode,
      establishmentCode: parsed.mark.establishmentCode,
      formatKind: parsed.mark.formatKind as HealthMarkFormatKind,
      confidence: params.confidence,
      isAlternative: params.isAlternative,
      matchedActors,
      warnings,
    });

    if (!params.isAlternative) {
      primaryMarkKeys.add(parsed.mark.matchKey);
    }

    return true;
  }

  for (const reading of extraction.marks) {
    const warnings: string[] = [];

    for (const issue of reading.issues ?? []) {
      issuesSet.add(issue);
      warnings.push(formatOcrIssueDe(issue));
    }

    if (reading.confidence !== 'high') {
      hasModelUncertainty = true;
      warnings.push(
        reading.confidence === 'low'
          ? 'Niedrige Lesesicherheit – bitte genau prüfen.'
          : 'Mittlere Lesesicherheit – bitte prüfen.'
      );
    }

    if (reading.ambiguousChars && reading.ambiguousChars.length > 0) {
      hasModelUncertainty = true;
      issuesSet.add('uncertain_digit');
      for (const ch of reading.ambiguousChars) {
        const alts = ch.alternatives.length > 0 ? ` statt ${ch.alternatives.join('/')}` : '';
        warnings.push(
          ch.reason
            ? `Zeichen „${ch.readChar}“ unsicher (${ch.reason})`
            : `Zeichen „${ch.readChar}“ unsicher${alts}.`
        );
      }
    }

    if (reading.alternativeReadings && reading.alternativeReadings.length > 0) {
      hasModelUncertainty = true;
    }

    const acceptedPrimary = addCandidate({
      rawText: reading.rawText,
      confidence: reading.confidence,
      isAlternative: false,
      warnings,
    });

    for (const alt of reading.alternativeReadings ?? []) {
      const parsedAlt = parseHealthMark(alt);
      if (parsedAlt.ok) {
        addCandidate({
          rawText: alt,
          confidence: reading.confidence === 'high' ? 'medium' : reading.confidence,
          isAlternative: true,
          warnings: acceptedPrimary ? ['Alternative Lesart aus demselben Ausschnitt.'] : warnings,
        });
      } else {
        ignoredRawMarks.push(alt);
      }
    }
  }

  if (primaryMarkKeys.size > 1) {
    issuesSet.add('multiple_ovals');
    hasModelUncertainty = true;
  }

  if (issuesSet.size > 0) {
    hasModelUncertainty = true;
  }

  const issues = Array.from(issuesSet);

  if (candidates.length === 0) {
    return {
      outcome: 'no_mark_found',
      isUncertain: true,
      primaryReading: null,
      candidates: [],
      ignoredRawMarks,
      issues,
      brandText: extraction.brandText ?? null,
      productName: extraction.productName ?? null,
      manufacturerText: extraction.manufacturerText ?? null,
      summaryMessage:
        'Kein gültiges EU-Identitätskennzeichen im Ausschnitt erkannt. Nummer kann manuell eingegeben werden.',
    };
  }

  const primaryReading = candidates[0]!;
  const isUncertain =
    hasModelUncertainty ||
    candidates.length > 1 ||
    primaryReading.confidence !== 'high' ||
    primaryReading.matchedActors.length > 1;

  if (isUncertain) {
    const labels = candidates
      .slice(0, 3)
      .map((c) => c.normalizedMark)
      .join(' oder ');
    const summaryMessage = issues.includes('multiple_ovals')
      ? `Mehrere Kennzeichen erkannt (${labels}) – bitte passendes Oval für diese Packung auswählen.`
      : candidates.length > 1
        ? `Unsichere Lesung (${labels}) – bitte prüfen und passendes Kennzeichen übernehmen.`
        : `Unsicherer Vorschlag: ${primaryReading.normalizedMark} – bitte vor Übernahme prüfen.`;

    return {
      outcome: 'ambiguous_proposal',
      isUncertain: true,
      primaryReading,
      candidates,
      ignoredRawMarks,
      issues,
      brandText: extraction.brandText ?? null,
      productName: extraction.productName ?? null,
      manufacturerText: extraction.manufacturerText ?? null,
      summaryMessage,
    };
  }

  if (primaryReading.matchedActors.length === 1) {
    const matched = primaryReading.matchedActors[0]!;
    return {
      outcome: 'clear_proposal',
      isUncertain: false,
      primaryReading,
      candidates,
      ignoredRawMarks,
      issues,
      brandText: extraction.brandText ?? null,
      productName: extraction.productName ?? null,
      manufacturerText: extraction.manufacturerText ?? null,
      summaryMessage: `Vorschlag: ${primaryReading.normalizedMark} (${matched.name}) – bitte bestätigen oder korrigieren.`,
    };
  }

  return {
    outcome: 'unmatched_mark',
    isUncertain: false,
    primaryReading,
    candidates,
    ignoredRawMarks,
    issues,
    brandText: extraction.brandText ?? null,
    productName: extraction.productName ?? null,
    manufacturerText: extraction.manufacturerText ?? null,
    summaryMessage: `Vorschlag: ${primaryReading.normalizedMark} (kein Registertreffer im Bestand) – optional für diese Packung übernehmen.`,
  };
}
