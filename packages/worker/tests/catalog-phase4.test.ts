import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { createTestD1 } from './helpers/sqliteD1.js';
import { MIGRATIONS, makeEnv, FIXED_NOW } from './helpers/research.js';
import { createApp } from '../src/app.js';
import type { ScanJobResponse } from '@impact-scan/shared';

const isbn = '9783831047185';
function setup(respond: (url: string) => Response) {
  const db = createTestD1(MIGRATIONS);
  const calls: string[] = [];
  let current = FIXED_NOW;
  const app = createApp({
    now: () => current,
    fetchFn: async (input) => {
      calls.push(String(input));
      return respond(String(input));
    },
  });
  const env = makeEnv(db);
  async function scan(gtin = isbn) {
    const res = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), gtin, scannedAt: FIXED_NOW.toISOString() }),
      },
      env
    );
    return (await res.json()) as ScanJobResponse;
  }
  return {
    db,
    calls,
    scan,
    app,
    env,
    advance: () => {
      current = new Date(current.getTime() + 61000);
    },
  };
}
const marc = (code = isbn) =>
  new Response(
    `<searchRetrieveResponse><numberOfRecords>1</numberOfRecords><records><record><recordData><record xmlns="http://www.loc.gov/MARC21/slim"><datafield tag="020"><subfield code="a">${code}</subfield></datafield><datafield tag="245"><subfield code="a">&#152;Das&#156; große Buch von Allem</subfield></datafield><datafield tag="264" ind2="1"><subfield code="b">DK</subfield></datafield></record></recordData></record></records></searchRetrieveResponse>`
  );
it('looks up an exact DNB edition once despite an old food miss', async () => {
  const { db, calls, scan } = setup(() => marc());
  await db
    .prepare(
      "INSERT INTO catalog_checks(gtin,found,next_check_at,scope) VALUES (?,0,'2027-01-20T00:00:00Z','food')"
    )
    .bind(isbn)
    .run();
  expect((await scan()).product).toMatchObject({
    name: 'Das große Buch von Allem',
    brandText: 'DK',
    productType: 'book',
    source: 'dnb',
  });
  expect((await scan()).catalogLookupStatus).toBe('local_hit');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain('services.dnb.de');
});
it('rejects a wrong edition and reuses the first miss during a retry', async () => {
  let retry = true;
  const { calls, scan, advance } = setup((url) =>
    url.includes('dnb.de')
      ? marc('9780140328721')
      : retry
        ? new Response('', { status: 429 })
        : Response.json({ title: 'Example', isbn_13: [isbn], publishers: ['Example Press'] })
  );
  expect((await scan()).status).toBe('queued');
  retry = false;
  advance();
  expect((await scan()).product?.name).toBe('Example');
  expect(calls).toHaveLength(3);
});
it.each(['food', 'beauty', 'petfood', 'product'])(
  'records the actual Open Facts type %s',
  async (product_type) => {
    const { calls, scan } = setup(() =>
      Response.json({ product: { product_name: 'Test', product_type, emb_codes: 'DE SN-008 EG' } })
    );
    const result = await scan('4008452027596');
    expect(calls[0]).toContain('product_type=all');
    expect(result.product?.productType).toBe(product_type);
    if (product_type !== 'food') expect(result.evaluation?.needsOvalHint).toBe(false);
  }
);
it('accepts a matching edition from Open Library', async () => {
  const { scan } = setup((url) =>
    url.includes('dnb.de')
      ? marc('9780140328721')
      : Response.json({ title: 'Example', isbn_13: [isbn], publishers: ['Example Press'] })
  );
  expect((await scan()).product?.source).toBe('open_library');
});
it('stores a manual product without Vertex and protects it against catalog refresh', async () => {
  const { app, env, scan, calls } = setup(() => new Response('', { status: 404 }));
  const res = await app.request(
    '/api/products/' + isbn,
    {
      method: 'PUT',
      body: JSON.stringify({ name: 'Eigener Titel', brandText: 'Verlag', productType: 'book' }),
    },
    env
  );
  expect(res.status).toBe(200);
  expect((await scan()).product?.name).toBe('Eigener Titel');
  expect(calls).toHaveLength(0);
});
it('retries the DNB catalog after upgrading a food miss', async () => {
  const db = createTestD1(MIGRATIONS.slice(0, 5));
  await db.exec(
    "INSERT INTO catalog_checks(gtin,found,next_check_at) VALUES('9783831047185',0,'2027-01-20T22:47:00.601Z')"
  );
  for (const file of MIGRATIONS.slice(5)) await db.exec(readFileSync(file, 'utf8'));
  const app = createApp({ fetchFn: async () => marc() });
  const res = await app.request('/api/catalog/retry', { method: 'POST' }, makeEnv(db));
  expect(res.status).toBe(200);
  expect(await db.prepare('select name,brand_text from products').first()).toEqual({
    name: 'Das große Buch von Allem',
    brand_text: 'DK',
  });
});
it('caches a general GTIN miss after a single Open Facts request', async () => {
  const { scan, calls } = setup(() => new Response('', { status: 404 }));
  const gtin = '4008452027596';
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await scan(gtin)).toMatchObject({
      status: 'completed',
      catalogLookupStatus: 'off_not_found',
      product: null,
    });
  }
  expect(calls).toEqual([
    expect.stringContaining(`https://off.example.test/api/v3/product/${gtin}.json`),
  ]);
});
it('keeps a brand-only Open Products Facts entry without inferring a model', async () => {
  const { scan, calls } = setup(() =>
    Response.json({ product: { product_type: 'product', brands: 'Muster' } })
  );
  const gtin = '4008452027596';
  expect((await scan(gtin)).product).toMatchObject({
    source: 'open_products_facts',
    name: `Muster (${gtin})`,
    brandText: 'Muster',
  });
  expect((await scan(gtin)).catalogLookupStatus).toBe('local_hit');
  expect(calls).toHaveLength(1);
});
it('accepts a user completion when the catalogue contains only a barcode', async () => {
  const { env, app, scan } = setup(() =>
    Response.json({ product: { product_type: 'product', code: '4008452027596' } })
  );
  const gtin = '4008452027596';
  await scan(gtin);
  const result = await app.request(
    '/api/products/' + gtin,
    {
      method: 'PUT',
      body: JSON.stringify({ name: 'Modell A', brandText: 'Muster', productType: 'electronics' }),
    },
    env
  );
  expect(result.status).toBe(200);
  expect((await scan(gtin)).product).toMatchObject({
    name: 'Modell A',
    productType: 'electronics',
    source: 'manual',
  });
});
it('migrates a populated catalog without losing decisions, leading zeros, links or queued scans', async () => {
  const { LOCAL_SEEDS } = await import('./helpers/research.js');
  const db = createTestD1([...MIGRATIONS.slice(0, 5), ...LOCAL_SEEDS]);
  await db.exec(`INSERT INTO products(id,gtin,name,source,created_at,updated_at) VALUES ('zero','012345678905','Test','manual','2026-01-01','2026-01-01');
 INSERT INTO personal_decisions(id,target_type,target_id,decision_kind,note,created_at,updated_at) VALUES('note','product','012345678905','note','bleibt','2026-01-01','2026-01-01');
 INSERT INTO scan_jobs(id,gtin,scanned_at,status,created_at,updated_at) VALUES('queued','012345678905','2026-01-01','queued','2026-01-01','2026-01-01')`);
  const links = () => db.prepare('SELECT * FROM product_actor_links ORDER BY id').all();
  const before = await links();
  expect(before.results.length).toBeGreaterThan(0);
  for (const file of MIGRATIONS.slice(5)) await db.exec(readFileSync(file, 'utf8'));
  expect((await links()).results).toEqual(before.results);
  expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  expect(
    await db
      .prepare(
        "SELECT p.gtin, d.note,s.status FROM products p JOIN personal_decisions d ON p.gtin=d.target_id JOIN scan_jobs s ON s.gtin=p.gtin WHERE p.id='zero'"
      )
      .first()
  ).toEqual({ gtin: '012345678905', note: 'bleibt', status: 'queued' });
});
it('reports only completed retries when per-scope throttling defers a second ISBN and preserves snapshot version on 409', async () => {
  const db = createTestD1(MIGRATIONS);
  const isbn2 = '9780140328721';
  const foodGtin = '4008452027596';
  for (const code of [isbn, isbn2, foodGtin]) {
    await db
      .prepare(
        "INSERT INTO catalog_checks(gtin,scope,found,next_check_at) VALUES (?,'food',0,'2027-01-20T00:00:00Z')"
      )
      .bind(code)
      .run();
  }
  const app = createApp({
    now: () => FIXED_NOW,
    fetchFn: async (input) => {
      const url = String(input);
      if (url.includes(isbn)) return marc(isbn);
      if (url.includes(isbn2)) return marc(isbn2);
      return Response.json({ product: { product_name: 'Keks', product_type: 'food' } });
    },
  });
  const env = makeEnv(db);
  const retryRes = await app.request('/api/catalog/retry', { method: 'POST' }, env);
  expect(retryRes.status).toBe(200);
  expect(await retryRes.json()).toEqual({ processed: 2 });
  const remainingFood = await db
    .prepare("SELECT gtin FROM catalog_checks WHERE scope='food'")
    .all<{ gtin: string }>();
  expect(remainingFood.results.map((r) => r.gtin)).toEqual([isbn]);

  const versionBefore = await db
    .prepare('SELECT version FROM snapshot_meta WHERE id=1')
    .first<string>('version');
  const conflictRes = await app.request(
    '/api/products/' + isbn2,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Überschrieben', brandText: 'Verlag', productType: 'book' }),
    },
    env
  );
  expect(conflictRes.status).toBe(409);
  const versionAfter = await db
    .prepare('SELECT version FROM snapshot_meta WHERE id=1')
    .first<string>('version');
  expect(versionAfter).toBe(versionBefore);
});
it('skips automatic company research for brand-only Open Products Facts entries until a model is supplied', async () => {
  const db = createTestD1(MIGRATIONS);
  const calls: string[] = [];
  const app = createApp({
    now: () => FIXED_NOW,
    fetchFn: async (input) => {
      calls.push(String(input));
      return Response.json({ product: { product_type: 'product', brands: 'Muster' } });
    },
    vertexCompanyAnalyzer: {
      config: { model: 'test', location: 'global' },
      analyzeCompany: async () => {
        throw Error('should not be called');
      },
    } as never,
  });
  const env = makeEnv(db);
  const gtin = '4008452027596';
  const res = await app.request(
    '/api/scans',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), gtin, scannedAt: FIXED_NOW.toISOString() }),
    },
    env
  );
  expect(res.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain('off.example.test');
});
it('honors forceRefresh in POST /api/research/products/:gtin for catalog refresh without overwriting manual products', async () => {
  const db = createTestD1(MIGRATIONS);
  const gtin = '4008452027596';
  let offCalls = 0;
  const searchUrls: string[] = [];
  const app = createApp({
    now: () => FIXED_NOW,
    fetchFn: async (input) => {
      const url = String(input);
      if (url.includes('off.example.test')) {
        offCalls++;
        return Response.json({
          product: {
            code: gtin,
            product_type: 'food',
            product_name: 'Keks',
            brands: 'Hausmarke',
            brand_owner: offCalls >= 2 ? 'Muster Konzern GmbH' : undefined,
          },
        });
      }
      searchUrls.push(url);
      return Response.json({ search: [], entities: {}, results: [] });
    },
    vertexCompanyAnalyzer: {
      config: { model: 'test', location: 'global' },
      analyzeCompany: async () => ({
        ok: false as const,
        errorCode: 'test_stop',
        message: 'stop',
        retryable: false,
        usage: {
          model: 'test',
          promptTokens: 0,
          outputTokens: 0,
          thoughtsTokens: 0,
          estimatedCostMicroUsd: 0,
          latencyMs: 0,
        },
      }),
    } as never,
  });
  const env = makeEnv(db);
  // First scan caches product in Open Facts without brand_owner
  const scanRes = await app.request(
    '/api/scans',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), gtin, scannedAt: FIXED_NOW.toISOString() }),
    },
    env
  );
  expect(scanRes.status).toBe(200);
  expect(offCalls).toBe(1);
  searchUrls.length = 0;

  // Manual forceRefresh re-queries Open Facts and forwards fresh brandOwnerHint into open-data research
  const researchRes = await app.request(
    `/api/research/products/${gtin}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceRefresh: true }),
    },
    env
  );
  expect(researchRes.status).toBe(200);
  expect(offCalls).toBe(2);
  expect(searchUrls.some((url) => decodeURIComponent(url).includes('Muster Konzern GmbH'))).toBe(
    true
  );

  // Manual products remain untouched even on forceRefresh
  const manualGtin = '4008452027589';
  expect(
    (
      await app.request(
        `/api/products/${manualGtin}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Eigenes Gerät',
            brandText: 'Eigene Marke',
            productType: 'electronics',
          }),
        },
        env
      )
    ).status
  ).toBe(200);
  const manualRes = await app.request(
    `/api/research/products/${manualGtin}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceRefresh: true }),
    },
    env
  );
  expect(manualRes.status).toBe(200);
  expect(offCalls).toBe(2);
  expect(((await manualRes.json()) as { product: unknown }).product).toMatchObject({
    name: 'Eigenes Gerät',
    source: 'manual',
  });
});
