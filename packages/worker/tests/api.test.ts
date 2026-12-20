import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  computeSnapshotDataHash,
  computeGs1CheckDigit,
  evaluateProduct,
  SnapshotPayloadSchema,
  type LookupResponse,
  type ScanJobResponse,
} from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import type { Env } from '../src/types.js';
import { createTestD1 } from './helpers/sqliteD1.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.resolve(__dirname, '../migrations/0001_init.sql');
const CATALOG_PATH = path.resolve(__dirname, '../migrations/0002_catalog.sql');
const PRODUCTS_PATH = path.resolve(__dirname, '../seeds/0001_products.sql');
const LOCAL_SEEDS = [PRODUCTS_PATH, path.resolve(__dirname, '../seeds/0002_local_fixtures.sql')];
const FIXED_NOW = new Date('2026-12-20T10:00:00Z');

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ALLOW_DEV_AUTH: 'true',
    CF_ACCESS_TEAM_DOMAIN: '',
    CF_ACCESS_AUD: '',
    OFF_USER_AGENT: 'impact-scan-test/0.1',
    OFF_API_BASE_URL: 'https://off.example.test',
    ...overrides,
  };
}

function base64UrlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('Worker API & Cloudflare Access integration', () => {
  it('enforces Cloudflare Access JWT verification in production mode and verifies RS256 tokens', async () => {
    const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, ...LOCAL_SEEDS]);

    // Generate real ephemeral RSA keypair for Access JWKS test
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const jwksFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/cdn-cgi/access/certs')) {
        return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid: 'k1', alg: 'RS256' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const app = createApp({ fetchFn: jwksFetch, now: () => FIXED_NOW });
    const prodEnv = makeEnv(db, {
      ALLOW_DEV_AUTH: 'false',
      CF_ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-impact-scan-123',
    });

    const nowSec = Math.floor(FIXED_NOW.getTime() / 1000);
    const claims = { aud: ['aud-impact-scan-123'], exp: nowSec + 3600, email: 'user@example.com' };
    const sign = async (
      payload: object,
      key = keyPair.privateKey,
      header: object = { alg: 'RS256', kid: 'k1' }
    ) => {
      const input = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
      const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key,
        new TextEncoder().encode(input)
      );
      return `${input}.${base64UrlEncode(new Uint8Array(signature))}`;
    };
    const request = (headers: Record<string, string>) =>
      app.request('/api/snapshot/meta', { headers }, prodEnv);

    // Missing JWT -> 401 access_session_expired
    const unauth = await request({});
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({ error: 'access_session_expired' });

    // Valid RS256 JWT -> 200, from the header or the Access cookie
    const jwt = await sign(claims);
    expect((await request({ 'Cf-Access-Jwt-Assertion': jwt })).status).toBe(200);
    expect((await request({ Cookie: `other=1; CF_Authorization=${jwt}` })).status).toBe(200);

    const attacker = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const [header, , signature] = jwt.split('.');
    const tampered = base64UrlEncode(JSON.stringify({ ...claims, email: 'other@example.com' }));
    const rejected: Array<[reason: string, token: string]> = [
      ['invalid_signature', await sign(claims, attacker.privateKey)],
      ['invalid_signature', `${header}.${tampered}.${signature}`],
      ['unsupported_alg', await sign(claims, undefined, { alg: 'none', kid: 'k1' })],
      ['unknown_kid', await sign(claims, undefined, { alg: 'RS256', kid: 'k2' })],
      ['invalid_audience', await sign({ ...claims, aud: ['aud-other-app'] })],
      ['invalid_audience', await sign({ ...claims, aud: undefined })],
      ['token_expired', await sign({ ...claims, exp: nowSec })],
      ['token_expired', await sign({ ...claims, exp: undefined })],
      ['token_not_yet_valid', await sign({ ...claims, nbf: nowSec + 61 })],
      ['malformed_jwt', 'not-a-jwt'],
    ];
    for (const [reason, token] of rejected) {
      const response = await request({ 'Cf-Access-Jwt-Assertion': token });
      expect(response.status, reason).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'access_session_expired', reason });
    }
  });

  it('publishes only the four real products in production and refuses to overwrite a live snapshot', async () => {
    const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, PRODUCTS_PATH]);
    const app = createApp({ now: () => FIXED_NOW });
    const res = await app.request('/api/snapshot', {}, makeEnv(db));
    const { data } = SnapshotPayloadSchema.parse(await res.json());
    expect(data.products.map((p) => p.gtin).sort()).toEqual([
      '3017620422003',
      '4008452027589',
      '4008452044241',
      '4335619081925',
    ]);
    expect(data.events).toHaveLength(0);
    expect(data.evidence).toHaveLength(5);
    expect(await db.prepare('SELECT COUNT(*) FROM catalog_checks').first('COUNT(*)')).toBe(4);
    await db.exec("UPDATE snapshot_meta SET version = 'live'");
    await expect(db.exec(readFileSync(PRODUCTS_PATH, 'utf8'))).rejects.toThrow(/UNIQUE/);
    expect(await db.prepare('SELECT version FROM snapshot_meta').first('version')).toBe('live');
  });

  it('GET /api/lookup evaluates seeded Phase 0 & synthetic fixtures and matches offline snapshot evaluation identically', async () => {
    const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, ...LOCAL_SEEDS]);
    const app = createApp({ now: () => FIXED_NOW });
    const env = makeEnv(db);

    // Fetch full snapshot and verify SHA-256 integrity & ETag 304
    const snapRes = await app.request('/api/snapshot', {}, env);
    expect(snapRes.status).toBe(200);
    const etag = snapRes.headers.get('ETag');
    expect(etag).toBeTruthy();

    const notModified = await app.request(
      '/api/snapshot',
      { headers: { 'If-None-Match': etag! } },
      env
    );
    expect(notModified.status).toBe(304);

    const parsedSnap = SnapshotPayloadSchema.parse(await snapRes.json());
    const computedHash = await computeSnapshotDataHash(parsedSnap.data);
    expect(computedHash).toBe(parsedSnap.meta.sha256);

    const expectedStatuses: Record<string, string> = {
      '3017620422003': 'unknown', // Nutella Phase 0 real sample
      '4008452027589': 'unknown', // Weihenstephan Phase 0 real sample
      '2000000000060': 'unknown', // A06 small business
      '2000000000077': 'unknown', // A07 2 ovals
      '2000000000107': 'concern', // A10 environmental ruling
      '2000000000114': 'concern', // A11 labor ruling (before exclusion)
      '2000000000121': 'clear', // A12 fully checked
      '2000000000138': 'stale', // A13 expired May 2026
    };

    for (const [gtin, expectedStatus] of Object.entries(expectedStatuses)) {
      const lookupRes = await app.request(`/api/lookup?gtin=${gtin}`, {}, env);
      expect(lookupRes.status).toBe(200);
      const onlineBody = (await lookupRes.json()) as LookupResponse;
      expect(onlineBody.evaluation.effectiveStatus).toBe(expectedStatus);

      // Reproducibility check: offline evaluation on snapshot MUST match online Worker output!
      const offlineEval = evaluateProduct({
        gtin,
        data: parsedSnap.data,
        evaluationDate: FIXED_NOW.toISOString(),
      });
      expect(offlineEval.effectiveStatus).toBe(onlineBody.evaluation.effectiveStatus);
      expect(offlineEval.primaryReason).toBe(onlineBody.evaluation.primaryReason);
    }

    // Invalid GTIN rejected with 400
    const badGtin = await app.request('/api/lookup?gtin=3017620422004', {}, env);
    expect(badGtin.status).toBe(400);
  });

  it('POST /api/scans is idempotent on scan ID, fetches unknown GTIN from OFF once, filters FSC codes, and handles 404 & 429 cleanly (A02, A03, A04)', async () => {
    const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, ...LOCAL_SEEDS]);
    let offCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      offCalls++;
      if (url.includes('4008452027596')) {
        return new Response(JSON.stringify({ status: 'failure' }), { status: 404 });
      }
      if (url.includes('4001724819806')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            product: {
              code: '4001724819806',
              product_name: 'Beispiel Pizza',
              brands: 'Testmarke',
              emb_codes: 'DE NW-12345 EG, FSC-C014047',
              last_modified_t: 1766000000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('4006381333931')) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '45' } });
      }
      return new Response('not found', { status: 404 });
    };

    const app = createApp({ fetchFn: mockFetch, now: () => FIXED_NOW });
    const env = makeEnv(db);

    // 1. Unknown GTIN found via OFF -> fetches once, second call with SAME scan ID does NOT hit OFF again!
    const scanReq = {
      id: 'scan-uuid-idempotent-1',
      gtin: '4001724819806',
      scannedAt: FIXED_NOW.toISOString(),
    };
    const first = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scanReq),
      },
      env
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as ScanJobResponse;
    expect(firstBody.catalogLookupStatus).toBe('off_hit');
    expect(firstBody.product?.name).toBe('Beispiel Pizza');
    expect(firstBody.evidence.some((e) => e.sourceName.includes('Open Food Facts'))).toBe(true);
    expect(offCalls).toBe(1);

    // Duplicate POST with same scan ID (e.g. after dropped response / A03)
    const duplicate = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(scanReq),
      },
      env
    );
    expect(duplicate.status).toBe(200);
    expect(offCalls).toBe(1); // Zero extra external calls!

    // Recovery via GET /api/scans/:id
    const fetched = await app.request('/api/scans/scan-uuid-idempotent-1', {}, env);
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as ScanJobResponse;
    expect(fetchedBody.id).toBe('scan-uuid-idempotent-1');

    // 2. Definitive OFF 404 (4008452027596) completes immediately without retry loop (A04)
    const notFoundScan = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'scan-uuid-404-1',
          gtin: '4008452027596',
          scannedAt: FIXED_NOW.toISOString(),
        }),
      },
      env
    );
    expect(notFoundScan.status).toBe(200);
    const nfBody = (await notFoundScan.json()) as ScanJobResponse;
    expect(nfBody.status).toBe('completed');
    expect(nfBody.catalogLookupStatus).toBe('off_not_found');
    expect(nfBody.evaluation?.effectiveStatus).toBe('unknown');

    // 3. Transient OFF 429 queues scan with retryAfterSeconds (A04)
    const rateLimited = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'scan-uuid-429-1',
          gtin: '4006381333931',
          scannedAt: FIXED_NOW.toISOString(),
        }),
      },
      env
    );
    expect(rateLimited.status).toBe(202);
    const rlBody = (await rateLimited.json()) as ScanJobResponse;
    expect(rlBody.status).toBe('queued');
    expect(rlBody.retryAfterSeconds).toBe(45);
  });

  it('PUT & DELETE /api/decisions store personal exclusions separately and re-evaluate immediately (A11)', async () => {
    const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, ...LOCAL_SEEDS]);
    const app = createApp({ now: () => FIXED_NOW });
    const env = makeEnv(db);

    // Add exclusion for GlobalFood Holding AG
    const putRes = await app.request(
      '/api/decisions/excl-globalfood',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'actor',
          targetId: 'actor-test-globalfood',
          decisionKind: 'exclusion_actor',
          note: 'Konzern meiden',
        }),
      },
      env
    );
    expect(putRes.status).toBe(200);

    const afterExclude = (await (
      await app.request('/api/lookup?gtin=2000000000114', {}, env)
    ).json()) as LookupResponse;
    expect(afterExclude.evaluation.effectiveStatus).toBe('avoid');

    // Delete exclusion -> returns to concern
    const delRes = await app.request('/api/decisions/excl-globalfood', { method: 'DELETE' }, env);
    expect(delRes.status).toBe(200);

    const afterRemove = (await (
      await app.request('/api/lookup?gtin=2000000000114', {}, env)
    ).json()) as LookupResponse;
    expect(afterRemove.evaluation.effectiveStatus).toBe('concern');
  });
});

function setupCatalog(status = 404) {
  const db = createTestD1([MIGRATION_PATH, CATALOG_PATH, ...LOCAL_SEEDS]);
  const env = makeEnv(db);
  let current = FIXED_NOW;
  let calls = 0;
  let responseStatus = status;
  const app = createApp({
    now: () => current,
    fetchFn: async () => {
      calls++;
      if (responseStatus !== 200) return new Response('', { status: responseStatus });
      return Response.json({
        status: 'success',
        product: {
          product_name: 'Version ' + calls,
          last_modified_t: 1700000000,
          emb_codes: calls === 1 ? 'DE SN-008 EG' : 'DE BY-103 EG',
        },
      });
    },
  });
  const get = (reqPath: string) => app.request(reqPath, {}, env);
  const post = (id: string, gtin = '4008452027596', rawMark: string | null = null) =>
    app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, gtin, rawMark, scannedAt: FIXED_NOW.toISOString() }),
      },
      env
    );
  return {
    db,
    get,
    post,
    calls: () => calls,
    setTime: (iso: string) => {
      current = new Date(iso);
    },
    setStatus: (value: number) => {
      responseStatus = value;
    },
  };
}

describe('Catalog freshness and durable scan claims', () => {
  it('keeps an explicit OFF revocation across a catalog refresh', async () => {
    const api = setupCatalog(200);
    expect((await api.post('first-job')).status).toBe(200);
    const id = 'ev-off-4008452027596';
    await api.db
      .prepare('UPDATE evidence SET retracted_at = ? WHERE id = ?')
      .bind(FIXED_NOW.toISOString(), id)
      .run();
    api.setTime('2027-02-01T12:00:00Z');
    expect((await api.post('second-job')).status).toBe(200);
    expect(api.calls()).toBe(2);
    expect(
      await api.db
        .prepare('SELECT retracted_at FROM evidence WHERE id = ?')
        .bind(id)
        .first('retracted_at')
    ).toBe(FIXED_NOW.toISOString());
  });

  it.each([200, 404])(
    'reuses OFF %i for one month across jobs and manual observations',
    async (status) => {
      const api = setupCatalog(status);
      api.setTime('2027-01-31T12:00:00Z');
      expect((await api.post('first-job')).status).toBe(200);
      api.setTime('2027-02-28T11:59:59Z');
      expect((await api.post('second-job', undefined, 'DE BY-103 EG')).status).toBe(200);
      expect(api.calls()).toBe(1);
      api.setTime('2027-02-28T12:00:00Z');
      const fresh = (await (await api.post('third-job')).json()) as ScanJobResponse;
      expect(api.calls()).toBe(2);
      if (status === 200) {
        expect(fresh.product?.name).toBe('Version 2');
        const lookup = (await (
          await api.get('/api/lookup?gtin=4008452027596')
        ).json()) as LookupResponse;
        expect(lookup.evidence).toContainEqual(
          expect.objectContaining({ id: 'ev-off-4008452027596', retractedAt: null })
        );
        expect(lookup.observations.map((o) => o.readMethod).sort()).toEqual([
          'manual_mark',
          'off_candidate',
        ]);
        expect(lookup.observations.every((o) => o.normalizedMark === 'DE BY-103 EG')).toBe(true);
      } else {
        expect(fresh.catalogLookupStatus).toBe('off_not_found');
      }
    }
  );

  it('claims a new ID and a queued ID only once even under concurrent submission', async () => {
    const api = setupCatalog(503);
    const submitTwice = () => Promise.all([api.post('same-uuid'), api.post('same-uuid')]);
    const first = await submitTwice();
    expect(first.map((r) => r.status)).toEqual([202, 202]);
    expect(api.calls()).toBe(1);
    api.setTime('2026-12-20T10:01:01Z');
    api.setStatus(404);
    const retried = await submitTwice();
    expect(retried.some((r) => r.status === 200)).toBe(true);
    expect(api.calls()).toBe(2);
    expect((await api.post('same-uuid', '2000000000107')).status).toBe(409);
  });

  it('deduplicates research across different simultaneous job IDs', async () => {
    const api = setupCatalog();
    await Promise.all([api.post('first-uuid'), api.post('second-uuid')]);
    expect(api.calls()).toBe(1);
  });

  it('enforces 15 calls per rolling minute for different GTINs and resumes after the limit', async () => {
    const api = setupCatalog();
    for (let i = 0; i < 16; i++) {
      const prefix = String(5000000 + i);
      const response = await api.post('test-uuid-' + i, prefix + computeGs1CheckDigit(prefix));
      expect(response.status).toBe(i < 15 ? 200 : 202);
    }
    expect(api.calls()).toBe(15);
    api.setTime('2026-12-20T10:01:00Z');
    expect((await api.post('resumed-job')).status).toBe(200);
    expect(api.calls()).toBe(16);
  });

  it('respects OFF Retry-After across different GTINs without caching failure as a miss', async () => {
    const api = setupCatalog(429);
    await api.post('limited-one');
    expect((await api.post('limited-two', '4006381333931')).status).toBe(202);
    expect(api.calls()).toBe(1);
    api.setStatus(200);
    api.setTime('2026-12-20T10:01:00Z');
    expect((await api.post('limited-one')).status).toBe(200);
    expect(api.calls()).toBe(2);
  });

  it('returns the OFF evidence for every real sample including products without an oval', async () => {
    const api = setupCatalog();
    for (const gtin of ['3017620422003', '4335619081925', '4008452027589', '4008452044241']) {
      const result = (await (await api.get('/api/lookup?gtin=' + gtin)).json()) as LookupResponse;
      expect(result.evidence.some((e) => e.datasetId === gtin)).toBe(true);
    }
  });

  it('routes a successful Access login back to the app', async () => {
    const res = await setupCatalog().get('/api/login');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
  });

  it('reuses the published digest without reading the whole catalog, invalidates on change', async () => {
    const api = setupCatalog(200);
    const meta = async () => (await api.get('/api/snapshot/meta')).json();
    const before = await meta();
    const prepare = vi.spyOn(api.db, 'prepare');
    expect(await meta()).toEqual(before);
    expect(prepare.mock.calls.some(([sql]) => sql.includes('FROM products'))).toBe(false);
    await api.post('catalog-update');
    const after = await meta();
    expect(after).not.toEqual(before);
    const full = SnapshotPayloadSchema.parse(await (await api.get('/api/snapshot')).json());
    expect(after).toEqual(full.meta);
    expect(await computeSnapshotDataHash(full.data)).toBe(full.meta.sha256);
  });
});

it('migrates existing catalog products without using the upstream modification date for freshness', async () => {
  const db = createTestD1([MIGRATION_PATH]);
  await db.exec(`INSERT INTO products(id, gtin, name, source, source_updated_at, created_at, updated_at)
    VALUES ('existing', '4008452027596', 'Test', 'open_food_facts', '2020-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z', '2028-01-31T12:00:00Z')`);
  await db.exec(`INSERT INTO scan_jobs(id, gtin, scanned_at, status, catalog_lookup_status, created_at, updated_at)
    VALUES ('old-miss', '4006381333931', '2026-03-31', 'completed', 'off_not_found', '2026-03-31', '2026-03-31')`);
  await db.exec(readFileSync(CATALOG_PATH, 'utf8'));
  expect(
    await db
      .prepare('SELECT next_check_at FROM catalog_checks WHERE found = 0')
      .first('next_check_at')
  ).toBe('2026-04-30T00:00:00.000Z');
  expect(
    await db
      .prepare('SELECT next_check_at FROM catalog_checks WHERE found = 1')
      .first('next_check_at')
  ).toBe('2028-02-29T12:00:00.000Z');
});

it('invokes Open Food Facts fetch without binding this to the client instance (Cloudflare Workers compatibility)', async () => {
  const db = createTestD1([MIGRATION_PATH, CATALOG_PATH]);
  const strictFetch = async function (this: unknown, input: RequestInfo | URL) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect this reference');
    }
    const url = typeof input === 'string' ? input : input.toString();
    expect(url).toContain('/api/v3/product/4056489338475.json');
    return Response.json({
      status: 'success',
      product: {
        code: '4056489338475',
        product_name: 'Espresso Ground Coffee',
        brands: 'Bellarom',
        last_modified_t: 1792591789,
      },
    });
  } as typeof fetch;

  const app = createApp({ fetchFn: strictFetch, now: () => FIXED_NOW });
  const res = await app.request(
    '/api/scans',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'scan-workerd-fetch-test',
        gtin: '4056489338475',
        scannedAt: FIXED_NOW.toISOString(),
      }),
    },
    makeEnv(db)
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as ScanJobResponse;
  expect(body.status).toBe('completed');
  expect(body.catalogLookupStatus).toBe('off_hit');
  expect(body.product?.name).toBe('Espresso Ground Coffee');
});
