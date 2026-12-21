import {
  donationRules,
  indexChecks,
  matchesCriterion,
  requiredChecks,
  verifiedExpiry,
} from './checks.js';
import { catalogState } from './research.js';
import { indexEvidence } from './evidence.js';
import { evaluateEvents } from './events.js';
import { findActorsForHealthMark, parseHealthMark } from './healthMark.js';
import { formatRoleDe } from './roles.js';
import { formatCriterionDe } from './topics.js';
import { resolveControlPaths, type ReachableActorNode } from './relationships.js';
import {
  formatMonthYearDe,
  isExpiredAt,
  isHistoricalOnly,
  isValidAt,
  parseIsoMs,
} from './validity.js';
import {
  DEFAULT_RULE_PROFILE,
  type Actor,
  type DonationExclusionRule,
  type EvaluationHit,
  type EvaluationResult,
  type EvaluationStatus,
  type InvolvedActorSummary,
  type PackObservation,
  type PersonalDecision,
  type ProductActorLink,
  type RelationshipRole,
  type RuleProfile,
  type SnapshotData,
} from './schemas.js';

export { formatRoleDe } from './roles.js';

export interface CurrentPackContext {
  rawMark?: string | null;
  normalizedMark?: string | null;
  resolvedActorId?: string | null;
  ambiguousCandidateActorIds?: string[];
}

export interface EvaluateProductInput {
  gtin: string;
  data: SnapshotData;
  ruleProfile?: RuleProfile;
  personalDecisions?: PersonalDecision[];
  evaluationDate: string;
  currentPack?: CurrentPackContext | null;
}

const FACILITY_ROLES = new Set<RelationshipRole>([
  'manufactured_by',
  'packaged_by',
  'last_handled_by',
]);

function dedupeStrings(items: string[]): string[] {
  return Array.from(new Set(items));
}

function buildEffectiveProfile(
  baseProfile: RuleProfile | undefined,
  personalDecisions: PersonalDecision[]
): {
  profile: RuleProfile;
  excludedActorIds: Set<string>;
  donationExclusions: DonationExclusionRule[];
} {
  const profile: RuleProfile = {
    ...DEFAULT_RULE_PROFILE,
    ...(baseProfile ?? {}),
    activeCriteria: baseProfile?.activeCriteria ?? DEFAULT_RULE_PROFILE.activeCriteria,
    topics: baseProfile?.topics ?? DEFAULT_RULE_PROFILE.topics,
    excludedActorIds: [...(baseProfile?.excludedActorIds ?? [])],
    donationExclusions: [...(baseProfile?.donationExclusions ?? [])],
  };

  const excludedActorIds = new Set<string>(profile.excludedActorIds);
  const donationExclusions = donationRules(profile, personalDecisions);

  for (const decision of personalDecisions) {
    if (decision.decisionKind === 'exclusion_actor' && decision.targetType === 'actor') {
      excludedActorIds.add(decision.targetId);
    }
  }

  return { profile, excludedActorIds, donationExclusions };
}

interface InternalEvalPass {
  status: EvaluationStatus;
  primaryReason: string;
  hits: EvaluationHit[];
  infoNotes: EvaluationHit[];
  gaps: string[];
  involvedActors: InvolvedActorSummary[];
  evidenceIds: string[];
  checkedScope: string[];
  earliestExpiry: string | null;
  latestCheckedAt: string | null;
  needsOvalHint: boolean;
  hadExpiredDependency: boolean;
}

function runEvaluationPass(input: EvaluateProductInput, ignoreExpiry: boolean): InternalEvalPass {
  const { gtin, data, evaluationDate, currentPack } = input;
  const evalMs = parseIsoMs(evaluationDate) ?? Date.now();
  const personalDecisions = input.personalDecisions ?? [];
  const { profile, excludedActorIds, donationExclusions } = buildEffectiveProfile(
    input.ruleProfile,
    personalDecisions
  );

  const actorMap = new Map<string, Actor>(data.actors.map((a) => [a.id, a]));
  const { getEvidenceFor, allEvidenceIdsReferenced } = indexEvidence(data, gtin, evalMs);

  const product = data.products.find((p) => p.gtin === gtin) ?? null;
  if (!product) {
    const miss = catalogState(data, gtin, product, evalMs) === 'miss';
    return {
      status: 'unknown',
      primaryReason: miss
        ? 'Produkt weder im Bestand noch in den abgefragten Katalogen gefunden.'
        : 'Produkt noch nicht im Datenbestand.',
      hits: [],
      infoNotes: [],
      gaps: [
        miss
          ? 'Kein passender Eintrag in den geprüften Katalogen.'
          : 'Für diese GTIN liegen noch keine Produktdaten vor.',
      ],
      involvedActors: [],
      evidenceIds: [],
      checkedScope: profile.activeCriteria,
      earliestExpiry: null,
      latestCheckedAt: null,
      needsOvalHint: false,
      hadExpiredDependency: false,
    };
  }

  const gaps: string[] = [];
  const involvedActors: InvolvedActorSummary[] = [];
  const roots: ReachableActorNode[] = [];
  let needsOvalHint = false;
  let hadExpiredDependency = false;
  let earliestExpiryMs: number | null = null;
  let earliestExpiryIso: string | null = null;
  let latestCheckedMs: number | null = null;
  let latestCheckedIso: string | null = null;

  function trackExpiry(recheckBy: string | null, checkedAt: string | null) {
    const expMs = parseIsoMs(recheckBy);
    if (expMs !== null && (earliestExpiryMs === null || expMs < earliestExpiryMs)) {
      earliestExpiryMs = expMs;
      earliestExpiryIso = recheckBy;
    }
    const chkMs = parseIsoMs(checkedAt);
    if (chkMs !== null && (latestCheckedMs === null || chkMs > latestCheckedMs)) {
      latestCheckedMs = chkMs;
      latestCheckedIso = checkedAt;
    }
  }

  // 1. Analyze pack observations for this product
  const productObservations: PackObservation[] = data.observations.filter(
    (obs) => obs.productId === product.id && obs.confirmationStatus !== 'rejected'
  );
  const distinctObservedMarks = dedupeStrings(
    productObservations.map((o) => o.normalizedMark).filter((m): m is string => Boolean(m))
  );
  const distinctEstablishmentKeys = dedupeStrings(
    distinctObservedMarks.map((m) => {
      const parsed = parseHealthMark(m);
      return parsed.ok ? parsed.mark.matchKey : m;
    })
  );

  let facilityResolutionMode:
    | { kind: 'current_pack_actor'; actorId: string }
    | { kind: 'current_pack_ambiguous' }
    | { kind: 'current_pack_unmatched_mark'; mark: string }
    | { kind: 'multiple_marks_barcode_only' }
    | { kind: 'default' } = { kind: 'default' };

  if (currentPack) {
    if (
      currentPack.ambiguousCandidateActorIds &&
      currentPack.ambiguousCandidateActorIds.length > 1
    ) {
      facilityResolutionMode = { kind: 'current_pack_ambiguous' };
      needsOvalHint = true;
      gaps.push(
        'Kennzeichen mehrdeutig – mehrere mögliche Betriebe. Bitte prüfen oder korrigieren.'
      );
    } else if (currentPack.resolvedActorId && actorMap.has(currentPack.resolvedActorId)) {
      facilityResolutionMode = { kind: 'current_pack_actor', actorId: currentPack.resolvedActorId };
    } else if (currentPack.normalizedMark) {
      const matchingActors = findActorsForHealthMark(data.actors, currentPack.normalizedMark);
      if (matchingActors.length === 1) {
        facilityResolutionMode = { kind: 'current_pack_actor', actorId: matchingActors[0]!.id };
      } else if (matchingActors.length > 1) {
        facilityResolutionMode = { kind: 'current_pack_ambiguous' };
        needsOvalHint = true;
        gaps.push(
          `Kennzeichen ${currentPack.normalizedMark} ist mehreren Betrieben zugeordnet – nicht eindeutig.`
        );
      } else {
        facilityResolutionMode = {
          kind: 'current_pack_unmatched_mark',
          mark: currentPack.normalizedMark,
        };
        gaps.push(
          `Kennzeichen ${currentPack.normalizedMark} erfasst, aber kein amtlich bestätigter Registertreffer im Bestand.`
        );
      }
    }
  } else if (distinctEstablishmentKeys.length >= 2) {
    // A07: Same GTIN observed with multiple different ovals -> barcode-only scan must NOT pick one
    facilityResolutionMode = { kind: 'multiple_marks_barcode_only' };
    needsOvalHint = true;
    gaps.push(
      `Betrieb dieser Packung unklar (für diese GTIN wurden verschiedene Kennzeichen beobachtet: ${distinctObservedMarks.join(', ')}).`
    );
  }

  // 2. Collect direct product-actor links
  const productLinks: ProductActorLink[] = data.productActorLinks.filter(
    (l) => l.productId === product.id && l.evidenceStatus !== 'revoked'
  );

  let hasConfirmedFacility = false;
  let hasUnconfirmedFacilityCandidate = productObservations.some(
    (o) => o.normalizedMark && o.confirmationStatus === 'unconfirmed'
  );

  // If current pack explicitly resolved a facility actor, inject it as direct facility
  if (facilityResolutionMode.kind === 'current_pack_actor') {
    const actor = actorMap.get(facilityResolutionMode.actorId)!;
    hasConfirmedFacility = true;
    involvedActors.push({
      actorId: actor.id,
      actorName: actor.name,
      kind: actor.kind,
      companySize: actor.companySize,
      role: 'last_handled_by',
      isDirect: true,
      evidenceStatus: 'confirmed',
      isHistoricalOnly: false,
      path: [],
      evidenceIds: [],
    });
    roots.push({
      actor,
      directRole: 'last_handled_by',
      effectiveRole: 'last_handled_by',
      isDirect: true,
      path: [],
      chainValidFromMs: null,
      chainHasKnownStart: true,
      evidenceIds: [],
    });
  }

  for (const link of productLinks) {
    const actor = actorMap.get(link.actorId);
    if (!actor) continue;
    if (actor.kind === 'person') {
      gaps.push('Persönliche Kontrolle muss über ein Unternehmen belegt sein.');
      continue;
    }

    // Pack-specific observation overrides earlier facility links
    if (FACILITY_ROLES.has(link.role) && facilityResolutionMode.kind !== 'default') {
      continue;
    }

    const evInfo = getEvidenceFor('product_actor_link', link.id);
    for (const id of [...evInfo.supports, ...evInfo.disputes]) {
      allEvidenceIdsReferenced.add(id);
    }

    if (evInfo.allRetracted) {
      gaps.push(
        `Beleg für Zuordnung „${actor.name}“ (${formatRoleDe(link.role)}) wurde widerrufen.`
      );
      continue;
    }

    if (isHistoricalOnly(link.validTo, evalMs)) {
      involvedActors.push({
        actorId: actor.id,
        actorName: actor.name,
        kind: actor.kind,
        companySize: actor.companySize,
        role: link.role,
        isDirect: true,
        evidenceStatus: link.evidenceStatus,
        isHistoricalOnly: true,
        path: [],
        evidenceIds: evInfo.supports,
      });
      continue;
    }

    if (!isValidAt(link.validFrom, link.validTo, evalMs)) {
      continue;
    }

    if (link.evidenceStatus === 'disputed' || evInfo.disputes.length > 0) {
      involvedActors.push({
        actorId: actor.id,
        actorName: actor.name,
        kind: actor.kind,
        companySize: actor.companySize,
        role: link.role,
        isDirect: true,
        evidenceStatus: 'disputed',
        isHistoricalOnly: false,
        path: [],
        evidenceIds: [...evInfo.supports, ...evInfo.disputes],
      });
      gaps.push(
        `Widersprüchliche Nachweise für ${formatRoleDe(link.role)} (${actor.name}) – nicht gewertet.`
      );
      continue;
    }

    if (link.evidenceStatus === 'candidate' || !evInfo.hasPrimarySupport) {
      if (FACILITY_ROLES.has(link.role)) {
        hasUnconfirmedFacilityCandidate = true;
      }
      involvedActors.push({
        actorId: actor.id,
        actorName: actor.name,
        kind: actor.kind,
        companySize: actor.companySize,
        role: link.role,
        isDirect: true,
        evidenceStatus: 'candidate',
        isHistoricalOnly: false,
        path: [],
        evidenceIds: evInfo.supports,
      });
      gaps.push(
        `Zuordnung „${actor.name}“ (${formatRoleDe(link.role)}) ist bislang nur ein unbestätigter Hinweis.`
      );
      continue;
    }

    // Confirmed direct actor
    const linkExpired = isExpiredAt(link.recheckBy, evalMs);
    trackExpiry(link.recheckBy, link.checkedAt);
    if (linkExpired) {
      hadExpiredDependency = true;
      if (!ignoreExpiry) {
        involvedActors.push({
          actorId: actor.id,
          actorName: actor.name,
          kind: actor.kind,
          companySize: actor.companySize,
          role: link.role,
          isDirect: true,
          evidenceStatus: 'confirmed',
          isHistoricalOnly: false,
          path: [],
          evidenceIds: evInfo.supports,
        });
        gaps.push(
          `Prüfung der Zuordnung „${actor.name}“ (${formatRoleDe(link.role)}) ist abgelaufen.`
        );
        continue;
      }
    }

    if (FACILITY_ROLES.has(link.role)) {
      hasConfirmedFacility = true;
    }

    involvedActors.push({
      actorId: actor.id,
      actorName: actor.name,
      kind: actor.kind,
      companySize: actor.companySize,
      role: link.role,
      isDirect: true,
      evidenceStatus: 'confirmed',
      isHistoricalOnly: false,
      path: [],
      evidenceIds: evInfo.supports,
    });

    roots.push({
      actor,
      directRole: link.role,
      effectiveRole: link.role,
      isDirect: true,
      path: [],
      chainValidFromMs: parseIsoMs(link.validFrom),
      chainHasKnownStart: link.role !== 'published_by' || parseIsoMs(link.validFrom) !== null,
      evidenceIds: evInfo.supports,
    });
  }

  // Flag missing facility gap if there were unconfirmed facility candidates or no confirmed facility when relevant
  if (
    (!product.productType || product.productType === 'food') &&
    !hasConfirmedFacility &&
    facilityResolutionMode.kind === 'default'
  ) {
    if (hasUnconfirmedFacilityCandidate) {
      needsOvalHint = true;
      const candMarks = distinctObservedMarks.join(', ');
      gaps.push(
        candMarks
          ? `Betrieb dieser Packung unklar (Kataloghinweis ${candMarks} ist kein amtlich bestätigter Betrieb für diese Packung).`
          : 'Betrieb dieser Packung unklar.'
      );
    } else {
      // An earlier pack's oval says nothing about this pack (A07); only prompt if an oval was ever observed (A10)
      needsOvalHint = productObservations.length > 0;
      gaps.push('Kein konkreter Herstellungs- oder Abfüllbetrieb für diese Packung belegt.');
    }
  }

  const reachableNodes = resolveControlPaths({
    roots,
    data,
    actorMap,
    getEvidenceFor,
    allEvidenceIdsReferenced,
    evalMs,
    ignoreExpiry,
    gaps,
    involvedActors,
    trackExpiry,
    onExpired: () => {
      hadExpiredDependency = true;
    },
  });

  const { allHits, infoNotes } = evaluateEvents({
    data,
    evalMs,
    reachableNodes,
    profile,
    excludedActorIds,
    donationExclusions,
    getEvidenceFor,
    allEvidenceIdsReferenced,
    gaps,
  });

  // 5. Evaluate check records for active criteria completeness (A12, A13)
  const checksByActor = indexChecks(data.checkRecords);
  const checkedScope = new Set(profile.activeCriteria);

  let allCriteriaCovered = profile.activeCriteria.length > 0 && reachableNodes.length > 0;
  let hasMissingChecks = false;

  if (profile.activeCriteria.length === 0) {
    gaps.push('Keine aktiven Prüfkriterien ausgewählt – ohne Kriterien kein Grün.');
  }

  for (const node of reachableNodes) {
    const actorChecks = checksByActor.get(node.actor.id) ?? [];
    const required = requiredChecks(profile, donationExclusions, [node.effectiveRole]);
    for (const [criterion, months] of required) {
      checkedScope.add(criterion);
      const latestCheck = actorChecks.find((check) => matchesCriterion(check, criterion));
      if (!latestCheck) {
        allCriteriaCovered = false;
        hasMissingChecks = true;
        if (criterion.startsWith('political_donation')) {
          gaps.push(
            `Für ${node.actor.name} fehlt eine passende Spendenprüfung über ${months} Monate.`
          );
        } else if (criterion.startsWith('topic:')) {
          gaps.push(
            `Für ${node.actor.name} fehlt eine Prüfung für „${formatCriterionDe(criterion, profile.topics)}“.`
          );
        }
        continue;
      }

      const evInfo = getEvidenceFor('check_record', latestCheck.id);
      for (const id of [...evInfo.supports, ...evInfo.disputes]) {
        allEvidenceIdsReferenced.add(id);
      }

      if (evInfo.allRetracted) {
        allCriteriaCovered = false;
        hasMissingChecks = true;
        gaps.push(
          `Prüfungsbeleg für „${formatCriterionDe(criterion, profile.topics)}“ bei ${node.actor.name} wurde widerrufen.`
        );
        continue;
      }

      const expiry = verifiedExpiry(latestCheck, months, evalMs, evInfo);
      if (expiry === null) {
        allCriteriaCovered = false;
        hasMissingChecks = true;
        gaps.push(
          `Prüfung für „${formatCriterionDe(criterion, profile.topics)}“ bei ${node.actor.name} ist nicht ausreichend belegt oder abgedeckt.`
        );
        continue;
      }
      const checkExpired = expiry <= evalMs;
      trackExpiry(new Date(expiry).toISOString(), latestCheck.checkedAt);

      if (checkExpired) {
        hadExpiredDependency = true;
        if (!ignoreExpiry) {
          allCriteriaCovered = false;
          gaps.push(
            `Prüfung für „${formatCriterionDe(criterion, profile.topics)}“ bei ${node.actor.name} ist abgelaufen (zuletzt ${formatMonthYearDe(latestCheck.checkedAt)}).`
          );
          continue;
        }
      }

      if (latestCheck.outcome !== 'no_findings' || latestCheck.gaps.length > 0) {
        allCriteriaCovered = false;
        if (latestCheck.outcome === 'incomplete' || latestCheck.outcome === 'failed') {
          hasMissingChecks = true;
        }
        for (const g of latestCheck.gaps) {
          gaps.push(g);
        }
      }
    }
  }

  const dedupedGaps = dedupeStrings(gaps);
  const evidenceIds = Array.from(allEvidenceIdsReferenced).sort();

  const details = {
    hits: allHits,
    infoNotes,
    gaps: dedupedGaps,
    involvedActors,
    evidenceIds,
    checkedScope: [...checkedScope],
    earliestExpiry: earliestExpiryIso,
    latestCheckedAt: latestCheckedIso,
    needsOvalHint,
    hadExpiredDependency,
  };
  // Hits are already ordered by severity. Only a complete, gap-free check can be green.
  const primary = allHits[0];
  if (primary && primary.severity !== 'info') {
    return { ...details, status: primary.severity, primaryReason: primary.summary };
  }
  if (allCriteriaCovered && !hasMissingChecks && dedupedGaps.length === 0) {
    return { ...details, status: 'clear', primaryReason: 'Keine Treffer nach deinen Kriterien.' };
  }

  // Unknown (⚪) — pick honest, concise reason (including A06 small-company phrasing)
  let primaryReason = 'Zu wenige verlässliche Angaben zur Firma.';
  const hasConfirmedSmallActor = reachableNodes.some((n) => n.actor.companySize === 'small');

  if (profile.activeCriteria.length === 0) {
    primaryReason = 'Keine Prüfkriterien aktiviert.';
  } else if (facilityResolutionMode.kind === 'current_pack_ambiguous') {
    primaryReason = 'Kennzeichen mehrdeutig – Betrieb dieser Packung unklar.';
  } else if (facilityResolutionMode.kind === 'multiple_marks_barcode_only') {
    primaryReason = 'Betrieb dieser Packung unklar.';
  } else if (hasConfirmedSmallActor && hasMissingChecks) {
    primaryReason = 'Zu diesem kleinen Betrieb gibt es zu wenige verlässliche Angaben.';
  } else if (reachableNodes.length === 0 && hasUnconfirmedFacilityCandidate) {
    primaryReason = 'Betrieb dieser Packung unklar.';
  } else if (reachableNodes.length === 0) {
    primaryReason = 'Zu wenige verlässliche Angaben zur Firma.';
  } else if (hasMissingChecks) {
    primaryReason = 'Prüfumfang für die aktiven Kriterien noch unvollständig.';
  } else if (dedupedGaps.length > 0) {
    primaryReason = dedupedGaps[0]!;
  }

  return { ...details, status: 'unknown', primaryReason };
}

/**
 * Deterministically evaluates a product against a SnapshotData, RuleProfile,
 * PersonalDecisions, and evaluationDate. Identical output on Worker and PWA.
 */
export function evaluateProduct(input: EvaluateProductInput): EvaluationResult {
  const { gtin, data, evaluationDate } = input;
  const personalDecisions = input.personalDecisions ?? [];
  const ruleVersion = input.ruleProfile?.ruleVersion ?? DEFAULT_RULE_PROFILE.ruleVersion;
  const product = data.products.find((p) => p.gtin === gtin) ?? null;

  const currentPass = runEvaluationPass(input, false);

  let automaticStatus: EvaluationStatus = currentPass.status;
  let primaryReason = currentPass.primaryReason;
  let stalePriorStatus: EvaluationStatus | null = null;
  let staleLastCheckedAt: string | null = null;

  // Check if expiration caused a previously solid result (clear/concern/avoid) to become unconfirmable (A13)
  if (currentPass.status === 'unknown' && currentPass.hadExpiredDependency) {
    const priorPass = runEvaluationPass(input, true);
    if (
      priorPass.status === 'clear' ||
      priorPass.status === 'concern' ||
      priorPass.status === 'avoid'
    ) {
      automaticStatus = 'stale';
      stalePriorStatus = priorPass.status;
      staleLastCheckedAt = priorPass.latestCheckedAt ?? currentPass.latestCheckedAt;
      primaryReason = staleLastCheckedAt
        ? `Zuletzt im ${formatMonthYearDe(staleLastCheckedAt)} geprüft.`
        : 'Frühere Prüfung abgelaufen – Aktualisierung nötig.';
    }
  }

  return {
    gtin,
    productName: product?.name ?? null,
    automaticStatus,
    ...personalStatus(gtin, automaticStatus, personalDecisions),
    primaryReason,
    hits: currentPass.hits,
    infoNotes: currentPass.infoNotes,
    gaps: currentPass.gaps,
    involvedActors: currentPass.involvedActors,
    evidenceIds: currentPass.evidenceIds,
    checkedScope: currentPass.checkedScope,
    earliestExpiry: currentPass.earliestExpiry,
    stalePriorStatus,
    staleLastCheckedAt,
    needsOvalHint: currentPass.needsOvalHint,
    ruleVersion,
    evaluatedAt: evaluationDate,
  };
}

export function personalStatus(
  gtin: string,
  automaticStatus: EvaluationStatus,
  personalDecisions: PersonalDecision[]
) {
  // Personal status override ("Deine Einschätzung", A17)
  const productOverrides = personalDecisions
    .filter(
      (d) =>
        d.decisionKind === 'override_status' &&
        d.targetType === 'product' &&
        d.targetId === gtin &&
        d.overrideStatus !== null
    )
    .sort((a, b) => (parseIsoMs(b.updatedAt) ?? 0) - (parseIsoMs(a.updatedAt) ?? 0));

  const activeOverride = productOverrides[0] ?? null;
  const isPersonalOverride = activeOverride !== null;
  const effectiveStatus = activeOverride?.overrideStatus ?? automaticStatus;
  const personalOverrideNote = activeOverride?.note ?? null;

  return { effectiveStatus, isPersonalOverride, personalOverrideNote };
}
