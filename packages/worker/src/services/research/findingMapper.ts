import type {
  AnalyzedActor,
  AnalyzedFinding,
  AnalyzedParent,
  LobbyregisterEntrySummary,
} from '@impact-scan/shared';
import type { OpenDataSourceItem } from '../../ai/vertexCompanyAnalyzer.js';
import { slugId } from '../../db/researchUtils.js';
import { normalizeCompanyName, type YaleCeliMatch } from '../yaleCeliClient.js';

export async function sha256Hex(input: string, length = 24): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return hex.slice(0, length);
}

export function stableActorId(actor: AnalyzedActor): string {
  const qid = actor.wikidataQid?.trim().toUpperCase();
  if (qid && /^Q\d+$/.test(qid)) return `actor-wd-${qid.toLowerCase()}`;
  const lei = actor.lei?.trim().toUpperCase();
  if (lei && /^[A-Z0-9]{20}$/.test(lei)) return `actor-lei-${lei.toLowerCase()}`;
  return `actor-auto-${slugId(actor.name)}`;
}

export function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const full = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (full) return `${full[1]}T00:00:00Z`;
  const year = /^(\d{4})$/.exec(trimmed);
  if (year) return `${year[1]}-01-01T00:00:00Z`;
  return null;
}

export interface MappedEventColumns {
  category: 'environment' | 'labor' | 'political_donation' | 'lobbying' | 'other';
  eventType: string;
  proceduralStatus:
    | 'final_ruling'
    | 'confirmed_violation'
    | 'allegation'
    | 'remediated'
    | 'overturned'
    | 'official_disclosure'
    | 'neutral_registry';
  occurredOn: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  donationJson: string | null;
}

/** Keeps statuses that must not count as proof. */
function topicStatus(
  status: AnalyzedFinding['proceduralStatus']
): MappedEventColumns['proceduralStatus'] {
  return status === 'allegation' || status === 'remediated' || status === 'neutral_registry'
    ? status
    : 'official_disclosure';
}

/** What a source can prove on its own, whatever status the model reports. */
function capStatusBySource(finding: AnalyzedFinding, sourceName: string): AnalyzedFinding {
  const claimsProof = ['final_ruling', 'confirmed_violation', 'official_disclosure'].includes(
    finding.proceduralStatus
  );
  if (!claimsProof || finding.kind === 'info' || finding.kind === 'lobbying') return finding;

  const provable =
    sourceName === 'Wikipedia'
      ? false
      : sourceName === 'Wikidata' || sourceName === 'GLEIF LEI-Register'
        ? finding.kind === 'topic_petro'
        : sourceName === 'Deutscher Bundestag – Großspenden'
          ? (finding.kind === 'political_donation' || finding.kind === 'topic_far_right') &&
            finding.donationRecipient !== null
          : true;
  return provable ? finding : { ...finding, proceduralStatus: 'allegation' };
}

/**
 * Maps a validated finding to D1 event columns without ever fabricating unknown dates.
 */
export function mapFindingToEventColumns(
  finding: AnalyzedFinding,
  donationSourceKey: string
): MappedEventColumns {
  const ownerPrefix = finding.isOwnerAct ? 'owner_' : '';
  const occurred = normalizeIsoDate(finding.occurredOn);
  const start = normalizeIsoDate(finding.periodStart);
  const end = normalizeIsoDate(finding.periodEnd);

  if (finding.kind === 'topic_russia_war') {
    return {
      category: 'other',
      eventType: `${ownerPrefix}support:russia_war`,
      proceduralStatus: topicStatus(finding.proceduralStatus),
      occurredOn: null,
      periodStart: start ?? occurred,
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'topic_petro') {
    return {
      category: 'other',
      eventType: `${ownerPrefix}support:petro`,
      proceduralStatus: topicStatus(finding.proceduralStatus),
      occurredOn: null,
      periodStart: start ?? occurred,
      periodEnd: end,
      donationJson: null,
    };
  }
  if (
    finding.kind === 'political_donation' ||
    (finding.kind === 'topic_far_right' && finding.donationRecipient)
  ) {
    const donorKind =
      finding.donorKind ?? (finding.isOwnerAct ? 'private_individual' : 'legal_entity');
    const donationJson =
      finding.donationRecipient && finding.donationAmountCents !== null
        ? JSON.stringify({
            amountCents: finding.donationAmountCents,
            currency: 'EUR',
            recipient: finding.donationRecipient,
            reportType: 'single_major_donation',
            sourceKey: donationSourceKey,
            donorKind,
          })
        : null;
    if (donationJson) {
      return {
        category: 'political_donation',
        eventType: finding.isOwnerAct ? 'owner_donation' : 'corporate_donation',
        proceduralStatus:
          finding.proceduralStatus === 'allegation' || finding.proceduralStatus === 'remediated'
            ? finding.proceduralStatus
            : 'official_disclosure',
        occurredOn: occurred ?? start,
        periodStart: null,
        periodEnd: null,
        donationJson,
      };
    }
  }
  if (finding.kind === 'topic_far_right') {
    return {
      category: 'other',
      eventType: `${ownerPrefix}support:far_right`,
      proceduralStatus: topicStatus(finding.proceduralStatus),
      occurredOn: null,
      periodStart: start ?? occurred,
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'environment') {
    return {
      category: 'environment',
      eventType: 'environment_finding',
      proceduralStatus: finding.proceduralStatus,
      occurredOn: occurred ?? start,
      periodStart: start,
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'labor') {
    return {
      category: 'labor',
      eventType: 'labor_finding',
      proceduralStatus: finding.proceduralStatus,
      occurredOn: occurred ?? start,
      periodStart: start,
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'lobbying') {
    return {
      category: 'lobbying',
      eventType: 'lobbyregister_entry',
      proceduralStatus: 'neutral_registry',
      occurredOn: occurred ?? start,
      periodStart: start,
      periodEnd: end,
      donationJson: null,
    };
  }
  return {
    category: 'other',
    eventType: 'open_source_note',
    proceduralStatus: finding.proceduralStatus === 'allegation' ? 'allegation' : 'neutral_registry',
    occurredOn: occurred,
    periodStart: start,
    periodEnd: end,
    donationJson: null,
  };
}

function actorNormalizedNames(actor: AnalyzedActor): Set<string> {
  return new Set(
    [actor.name, ...actor.aliases].map(normalizeCompanyName).filter((n) => n.length >= 3)
  );
}

function matchesActorName(candidateName: string, actorNames: Set<string>): boolean {
  const norm = normalizeCompanyName(candidateName);
  if (norm.length < 3) return false;
  for (const target of actorNames) {
    if (norm === target) return true;
  }
  return false;
}

/**
 * Deterministically maps locally fetched Yale CELI and Lobbyregister records to the
 * identified actors without ever transmitting third-party web prose to Vertex AI.
 */
export function buildDeterministicLocalFindings(params: {
  brandOwner: AnalyzedActor;
  parentGroup: AnalyzedParent | null;
  yaleMatches: YaleCeliMatch[];
  lobbyMatches: LobbyregisterEntrySummary[];
}): AnalyzedFinding[] {
  const brandNames = actorNormalizedNames(params.brandOwner);
  const parentNames = params.parentGroup
    ? actorNormalizedNames(params.parentGroup)
    : new Set<string>();
  const findings: AnalyzedFinding[] = [];

  for (const y of params.yaleMatches) {
    const target: 'brand_owner' | 'parent_group' | null = matchesActorName(
      y.companyName,
      brandNames
    )
      ? 'brand_owner'
      : params.parentGroup && matchesActorName(y.companyName, parentNames)
        ? 'parent_group'
        : null;
    if (!target) continue;

    const isActiveInRussia = y.grade === 'F' || y.grade === 'D' || y.grade === 'C';
    findings.push({
      actorTarget: target,
      kind: isActiveInRussia ? 'topic_russia_war' : 'info',
      title: isActiveInRussia
        ? `Weiterhin in Russland aktiv (Yale CELI: ${y.category})`
        : `Russland-Rückzug dokumentiert (Yale CELI: ${y.category})`,
      summary: y.action
        ? `Yale CELI (${y.category}, Note ${y.grade}): ${y.action}`
        : `Yale CELI Einstufung: ${y.category} (Note ${y.grade}).`,
      proceduralStatus: isActiveInRussia ? 'official_disclosure' : 'neutral_registry',
      isOwnerAct: false,
      occurredOn: null,
      periodStart: isActiveInRussia ? '2022-02-24' : null,
      periodEnd: null,
      donationRecipient: null,
      donationAmountCents: null,
      donorKind: null,
      sourceName: 'Yale CELI Russia List',
      sourceUrl: y.sourceUrl,
      citationLocator: `Yale CELI ${y.category} (Grade ${y.grade}): ${y.companyName}`,
    });
  }

  for (const l of params.lobbyMatches) {
    if (!l.active) continue;
    const target: 'brand_owner' | 'parent_group' | null = matchesActorName(
      l.organizationName,
      brandNames
    )
      ? 'brand_owner'
      : params.parentGroup && matchesActorName(l.organizationName, parentNames)
        ? 'parent_group'
        : null;
    if (!target) continue;

    findings.push({
      actorTarget: target,
      kind: 'lobbying',
      title: `Lobbyregister ${l.registerNumber}`,
      summary:
        l.regulatoryProjects.length > 0
          ? `${l.organizationName} ist im Bundestag-Lobbyregister eingetragen (Vorhaben: ${l.regulatoryProjects.slice(0, 3).join('; ')}).`
          : `${l.organizationName} ist aktiv im Lobbyregister beim Deutschen Bundestag eingetragen (${l.registerNumber}).`,
      proceduralStatus: 'neutral_registry',
      isOwnerAct: false,
      occurredOn: null,
      periodStart: null,
      periodEnd: null,
      donationRecipient: null,
      donationAmountCents: null,
      donorKind: null,
      sourceName: 'Lobbyregister beim Deutschen Bundestag',
      sourceUrl: l.sourceUrl,
      citationLocator: `Lobbyregister ${l.registerNumber} (v${l.version})`,
    });
  }

  return findings;
}

export interface PreparedFinding {
  eventId: string;
  findingEvId: string;
  targetActorId: string;
  finding: AnalyzedFinding;
  mapped: MappedEventColumns;
  srcMeta: OpenDataSourceItem;
}

/**
 * Validates findings, drops findings targeting an absent parent_group, enforces exact
 * source URL grounding, and computes collision-resistant SHA-256 event & evidence IDs.
 */
export async function prepareFindingsForPersistence(params: {
  findings: AnalyzedFinding[];
  brandActorId: string;
  parentActorId: string | null;
  sourcesByUrl: Map<string, OpenDataSourceItem>;
}): Promise<PreparedFinding[]> {
  const prepared: PreparedFinding[] = [];
  const seenEventIds = new Set<string>();

  for (const rawFinding of params.findings) {
    if (rawFinding.actorTarget === 'parent_group' && !params.parentActorId) {
      continue;
    }
    const srcMeta = params.sourcesByUrl.get(rawFinding.sourceUrl);
    if (!srcMeta) {
      continue;
    }
    // Wikipedia is used for companies only, never for claims about private owners.
    if (srcMeta.sourceName === 'Wikipedia' && rawFinding.isOwnerAct) continue;
    const finding = capStatusBySource(rawFinding, srcMeta.sourceName);

    const targetActorId =
      finding.actorTarget === 'parent_group' ? params.parentActorId! : params.brandActorId;

    const eventHash = await sha256Hex(
      JSON.stringify([
        targetActorId,
        finding.kind,
        finding.title.trim(),
        finding.sourceUrl,
        finding.citationLocator.trim(),
        finding.occurredOn ?? null,
        finding.periodStart ?? null,
        finding.periodEnd ?? null,
        finding.donationRecipient ?? null,
        finding.donationAmountCents ?? null,
        finding.isOwnerAct,
      ]),
      24
    );
    const eventId = `evt-auto-${eventHash}`;
    if (seenEventIds.has(eventId)) continue;
    seenEventIds.add(eventId);

    const findingEvHash = await sha256Hex(
      JSON.stringify([
        eventId,
        srcMeta.sourceName,
        finding.sourceUrl,
        finding.citationLocator.trim(),
      ]),
      24
    );
    const findingEvId = `ev-finding-${findingEvHash}`;

    const donationSourceKey = `auto-${await sha256Hex(
      JSON.stringify([
        finding.sourceUrl,
        finding.citationLocator.trim(),
        finding.title.trim(),
        finding.donationRecipient ?? null,
        finding.donationAmountCents ?? null,
        finding.occurredOn ?? null,
      ]),
      24
    )}`;

    const mapped = mapFindingToEventColumns(finding, donationSourceKey);
    prepared.push({
      eventId,
      findingEvId,
      targetActorId,
      finding,
      mapped,
      srcMeta,
    });
  }

  return prepared;
}
