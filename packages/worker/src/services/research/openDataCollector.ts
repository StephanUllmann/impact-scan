import type { LobbyregisterEntrySummary, Product } from '@impact-scan/shared';
import {
  isAiApprovedSource,
  type CompanyResearchDossier,
  type OpenDataSourceItem,
} from '../../ai/vertexCompanyAnalyzer.js';
import type { Env } from '../../types.js';
import { BundestagDonationsClient } from '../bundestagDonationsClient.js';
import { GleifClient } from '../gleifClient.js';
import { LobbyregisterClient } from '../lobbyregisterClient.js';
import {
  WikidataClient,
  type WikidataRichEntity,
  type WikidataSearchHit,
} from '../wikidataClient.js';
import { normalizeCompanyName, YaleCeliClient, type YaleCeliMatch } from '../yaleCeliClient.js';

const SKIP_WIKIDATA_DESC_RE =
  /\b(?:familienname|vorname|nachname|family name|given name|surname|disambiguation|begriffskl[äa]rung|android|radsport|fu[ßs]ball|sport|verein|club|band|album|song|film|gemeinde|stadt|dorf|ortsteil|landkreis|museum|orchester|philharmonie)\b/i;

const PREFER_WIKIDATA_DESC_RE =
  /\b(?:verlag|publisher|unternehmen|konzern|marke|hersteller|einzelhandel|lebensmittel|supermarkt|handelsunternehmen|gesellschaft|holding|brauerei|molkerei|b[äa]ckerei|company|corporation|multinational|brand|conglomerate|manufacturer|retailer|supermarket|food|chocolate|snack|beverage)\b/i;

function scoreSearchHit(hit: WikidataSearchHit, query: string): number {
  const desc = hit.description.toLowerCase();
  let score = 0;
  if (normalizeCompanyName(hit.label) === normalizeCompanyName(query)) score += 3;
  if (PREFER_WIKIDATA_DESC_RE.test(desc)) score += 6;
  if (SKIP_WIKIDATA_DESC_RE.test(desc)) score -= 8;
  return score;
}

/**
 * Extracts normalized brand/owner terms for lookup and cache matching.
 * Never includes retailer/store hints so third-party brands sold at a supermarket
 * are never conflated with the supermarket chain.
 */
export function splitBrandTerms(
  brandText: string | null,
  brandOwnerHint?: string | null
): string[] {
  const raw: string[] = [];
  for (const field of [brandOwnerHint, brandText]) {
    if (!field) continue;
    for (const part of field.split(/[,;/|]+/)) {
      const cleaned = part.trim();
      if (cleaned.length >= 2) raw.push(cleaned);
    }
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const term of raw) {
    const norm = normalizeCompanyName(term) || term.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      deduped.push(term);
    }
  }
  return deduped.slice(0, 6);
}

export interface LocalOpenSignals {
  yaleMatches: YaleCeliMatch[];
  lobbyMatches: LobbyregisterEntrySummary[];
}

export interface CollectedOpenData {
  entities: WikidataRichEntity[];
  dossier: CompanyResearchDossier;
  approvedSources: OpenDataSourceItem[];
  allSources: OpenDataSourceItem[];
  localSignals: LocalOpenSignals;
}

function formatWikidataSummary(e: WikidataRichEntity): string {
  const claims = e.entity.claims
    .filter((claim) => !claim.targetIsPerson)
    .map(
      (c) =>
        `${c.property} (${c.role}): ${c.targetLabel} [${c.targetQid}]${c.validFrom ? ` ab ${c.validFrom}` : ''}${c.validTo ? ` bis ${c.validTo}` : ''}`
    )
    .join('; ');
  return [
    `## Wikidata (CC0): ${e.label} (${e.qid})`,
    `Beschreibung: ${e.description ?? 'keine Beschreibung'}`,
    e.aliases.length > 0 ? `Aliase: ${e.aliases.slice(0, 8).join(', ')}` : null,
    e.lei ? `LEI (P1278): ${e.lei}` : null,
    e.headquartersLabel ? `Sitz: ${e.headquartersLabel}` : null,
    e.inceptionYear ? `Gründung: ${e.inceptionYear}` : null,
    e.industryLabels.length > 0 ? `Branche (P452): ${e.industryLabels.join(', ')}` : null,
    claims ? `Verbindungen: ${claims}` : null,
    `URL: ${e.entity.sourceUrl}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function collectOpenDataDossier(params: {
  env: Env;
  fetchFn: typeof fetch;
  now: () => Date;
  product: Product;
  brandTerms: string[];
  brandOwnerHint: string | null;
  storesHint: string | null;
}): Promise<CollectedOpenData> {
  const ua =
    params.env.OFF_USER_AGENT ||
    'impact-scan/0.4 (private grocery lookup; +https://github.com/impact-scan)';
  const wd = new WikidataClient(
    params.env.WIKIDATA_API_BASE_URL || 'https://www.wikidata.org/w/api.php',
    params.env.DEWIKI_API_BASE_URL || 'https://de.wikipedia.org/w/api.php',
    ua,
    params.fetchFn,
    params.now
  );
  const gleif = new GleifClient(
    params.env.GLEIF_API_BASE_URL || 'https://api.gleif.org/api/v1',
    ua,
    params.fetchFn,
    params.now
  );
  const lobby = new LobbyregisterClient(
    params.env.LOBBYREGISTER_BASE_URL || 'https://www.lobbyregister.bundestag.de',
    params.env.LOBBYREGISTER_API_KEY ?? null,
    ua,
    params.fetchFn,
    params.now
  );
  const yale = new YaleCeliClient(
    params.env.YALE_CELI_URL || undefined,
    ua,
    params.fetchFn,
    params.now
  );
  const bundestag = new BundestagDonationsClient(
    params.env.BUNDESTAG_DONATIONS_BASE_URL || undefined,
    ua,
    params.fetchFn,
    params.now
  );

  const allSources: OpenDataSourceItem[] = [];
  const seenUrls = new Set<string>();
  const addSource = (item: OpenDataSourceItem) => {
    if (!item.url || seenUrls.has(item.url)) return;
    seenUrls.add(item.url);
    allSources.push(item);
  };

  // 1. Resolve brand terms via Wikidata search (+ QID lookup fallback)
  const searchTerms = params.brandTerms.slice(0, 3);
  const [wdSearchLists, wpFallbackLists] = await Promise.all([
    Promise.all(searchTerms.map((term) => wd.searchEntities(term, 4, 'de'))),
    Promise.all(searchTerms.slice(0, 2).map((term) => wd.searchWikipediaForQids(term, 2))),
  ]);

  const candidateQids: string[] = [];
  const pushQid = (qid: string) => {
    if (/^Q\d+$/.test(qid) && !candidateQids.includes(qid)) {
      candidateQids.push(qid);
    }
  };

  for (let i = 0; i < searchTerms.length; i++) {
    const term = searchTerms[i]!;
    const hits = [...(wdSearchLists[i] ?? [])].sort(
      (a, b) => scoreSearchHit(b, term) - scoreSearchHit(a, term)
    );
    const best = hits[0];
    if (best && scoreSearchHit(best, term) >= 0) {
      pushQid(best.qid);
    }
  }
  for (const wpHits of wpFallbackLists) {
    for (const hit of wpHits.slice(0, 1)) {
      pushQid(hit.qid);
    }
  }

  // 2. Fetch full Wikidata CC0 entities for top 3 QIDs, then follow 1 hop up parent/owner (P127/P749/P176)
  const primaryEntities = (
    await Promise.all(candidateQids.slice(0, 3).map((qid) => wd.fetchRichEntity(qid)))
  ).filter((e): e is WikidataRichEntity => e !== null);

  const parentQids: string[] = [];
  for (const ent of primaryEntities) {
    for (const claim of ent.entity.claims) {
      if (claim.targetIsPerson || claim.isHistorical || claim.rank === 'deprecated') continue;
      if (!candidateQids.includes(claim.targetQid) && !parentQids.includes(claim.targetQid)) {
        parentQids.push(claim.targetQid);
      }
    }
  }

  const parentEntities = (
    await Promise.all(parentQids.slice(0, 2).map((qid) => wd.fetchRichEntity(qid)))
  ).filter((e): e is WikidataRichEntity => e !== null);

  const allEntities = [...primaryEntities, ...parentEntities];
  for (const ent of allEntities) {
    addSource({
      sourceName: 'Wikidata',
      url: ent.entity.sourceUrl,
      datasetId: ent.qid,
      documentVersion: ent.revisionId > 0 ? `rev-${ent.revisionId}` : 'latest',
      usageRestriction: 'CC0 1.0 (Wikidata strukturierte Daten)',
      approvalCategory: 'wikidata_cc0',
      summaryText: formatWikidataSummary(ent),
    });
  }

  const companyNames = Array.from(
    new Set([
      ...params.brandTerms,
      ...allEntities.map((e) => e.label),
      ...allEntities.flatMap((e) => e.aliases.slice(0, 3)),
    ])
  ).filter((n) => n.trim().length >= 2);

  const leiTargets = Array.from(
    new Set(allEntities.map((e) => e.lei).filter((l): l is string => Boolean(l)))
  ).slice(0, 2);

  const primaryQueryName = allEntities[0]?.label ?? params.brandTerms[0] ?? '';

  // 3. Fetch GLEIF (CC0), Bundestag Großspenden (official), and local-only Yale CELI & Lobbyregister in parallel.
  // Yale CELI and Lobbyregister are NEVER sent to Vertex AI (docs/phase-0-quellen.md).
  // Wikipedia: the best brand match first, then its owner.
  const articleEntities = [
    ...primaryEntities.slice(0, 1),
    ...parentEntities,
    ...primaryEntities.slice(1),
  ].slice(0, 2);
  const [gleifByLeiRes, gleifByNameRes, yaleRes, bundestagRes, lobbyRes, articles] =
    await Promise.all([
      Promise.all(leiTargets.map((lei) => gleif.fetchConsolidation(lei))),
      leiTargets.length === 0 && primaryQueryName
        ? gleif.searchByName(primaryQueryName, 2)
        : Promise.resolve([]),
      yale.findMatches(companyNames),
      bundestag.findMatches(companyNames),
      primaryQueryName ? lobby.searchByName(primaryQueryName, 2) : Promise.resolve([]),
      Promise.all(
        articleEntities.map((e) =>
          e.dewikiTitle
            ? wd.fetchWikipediaExcerpt(e.dewikiTitle, 'de')
            : e.enwikiTitle
              ? wd.fetchWikipediaExcerpt(e.enwikiTitle, 'en')
              : null
        )
      ),
    ]);

  // The excerpt goes to the model only. addSource keeps it in memory, D1 stores page and revision.
  for (const article of articles) {
    if (!article) continue;
    addSource({
      sourceName: 'Wikipedia',
      url: article.url,
      datasetId: `${article.title} (${article.lang}, Seite ${article.pageId})`,
      documentVersion: `rev-${article.revisionId}`,
      usageRestriction:
        'CC BY-SA 4.0 – nur Verweis auf Seite und Revision; kein Artikeltext kopiert',
      approvalCategory: 'wikipedia_ccbysa',
      summaryText: [
        `## Wikipedia-Auszug (nur Hinweis): ${article.title}`,
        `URL: ${article.url}`,
        article.excerpt,
      ].join('\n'),
    });
  }

  const gleifBase = (params.env.GLEIF_API_BASE_URL || 'https://api.gleif.org/api/v1').replace(
    /\/+$/,
    ''
  );
  for (const g of gleifByLeiRes) {
    if (g.status !== 'found') continue;
    const sourceUrl = `${gleifBase}/lei-records/${encodeURIComponent(g.lei)}`;
    const consolidations = g.records.map((r) =>
      r.parentName
        ? `${r.relationshipType}: ${r.parentName} (LEI ${r.parentLei}, ${r.corroborationLevel})`
        : `${r.relationshipType}: ${r.reportingExceptionReason ?? 'Ausnahme'}`
    );
    addSource({
      sourceName: 'GLEIF LEI-Register',
      url: sourceUrl,
      datasetId: g.lei,
      documentVersion: 'active',
      usageRestriction: 'CC0 1.0 (GLEIF LEI Data Terms of Use)',
      approvalCategory: 'gleif_cc0',
      summaryText: [
        `## GLEIF LEI-Register (CC0): ${g.entityName}`,
        `LEI: ${g.lei}${g.seat ? `, Sitz: ${g.seat}` : ''}`,
        consolidations.length > 0
          ? `Konsolidierung: ${consolidations.join('; ')}`
          : 'Keine Konsolidierungs-Eltern gemeldet',
        `URL: ${sourceUrl}`,
      ].join('\n'),
    });
  }
  for (const hit of gleifByNameRes) {
    addSource({
      sourceName: 'GLEIF LEI-Register',
      url: hit.sourceUrl,
      datasetId: hit.lei,
      documentVersion: hit.status,
      usageRestriction: 'CC0 1.0 (GLEIF LEI Data Terms of Use)',
      approvalCategory: 'gleif_cc0',
      summaryText: [
        `## GLEIF LEI-Register (CC0): ${hit.legalName}`,
        `LEI: ${hit.lei}${hit.seat ? `, Sitz: ${hit.seat}` : ''}`,
        `URL: ${hit.sourceUrl}`,
      ].join('\n'),
    });
  }

  // One printed paper often lists several donations, so each document becomes one source.
  const donationsByUrl = new Map<string, typeof bundestagRes.matches>();
  for (const b of bundestagRes.matches) {
    donationsByUrl.set(b.sourceUrl, [...(donationsByUrl.get(b.sourceUrl) ?? []), b]);
  }
  for (const [url, donations] of donationsByUrl) {
    const b = donations[0]!;
    addSource({
      sourceName: 'Deutscher Bundestag – Großspenden',
      url,
      datasetId: b.drucksache ?? String(b.year),
      documentVersion: String(b.year),
      publishedAt: b.publishedOn ? `${b.publishedOn}T00:00:00Z` : null,
      usageRestriction: 'Deutscher Bundestag – veröffentlichte Parteispenden (§ 25 Abs. 3 PartG)',
      approvalCategory: 'bundestag_official',
      summaryText: [
        `## Deutscher Bundestag – Großspenden (§ 25 Abs. 3 PartG)`,
        ...donations.map(
          (d) =>
            `Spender: ${d.donorName} | Partei: ${d.party} | Betrag: ${(d.amountCents / 100).toFixed(2)} EUR | Datum: ${d.donatedOn ?? 'unbekannt'}${d.drucksache ? ` | ${d.drucksache}` : ''}`
        ),
        `URL: ${url}`,
      ].join('\n'),
    });
  }
  if (bundestagRes.matches.length === 0 && bundestagRes.sourceUrls[0]) {
    addSource({
      sourceName: 'Deutscher Bundestag – Großspenden',
      url: bundestagRes.sourceUrls[0],
      datasetId: bundestagRes.checkedYears.join(','),
      documentVersion: String(bundestagRes.checkedYears[0] ?? ''),
      usageRestriction: 'Deutscher Bundestag – veröffentlichte Parteispenden (§ 25 Abs. 3 PartG)',
      approvalCategory: 'bundestag_official',
      summaryText: [
        `## Deutscher Bundestag – Großspenden`,
        `Geprüfte Jahre (${bundestagRes.checkedYears.join(', ')}): kein direkter Namens-Treffer für das Unternehmen.`,
        `URL: ${bundestagRes.sourceUrls[0]}`,
      ].join('\n'),
    });
  }

  // Local-only sources: tracked for evidence metadata and deterministic local matching,
  // explicitly marked unapproved_external so VertexCompanyAnalyzer never transmits them to AI.
  for (const y of yaleRes) {
    addSource({
      sourceName: 'Yale CELI Russia List',
      url: y.sourceUrl,
      datasetId: y.companyName,
      documentVersion: y.grade,
      usageRestriction: 'Öffentliche Forschungsliste (Yale Chief Executive Leadership Institute)',
      approvalCategory: 'unapproved_external',
    });
  }

  for (const l of lobbyRes) {
    addSource({
      sourceName: 'Lobbyregister beim Deutschen Bundestag',
      url: l.sourceUrl,
      datasetId: l.registerNumber,
      documentVersion: `v${l.version}`,
      usageRestriction: '§ 4 LobbyRG – nur gezielter Verweis auf Organisation und Vorhaben',
      approvalCategory: 'unapproved_external',
    });
  }

  const approvedSources = allSources.filter(isAiApprovedSource);
  const dossierText = approvedSources
    .map((s) => s.summaryText ?? `- ${s.sourceName}: ${s.url}`)
    .join('\n\n');

  const dossier: CompanyResearchDossier = {
    gtin: params.product.gtin,
    productName: params.product.name,
    brandText:
      params.product.productType === 'book'
        ? `Verlag / Imprint: ${params.product.brandText}`
        : params.product.brandText,
    brandOwnerHint: params.brandOwnerHint,
    storesHint: params.storesHint,
    dossierText,
    sources: approvedSources,
  };

  return {
    entities: allEntities,
    dossier,
    approvedSources,
    allSources,
    localSignals: {
      yaleMatches: yaleRes,
      lobbyMatches: lobbyRes,
    },
  };
}
