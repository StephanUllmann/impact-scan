import {
  DEFAULT_RULE_PROFILE,
  type Actor,
  type ActorRelationship,
  type CheckRecord,
  type ControlPathStep,
  type DonationExclusionRule,
  type EvaluationHit,
  type EvaluationResult,
  type EvaluationStatus,
  type EventRecord,
  type EvidenceRecord,
  type InvolvedActorSummary,
  type PackObservation,
  type PersonalDecision,
  type ProductActorLink,
  type RelationshipRole,
  type RuleProfile,
  type SnapshotData,
  type StatementType,
} from './schemas.js';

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

const CONTROL_INHERITANCE_ROLES = new Set<RelationshipRole>([
  'owned_by',
  'controlled_by',
  'operated_by',
]);

const ROLE_LABELS_DE: Record<RelationshipRole, string> = {
  brand_owned_by: 'Markeninhaber',
  manufactured_by: 'Hersteller',
  packaged_by: 'Abfüller/Verpacker',
  last_handled_by: 'letzter Bearbeitungsbetrieb',
  distributed_by: 'Vertrieb',
  operated_by: 'Betreiber',
  owned_by: 'Eigentümer',
  controlled_by: 'kontrollierendes Unternehmen',
  consolidated_by: 'konsolidierende Gesellschaft',
};

const ROLE_PRIORITY: Record<RelationshipRole, number> = {
  brand_owned_by: 1,
  manufactured_by: 2,
  packaged_by: 3,
  last_handled_by: 4,
  operated_by: 5,
  distributed_by: 6,
  owned_by: 7,
  controlled_by: 8,
  consolidated_by: 9,
};

export function formatRoleDe(role: RelationshipRole): string {
  return ROLE_LABELS_DE[role];
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function subtractMonthsMs(baseMs: number, months: number): number {
  const d = new Date(baseMs);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

function isValidAt(validFrom: string | null, validTo: string | null, targetMs: number): boolean {
  const fromMs = parseIsoMs(validFrom);
  const toMs = parseIsoMs(validTo);
  if (fromMs !== null && fromMs > targetMs) return false;
  if (toMs !== null && toMs < targetMs) return false;
  return true;
}

function isHistoricalOnly(validTo: string | null, evalMs: number): boolean {
  const toMs = parseIsoMs(validTo);
  return toMs !== null && toMs < evalMs;
}

function isExpiredAt(recheckBy: string | null, evalMs: number): boolean {
  const expiryMs = parseIsoMs(recheckBy);
  return expiryMs !== null && expiryMs < evalMs;
}

function formatMonthYearDe(iso: string): string {
  const ms = parseIsoMs(iso);
  if (ms === null) return iso;
  const d = new Date(ms);
  const months = [
    'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
    'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
  ];
  return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

interface ReachableActorNode {
  actor: Actor;
  directRole: RelationshipRole;
  effectiveRole: RelationshipRole;
  isDirect: boolean;
  path: ControlPathStep[];
  /** Latest validFrom along the control chain; null if any hop has unknown validFrom */
  chainValidFromMs: number | null;
  chainHasKnownStart: boolean;
  evidenceIds: string[];
  hasExpiredLink: boolean;
  earliestLinkExpiry: string | null;
  latestLinkCheckedAt: string | null;
}

function sortHitsDeterministically(hits: EvaluationHit[]): EvaluationHit[] {
  return [...hits].sort((a, b) => {
    if (a.isDirect !== b.isDirect) return a.isDirect ? -1 : 1;
    const roleDiff = ROLE_PRIORITY[a.directRole] - ROLE_PRIORITY[b.directRole];
    if (roleDiff !== 0) return roleDiff;
    const aMs = parseIsoMs(a.eventDate) ?? -1;
    const bMs = parseIsoMs(b.eventDate) ?? -1;
    if (aMs !== bMs) return bMs - aMs; // Most recent first
    const aKey = a.eventId ?? a.actorId;
    const bKey = b.eventId ?? b.actorId;
    return aKey.localeCompare(bKey);
  });
}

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
    excludedActorIds: [...(baseProfile?.excludedActorIds ?? [])],
    donationExclusions: [...(baseProfile?.donationExclusions ?? [])],
  };

  const excludedActorIds = new Set<string>(profile.excludedActorIds);
  const donationExclusions: DonationExclusionRule[] = [...profile.donationExclusions];

  for (const decision of personalDecisions) {
    if (decision.decisionKind === 'exclusion_actor' && decision.targetType === 'actor') {
      excludedActorIds.add(decision.targetId);
    } else if (
      decision.decisionKind === 'exclusion_donation' &&
      decision.donationRule
    ) {
      donationExclusions.push(decision.donationRule);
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

function runEvaluationPass(
  input: EvaluateProductInput,
  ignoreExpiry: boolean
): InternalEvalPass {
  const { gtin, data, evaluationDate, currentPack } = input;
  const evalMs = parseIsoMs(evaluationDate) ?? Date.now();
  const personalDecisions = input.personalDecisions ?? [];
  const { profile, excludedActorIds, donationExclusions } = buildEffectiveProfile(
    input.ruleProfile,
    personalDecisions
  );

  const actorMap = new Map<string, Actor>(data.actors.map((a) => [a.id, a]));
  const activeEvidenceMap = new Map<string, EvidenceRecord>();
  const allEvidenceIdsReferenced = new Set<string>();

  for (const ev of data.evidence) {
    const retractedMs = parseIsoMs(ev.retractedAt);
    if (retractedMs !== null && retractedMs <= evalMs) {
      continue;
    }
    activeEvidenceMap.set(ev.id, ev);
  }

  // Index statement evidence links
  const stmtSupport = new Map<string, string[]>();
  const stmtDispute = new Map<string, string[]>();
  const stmtHadAnyEvidenceRecord = new Set<string>();

  for (const link of data.statementEvidence) {
    const key = `${link.statementType}:${link.statementId}`;
    stmtHadAnyEvidenceRecord.add(key);
    if (!activeEvidenceMap.has(link.evidenceId)) {
      continue; // Retracted evidence immediately removed
    }
    if (link.stance === 'supports') {
      const list = stmtSupport.get(key) ?? [];
      list.push(link.evidenceId);
      stmtSupport.set(key, list);
    } else {
      const list = stmtDispute.get(key) ?? [];
      list.push(link.evidenceId);
      stmtDispute.set(key, list);
    }
  }

  function getEvidenceFor(type: StatementType, id: string) {
    const key = `${type}:${id}`;
    const supports = stmtSupport.get(key) ?? [];
    const disputes = stmtDispute.get(key) ?? [];
    const allRetracted = stmtHadAnyEvidenceRecord.has(key) && supports.length === 0 && disputes.length === 0;
    return { supports, disputes, allRetracted };
  }

  const product = data.products.find((p) => p.gtin === gtin) ?? null;
  if (!product) {
    return {
      status: 'unknown',
      primaryReason: 'Produkt noch nicht im Datenbestand.',
      hits: [],
      infoNotes: [],
      gaps: ['Für diese GTIN liegen noch keine Produktdaten vor.'],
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
  const reachableNodes: ReachableActorNode[] = [];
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
    productObservations
      .map((o) => o.normalizedMark)
      .filter((m): m is string => Boolean(m))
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
      gaps.push('Kennzeichen mehrdeutig – mehrere mögliche Betriebe. Bitte prüfen oder korrigieren.');
    } else if (currentPack.resolvedActorId && actorMap.has(currentPack.resolvedActorId)) {
      facilityResolutionMode = { kind: 'current_pack_actor', actorId: currentPack.resolvedActorId };
    } else if (currentPack.normalizedMark) {
      const matchingActors = data.actors.filter(
        (a) => a.externalIds.health_mark === currentPack.normalizedMark
      );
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
  } else if (distinctObservedMarks.length >= 2) {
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
    reachableNodes.push({
      actor,
      directRole: 'last_handled_by',
      effectiveRole: 'last_handled_by',
      isDirect: true,
      path: [],
      chainValidFromMs: null,
      chainHasKnownStart: true,
      evidenceIds: [],
      hasExpiredLink: false,
      earliestLinkExpiry: null,
      latestLinkCheckedAt: evaluationDate,
    });
  }

  for (const link of productLinks) {
    const actor = actorMap.get(link.actorId);
    if (!actor) continue;

    // Pack-specific observation overrides earlier facility links
    if (
      FACILITY_ROLES.has(link.role) &&
      facilityResolutionMode.kind !== 'default'
    ) {
      continue;
    }

    const evInfo = getEvidenceFor('product_actor_link', link.id);
    for (const id of [...evInfo.supports, ...evInfo.disputes]) {
      allEvidenceIdsReferenced.add(id);
    }

    if (evInfo.allRetracted) {
      gaps.push(`Beleg für Zuordnung „${actor.name}“ (${formatRoleDe(link.role)}) wurde widerrufen.`);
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

    if (link.evidenceStatus === 'candidate' || evInfo.supports.length === 0) {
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

    reachableNodes.push({
      actor,
      directRole: link.role,
      effectiveRole: link.role,
      isDirect: true,
      path: [],
      chainValidFromMs: null,
      chainHasKnownStart: true,
      evidenceIds: evInfo.supports,
      hasExpiredLink: linkExpired,
      earliestLinkExpiry: link.recheckBy,
      latestLinkCheckedAt: link.checkedAt,
    });
  }

  // Flag missing facility gap if there were unconfirmed facility candidates or no confirmed facility when relevant
  if (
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
    } else if (productObservations.length === 0) {
      // Missing facility noted in detail view (A10), without forcing an oval prompt if none was ever observed
      gaps.push('Kein konkreter Herstellungs- oder Abfüllbetrieb für diese Packung belegt.');
    }
  }

  // 3. Traverse actor-to-actor relationships (control / ownership / operation)
  const relsBySource = new Map<string, ActorRelationship[]>();
  for (const rel of data.actorRelationships) {
    if (rel.evidenceStatus === 'revoked') continue;
    const list = relsBySource.get(rel.sourceActorId) ?? [];
    list.push(rel);
    relsBySource.set(rel.sourceActorId, list);
  }

  function traverseFrom(
    node: ReachableActorNode,
    visitedIds: Set<string>
  ) {
    const outgoing = relsBySource.get(node.actor.id) ?? [];
    for (const rel of outgoing) {
      const targetActor = actorMap.get(rel.targetActorId);
      if (!targetActor) continue;

      const evInfo = getEvidenceFor('actor_relationship', rel.id);
      for (const id of [...evInfo.supports, ...evInfo.disputes]) {
        allEvidenceIdsReferenced.add(id);
      }

      if (evInfo.allRetracted) {
        gaps.push(
          `Beleg für Beziehung ${node.actor.name} → ${targetActor.name} wurde widerrufen.`
        );
        continue;
      }

      const nextStep: ControlPathStep = {
        actorId: targetActor.id,
        actorName: targetActor.name,
        role: rel.role,
        relationshipId: rel.id,
      };
      const nextPath = [...node.path, nextStep];

      // Historical relationships: show in detail view for transparency (A14), never traverse/inherit
      if (isHistoricalOnly(rel.validTo, evalMs)) {
        involvedActors.push({
          actorId: targetActor.id,
          actorName: targetActor.name,
          kind: targetActor.kind,
          companySize: targetActor.companySize,
          role: rel.role,
          isDirect: false,
          evidenceStatus: rel.evidenceStatus,
          isHistoricalOnly: true,
          path: nextPath,
          evidenceIds: evInfo.supports,
        });
        continue;
      }

      if (!isValidAt(rel.validFrom, rel.validTo, evalMs)) {
        continue;
      }

      // Cycle detection (A18)
      if (visitedIds.has(targetActor.id)) {
        gaps.push(
          `Kreis in der Kontrollkette erkannt (${node.actor.name} → ${targetActor.name}) – Pfad abgebrochen.`
        );
        continue;
      }

      // Disputed relationship (A18)
      if (rel.evidenceStatus === 'disputed' || evInfo.disputes.length > 0) {
        involvedActors.push({
          actorId: targetActor.id,
          actorName: targetActor.name,
          kind: targetActor.kind,
          companySize: targetActor.companySize,
          role: rel.role,
          isDirect: false,
          evidenceStatus: 'disputed',
          isHistoricalOnly: false,
          path: nextPath,
          evidenceIds: [...evInfo.supports, ...evInfo.disputes],
        });
        gaps.push(
          `Widersprüchliche Eigentums- oder Kontrollnachweise bei ${node.actor.name} → ${targetActor.name} – Pfad nicht gewertet.`
        );
        continue;
      }

      // Consolidation alone does NOT trigger inheritance (Phase 0 rule & A14/GLEIF)
      if (rel.role === 'consolidated_by') {
        involvedActors.push({
          actorId: targetActor.id,
          actorName: targetActor.name,
          kind: targetActor.kind,
          companySize: targetActor.companySize,
          role: rel.role,
          isDirect: false,
          evidenceStatus: rel.evidenceStatus,
          isHistoricalOnly: false,
          path: nextPath,
          evidenceIds: evInfo.supports,
        });
        continue;
      }

      if (!CONTROL_INHERITANCE_ROLES.has(rel.role)) {
        continue;
      }

      if (rel.evidenceStatus === 'candidate' || evInfo.supports.length === 0) {
        involvedActors.push({
          actorId: targetActor.id,
          actorName: targetActor.name,
          kind: targetActor.kind,
          companySize: targetActor.companySize,
          role: rel.role,
          isDirect: false,
          evidenceStatus: 'candidate',
          isHistoricalOnly: false,
          path: nextPath,
          evidenceIds: evInfo.supports,
        });
        gaps.push(
          `Unbestätigte Verbindung ${node.actor.name} → ${targetActor.name} (${formatRoleDe(rel.role)}).`
        );
        continue;
      }

      const relExpired = isExpiredAt(rel.recheckBy, evalMs);
      trackExpiry(rel.recheckBy, rel.checkedAt);
      if (relExpired) {
        hadExpiredDependency = true;
        if (!ignoreExpiry) {
          gaps.push(
            `Prüfung der Verbindung ${node.actor.name} → ${targetActor.name} ist abgelaufen.`
          );
          continue;
        }
      }

      const relFromMs = parseIsoMs(rel.validFrom);
      const nextHasKnownStart = node.chainHasKnownStart && relFromMs !== null;
      const nextChainValidFromMs = nextHasKnownStart
        ? node.chainValidFromMs === null
          ? relFromMs
          : Math.max(node.chainValidFromMs, relFromMs!)
        : null;

      involvedActors.push({
        actorId: targetActor.id,
        actorName: targetActor.name,
        kind: targetActor.kind,
        companySize: targetActor.companySize,
        role: rel.role,
        isDirect: false,
        evidenceStatus: 'confirmed',
        isHistoricalOnly: false,
        path: nextPath,
        evidenceIds: evInfo.supports,
      });

      const childNode: ReachableActorNode = {
        actor: targetActor,
        directRole: node.directRole,
        effectiveRole: rel.role,
        isDirect: false,
        path: nextPath,
        chainValidFromMs: nextChainValidFromMs,
        chainHasKnownStart: nextHasKnownStart,
        evidenceIds: dedupeStrings([...node.evidenceIds, ...evInfo.supports]),
        hasExpiredLink: node.hasExpiredLink || relExpired,
        earliestLinkExpiry: rel.recheckBy,
        latestLinkCheckedAt: rel.checkedAt,
      };

      reachableNodes.push(childNode);

      const nextVisited = new Set(visitedIds);
      nextVisited.add(targetActor.id);
      traverseFrom(childNode, nextVisited);
    }
  }

  for (const rootNode of [...reachableNodes]) {
    traverseFrom(rootNode, new Set([rootNode.actor.id]));
  }

  // 4. Evaluate exclusions & events across confirmed reachable nodes
  const eventsByActor = new Map<string, EventRecord[]>();
  for (const ev of data.events) {
    const retractedMs = parseIsoMs(ev.retractedAt);
    if (retractedMs !== null && retractedMs <= evalMs) {
      continue;
    }
    const list = eventsByActor.get(ev.actorId) ?? [];
    list.push(ev);
    eventsByActor.set(ev.actorId, list);
  }

  const avoidHits: EvaluationHit[] = [];
  const concernHits: EvaluationHit[] = [];
  const infoNotes: EvaluationHit[] = [];
  const lookbackCutoffMs = subtractMonthsMs(evalMs, profile.violationLookbackMonths);

  function canInheritEvent(node: ReachableActorNode, eventDateIso: string | null): boolean {
    if (node.isDirect) return true;
    // Inheriting a parent's event requires known historical validity of the entire control chain at event time (A14)
    if (!node.chainHasKnownStart || node.chainValidFromMs === null) return false;
    const eventMs = parseIsoMs(eventDateIso);
    if (eventMs === null) return false;
    return node.chainValidFromMs <= eventMs;
  }

  for (const node of reachableNodes) {
    // 4a. Direct or controlling actor personal exclusion (A11)
    if (excludedActorIds.has(node.actor.id)) {
      const roleDesc = node.isDirect
        ? formatRoleDe(node.directRole)
        : `${formatRoleDe(node.effectiveRole)} (${node.actor.name})`;
      avoidHits.push({
        severity: 'avoid',
        ruleId: `exclusion:actor:${node.actor.id}`,
        actorId: node.actor.id,
        actorName: node.actor.name,
        directRole: node.directRole,
        isDirect: node.isDirect,
        eventId: null,
        eventDate: null,
        summary: node.isDirect
          ? `Dein Ausschluss trifft auf den ${roleDesc} zu.`
          : `Dein Ausschluss trifft über die Kontrollkette auf ${node.actor.name} zu.`,
        remediationNote: null,
        path: node.path,
        evidenceIds: node.evidenceIds,
      });
    }

    // 4b. Events on this actor
    const actorEvents = eventsByActor.get(node.actor.id) ?? [];
    for (const ev of actorEvents) {
      const evEvidence = getEvidenceFor('event', ev.id);
      for (const id of [...evEvidence.supports, ...evEvidence.disputes]) {
        allEvidenceIdsReferenced.add(id);
      }

      if (evEvidence.allRetracted || evEvidence.supports.length === 0) {
        continue; // No valid supporting evidence
      }
      if (evEvidence.disputes.length > 0) {
        gaps.push(`Beleglage zum Ereignis „${ev.title}“ ist strittig.`);
        continue;
      }

      const eventDateIso = ev.occurredOn ?? ev.periodEnd ?? ev.periodStart;
      const eventMs = parseIsoMs(eventDateIso);

      // Verify inheritance validity for indirect/controlling actors
      if (!canInheritEvent(node, eventDateIso)) {
        continue;
      }

      const combinedEvidence = dedupeStrings([...node.evidenceIds, ...evEvidence.supports]);

      // Political donations: never attribute private individuals to companies (A15)
      if (ev.category === 'political_donation' && ev.donation) {
        if (ev.donation.donorKind !== 'legal_entity') {
          continue;
        }

        let matchedExclusion = false;
        for (const rule of donationExclusions) {
          const recipientMatch =
            ev.donation.recipient.trim().toLowerCase() === rule.recipient.trim().toLowerCase();
          const amountMatch = ev.donation.amountCents >= rule.minAmountCents;
          const cutoffMs = subtractMonthsMs(evalMs, rule.lookbackMonths);
          const dateMatch = eventMs !== null && eventMs >= cutoffMs;
          const roleMatch = !rule.roles || rule.roles.includes(node.directRole);

          if (recipientMatch && amountMatch && dateMatch && roleMatch) {
            matchedExclusion = true;
            avoidHits.push({
              severity: 'avoid',
              ruleId: `exclusion:donation:${rule.id}`,
              actorId: node.actor.id,
              actorName: node.actor.name,
              directRole: node.directRole,
              isDirect: node.isDirect,
              eventId: ev.id,
              eventDate: eventDateIso,
              summary: `Dein Spenden-Ausschluss (${ev.donation.recipient}) trifft auf ${node.actor.name} zu.`,
              remediationNote: null,
              path: node.path,
              evidenceIds: combinedEvidence,
            });
          }
        }

        if (!matchedExclusion) {
          infoNotes.push({
            severity: 'info',
            ruleId: 'info:political_donation',
            actorId: node.actor.id,
            actorName: node.actor.name,
            directRole: node.directRole,
            isDirect: node.isDirect,
            eventId: ev.id,
            eventDate: eventDateIso,
            summary: ev.summary,
            remediationNote: null,
            path: node.path,
            evidenceIds: combinedEvidence,
          });
        }
        continue;
      }

      // Neutral registry entries / lobbying / allegations never trigger orange/red (A15)
      if (
        ev.proceduralStatus === 'allegation' ||
        ev.proceduralStatus === 'overturned' ||
        ev.proceduralStatus === 'neutral_registry' ||
        ev.proceduralStatus === 'official_disclosure'
      ) {
        if (ev.proceduralStatus !== 'overturned') {
          infoNotes.push({
            severity: 'info',
            ruleId: `info:${ev.category}`,
            actorId: node.actor.id,
            actorName: node.actor.name,
            directRole: node.directRole,
            isDirect: node.isDirect,
            eventId: ev.id,
            eventDate: eventDateIso,
            summary: ev.summary,
            remediationNote: ev.remediationNote,
            path: node.path,
            evidenceIds: combinedEvidence,
          });
        }
        continue;
      }

      // Confirmed / final environmental or labor violations within lookback window (A10)
      if (
        (ev.category === 'environment' || ev.category === 'labor') &&
        profile.activeCriteria.includes(ev.category) &&
        (ev.proceduralStatus === 'final_ruling' ||
          ev.proceduralStatus === 'confirmed_violation' ||
          ev.proceduralStatus === 'remediated') &&
        eventMs !== null &&
        eventMs >= lookbackCutoffMs
      ) {
        const catLabel = ev.category === 'environment' ? 'Umweltverstoß' : 'Arbeitsrechtsverstoß';
        const roleLabel = node.isDirect
          ? formatRoleDe(node.directRole)
          : `${formatRoleDe(node.effectiveRole)} (${node.actor.name})`;
        concernHits.push({
          severity: 'concern',
          ruleId: `concern:${ev.category}`,
          actorId: node.actor.id,
          actorName: node.actor.name,
          directRole: node.directRole,
          isDirect: node.isDirect,
          eventId: ev.id,
          eventDate: eventDateIso,
          summary: `Bestätigter ${catLabel} beim ${roleLabel}.`,
          remediationNote: ev.remediationNote,
          path: node.path,
          evidenceIds: combinedEvidence,
        });
      }
    }
  }

  const sortedAvoid = sortHitsDeterministically(avoidHits);
  const sortedConcern = sortHitsDeterministically(concernHits);
  const allHits = [...sortedAvoid, ...sortedConcern];

  // 5. Evaluate check records for active criteria completeness (A12, A13)
  const checksByActor = new Map<string, CheckRecord[]>();
  for (const chk of data.checkRecords) {
    const list = checksByActor.get(chk.actorId) ?? [];
    list.push(chk);
    checksByActor.set(chk.actorId, list);
  }

  let allCriteriaCovered = profile.activeCriteria.length > 0 && reachableNodes.length > 0;
  let hasMissingChecks = false;

  if (profile.activeCriteria.length === 0) {
    gaps.push('Keine aktiven Prüfkriterien ausgewählt – ohne Kriterien kein Grün.');
  }

  for (const node of reachableNodes) {
    const actorChecks = checksByActor.get(node.actor.id) ?? [];
    for (const criterion of profile.activeCriteria) {
      const matchingChecks = actorChecks.filter((c) => c.criterion === criterion);
      if (matchingChecks.length === 0) {
        allCriteriaCovered = false;
        hasMissingChecks = true;
        continue;
      }

      // Pick the most recent check for this actor + criterion
      const latestCheck = [...matchingChecks].sort((a, b) => {
        const aMs = parseIsoMs(a.checkedAt) ?? 0;
        const bMs = parseIsoMs(b.checkedAt) ?? 0;
        return bMs - aMs;
      })[0]!;

      const evInfo = getEvidenceFor('check_record', latestCheck.id);
      for (const id of [...evInfo.supports, ...evInfo.disputes]) {
        allEvidenceIdsReferenced.add(id);
      }

      if (evInfo.allRetracted) {
        allCriteriaCovered = false;
        hasMissingChecks = true;
        gaps.push(`Prüfungsbeleg für „${criterion}“ bei ${node.actor.name} wurde widerrufen.`);
        continue;
      }

      const checkExpired = isExpiredAt(latestCheck.recheckBy, evalMs);
      trackExpiry(latestCheck.recheckBy, latestCheck.checkedAt);

      if (checkExpired) {
        hadExpiredDependency = true;
        if (!ignoreExpiry) {
          allCriteriaCovered = false;
          gaps.push(
            `Prüfung für „${criterion}“ bei ${node.actor.name} ist abgelaufen (zuletzt ${formatMonthYearDe(latestCheck.checkedAt)}).`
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

  // 6. Determine status by strict Phase 0 precedence:
  //    1. avoid (🔴)
  //    2. concern (🟠)
  //    3. stale (🕓) - resolved by caller comparing current vs ignoreExpiry pass
  //    4. unknown (⚪)
  //    5. clear (🟢)
  if (sortedAvoid.length > 0) {
    return {
      status: 'avoid',
      primaryReason: sortedAvoid[0]!.summary,
      hits: allHits,
      infoNotes,
      gaps: dedupedGaps,
      involvedActors,
      evidenceIds,
      checkedScope: profile.activeCriteria,
      earliestExpiry: earliestExpiryIso,
      latestCheckedAt: latestCheckedIso,
      needsOvalHint,
      hadExpiredDependency,
    };
  }

  if (sortedConcern.length > 0) {
    return {
      status: 'concern',
      primaryReason: sortedConcern[0]!.summary,
      hits: allHits,
      infoNotes,
      gaps: dedupedGaps,
      involvedActors,
      evidenceIds,
      checkedScope: profile.activeCriteria,
      earliestExpiry: earliestExpiryIso,
      latestCheckedAt: latestCheckedIso,
      needsOvalHint,
      hadExpiredDependency,
    };
  }

  // Green requires: active criteria, confirmed actors, full check coverage, and ZERO blocking gaps
  const hasBlockingGaps =
    dedupedGaps.length > 0 ||
    hasMissingChecks ||
    !allCriteriaCovered;

  if (!hasBlockingGaps) {
    return {
      status: 'clear',
      primaryReason: 'Keine Treffer nach deinen Kriterien.',
      hits: allHits,
      infoNotes,
      gaps: dedupedGaps,
      involvedActors,
      evidenceIds,
      checkedScope: profile.activeCriteria,
      earliestExpiry: earliestExpiryIso,
      latestCheckedAt: latestCheckedIso,
      needsOvalHint,
      hadExpiredDependency,
    };
  }

  // Unknown (⚪) — pick honest, concise reason (including A06 small-company phrasing)
  let primaryReason = 'Zu wenige verlässliche Angaben zur Firma.';
  const hasConfirmedSmallActor = reachableNodes.some(
    (n) => n.actor.companySize === 'small'
  );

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

  return {
    status: 'unknown',
    primaryReason,
    hits: allHits,
    infoNotes,
    gaps: dedupedGaps,
    involvedActors,
    evidenceIds,
    checkedScope: profile.activeCriteria,
    earliestExpiry: earliestExpiryIso,
    latestCheckedAt: latestCheckedIso,
    needsOvalHint,
    hadExpiredDependency,
  };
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
  if (
    currentPass.status === 'unknown' &&
    currentPass.hadExpiredDependency
  ) {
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

  return {
    gtin,
    productName: product?.name ?? null,
    effectiveStatus,
    automaticStatus,
    isPersonalOverride,
    personalOverrideNote,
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
