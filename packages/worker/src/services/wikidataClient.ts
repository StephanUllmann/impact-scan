import {
  evaluateWikidataClaims,
  type WikidataClaimRank,
  type WikidataEntityCandidate,
  type WikidataProperty,
  type WikipediaLinkReference,
} from '@impact-scan/shared';

export interface WikidataSearchHit {
  qid: string;
  label: string;
  description: string;
}

export interface WikidataRichEntity {
  qid: string;
  revisionId: number;
  label: string;
  description: string | null;
  aliases: string[];
  lei: string | null;
  inceptionYear: string | null;
  industryLabels: string[];
  headquartersLabel: string | null;
  dewikiTitle: string | null;
  enwikiTitle: string | null;
  entity: WikidataEntityCandidate;
}

export interface WikipediaExcerpt {
  title: string;
  lang: 'de' | 'en';
  pageId: number;
  revisionId: number;
  url: string;
  excerpt: string;
  retrievedAt: string;
}

export type WikidataLookupResult =
  | { status: 'found'; entity: WikidataEntityCandidate }
  | { status: 'not_found'; qid: string }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'transient_error'; errorCode: string; retryAfterSeconds: number };

interface RawWikidataSnak {
  datavalue?: {
    type?: string;
    value?: unknown;
  };
}

interface RawWikidataClaim {
  rank?: string;
  mainsnak?: RawWikidataSnak;
  qualifiers?: Record<string, RawWikidataSnak[]>;
  references?: Array<{ snaks?: Record<string, RawWikidataSnak[]> }>;
}

interface RawWikidataEntity {
  id?: string;
  lastrevid?: number;
  missing?: string;
  labels?: Record<string, { value?: string }>;
  descriptions?: Record<string, { value?: string }>;
  aliases?: Record<string, Array<{ value?: string }>>;
  claims?: Record<string, RawWikidataClaim[]>;
  sitelinks?: Record<string, { title?: string }>;
}

function extractWikidataTime(snaks?: RawWikidataSnak[]): string | null {
  const raw = snaks?.[0]?.datavalue?.value;
  if (!raw || typeof raw !== 'object') return null;
  const time = (raw as { time?: unknown }).time;
  if (typeof time !== 'string') return null;
  const match = /^[+-]?(\d{4})-(\d{2})-(\d{2})/.exec(time);
  if (!match) return null;
  const year = match[1]!;
  const month = match[2] === '00' ? '01' : match[2]!;
  const day = match[3] === '00' ? '01' : match[3]!;
  return `${year}-${month}-${day}`;
}

function extractReferenceUrls(references?: RawWikidataClaim['references']): string[] {
  if (!Array.isArray(references)) return [];
  const urls: string[] = [];
  for (const ref of references) {
    const p854 = ref.snaks?.P854;
    if (!Array.isArray(p854)) continue;
    for (const snak of p854) {
      const val = snak.datavalue?.value;
      if (typeof val === 'string' && /^https?:\/\//i.test(val)) {
        urls.push(val);
      }
    }
  }
  return urls;
}

function normalizeRank(raw: string | undefined): WikidataClaimRank {
  if (raw === 'preferred' || raw === 'deprecated') return raw;
  return 'normal';
}

const TARGET_PROPERTIES: WikidataProperty[] = ['P176', 'P127', 'P749'];

const RELEVANT_SECTION_RE =
  /kritik|kontrovers|russland|ukraine|krieg|spenden|politik|lobby|eigent[üu]mer|aktion[äa]r|konzern|beteiligung|umwelt|klima|[öo]l|petro|fossil|arbeit|menschenrecht|skandal|bu[ßs]geld|urteil|marken|geschichte|russia|controvers|criticis|ownership|environment|labor|labour|political|donation|subsidiar|brands/i;

/**
 * Selects the Wikipedia lead section plus sections relevant to corporate ownership,
 * controversies, Russia business, political donations, petro/fossil, environment, and labor.
 * Keeps prompt size bounded (~10k chars) and stays strictly in memory (never mirrored into D1).
 */
export function selectRelevantWikipediaExcerpt(fullText: string, maxChars = 10_000): string {
  const clean = fullText.trim();
  if (clean.length <= maxChars) return clean;

  const sections = clean.split(/\n(?===+[^=]+==+)/);
  const lead = (sections[0] ?? '').slice(0, 2_500);
  const picked: string[] = [lead];
  let budget = maxChars - lead.length;

  for (let i = 1; i < sections.length && budget > 300; i++) {
    const sec = sections[i]!;
    const firstLine = sec.split('\n', 1)[0] ?? '';
    if (RELEVANT_SECTION_RE.test(firstLine) || RELEVANT_SECTION_RE.test(sec.slice(0, 400))) {
      const slice = sec.slice(0, Math.min(sec.length, Math.min(2_800, budget)));
      picked.push(slice);
      budget -= slice.length + 2;
    }
  }

  return picked.join('\n\n').slice(0, maxChars);
}

/**
 * Queries Wikidata (CC0 structured claims) and German Wikipedia revision metadata.
 * Strictly stores ONLY pageId + revisionId + URL for Wikipedia (never copies article text or images).
 */
export class WikidataClient {
  constructor(
    private readonly wikidataApiBase: string = 'https://www.wikidata.org/w/api.php',
    private readonly dewikiApiBase: string = 'https://de.wikipedia.org/w/api.php',
    private readonly userAgent: string = 'impact-scan/0.3 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date(),
    private readonly enwikiApiBase: string = 'https://en.wikipedia.org/w/api.php'
  ) {}

  private async fetchJson(
    url: string
  ): Promise<
    | { ok: true; data: unknown }
    | { ok: false; rateLimited: true; retryAfterSeconds: number }
    | { ok: false; rateLimited: false; errorCode: string }
  > {
    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return { ok: false, rateLimited: false, errorCode: 'wikidata_network_or_timeout' };
    }

    if (res.status === 429) {
      const retry = Number.parseInt(res.headers.get('Retry-After') ?? '60', 10);
      return {
        ok: false,
        rateLimited: true,
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 60,
      };
    }

    if (!res.ok) {
      return { ok: false, rateLimited: false, errorCode: `wikidata_http_${res.status}` };
    }

    try {
      return { ok: true, data: await res.json() };
    } catch {
      return { ok: false, rateLimited: false, errorCode: 'wikidata_invalid_json' };
    }
  }

  private async fetchDeWikipediaRevision(
    title: string,
    nowIso: string
  ): Promise<WikipediaLinkReference | null> {
    const url = `${this.dewikiApiBase}?action=query&prop=revisions&rvprop=ids|timestamp&titles=${encodeURIComponent(
      title
    )}&format=json&formatversion=2`;
    const res = await this.fetchJson(url);
    if (!res.ok) return null;
    const body = res.data as {
      query?: {
        pages?: Array<{
          missing?: boolean;
          pageid?: number;
          title?: string;
          revisions?: Array<{ revid?: number }>;
        }>;
      };
    };
    const page = body.query?.pages?.[0];
    const revid = page?.revisions?.[0]?.revid;
    if (!page || page.missing || !page.pageid || !revid) return null;
    const canonicalTitle = page.title || title;
    return {
      title: canonicalTitle,
      pageId: page.pageid,
      revisionId: revid,
      url: `https://de.wikipedia.org/w/index.php?title=${encodeURIComponent(
        canonicalTitle.replace(/ /g, '_')
      )}&oldid=${revid}`,
      retrievedAt: nowIso,
    };
  }

  async fetchEntity(qid: string): Promise<WikidataLookupResult> {
    const cleanQid = qid.trim().toUpperCase();
    const url = `${this.wikidataApiBase}?action=wbgetentities&ids=${encodeURIComponent(
      cleanQid
    )}&languages=de|en&props=labels|aliases|claims|sitelinks|info&format=json`;

    const res = await this.fetchJson(url);
    if (!res.ok) {
      return res.rateLimited
        ? { status: 'rate_limited', retryAfterSeconds: res.retryAfterSeconds }
        : { status: 'transient_error', errorCode: res.errorCode, retryAfterSeconds: 60 };
    }

    const body = res.data as { entities?: Record<string, RawWikidataEntity> };
    const entity = body.entities?.[cleanQid];
    if (!entity || entity.missing !== undefined) {
      return { status: 'not_found', qid: cleanQid };
    }

    const nowIso = this.now().toISOString();
    const label = entity.labels?.de?.value || entity.labels?.en?.value || cleanQid;
    const aliases = Array.from(
      new Set(
        [
          ...(entity.aliases?.de ?? []).map((a) => a.value ?? ''),
          ...(entity.aliases?.en ?? []).map((a) => a.value ?? ''),
        ].filter(Boolean)
      )
    );

    const rawClaims: Array<{
      property: WikidataProperty;
      targetQid: string;
      rank: WikidataClaimRank;
      validFrom: string | null;
      validTo: string | null;
      referenceUrls: string[];
    }> = [];

    for (const prop of TARGET_PROPERTIES) {
      const list = entity.claims?.[prop] ?? [];
      for (const claim of list) {
        const val = claim.mainsnak?.datavalue?.value as { id?: unknown } | undefined;
        if (!val || typeof val.id !== 'string' || !/^Q\d+$/.test(val.id)) continue;
        rawClaims.push({
          property: prop,
          targetQid: val.id,
          rank: normalizeRank(claim.rank),
          validFrom: extractWikidataTime(claim.qualifiers?.P580),
          validTo: extractWikidataTime(claim.qualifiers?.P582),
          referenceUrls: extractReferenceUrls(claim.references),
        });
      }
    }

    // Batch-resolve target labels if any claims exist
    const labelMap = new Map<string, string>();
    const people = new Set<string>();
    const targetQids = Array.from(new Set(rawClaims.map((c) => c.targetQid))).slice(0, 50);
    if (targetQids.length > 0) {
      const labelsUrl = `${this.wikidataApiBase}?action=wbgetentities&ids=${encodeURIComponent(
        targetQids.join('|')
      )}&languages=de|en&props=labels|claims&format=json`;
      const labelsRes = await this.fetchJson(labelsUrl);
      if (labelsRes.ok) {
        const entities =
          (labelsRes.data as { entities?: Record<string, RawWikidataEntity> }).entities ?? {};
        for (const [id, ent] of Object.entries(entities)) {
          const l = ent.labels?.de?.value || ent.labels?.en?.value;
          if (l) labelMap.set(id, l);
          if (
            ent.claims?.P31?.some(
              (row) =>
                row.rank !== 'deprecated' &&
                (row.mainsnak?.datavalue?.value as { id?: string })?.id === 'Q5'
            )
          )
            people.add(id);
        }
      }
    }

    const evaluatedClaims = evaluateWikidataClaims(
      rawClaims.map((c) => ({
        ...c,
        targetLabel: labelMap.get(c.targetQid) ?? c.targetQid,
        targetIsPerson: people.has(c.targetQid),
      })),
      nowIso
    );

    const dewikiTitle = entity.sitelinks?.dewiki?.title ?? null;
    const wikipediaDe = dewikiTitle
      ? await this.fetchDeWikipediaRevision(dewikiTitle, nowIso)
      : null;

    const revId =
      typeof entity.lastrevid === 'number' && entity.lastrevid > 0 ? entity.lastrevid : 0;
    const sourceUrl =
      revId > 0
        ? `https://www.wikidata.org/w/index.php?title=${encodeURIComponent(cleanQid)}&oldid=${revId}`
        : `https://www.wikidata.org/wiki/${encodeURIComponent(cleanQid)}`;

    return {
      status: 'found',
      entity: {
        qid: cleanQid,
        revisionId: revId,
        label,
        aliases,
        claims: evaluatedClaims,
        wikipediaDe,
        sourceUrl,
        retrievedAt: nowIso,
      },
    };
  }

  async searchEntities(
    query: string,
    limit = 5,
    lang: 'de' | 'en' = 'de'
  ): Promise<WikidataSearchHit[]> {
    const clean = query.trim();
    if (clean.length < 2) return [];
    const url = `${this.wikidataApiBase}?action=wbsearchentities&search=${encodeURIComponent(
      clean
    )}&language=${lang}&uselang=${lang}&limit=${limit}&format=json`;
    const res = await this.fetchJson(url);
    if (!res.ok) return [];
    const items =
      (res.data as { search?: Array<{ id?: string; label?: string; description?: string }> })
        .search ?? [];
    return items
      .filter(
        (item): item is { id: string; label?: string; description?: string } =>
          typeof item.id === 'string' && /^Q\d+$/.test(item.id)
      )
      .map((item) => ({
        qid: item.id,
        label: item.label?.trim() || item.id,
        description: item.description?.trim() || '',
      }));
  }

  async searchWikipediaForQids(
    query: string,
    limit = 3
  ): Promise<Array<{ title: string; qid: string }>> {
    const clean = query.trim();
    if (clean.length < 2) return [];
    const searchUrl = `${this.dewikiApiBase}?action=query&list=search&srsearch=${encodeURIComponent(
      clean
    )}&srlimit=${limit}&format=json&formatversion=2`;
    const searchRes = await this.fetchJson(searchUrl);
    if (!searchRes.ok) return [];
    const titles = (
      (searchRes.data as { query?: { search?: Array<{ title?: string }> } }).query?.search ?? []
    )
      .map((s) => s.title?.trim())
      .filter((t): t is string => Boolean(t));
    if (titles.length === 0) return [];

    const propsUrl = `${this.dewikiApiBase}?action=query&prop=pageprops&ppprop=wikibase_item&titles=${encodeURIComponent(
      titles.join('|')
    )}&format=json&formatversion=2`;
    const propsRes = await this.fetchJson(propsUrl);
    if (!propsRes.ok) return [];
    const pages =
      (
        propsRes.data as {
          query?: { pages?: Array<{ title?: string; pageprops?: { wikibase_item?: string } }> };
        }
      ).query?.pages ?? [];

    const out: Array<{ title: string; qid: string }> = [];
    for (const title of titles) {
      const match = pages.find((p) => p.title === title);
      const qid = match?.pageprops?.wikibase_item;
      if (qid && /^Q\d+$/.test(qid)) {
        out.push({ title, qid });
      }
    }
    return out;
  }

  async fetchRichEntity(qid: string): Promise<WikidataRichEntity | null> {
    const cleanQid = qid.trim().toUpperCase();
    const url = `${this.wikidataApiBase}?action=wbgetentities&ids=${encodeURIComponent(
      cleanQid
    )}&languages=de|en&props=labels|descriptions|aliases|claims|sitelinks|info&format=json`;

    const res = await this.fetchJson(url);
    if (!res.ok) return null;

    const body = res.data as { entities?: Record<string, RawWikidataEntity> };
    const entity = body.entities?.[cleanQid];
    if (!entity || entity.missing !== undefined) return null;

    const nowIso = this.now().toISOString();
    const label = entity.labels?.de?.value || entity.labels?.en?.value || cleanQid;
    const description = entity.descriptions?.de?.value || entity.descriptions?.en?.value || null;
    const aliases = Array.from(
      new Set(
        [
          ...(entity.aliases?.de ?? []).map((a) => a.value ?? ''),
          ...(entity.aliases?.en ?? []).map((a) => a.value ?? ''),
        ].filter(Boolean)
      )
    );

    const rawClaims: Array<{
      property: WikidataProperty;
      targetQid: string;
      rank: WikidataClaimRank;
      validFrom: string | null;
      validTo: string | null;
      referenceUrls: string[];
    }> = [];

    for (const prop of TARGET_PROPERTIES) {
      const list = entity.claims?.[prop] ?? [];
      for (const claim of list) {
        const val = claim.mainsnak?.datavalue?.value as { id?: unknown } | undefined;
        if (!val || typeof val.id !== 'string' || !/^Q\d+$/.test(val.id)) continue;
        rawClaims.push({
          property: prop,
          targetQid: val.id,
          rank: normalizeRank(claim.rank),
          validFrom: extractWikidataTime(claim.qualifiers?.P580),
          validTo: extractWikidataTime(claim.qualifiers?.P582),
          referenceUrls: extractReferenceUrls(claim.references),
        });
      }
    }

    const leiVal = entity.claims?.P1278?.[0]?.mainsnak?.datavalue?.value;
    const lei =
      typeof leiVal === 'string' && /^[A-Z0-9]{20}$/i.test(leiVal.trim())
        ? leiVal.trim().toUpperCase()
        : null;

    const inceptionDate = extractWikidataTime(
      entity.claims?.P571?.[0]?.mainsnak ? [entity.claims.P571[0].mainsnak] : undefined
    );
    const inceptionYear = inceptionDate ? inceptionDate.slice(0, 4) : null;

    const industryQids = (entity.claims?.P452 ?? [])
      .map((c) => (c.mainsnak?.datavalue?.value as { id?: unknown } | undefined)?.id)
      .filter((id): id is string => typeof id === 'string' && /^Q\d+$/.test(id))
      .slice(0, 8);

    const hqQid = (
      entity.claims?.P159?.[0]?.mainsnak?.datavalue?.value as { id?: unknown } | undefined
    )?.id;

    const qidsToResolve = Array.from(
      new Set([
        ...rawClaims.map((c) => c.targetQid),
        ...industryQids,
        ...(typeof hqQid === 'string' && /^Q\d+$/.test(hqQid) ? [hqQid] : []),
      ])
    ).slice(0, 50);

    const labelMap = new Map<string, string>();
    const people = new Set<string>();
    if (qidsToResolve.length > 0) {
      const labelsUrl = `${this.wikidataApiBase}?action=wbgetentities&ids=${encodeURIComponent(
        qidsToResolve.join('|')
      )}&languages=de|en&props=labels|claims&format=json`;
      const labelsRes = await this.fetchJson(labelsUrl);
      if (labelsRes.ok) {
        const entities =
          (labelsRes.data as { entities?: Record<string, RawWikidataEntity> }).entities ?? {};
        for (const [id, ent] of Object.entries(entities)) {
          const l = ent.labels?.de?.value || ent.labels?.en?.value;
          if (l) labelMap.set(id, l);
          if (
            ent.claims?.P31?.some(
              (row) =>
                row.rank !== 'deprecated' &&
                (row.mainsnak?.datavalue?.value as { id?: string })?.id === 'Q5'
            )
          )
            people.add(id);
        }
      }
    }

    const evaluatedClaims = evaluateWikidataClaims(
      rawClaims.map((c) => ({
        ...c,
        targetLabel: labelMap.get(c.targetQid) ?? c.targetQid,
        targetIsPerson: people.has(c.targetQid),
      })),
      nowIso
    );

    const dewikiTitle = entity.sitelinks?.dewiki?.title ?? null;
    const enwikiTitle = entity.sitelinks?.enwiki?.title ?? null;
    const revId =
      typeof entity.lastrevid === 'number' && entity.lastrevid > 0 ? entity.lastrevid : 0;
    const sourceUrl =
      revId > 0
        ? `https://www.wikidata.org/w/index.php?title=${encodeURIComponent(cleanQid)}&oldid=${revId}`
        : `https://www.wikidata.org/wiki/${encodeURIComponent(cleanQid)}`;

    return {
      qid: cleanQid,
      revisionId: revId,
      label,
      description,
      aliases,
      lei,
      inceptionYear,
      industryLabels: industryQids.map((id) => labelMap.get(id) ?? id),
      headquartersLabel: typeof hqQid === 'string' ? (labelMap.get(hqQid) ?? null) : null,
      dewikiTitle,
      enwikiTitle,
      entity: {
        qid: cleanQid,
        revisionId: revId,
        label,
        aliases,
        claims: evaluatedClaims,
        wikipediaDe: null,
        sourceUrl,
        retrievedAt: nowIso,
      },
    };
  }

  /**
   * Fetches plain-text Wikipedia extract strictly in memory for downstream evaluation.
   * Never persisted verbatim to D1 (only pageId, revisionId, URL, and extracted facts are stored).
   */
  async fetchWikipediaExcerpt(
    title: string,
    lang: 'de' | 'en' = 'de'
  ): Promise<WikipediaExcerpt | null> {
    const apiBase = lang === 'de' ? this.dewikiApiBase : this.enwikiApiBase;
    const url = `${apiBase}?action=query&prop=extracts|revisions&rvprop=ids&explaintext=1&titles=${encodeURIComponent(
      title
    )}&format=json&formatversion=2`;
    const res = await this.fetchJson(url);
    if (!res.ok) return null;

    const body = res.data as {
      query?: {
        pages?: Array<{
          missing?: boolean;
          pageid?: number;
          title?: string;
          extract?: string;
          revisions?: Array<{ revid?: number }>;
        }>;
      };
    };
    const page = body.query?.pages?.[0];
    const revid = page?.revisions?.[0]?.revid;
    const extract = page?.extract?.trim();
    if (!page || page.missing || !page.pageid || !revid || !extract) return null;

    const canonicalTitle = page.title || title;
    const host = lang === 'de' ? 'de.wikipedia.org' : 'en.wikipedia.org';
    return {
      title: canonicalTitle,
      lang,
      pageId: page.pageid,
      revisionId: revid,
      url: `https://${host}/w/index.php?title=${encodeURIComponent(
        canonicalTitle.replace(/ /g, '_')
      )}&oldid=${revid}`,
      excerpt: selectRelevantWikipediaExcerpt(extract),
      retrievedAt: this.now().toISOString(),
    };
  }
}
