import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { createTestD1 } from './helpers/sqliteD1.js';
import { MIGRATIONS, makeEnv, FIXED_NOW } from './helpers/research.js';
import { createApp } from '../src/app.js';
import type { Env } from '../src/types.js';
import type { ScanJobResponse } from '@impact-scan/shared';

const isbn = '9783831047185';
function setup(respond: (url: string) => Response, options: Partial<Env> = {}) {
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
  const env = makeEnv(db, options);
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
it.each([true, false])('requires an exact Icecat model match (%s)', async (exact) => {
  const { scan } = setup(
    (url) =>
      url.includes('icecat')
        ? Response.json({
            data: {
              GeneralInfo: {
                ProductName: 'K2',
                Brand: 'Sample',
                GTIN: [exact ? '4008452027596' : '4008452027597'],
              },
            },
          })
        : new Response('', { status: 404 }),
    { ICECAT_USERNAME: 'catalog-user' }
  );
  const result = await scan('4008452027596');
  if (exact)
    expect(result.product).toMatchObject({ name: 'K2', brandText: 'Sample', source: 'icecat' });
  else expect(result.product).toBeNull();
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
it('does not retry a restricted Icecat brand as a server error', async () => {
  const { scan, calls } = setup(
    (url) =>
      url.includes('icecat')
        ? Response.json({ StatusCode: 9 }, { status: 403 })
        : new Response('', { status: 404 }),
    { ICECAT_USERNAME: 'test' }
  );
  expect((await scan('4008452027596')).status).toBe('completed');
  expect((await scan('4008452027596')).product).toBeNull();
  expect(calls).toHaveLength(2);
});
it('does not skip a newly enabled Icecat source based on a general miss', async () => {
  const { scan, calls, env } = setup((url) =>
    url.includes('icecat')
      ? Response.json({ data: { GeneralInfo: { ProductName: 'K2', GTIN: ['4008452027596'] } } })
      : new Response('', { status: 404 })
  );
  await scan('4008452027596');
  env.ICECAT_USERNAME = 'test';
  expect((await scan('4008452027596')).product?.name).toBe('K2');
  expect(calls).toHaveLength(2);
});
it('uses the enabled Icecat source after a general product without a model', async () => {
  const { scan } = setup(
    (url) =>
      url.includes('icecat')
        ? Response.json({ data: { GeneralInfo: { ProductName: 'K2', GTIN: ['4008452027596'] } } })
        : Response.json({ product: { product_type: 'product', brands: 'Test' } }),
    { ICECAT_USERNAME: 'test' }
  );
  expect((await scan('4008452027596')).product?.name).toBe('K2');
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
  expect((await scan(gtin)).product).toMatchObject({ name: 'Modell A', source: 'manual' });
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
