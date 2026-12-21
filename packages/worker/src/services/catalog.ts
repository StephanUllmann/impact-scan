import { catalogPlan, type CatalogScope, type SnapshotData } from '@impact-scan/shared';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Env } from '../types.js';
import type { ImpactScanRepository } from '../db/repository.js';
import { OpenFoodFactsClient, type OffLookupResult } from './openFoodFacts.js';

type Field = { tag: string; ind2?: string; subfield: { code: string; '#text': string }[] };
function edition(xml: string, gtin: string) {
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw Error('invalid xml');
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseTagValue: false,
    alwaysCreateTextNode: true,
    removeNSPrefix: true,
    isArray: (name) => name === 'datafield' || name === 'subfield',
  });
  const result = parser.parse(xml).searchRetrieveResponse;
  const count = Number(result?.numberOfRecords?.['#text']);
  if (!Number.isInteger(count) || result.diagnostics) throw Error('invalid response');
  if (count !== 1) return null;
  const fields: Field[] = result.records.record.recordData.record.datafield;
  function values(tag: string, code: string) {
    return fields
      .filter((f) => f.tag === tag && (tag !== '264' || f.ind2 === '1'))
      .flatMap((f) =>
        f.subfield
          .filter((s) => s.code === code)
          .map((s) =>
            s['#text']
              .replace(/&#(?:152|156);|[\u0098\u009c]/g, '')
              .trim()
              .normalize()
          )
      );
  }
  if (!values('020', 'a').some((x) => x.replace(/[- ]/g, '') === gtin)) return null;
  const name = values('245', 'a')[0];
  if (!name) throw Error('missing title');
  return { name, brandText: values('264', 'b')[0] ?? values('260', 'b')[0] ?? null };
}

async function fetchCatalog(
  scope: CatalogScope,
  gtin: string,
  env: Env,
  fetchFn: typeof fetch
): Promise<OffLookupResult> {
  const agent = env.OFF_USER_AGENT || 'impact-scan/0.4';
  if (scope === 'facts')
    return new OpenFoodFactsClient(
      env.OFF_API_BASE_URL || 'https://world.openfoodfacts.org',
      agent,
      fetchFn
    ).fetchProduct(gtin);
  const sourceUrl =
    scope === 'dnb'
      ? `https://services.dnb.de/sru/dnb?version=1.1&operation=searchRetrieve&query=num%3D${gtin}&recordSchema=MARC21-xml&maximumRecords=2`
      : `https://openlibrary.org/isbn/${gtin}.json`;
  const res = await fetchFn(sourceUrl, {
    headers: { 'User-Agent': agent },
    signal: AbortSignal.timeout(8000),
  });
  const miss = { status: 'not_found' as const, gtin, sourceUrl };
  if (res.status === 404 && scope === 'open_library') return miss;
  if (res.status === 429)
    return {
      status: 'rate_limited',
      retryAfterSeconds: Math.max(1, Math.min(86400, Number(res.headers.get('Retry-After')) || 60)),
    };
  const base = {
    status: 'found' as const,
    gtin,
    sourceUrl,
    source: scope,
    validMarks: [],
    ignoredCodes: [],
    lastModifiedAt: null,
    brandOwner: null,
    stores: null,
  };
  if (!res.ok) throw Error('catalog unavailable');
  if (scope === 'dnb') {
    const book = edition(await res.text(), gtin);
    return book
      ? { ...base, ...book, sourceName: 'Deutsche Nationalbibliothek', productType: 'book' }
      : miss;
  }
  const book = (await res.json()) as { title?: string; isbn_13?: string[]; publishers?: string[] };
  if (!book.title?.trim()) throw Error('missing title');
  if (!book.isbn_13?.includes(gtin)) return miss;
  return {
    ...base,
    sourceName: 'Open Library',
    productType: 'book',
    name: book.title.trim(),
    brandText: book.publishers?.[0]?.trim() || null,
  };
}

function scopeForSource(source: string): CatalogScope | null {
  if (source === 'dnb' || source === 'open_library') return source;
  if (
    source === 'open_food_facts' ||
    source === 'open_beauty_facts' ||
    source === 'open_pet_food_facts' ||
    source === 'open_products_facts'
  )
    return 'facts';
  return null;
}

export async function lookupCatalog(
  repo: ImpactScanRepository,
  data: SnapshotData,
  gtin: string,
  now: Date,
  env: Env,
  fetchFn: typeof fetch,
  forceRefresh = false
) {
  const product = data.products.find((p) => p.gtin === gtin) ?? null;
  let plan = catalogPlan(data, gtin, product, now.getTime());
  if (forceRefresh && !Array.isArray(plan)) {
    if (product) {
      const sourceScope = scopeForSource(product.source);
      if (sourceScope) plan = [sourceScope];
    } else {
      plan = /^(978|979)\d{10}$/.test(gtin) ? ['dnb', 'open_library', 'facts'] : ['facts'];
    }
  }
  const nowIso = now.toISOString();
  if (plan === 'hit') return { status: 'cached' as const };
  if (plan === 'miss') return { status: 'miss' as const };
  const deferred = (errorCode: string, retryAfterSeconds: number) => ({
    status: 'deferred' as const,
    errorCode,
    retryAfterSeconds,
  });
  for (const scope of plan) {
    if (!(await repo.claimCatalogLookup(gtin, now, scope, forceRefresh)))
      return deferred('off_pending', 5);
    const wait = await repo.reserveCatalogRequest(scope, now.getTime());
    const result: OffLookupResult = wait
      ? {
          status: 'transient_error',
          errorCode: (scope === 'facts' ? 'off' : scope) + '_rate_limited',
          retryAfterSeconds: wait,
        }
      : await fetchCatalog(scope, gtin, env, fetchFn).catch(() => ({
          status: 'transient_error' as const,
          errorCode: scope + '_unavailable',
          retryAfterSeconds: 30,
        }));
    if (result.status === 'found') {
      await repo.saveCatalogProduct({ ...result, nowIso, scope });
      return result;
    }
    if (result.status === 'not_found') {
      await repo.saveCatalogMiss(gtin, nowIso, scope);
      continue;
    }
    const limited = result.status === 'rate_limited';
    await repo.deferCatalogLookup(
      gtin,
      new Date(now.getTime() + result.retryAfterSeconds * 1000),
      limited,
      scope
    );
    return deferred(
      result.status === 'rate_limited'
        ? (scope === 'facts' ? 'off' : scope) + '_rate_limited'
        : result.errorCode,
      result.retryAfterSeconds
    );
  }
  return { status: 'miss' as const };
}
