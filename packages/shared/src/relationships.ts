import type {
  Actor,
  ActorRelationship,
  ControlPathStep,
  InvolvedActorSummary,
  RelationshipRole,
  SnapshotData,
} from './schemas.js';
import { formatRoleDe } from './roles.js';
import type { EvidenceIndex } from './evidence.js';
import { isExpiredAt, isHistoricalOnly, isValidAt, parseIsoMs } from './validity.js';

const CONTROL_INHERITANCE_ROLES = new Set<RelationshipRole>([
  'owned_by',
  'controlled_by',
  'operated_by',
]);

export interface ReachableActorNode {
  actor: Actor;
  directRole: RelationshipRole;
  effectiveRole: RelationshipRole;
  isDirect: boolean;
  path: ControlPathStep[];
  /** Latest validFrom along the control chain; null if any hop has unknown validFrom */
  chainValidFromMs: number | null;
  chainHasKnownStart: boolean;
  evidenceIds: string[];
}

export function resolveControlPaths({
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
  onExpired,
}: EvidenceIndex & {
  roots: ReachableActorNode[];
  data: SnapshotData;
  actorMap: Map<string, Actor>;
  evalMs: number;
  ignoreExpiry: boolean;
  gaps: string[];
  involvedActors: InvolvedActorSummary[];
  trackExpiry: (recheckBy: string | null, checkedAt: string | null) => void;
  onExpired: () => void;
}) {
  const reachableNodes = [...roots];
  const cyclic = new Set<string>();
  // 3. Traverse actor-to-actor relationships (control / ownership / operation)
  const relsBySource = new Map<string, ActorRelationship[]>();
  for (const rel of data.actorRelationships) {
    if (rel.evidenceStatus === 'revoked') continue;
    const list = relsBySource.get(rel.sourceActorId) ?? [];
    list.push(rel);
    relsBySource.set(rel.sourceActorId, list);
  }

  function traverseFrom(node: ReachableActorNode, visitedIds: Set<string>) {
    if (node.actor.kind === 'person') return;
    const outgoing = relsBySource.get(node.actor.id) ?? [];
    const controllers = new Set(
      outgoing
        .filter(
          (r) =>
            r.role === 'controlled_by' &&
            r.evidenceStatus === 'confirmed' &&
            isValidAt(r.validFrom, r.validTo, evalMs) &&
            !isExpiredAt(r.recheckBy, evalMs) &&
            getEvidenceFor('actor_relationship', r.id).hasPrimarySupport
        )
        .map((r) => r.targetActorId)
    );
    for (const rel of outgoing) {
      const targetActor = actorMap.get(rel.targetActorId);
      if (!targetActor) continue;

      const evInfo = getEvidenceFor('actor_relationship', rel.id);
      for (const id of [...evInfo.supports, ...evInfo.disputes]) {
        allEvidenceIdsReferenced.add(id);
      }

      if (evInfo.allRetracted) {
        gaps.push(`Beleg für Beziehung ${node.actor.name} → ${targetActor.name} wurde widerrufen.`);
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

      // Disputed relationship (A18)
      if (
        rel.evidenceStatus === 'disputed' ||
        evInfo.disputes.length > 0 ||
        (rel.role === 'controlled_by' && controllers.size > 1)
      ) {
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
        // Old snapshots can still contain a former parent with no supporting document.
        if (!evInfo.supports.length) continue;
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

      const unverifiedPerson =
        targetActor.kind === 'person' &&
        (node.path.some((step) => step.role !== 'controlled_by') ||
          rel.role !== 'controlled_by' ||
          !['voting_majority', 'control_agreement', 'sole_owner'].includes(
            rel.controlBasis ?? ''
          ) ||
          !rel.validFrom ||
          !node.chainHasKnownStart);
      if (unverifiedPerson || rel.evidenceStatus === 'candidate' || !evInfo.hasPrimarySupport) {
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
        onExpired();
        if (!ignoreExpiry) {
          gaps.push(
            `Prüfung der Verbindung ${node.actor.name} → ${targetActor.name} ist abgelaufen.`
          );
          continue;
        }
      }

      // Only a supported, current control edge can close a cycle.
      if (visitedIds.has(targetActor.id)) {
        const path = [...visitedIds];
        for (const id of path.slice(path.indexOf(targetActor.id))) cyclic.add(id);
        gaps.push(
          `Kreis in der Kontrollkette erkannt (${node.actor.name} → ${targetActor.name}) – Pfad abgebrochen.`
        );
        continue;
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
        evidenceIds: Array.from(new Set([...node.evidenceIds, ...evInfo.supports])),
      };

      reachableNodes.push(childNode);

      const nextVisited = new Set(visitedIds);
      nextVisited.add(targetActor.id);
      traverseFrom(childNode, nextVisited);
    }
  }

  for (const rootNode of roots) {
    traverseFrom(rootNode, new Set([rootNode.actor.id]));
  }

  // Keep the direct facility, but do not inherit through a cyclic holding.
  return reachableNodes.filter((node) => !node.path.some((step) => cyclic.has(step.actorId)));
}
