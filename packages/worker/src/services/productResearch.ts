import type {
  Actor,
  AnalyzedActor,
  AnalyzedFinding,
  CompanyAnalysisOutput,
  Product,
} from '@impact-scan/shared';
import { parseVertexConfig } from '../ai/vertexAuth.js';
import {
  VertexCompanyAnalyzer,
  type CompanyResearchDossier,
  type OpenDataSourceItem,
} from '../ai/vertexCompanyAnalyzer.js';
import { AiUsageRepository } from '../db/aiUsage.js';
import { publishVersion } from '../db/repository.js';
import { addDaysIso, slugId, UPDATE_EXISTING_EVIDENCE } from '../db/researchUtils.js';
import type { Env, WorkerDeps } from '../types.js';
import { BundestagDonationsClient } from './bundestagDonationsClient.js';
import { GleifClient } from './gleifClient.js';
import { LobbyregisterClient } from './lobbyregisterClient.js';
import {
  WikidataClient,
  type WikidataRichEntity,
  type WikidataSearchHit,
  type WikipediaExcerpt,
} from './wikidataClient.js';
import { normalizeCompanyName, YaleCeliClient } from './yaleCeliClient.js';

export interface ProductResearchOutcome {
  ran: boolean;
  reusedCachedActor: boolean;
  actorId: string | null;
  findingsCount: number;
  sourcesChecked: number;
  status: 'completed' | 'reused' | 'skipped' | 'quota_exceeded' | 'failed';
  message: string;
  errorCode: string | null;
}

const SKIP_WIKIDATA_DESC_RE =
  /\b(?:familienname|vorname|nachname|family name|given name|surname|disambiguation|begriffskl[äa]rung|android|radsport|fu[ßs]ball|sport|verein|club|band|album|song|film|gemeinde|stadt|dorf|ortsteil|landkreis|museum|orchester|philharmonie)\b/i;

const PREFER_WIKIDATA_DESC_RE =
  /\b(?:unternehmen|konzern|marke|hersteller|einzelhandel|lebensmittel|supermarkt|handelsunternehmen|gesellschaft|holding|brauerei|molkerei|b[äa]ckerei|company|corporation|multinational|brand|conglomerate|manufacturer|retailer|supermarket|food|chocolate|snack|beverage)\b/i;

function scoreSearchHit(hit: WikidataSearchHit, query: string): number {
  const desc = hit.description.toLowerCase();
  let score = 0;
  if (normalizeCompanyName(hit.label) === normalizeCompanyName(query)) score += 3;
  if (PREFER_WIKIDATA_DESC_RE.test(desc)) score += 6;
  if (SKIP_WIKIDATA_DESC_RE.test(desc)) score -= 8;
  return score;
}

export function splitBrandTerms(
  brandText: string | null,
  brandOwnerHint?: string | null,
  storesHint?: string | null
): string[] {
  const raw: string[] = [];
  for (const field of [brandOwnerHint, brandText, storesHint]) {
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

function parseLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function stableActorId(actor: AnalyzedActor): string {
  const qid = actor.wikidataQid?.trim().toUpperCase();
  if (qid && /^Q\d+$/.test(qid)) return `actor-wd-${qid.toLowerCase()}`;
  const lei = actor.lei?.trim().toUpperCase();
  if (lei && /^[A-Z0-9]{20}$/.test(lei)) return `actor-lei-${lei.toLowerCase()}`;
  return `actor-auto-${slugId(actor.name)}`;
}

function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const full = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (full) return `${full[1]}T00:00:00Z`;
  const year = /^(\d{4})$/.exec(trimmed);
  if (year) return `${year[1]}-01-01T00:00:00Z`;
  return null;
}

function buildDossierSummary(params: {
  entities: WikidataRichEntity[];
  wikiExcerpts: WikipediaExcerpt[];
  gleifRecords: Array<{
    lei: string;
    entityName: string;
    seat: string | null;
    consolidations: string[];
    sourceUrl: string;
  }>;
  yaleMatches: Array<{
    companyName: string;
    grade: string;
    category: string;
    action: string;
    industry: string;
    country: string;
    sourceUrl: string;
  }>;
  bundestagMatches: Array<{
    party: string;
    amountCents: number;
    donorName: string;
    donatedOn: string | null;
    drucksache: string | null;
    sourceUrl: string;
  }>;
  bundestagCheckedYears: number[];
  lobbyMatches: Array<{
    registerNumber: string;
    organizationName: string;
    active: boolean;
    regulatoryProjects: string[];
    sourceUrl: string;
  }>;
}): string {
  const sections: string[] = [];

  if (params.entities.length > 0) {
    sections.push(
      '## Wikidata-Entitäten\n' +
        params.entities
          .map((e) => {
            const claims = e.entity.claims
              .map((c) => `${c.property} (${c.role}): ${c.targetLabel} [${c.targetQid}]${c.validFrom ? ` ab ${c.validFrom}` : ''}${c.validTo ? ` bis ${c.validTo}` : ''}`)
              .join('; ');
            return [
              `- ${e.label} (${e.qid}) — ${e.description ?? 'keine Beschreibung'}`,
              e.aliases.length > 0 ? `  Aliase: ${e.aliases.slice(0, 8).join(', ')}` : null,
              e.lei ? `  LEI (P1278): ${e.lei}` : null,
              e.headquartersLabel ? `  Sitz: ${e.headquartersLabel}` : null,
              e.inceptionYear ? `  Gründung: ${e.inceptionYear}` : null,
              e.industryLabels.length > 0 ? `  Branche (P452): ${e.industryLabels.join(', ')}` : null,
              claims ? `  Verbindungen: ${claims}` : null,
              `  URL: ${e.entity.sourceUrl}`,
            ]
              .filter(Boolean)
              .join('\n');
          })
          .join('\n')
    );
  }

  if (params.gleifRecords.length > 0) {
    sections.push(
      '## GLEIF LEI-Register\n' +
        params.gleifRecords
          .map(
            (g) =>
              `- ${g.entityName} (LEI: ${g.lei}${g.seat ? `, Sitz: ${g.seat}` : ''})\n  ${
                g.consolidations.length > 0 ? g.consolidations.join('; ') : 'Keine Konsolidierungs-Eltern gemeldet'
              }\n  URL: ${g.sourceUrl}`
          )
          .join('\n')
    );
  }

  if (params.yaleMatches.length > 0) {
    sections.push(
      '## Yale CELI Russia Corporate List (Treffer)\n' +
        params.yaleMatches
          .map(
            (y) =>
              `- Firma: ${y.companyName} | Einstufung: ${y.category} | Branche: ${y.industry} | Land: ${y.country}\n  Statusbeschreibung: ${y.action}\n  URL: ${y.sourceUrl}`
          )
          .join('\n')
    );
  } else {
    sections.push('## Yale CELI Russia Corporate List\n- Keine passenden Treffer in der Yale-CELI-Liste gefunden.');
  }

  if (params.bundestagMatches.length > 0) {
    sections.push(
      `## Deutscher Bundestag – Großspenden (geprüfte Jahre: ${params.bundestagCheckedYears.join(', ')})\n` +
        params.bundestagMatches
          .map(
            (b) =>
              `- Spender: ${b.donorName} | Partei: ${b.party} | Betrag: ${(b.amountCents / 100).toFixed(2)} EUR | Datum: ${b.donatedOn ?? 'unbekannt'}${
                b.drucksache ? ` | ${b.drucksache}` : ''
              }\n  URL: ${b.sourceUrl}`
          )
          .join('\n')
    );
  } else if (params.bundestagCheckedYears.length > 0) {
    sections.push(
      `## Deutscher Bundestag – Großspenden\n- Geprüfte Jahre (${params.bundestagCheckedYears.join(', ')}): kein direkter Namens-Treffer für das Unternehmen.`
    );
  }

  if (params.lobbyMatches.length > 0) {
    sections.push(
      '## Lobbyregister beim Deutschen Bundestag\n' +
        params.lobbyMatches
          .map(
            (l) =>
              `- ${l.organizationName} (${l.registerNumber}, ${l.active ? 'aktiv' : 'inaktiv'})${
                l.regulatoryProjects.length > 0
                  ? ` | Vorhaben: ${l.regulatoryProjects.slice(0, 4).join('; ')}`
                  : ''
              }\n  URL: ${l.sourceUrl}`
          )
          .join('\n')
    );
  }

  for (const wp of params.wikiExcerpts) {
    sections.push(
      `## Wikipedia (${wp.lang}): ${wp.title}\nURL: ${wp.url}\n${wp.excerpt}`
    );
  }

  return sections.join('\n\n');
}

function mapFindingToEventColumns(finding: AnalyzedFinding, nowIso: string): {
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
} {
  const ownerPrefix = finding.isOwnerAct ? 'owner_' : '';
  const occurred = normalizeIsoDate(finding.occurredOn);
  const start = normalizeIsoDate(finding.periodStart);
  const end = normalizeIsoDate(finding.periodEnd);

  if (finding.kind === 'topic_russia_war') {
    return {
      category: 'other',
      eventType: `${ownerPrefix}support:russia_war`,
      proceduralStatus:
        finding.proceduralStatus === 'allegation' ? 'allegation' : 'official_disclosure',
      occurredOn: null,
      periodStart: start ?? occurred ?? '2022-02-24T00:00:00Z',
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'topic_petro') {
    return {
      category: 'other',
      eventType: `${ownerPrefix}support:petro`,
      proceduralStatus:
        finding.proceduralStatus === 'allegation' ? 'allegation' : 'official_disclosure',
      occurredOn: null,
      periodStart: start ?? occurred ?? '2000-01-01T00:00:00Z',
      periodEnd: end,
      donationJson: null,
    };
  }
  if (finding.kind === 'political_donation' || (finding.kind === 'topic_far_right' && finding.donationRecipient)) {
    const donorKind =
      finding.donorKind ?? (finding.isOwnerAct ? 'private_individual' : 'legal_entity');
    const donationJson =
      finding.donationRecipient && finding.donationAmountCents !== null
        ? JSON.stringify({
            amountCents: finding.donationAmountCents,
            currency: 'EUR',
            recipient: finding.donationRecipient,
            reportType: 'single_major_donation',
            sourceKey: `auto-${slugId(finding.sourceUrl).slice(0, 24)}-${slugId(finding.title).slice(0, 20)}`,
            donorKind,
          })
        : null;
    if (donationJson) {
      return {
        category: 'political_donation',
        eventType: finding.isOwnerAct ? 'owner_donation' : 'corporate_donation',
        proceduralStatus:
          finding.proceduralStatus === 'allegation' ? 'allegation' : 'official_disclosure',
        occurredOn: occurred ?? start ?? nowIso,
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
      proceduralStatus:
        finding.proceduralStatus === 'allegation' ? 'allegation' : 'official_disclosure',
      occurredOn: null,
      periodStart: start ?? occurred ?? nowIso,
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

/**
 * End-to-end automated research pipeline (Way A + Way B):
 * 1. Fetches freely available public data directly (Wikidata, Wikipedia, GLEIF, Yale CELI,
 *    Deutscher Bundestag Großspenden, Lobbyregister).
 * 2. Passes the collected open-source dossier to the configured Vertex AI Gemini model for
 *    strict schema-validated extraction with URL grounding.
 * 3. Atomically persists actors, links, relationships, events, evidence, check records, and
 *    snapshot version bump into D1.
 */
export class ProductResearchService {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(
    private readonly env: Env,
    private readonly deps: WorkerDeps = {}
  ) {
    this.fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    this.now = deps.now ?? (() => new Date());
  }

  resolveAnalyzer(): VertexCompanyAnalyzer | null {
    if (this.deps.vertexCompanyAnalyzer) return this.deps.vertexCompanyAnalyzer;
    const config = parseVertexConfig(this.env);
    if (!config) return null;
    return new VertexCompanyAnalyzer(config, this.fetchFn, this.now);
  }

  /**
   * Checks if any brand term already matches an actor that was recently researched via the
   * automated open-data + Gemini pipeline, avoiding duplicate API/Gemini calls for sibling products.
   */
  private async findCachedActorForBrand(
    brandTerms: string[],
    nowMs: number
  ): Promise<Actor | null> {
    if (brandTerms.length === 0) return null;
    const normalizedTerms = new Set(
      brandTerms.map(normalizeCompanyName).filter((t) => t.length >= 3)
    );
    if (normalizedTerms.size === 0) return null;

    const cutoffIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const res = await this.env.DB.prepare(
      `SELECT DISTINCT a.id, a.kind, a.name, a.legal_form, a.seat, a.company_size, a.external_ids_json, a.aliases_json
       FROM actors a
       JOIN research_jobs rj ON rj.actor_id = a.id
       WHERE rj.status = 'completed' AND rj.updated_at >= ?`
    )
      .bind(cutoffIso)
      .all<Record<string, unknown>>();

    for (const r of res.results ?? []) {
      const name = String(r.name);
      let aliases: string[] = [];
      let externalIds: Record<string, string> = {};
      try {
        aliases = JSON.parse(String(r.aliases_json ?? '[]')) as string[];
        externalIds = JSON.parse(String(r.external_ids_json ?? '{}')) as Record<string, string>;
      } catch {
        // ignore malformed json
      }
      const actorNames = [name, ...aliases].map(normalizeCompanyName).filter((t) => t.length >= 3);
      if (actorNames.some((n) => normalizedTerms.has(n))) {
        return {
          id: String(r.id),
          kind: r.kind as Actor['kind'],
          name,
          legalForm: (r.legal_form as string | null) ?? null,
          seat: (r.seat as string | null) ?? null,
          companySize: (r.company_size as Actor['companySize']) ?? 'unknown',
          externalIds,
          aliases,
        };
      }
    }
    return null;
  }

  async researchProduct(params: {
    product: Product;
    brandOwnerHint?: string | null;
    storesHint?: string | null;
    scanId?: string | null;
    forceRefresh?: boolean;
  }): Promise<ProductResearchOutcome> {
    const analyzer = this.resolveAnalyzer();
    if (!analyzer) {
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'skipped',
        message: 'Vertex AI ist nicht konfiguriert.',
        errorCode: 'vertex_not_configured',
      };
    }

    const brandTerms = splitBrandTerms(
      params.product.brandText,
      params.brandOwnerHint,
      params.storesHint
    );
    if (brandTerms.length === 0) {
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'skipped',
        message: 'Keine Marken- oder Firmenangabe am Produkt vorhanden.',
        errorCode: 'missing_brand_text',
      };
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    // Reuse an already-researched actor when scanning sibling products of the same brand/company
    if (!params.forceRefresh) {
      const cachedActor = await this.findCachedActorForBrand(brandTerms, nowDate.getTime());
      if (cachedActor) {
        await this.linkProductToExistingActor(params.product, cachedActor, nowIso);
        return {
          ran: true,
          reusedCachedActor: true,
          actorId: cachedActor.id,
          findingsCount: 0,
          sourcesChecked: 0,
          status: 'reused',
          message: `Bereits recherchierte Firma „${cachedActor.name}“ verknüpft.`,
          errorCode: null,
        };
      }
    }

    // Reserve daily AI quota atomically BEFORE calling external sources + Vertex AI
    const aiUsage = new AiUsageRepository(this.env.DB);
    const dailyLimit = parseLimit(this.env.AI_DOC_DAILY_LIMIT, 100);
    const slot = await aiUsage.reserveDailySlot('document_extraction', dailyLimit, nowDate);
    const requestId = `auto-research-${params.product.gtin}-${crypto.randomUUID().slice(0, 8)}`;

    if (!slot.allowed) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId,
        scanId: params.scanId ?? null,
        model: analyzer.config.ocrModel,
        location: analyzer.config.location,
        status: 'quota_exceeded',
        attempt: 1,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: 0,
        errorCode: 'doc_quota_exceeded',
        nowIso,
      });
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'quota_exceeded',
        message: 'Tageskontingent für automatische KI-Quellenauswertung ausgeschöpft.',
        errorCode: 'doc_quota_exceeded',
      };
    }

    // STEP 1 (Way A): Fetch freely available open data directly
    const dossier = await this.collectOpenDataDossier({
      product: params.product,
      brandTerms,
      brandOwnerHint: params.brandOwnerHint ?? null,
      storesHint: params.storesHint ?? null,
    });

    if (dossier.sources.length === 0) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId,
        scanId: params.scanId ?? null,
        model: analyzer.config.ocrModel,
        location: analyzer.config.location,
        status: 'failed',
        attempt: 1,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: 0,
        errorCode: 'no_open_sources_found',
        nowIso: this.now().toISOString(),
      });
      return {
        ran: true,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'completed',
        message: 'Keine passenden Einträge in den offenen Quellen gefunden.',
        errorCode: null,
      };
    }

    // STEP 2 (Way B): Pass freely available data to connected Gemini model for structured evaluation
    const aiRes = await analyzer.analyzeOpenSources(dossier);
    const doneIso = this.now().toISOString();

    if (!aiRes.ok) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId,
        scanId: params.scanId ?? null,
        model: analyzer.config.ocrModel,
        location: analyzer.config.location,
        status: aiRes.errorCode === 'vertex_timeout' ? 'timeout' : 'failed',
        attempt: 1,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: aiRes.latencyMs,
        errorCode: aiRes.errorCode,
        nowIso: doneIso,
      });
      return {
        ran: true,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: dossier.sources.length,
        status: 'failed',
        message: aiRes.message,
        errorCode: aiRes.errorCode,
      };
    }

    await aiUsage.recordAttempt({
      id: crypto.randomUUID(),
      usageDate: slot.usageDate,
      feature: 'document_extraction',
      requestId,
      scanId: params.scanId ?? null,
      model: aiRes.usage.model,
      location: analyzer.config.location,
      status: 'succeeded',
      attempt: 1,
      promptTokens: aiRes.usage.promptTokens,
      outputTokens: aiRes.usage.outputTokens,
      thoughtsTokens: aiRes.usage.thoughtsTokens,
      estimatedCostMicroUsd: aiRes.usage.estimatedCostMicroUsd,
      latencyMs: aiRes.usage.latencyMs,
      errorCode: null,
      nowIso: doneIso,
    });

    // STEP 3: Atomically persist evaluated actors, links, events, and evidence into D1
    const persisted = await this.persistAnalysis({
      product: params.product,
      dossier,
      analysis: aiRes.analysis,
      nowIso: doneIso,
    });

    return {
      ran: true,
      reusedCachedActor: false,
      actorId: persisted.brandActorId,
      findingsCount: persisted.findingsCount,
      sourcesChecked: dossier.sources.length,
      status: 'completed',
      message: persisted.brandActorName
        ? `${persisted.brandActorName}: ${persisted.findingsCount} Hinweis(e)/Befund(e) aus ${dossier.sources.length} offenen Quellen ausgewertet.`
        : `Aus ${dossier.sources.length} offenen Quellen konnte noch keine Firma eindeutig zugeordnet werden.`,
      errorCode: null,
    };
  }

  private async collectOpenDataDossier(params: {
    product: Product;
    brandTerms: string[];
    brandOwnerHint: string | null;
    storesHint: string | null;
  }): Promise<CompanyResearchDossier> {
    const ua =
      this.env.OFF_USER_AGENT ||
      'impact-scan/0.4 (private grocery lookup; +https://github.com/impact-scan)';
    const wd = new WikidataClient(
      this.env.WIKIDATA_API_BASE_URL || 'https://www.wikidata.org/w/api.php',
      this.env.DEWIKI_API_BASE_URL || 'https://de.wikipedia.org/w/api.php',
      ua,
      this.fetchFn,
      this.now
    );
    const gleif = new GleifClient(
      this.env.GLEIF_API_BASE_URL || 'https://api.gleif.org/api/v1',
      ua,
      this.fetchFn,
      this.now
    );
    const lobby = new LobbyregisterClient(
      this.env.LOBBYREGISTER_BASE_URL || 'https://www.lobbyregister.bundestag.de',
      this.env.LOBBYREGISTER_API_KEY ?? null,
      ua,
      this.fetchFn,
      this.now
    );
    const yale = new YaleCeliClient(
      this.env.YALE_CELI_URL || undefined,
      ua,
      this.fetchFn,
      this.now
    );
    const bundestag = new BundestagDonationsClient(
      this.env.BUNDESTAG_DONATIONS_BASE_URL || undefined,
      ua,
      this.fetchFn,
      this.now
    );

    const sources: OpenDataSourceItem[] = [];
    const seenUrls = new Set<string>();
    const addSource = (item: OpenDataSourceItem) => {
      if (!item.url || seenUrls.has(item.url)) return;
      seenUrls.add(item.url);
      sources.push(item);
    };

    // 1. Resolve brand terms via Wikidata search (+ German Wikipedia search fallback)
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

    // 2. Fetch full Wikidata entities for top 3 QIDs, then follow 1 hop up parent/owner (P127/P749/P176)
    const primaryEntities = (
      await Promise.all(candidateQids.slice(0, 3).map((qid) => wd.fetchRichEntity(qid)))
    ).filter((e): e is WikidataRichEntity => e !== null);

    const parentQids: string[] = [];
    for (const ent of primaryEntities) {
      for (const claim of ent.entity.claims) {
        if (claim.isHistorical || claim.rank === 'deprecated') continue;
        if (
          !candidateQids.includes(claim.targetQid) &&
          !parentQids.includes(claim.targetQid)
        ) {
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
      });
    }

    // Collect normalized company names for Yale CELI, Bundestag, GLEIF, Lobbyregister
    const companyNames = Array.from(
      new Set([
        ...params.brandTerms,
        ...allEntities.map((e) => e.label),
        ...allEntities.flatMap((e) => e.aliases.slice(0, 3)),
      ])
    ).filter((n) => n.trim().length >= 2);

    const wikiTargets: Array<{ title: string; lang: 'de' | 'en' }> = [];
    for (const ent of allEntities) {
      if (ent.dewikiTitle && !wikiTargets.some((w) => w.title === ent.dewikiTitle && w.lang === 'de')) {
        wikiTargets.push({ title: ent.dewikiTitle, lang: 'de' });
      } else if (
        ent.enwikiTitle &&
        !wikiTargets.some((w) => w.title === ent.enwikiTitle && w.lang === 'en')
      ) {
        wikiTargets.push({ title: ent.enwikiTitle, lang: 'en' });
      }
      if (wikiTargets.length >= 2) break;
    }

    const leiTargets = Array.from(
      new Set(allEntities.map((e) => e.lei).filter((l): l is string => Boolean(l)))
    ).slice(0, 2);

    const primaryQueryName = allEntities[0]?.label ?? params.brandTerms[0] ?? '';

    // 3. Fetch Wikipedia excerpts, GLEIF, Yale CELI, Bundestag Großspenden, and Lobbyregister in parallel!
    const [wikiRes, gleifByLeiRes, gleifByNameRes, yaleRes, bundestagRes, lobbyRes] =
      await Promise.all([
        Promise.all(wikiTargets.map((w) => wd.fetchWikipediaExcerpt(w.title, w.lang))),
        Promise.all(leiTargets.map((lei) => gleif.fetchConsolidation(lei))),
        leiTargets.length === 0 && primaryQueryName
          ? gleif.searchByName(primaryQueryName, 2)
          : Promise.resolve([]),
        yale.findMatches(companyNames),
        bundestag.findMatches(companyNames),
        primaryQueryName ? lobby.searchByName(primaryQueryName, 2) : Promise.resolve([]),
      ]);

    const wikiExcerpts = wikiRes.filter((w): w is WikipediaExcerpt => w !== null);
    for (const wp of wikiExcerpts) {
      addSource({
        sourceName: wp.lang === 'de' ? 'Wikipedia (de)' : 'Wikipedia (en)',
        url: wp.url,
        datasetId: String(wp.pageId),
        documentVersion: `rev-${wp.revisionId}`,
        usageRestriction: 'Nur Verweis auf Seiten-ID und Revision; kein Artikeltext gespeichert (CC BY-SA 4.0)',
      });
    }

    const gleifRecords: Array<{
      lei: string;
      entityName: string;
      seat: string | null;
      consolidations: string[];
      sourceUrl: string;
    }> = [];
    const gleifBase = (this.env.GLEIF_API_BASE_URL || 'https://api.gleif.org/api/v1').replace(/\/+$/, '');
    for (const g of gleifByLeiRes) {
      if (g.status !== 'found') continue;
      const sourceUrl = `${gleifBase}/lei-records/${encodeURIComponent(g.lei)}`;
      gleifRecords.push({
        lei: g.lei,
        entityName: g.entityName,
        seat: g.seat,
        consolidations: g.records.map((r) =>
          r.parentName
            ? `${r.relationshipType}: ${r.parentName} (LEI ${r.parentLei}, ${r.corroborationLevel})`
            : `${r.relationshipType}: ${r.reportingExceptionReason ?? 'Ausnahme'}`
        ),
        sourceUrl,
      });
      addSource({
        sourceName: 'GLEIF LEI-Register',
        url: sourceUrl,
        datasetId: g.lei,
        documentVersion: 'active',
        usageRestriction: 'CC0 1.0 (GLEIF LEI Data Terms of Use)',
      });
    }
    for (const hit of gleifByNameRes) {
      gleifRecords.push({
        lei: hit.lei,
        entityName: hit.legalName,
        seat: hit.seat,
        consolidations: [],
        sourceUrl: hit.sourceUrl,
      });
      addSource({
        sourceName: 'GLEIF LEI-Register',
        url: hit.sourceUrl,
        datasetId: hit.lei,
        documentVersion: hit.status,
        usageRestriction: 'CC0 1.0 (GLEIF LEI Data Terms of Use)',
      });
    }

    for (const y of yaleRes) {
      addSource({
        sourceName: 'Yale CELI Russia List',
        url: y.sourceUrl,
        datasetId: y.companyName,
        documentVersion: y.grade,
        usageRestriction: 'Öffentliche Forschungsliste (Yale Chief Executive Leadership Institute)',
      });
    }

    for (const b of bundestagRes.matches) {
      addSource({
        sourceName: 'Deutscher Bundestag – Großspenden',
        url: b.sourceUrl,
        datasetId: b.drucksache ?? String(b.year),
        documentVersion: String(b.year),
        publishedAt: b.publishedOn ? `${b.publishedOn}T00:00:00Z` : null,
        usageRestriction: 'Deutscher Bundestag – veröffentlichte Parteispenden (§ 25 Abs. 3 PartG)',
      });
    }
    if (bundestagRes.matches.length === 0 && bundestagRes.sourceUrls[0]) {
      addSource({
        sourceName: 'Deutscher Bundestag – Großspenden',
        url: bundestagRes.sourceUrls[0],
        datasetId: bundestagRes.checkedYears.join(','),
        documentVersion: String(bundestagRes.checkedYears[0] ?? ''),
        usageRestriction: 'Deutscher Bundestag – veröffentlichte Parteispenden (§ 25 Abs. 3 PartG)',
      });
    }

    for (const l of lobbyRes) {
      addSource({
        sourceName: 'Lobbyregister beim Deutschen Bundestag',
        url: l.sourceUrl,
        datasetId: l.registerNumber,
        documentVersion: `v${l.version}`,
        usageRestriction: '§ 4 LobbyRG – nur gezielter Verweis auf Organisation und Vorhaben',
      });
    }

    const dossierText = buildDossierSummary({
      entities: allEntities,
      wikiExcerpts,
      gleifRecords,
      yaleMatches: yaleRes,
      bundestagMatches: bundestagRes.matches,
      bundestagCheckedYears: bundestagRes.checkedYears,
      lobbyMatches: lobbyRes,
    });

    return {
      gtin: params.product.gtin,
      productName: params.product.name,
      brandText: params.product.brandText,
      brandOwnerHint: params.brandOwnerHint,
      storesHint: params.storesHint,
      dossierText,
      sources,
    };
  }

  private async linkProductToExistingActor(
    product: Product,
    actor: Actor,
    nowIso: string
  ): Promise<void> {
    const recheckBy = addDaysIso(nowIso, 30);
    const linkId = `pal-auto-${product.gtin}-${slugId(actor.id)}`;
    const evId = `ev-ai-reuse-${product.gtin}-${slugId(actor.id)}`;

    await this.env.DB.batch([
      this.env.DB.prepare(
        `INSERT INTO evidence
         (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
         VALUES (?, 'Automatisierte Marken-Zuordnung', ?, NULL, ?, ?, NULL, ?, 'Automatische Zuordnung zu bereits recherchiertem Unternehmen; manuell korrigierbar.', NULL, ?)
         ${UPDATE_EXISTING_EVIDENCE}`
      ).bind(
        evId,
        product.gtin,
        nowIso.slice(0, 10),
        `Marke „${product.brandText ?? product.name}“ dem bereits geprüften Unternehmen „${actor.name}“ zugeordnet.`,
        nowIso,
        nowIso
      ),
      this.env.DB.prepare(
        `INSERT INTO product_actor_links
         (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
         VALUES (?, ?, NULL, ?, 'brand_owned_by', NULL, NULL, ?, ?, 'confirmed', ?)
         ON CONFLICT(id) DO UPDATE SET
           checked_at = excluded.checked_at,
           recheck_by = excluded.recheck_by`
      ).bind(linkId, product.id, actor.id, nowIso, recheckBy, nowIso),
      this.env.DB.prepare(
        `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
         VALUES ('product_actor_link', ?, ?, 'supports')`
      ).bind(linkId, evId),
      publishVersion(this.env.DB, nowIso),
    ]);
  }

  private async persistAnalysis(params: {
    product: Product;
    dossier: CompanyResearchDossier;
    analysis: CompanyAnalysisOutput;
    nowIso: string;
  }): Promise<{ brandActorId: string | null; brandActorName: string | null; findingsCount: number }> {
    const { product, dossier, analysis, nowIso } = params;
    if (!analysis.brandOwner) {
      return { brandActorId: null, brandActorName: null, findingsCount: 0 };
    }

    const recheckBy = addDaysIso(nowIso, 30);
    const brandOwner = analysis.brandOwner;
    const brandActorId = stableActorId(brandOwner);
    const statements: D1PreparedStatement[] = [];

    const upsertActorStmt = (actor: AnalyzedActor, actorId: string) => {
      const extIds: Record<string, string> = {};
      if (actor.wikidataQid && /^Q\d+$/i.test(actor.wikidataQid.trim())) {
        extIds.wikidata_qid = actor.wikidataQid.trim().toUpperCase();
      }
      if (actor.lei && /^[A-Z0-9]{20}$/i.test(actor.lei.trim())) {
        extIds.lei = actor.lei.trim().toUpperCase();
      }
      const brandAliases = Array.from(
        new Set([
          ...actor.aliases.map((a) => a.trim()).filter(Boolean),
          ...(actorId === brandActorId ? splitBrandTerms(product.brandText) : []),
        ])
      ).slice(0, 15);

      return this.env.DB.prepare(
        `INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           legal_form = COALESCE(excluded.legal_form, actors.legal_form),
           seat = COALESCE(excluded.seat, actors.seat),
           company_size = CASE WHEN excluded.company_size <> 'unknown' THEN excluded.company_size ELSE actors.company_size END,
           external_ids_json = json_patch(actors.external_ids_json, excluded.external_ids_json),
           aliases_json = excluded.aliases_json,
           updated_at = excluded.updated_at`
      ).bind(
        actorId,
        actor.kind,
        actor.name.trim(),
        actor.legalForm?.trim() || null,
        actor.seat?.trim() || null,
        actor.companySize,
        JSON.stringify(extIds),
        JSON.stringify(brandAliases),
        nowIso,
        nowIso
      );
    };

    statements.push(upsertActorStmt(brandOwner, brandActorId));

    // Persist fetched open-data sources as transparent evidence records
    const evidenceIdByUrl = new Map<string, string>();
    for (let i = 0; i < dossier.sources.length; i++) {
      const src = dossier.sources[i]!;
      const evId = `ev-open-${slugId(src.sourceName).slice(0, 14)}-${slugId(src.datasetId ?? src.url).slice(0, 28)}`;
      evidenceIdByUrl.set(src.url, evId);
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
        ).bind(
          evId,
          src.sourceName,
          src.datasetId ?? null,
          src.url,
          src.documentVersion ?? nowIso.slice(0, 10),
          `${src.sourceName}: ${src.datasetId ?? src.url}`,
          src.publishedAt ?? null,
          nowIso,
          src.usageRestriction,
          nowIso
        )
      );
    }

    // Synthesis evidence record for high-confidence automated brand-to-company assignment
    // (clearly labeled as automated Gemini evaluation of open sources; manually reviewable/disputable)
    const linkEvId = `ev-ai-link-${product.gtin}-${slugId(brandActorId).slice(0, 24)}`;
    const primaryOpenUrl =
      dossier.sources.find((s) => s.sourceName === 'GLEIF LEI-Register')?.url ??
      dossier.sources.find((s) => s.sourceName === 'Yale CELI Russia List')?.url ??
      null;

    statements.push(
      this.env.DB.prepare(
        `INSERT INTO evidence
         (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
         VALUES (?, 'KI-gestützte Quellenauswertung (Gemini)', ?, ?, ?, ?, NULL, ?, 'Automatische Auswertung frei verfügbarer offener Quellen; kann in den Details korrigiert werden.', NULL, ?)
         ${UPDATE_EXISTING_EVIDENCE}`
      ).bind(
        linkEvId,
        product.gtin,
        primaryOpenUrl,
        nowIso.slice(0, 10),
        `Markenzuordnung für „${product.name}“ (${brandOwner.name}, Konfidenz: ${brandOwner.linkConfidence}). Einzelquellen siehe verknüpfte Belege.`,
        nowIso,
        nowIso
      )
    );

    const linkId = `pal-auto-${product.gtin}-${slugId(brandActorId).slice(0, 24)}`;
    const linkStatus = brandOwner.linkConfidence === 'high' ? 'confirmed' : 'candidate';
    statements.push(
      this.env.DB.prepare(
        `INSERT INTO product_actor_links
         (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
         VALUES (?, ?, NULL, ?, 'brand_owned_by', NULL, NULL, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           checked_at = excluded.checked_at,
           recheck_by = excluded.recheck_by,
           evidence_status = CASE
             WHEN product_actor_links.evidence_status IN ('disputed', 'revoked') THEN product_actor_links.evidence_status
             ELSE excluded.evidence_status
           END`
      ).bind(linkId, product.id, brandActorId, nowIso, recheckBy, linkStatus, nowIso),
      this.env.DB.prepare(
        `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
         VALUES ('product_actor_link', ?, ?, 'supports')`
      ).bind(linkId, linkEvId)
    );

    // Also attach all open-source evidence records (Wikidata/Wikipedia/GLEIF) to the link for full transparency
    for (const src of dossier.sources) {
      if (
        src.sourceName === 'Wikidata' ||
        src.sourceName.startsWith('Wikipedia') ||
        src.sourceName === 'GLEIF LEI-Register'
      ) {
        const evId = evidenceIdByUrl.get(src.url);
        if (evId) {
          statements.push(
            this.env.DB.prepare(
              `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
               VALUES ('product_actor_link', ?, ?, 'supports')`
            ).bind(linkId, evId)
          );
        }
      }
    }

    // Optional parent group relationship
    let parentActorId: string | null = null;
    if (
      analysis.parentGroup &&
      normalizeCompanyName(analysis.parentGroup.name) !== normalizeCompanyName(brandOwner.name)
    ) {
      const parent = analysis.parentGroup;
      parentActorId = stableActorId(parent);
      statements.push(upsertActorStmt(parent, parentActorId));

      const relId = `rel-auto-${slugId(brandActorId).slice(0, 20)}-${parent.relationshipRole}-${slugId(parentActorId).slice(0, 20)}`;
      const relStatus = parent.linkConfidence === 'high' ? 'confirmed' : 'candidate';
      const relValidFrom = normalizeIsoDate(parent.validFrom) ?? '2000-01-01T00:00:00Z';

      statements.push(
        this.env.DB.prepare(
          `INSERT INTO actor_relationships
           (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             valid_from = COALESCE(excluded.valid_from, actor_relationships.valid_from),
             checked_at = excluded.checked_at,
             recheck_by = excluded.recheck_by,
             evidence_status = CASE
               WHEN actor_relationships.evidence_status IN ('disputed', 'revoked') THEN actor_relationships.evidence_status
               ELSE excluded.evidence_status
             END`
        ).bind(
          relId,
          brandActorId,
          parent.relationshipRole,
          parentActorId,
          relValidFrom,
          nowIso,
          recheckBy,
          relStatus,
          nowIso
        ),
        this.env.DB.prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('actor_relationship', ?, ?, 'supports')`
        ).bind(relId, linkEvId)
      );
    }

    // Persist findings as events linked directly to their grounded open-source evidence
    let findingsCount = 0;
    for (let i = 0; i < analysis.findings.length; i++) {
      const finding = analysis.findings[i]!;
      const targetActorId =
        finding.actorTarget === 'parent_group' && parentActorId ? parentActorId : brandActorId;
      const mapped = mapFindingToEventColumns(finding, nowIso);
      const eventId = `evt-auto-${slugId(targetActorId).slice(0, 20)}-${slugId(finding.kind).slice(0, 14)}-${slugId(finding.title).slice(0, 20)}`;
      const findingEvId = `ev-finding-${slugId(eventId).slice(0, 36)}`;

      const srcMeta = dossier.sources.find((s) => s.url === finding.sourceUrl);
      findingsCount++;

      statements.push(
        this.env.DB.prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
        ).bind(
          findingEvId,
          srcMeta?.sourceName ?? finding.sourceName,
          srcMeta?.datasetId ?? null,
          finding.sourceUrl,
          srcMeta?.documentVersion ?? nowIso.slice(0, 10),
          finding.citationLocator.slice(0, 400),
          srcMeta?.publishedAt ?? null,
          nowIso,
          srcMeta?.usageRestriction ?? 'Frei verfügbare offene Quelle, ausgewertet mit Gemini',
          nowIso
        ),
        this.env.DB.prepare(
          `INSERT INTO events
           (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             summary = excluded.summary,
             occurred_on = excluded.occurred_on,
             period_start = excluded.period_start,
             period_end = excluded.period_end,
             procedural_status = excluded.procedural_status,
             donation_json = excluded.donation_json`
        ).bind(
          eventId,
          targetActorId,
          mapped.category,
          mapped.eventType,
          finding.title.slice(0, 160),
          finding.summary.slice(0, 500),
          mapped.occurredOn,
          mapped.periodStart,
          mapped.periodEnd,
          mapped.proceduralStatus,
          mapped.donationJson,
          nowIso
        ),
        this.env.DB.prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('event', ?, ?, 'supports')`
        ).bind(eventId, findingEvId)
      );
    }

    // Persist check records (keep non-finding open-source checks honestly marked as 'incomplete'
    // so we never claim 100% exhaustive legal coverage when only open web sources were checked)
    for (const chk of analysis.checkedCriteria.slice(0, 8)) {
      const checkId = `chk-auto-${slugId(brandActorId).slice(0, 24)}-${slugId(chk.criterion).slice(0, 24)}`;
      const outcome = chk.outcome === 'findings' ? 'findings' : 'incomplete';
      const gaps =
        chk.gaps.length > 0
          ? chk.gaps
          : outcome === 'incomplete'
            ? ['Automatische Prüfung offener Quellen – keine vollständige amtliche Vollprüfung.']
            : [];
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO check_records
           (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             period_end = excluded.period_end,
             source_version = excluded.source_version,
             coverage_scope = excluded.coverage_scope,
             gaps_json = excluded.gaps_json,
             outcome = excluded.outcome,
             checked_at = excluded.checked_at,
             recheck_by = excluded.recheck_by`
        ).bind(
          checkId,
          brandActorId,
          chk.criterion,
          nowIso,
          `open-gemini-${nowIso.slice(0, 10)}`,
          chk.coverageScope.slice(0, 240),
          JSON.stringify(gaps),
          outcome,
          nowIso,
          recheckBy
        ),
        this.env.DB.prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('check_record', ?, ?, 'supports')`
        ).bind(checkId, linkEvId)
      );
    }

    // Record deduplicated research_job & import_run audit entry, and bump snapshot version
    const rjobId = `rjob-${slugId(brandActorId)}-wikidata`;
    const importRunId = `imp-auto-${product.gtin}-${crypto.randomUUID().slice(0, 8)}`;
    statements.push(
      this.env.DB.prepare(
        `INSERT INTO research_jobs
         (id, actor_id, scope, status, attempts, lock_expires_at, source_version, result_summary, result_json, error_code, retry_after_seconds, created_at, updated_at)
         VALUES (?, ?, 'wikidata', 'completed', 1, NULL, ?, ?, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(actor_id, scope) DO UPDATE SET
           status = 'completed',
           attempts = attempts + 1,
           lock_expires_at = NULL,
           source_version = excluded.source_version,
           result_summary = excluded.result_summary,
           error_code = NULL,
           updated_at = excluded.updated_at`
      ).bind(
        rjobId,
        brandActorId,
        `open-gemini-${nowIso.slice(0, 10)}`,
        `${brandOwner.name}: ${findingsCount} Hinweis(e)/Befund(e) aus ${dossier.sources.length} offenen Quellen.`,
        nowIso,
        nowIso
      ),
      this.env.DB.prepare(
        `INSERT INTO import_runs
         (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
         VALUES (?, 'Offene Quellen & Gemini-Auswertung', ?, 'Stichtag', ?, 'success', ?, 'Offene Quellen (Wikidata/Wikipedia/GLEIF/Yale CELI/Bundestag/Lobbyregister) + Gemini-Auswertung', ?)`
      ).bind(
        importRunId,
        `open-gemini-${nowIso.slice(0, 10)}`,
        nowIso,
        `auto-${product.gtin}-${nowIso.slice(0, 10)}`,
        `${product.name} → ${brandOwner.name}: ${findingsCount} Eintrag/Einträge aus ${dossier.sources.length} Quellen.`
      ),
      publishVersion(this.env.DB, nowIso)
    );

    await this.env.DB.batch(statements);
    return {
      brandActorId,
      brandActorName: brandOwner.name,
      findingsCount,
    };
  }
}
