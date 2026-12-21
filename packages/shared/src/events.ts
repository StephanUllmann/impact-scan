import { matchesDonationRole } from './checks.js';
import type {
  DonationExclusionRule,
  EvaluationHit,
  EventRecord,
  RuleProfile,
  SnapshotData,
} from './schemas.js';
import type { EvidenceIndex } from './evidence.js';
import type { ReachableActorNode } from './relationships.js';
import { parseIsoMs } from './validity.js';
import { shiftMonths } from './research.js';
import { activeTopics, supportedTopicId, topicReason } from './topics.js';

import { formatRoleDe, ROLE_PRIORITY } from './roles.js';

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

export function evaluateEvents({
  data,
  evalMs,
  reachableNodes,
  profile,
  excludedActorIds,
  donationExclusions,
  getEvidenceFor,
  allEvidenceIdsReferenced,
  gaps,
}: EvidenceIndex & {
  data: SnapshotData;
  evalMs: number;
  reachableNodes: ReachableActorNode[];
  profile: RuleProfile;
  excludedActorIds: Set<string>;
  donationExclusions: DonationExclusionRule[];
  gaps: string[];
}) {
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
  const topics = activeTopics(profile);
  const lookbackCutoffMs = shiftMonths(evalMs, -profile.violationLookbackMonths);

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

    for (const topic of topics) {
      if (!topic.actorIds.includes(node.actor.id)) continue;
      avoidHits.push({
        severity: 'avoid',
        ruleId: `topic:${topic.id}`,
        actorId: node.actor.id,
        actorName: node.actor.name,
        directRole: node.directRole,
        isDirect: node.isDirect,
        eventId: null,
        eventDate: null,
        summary: `${node.actor.name} steht auf deiner Liste`,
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

      // Legacy owner actions attached to a company cannot identify the controlling person.
      if (ev.eventType.startsWith('owner_') && node.actor.kind !== 'person') {
        gaps.push(
          'Frühere Eigentümerangabe muss einer Person mit belegter Kontrolle zugeordnet werden.'
        );
        continue;
      }
      if (node.actor.kind === 'person' || supportedTopicId(ev) === 'far_right') {
        const proof = ev.supportProof;
        if (
          !proof ||
          proof.action === proof.classification ||
          !evEvidence.supports.includes(proof.action) ||
          !evEvidence.supports.includes(proof.classification)
        ) {
          gaps.push('Getrennte Belege für Handlung und Einordnung der Organisation fehlen.');
          continue;
        }
      }
      if (evEvidence.allRetracted || evEvidence.supports.length === 0) {
        continue; // No valid supporting evidence
      }
      if (evEvidence.disputes.length > 0) {
        gaps.push(`Beleglage zum Ereignis „${ev.title}“ ist strittig.`);
        continue;
      }

      // A topic fact with only a start date is still going on, e.g. a running business in a country.
      const ongoing =
        supportedTopicId(ev) !== null &&
        !ev.occurredOn &&
        !ev.periodEnd &&
        (parseIsoMs(ev.periodStart) ?? Infinity) <= evalMs;
      const eventDateIso = ongoing
        ? new Date(evalMs).toISOString()
        : (ev.occurredOn ?? ev.periodEnd ?? ev.periodStart);
      const eventMs = parseIsoMs(eventDateIso);

      // Verify inheritance validity for indirect/controlling actors
      if ((eventMs !== null && eventMs > evalMs) || !canInheritEvent(node, eventDateIso)) {
        continue;
      }

      const combinedEvidence = Array.from(new Set([...node.evidenceIds, ...evEvidence.supports]));

      let matchedTopic = false;
      for (const topic of topics) {
        const reason = topicReason(ev, topic);
        if (!reason || eventMs === null || eventMs < lookbackCutoffMs) continue;
        matchedTopic = true;
        avoidHits.push({
          severity: 'avoid',
          ruleId: `topic:${topic.id}`,
          actorId: node.actor.id,
          actorName: node.actor.name,
          directRole: node.directRole,
          isDirect: node.isDirect,
          eventId: ev.id,
          eventDate: ongoing ? ev.periodStart : eventDateIso,
          summary:
            node.actor.kind === 'person'
              ? `Kontrollierende Person ${node.actor.name} · ${reason}`
              : reason,
          remediationNote: ev.remediationNote,
          path: node.path,
          evidenceIds: combinedEvidence,
        });
      }

      // Political donations: private individuals never count as the company (A15), only as its owner above
      if (ev.category === 'political_donation' && ev.donation) {
        if (
          ev.donation.donorKind !== 'legal_entity' ||
          ev.proceduralStatus !== 'official_disclosure'
        ) {
          continue;
        }

        let matchedExclusion = matchedTopic;
        for (const rule of donationExclusions) {
          const recipientMatch =
            ev.donation.recipient.trim().toLowerCase() === rule.recipient.trim().toLowerCase();
          const amountMatch = ev.donation.amountCents >= rule.minAmountCents;
          const cutoffMs = shiftMonths(evalMs, -rule.lookbackMonths);
          const dateMatch = eventMs !== null && eventMs >= cutoffMs;
          const roleMatch = matchesDonationRole(rule, node.effectiveRole);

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

      if (matchedTopic) continue;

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

  // The same person can be reached along several documented paths.
  const seen = new Set<string>();
  const hits = allHits.filter((hit) => {
    if (!hit.eventId) return true;
    const key = JSON.stringify([hit.ruleId, hit.eventId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { allHits: hits, infoNotes };
}
