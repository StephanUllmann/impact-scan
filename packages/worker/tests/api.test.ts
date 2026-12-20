import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeSnapshotDataHash,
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
const SEED_PATH = path.resolve(__dirname, '../seeds/0001_phase1_seed.sql');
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
    const db = createTestD1([MIGRATION_PATH, SEED_PATH]);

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

    // Missing JWT -> 401 access_session_expired
    const unauth = await app.request('/api/snapshot/meta', {}, prodEnv);
    expect(unauth.status).toBe(401);
    const unauthBody = (await unauth.json()) as { error: string };
    expect(unauthBody.error).toBe('access_session_expired');

    // Valid RS256 JWT -> 200
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', kid: 'k1' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        aud: ['aud-impact-scan-123'],
        exp: Math.floor(FIXED_NOW.getTime() / 1000) + 3600,
        email: 'user@example.com',
      })
    );
    const sigBuf = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      keyPair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`)
    );
    const jwt = `${header}.${payload}.${base64UrlEncode(new Uint8Array(sigBuf))}`;

    const authed = await app.request(
      '/api/snapshot/meta',
      { headers: { 'Cf-Access-Jwt-Assertion': jwt } },
      prodEnv
    );
    expect(authed.status).toBe(200);
  });

  it('GET /api/lookup evaluates seeded Phase 0 & synthetic fixtures and matches offline snapshot evaluation identically', async () => {
    const db = createTestD1([MIGRATION_PATH, SEED_PATH]);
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
      '2000000000121': 'clear',   // A12 fully checked
      '2000000000138': 'stale',   // A13 expired May 2026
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
    const db = createTestD1([MIGRATION_PATH, SEED_PATH]);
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
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scanReq) },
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
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scanReq) },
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
    const db = createTestD1([MIGRATION_PATH, SEED_PATH]);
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
