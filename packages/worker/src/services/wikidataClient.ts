import {
  evaluateWikidataClaims,
  type WikidataClaimRank,
  type WikidataEntityCandidate,
  type WikidataProperty,
  type WikipediaLinkReference,
} from '@impact-scan/shared';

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
    private readonly now: () => Date = () => new Date()
  ) {}

  private async fetchJson(url: string): Promise<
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

  private async fetchDeWikipediaRevision(title: string, nowIso: string): Promise<WikipediaLinkReference | null> {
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
      new Set([
        ...(entity.aliases?.de ?? []).map((a) => a.value ?? ''),
        ...(entity.aliases?.en ?? []).map((a) => a.value ?? ''),
      ].filter(Boolean))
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
    const targetQids = Array.from(new Set(rawClaims.map((c) => c.targetQid))).slice(0, 50);
    if (targetQids.length > 0) {
      const labelsUrl = `${this.wikidataApiBase}?action=wbgetentities&ids=${encodeURIComponent(
        targetQids.join('|')
      )}&languages=de|en&props=labels&format=json`;
      const labelsRes = await this.fetchJson(labelsUrl);
      if (labelsRes.ok) {
        const entities = (labelsRes.data as { entities?: Record<string, RawWikidataEntity> }).entities ?? {};
        for (const [id, ent] of Object.entries(entities)) {
          const l = ent.labels?.de?.value || ent.labels?.en?.value;
          if (l) labelMap.set(id, l);
        }
      }
    }

    const evaluatedClaims = evaluateWikidataClaims(
      rawClaims.map((c) => ({
        ...c,
        targetLabel: labelMap.get(c.targetQid) ?? c.targetQid,
      })),
      nowIso
    );

    const dewikiTitle = entity.sitelinks?.dewiki?.title ?? null;
    const wikipediaDe = dewikiTitle
      ? await this.fetchDeWikipediaRevision(dewikiTitle, nowIso)
      : null;

    const revId = typeof entity.lastrevid === 'number' && entity.lastrevid > 0 ? entity.lastrevid : 0;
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
}
