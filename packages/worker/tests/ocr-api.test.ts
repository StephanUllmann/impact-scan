import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AiUsageSummarySchema,
  ConfirmScanObservationResponseSchema,
  OcrJobResponseSchema,
  type LookupResponse,
  type OcrModelExtraction,
} from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import type { VertexOcrClient, VertexOcrResult } from '../src/ai/vertexClient.js';
import type { Env } from '../src/types.js';
import { createTestD1 } from './helpers/sqliteD1.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  path.resolve(__dirname, '../migrations/0001_init.sql'),
  path.resolve(__dirname, '../migrations/0002_catalog.sql'),
  path.resolve(__dirname, '../migrations/0003_phase2_ocr.sql'),
];
const LOCAL_SEEDS = [
  path.resolve(__dirname, '../seeds/0001_products.sql'),
  path.resolve(__dirname, '../seeds/0002_local_fixtures.sql'),
];
const FIXED_NOW = new Date('2026-12-20T10:00:00Z');
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ALLOW_DEV_AUTH: 'true',
    CF_ACCESS_TEAM_DOMAIN: '',
    CF_ACCESS_AUD: '',
    OFF_USER_AGENT: 'impact-scan-test/0.1',
    OFF_API_BASE_URL: 'https://off.example.test',
    AI_OCR_DAILY_LIMIT: '5',
    AI_DOC_DAILY_LIMIT: '2',
    ...overrides,
  };
}

function makeFakeVertexClient(handler: () => Promise<VertexOcrResult>): {
  client: VertexOcrClient;
  calls: () => number;
} {
  let count = 0;
  const client = {
    config: {
      projectId: 'test-proj',
      location: 'global',
      ocrModel: 'gemini-helium',
      thinkingLevel: 'LOW',
      clientEmail: 'ocr@test-proj.iam.gserviceaccount.com',
      privateKey: '',
      maxOutputTokens: 1024,
      uiTimeoutMs: 10_000,
      bgTimeoutMs: 25_000,
      inputPricePer1mMicroUsd: 1_500_000,
      outputPricePer1mMicroUsd: 7_500_000,
    },
    async extractLabel() {
      count++;
      return handler();
    },
  } as unknown as VertexOcrClient;
  return { client, calls: () => count };
}

function ocrFormData(params: {
  requestId: string;
  gtin: string;
  bytes?: Uint8Array;
  mimeType?: string;
}): FormData {
  const form = new FormData();
  form.set('requestId', params.requestId);
  form.set('gtin', params.gtin);
  const bytes = params.bytes ?? VALID_JPEG;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  form.set('image', new File([copy], 'label.jpg', { type: params.mimeType ?? 'image/jpeg' }));
  return form;
}

describe('Phase 2 Worker OCR & per-pack observation correction APIs', () => {
  it('returns 503 ocr_not_configured when Vertex AI is not set up, leaving normal lookup intact', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const app = createApp({ now: () => FIXED_NOW });
    const env = makeEnv(db);

    const ocrRes = await app.request(
      '/api/scans/scan-no-vertex/ocr',
      {
        method: 'POST',
        body: ocrFormData({ requestId: 'ocr-req-no-vertex', gtin: '2000000000084' }),
      },
      env
    );
    expect(ocrRes.status).toBe(503);
    const body = (await ocrRes.json()) as { error: string };
    expect(body.error).toBe('ocr_not_configured');

    // App still answers normal lookup without Vertex
    const lookup = await app.request('/api/lookup?gtin=2000000000084', {}, env);
    expect(lookup.status).toBe(200);
  });

  it('A08: returns ambiguous proposal for 016 vs 018 without auto-saving, is idempotent on requestId, and confirming pack 1 never changes pack 2', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const fakeExtraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE BY-016 EG',
          confidence: 'medium',
          alternativeReadings: ['DE BY-018 EG'],
          ambiguousChars: [{ readChar: '6', alternatives: ['8'], reason: 'Glanzstelle' }],
          issues: ['reflection', 'uncertain_digit'],
        },
      ],
      brandText: 'Hofkäse Beispiel',
      productName: 'Schnittkäse',
      manufacturerText: null,
      imageIssues: ['reflection'],
    };

    const fake = makeFakeVertexClient(async () => ({
      ok: true,
      extraction: fakeExtraction,
      usage: {
        promptTokens: 900,
        outputTokens: 140,
        thoughtsTokens: 60,
        totalTokens: 1100,
        estimatedCostMicroUsd: 170,
        latencyMs: 420,
        model: 'gemini-helium',
      },
    }));

    const app = createApp({ now: () => FIXED_NOW, vertexOcrClient: fake.client });
    const env = makeEnv(db);

    // 1. Upload label photo for pack 1 -> returns ambiguous proposal, does NOT write pack_observations yet!
    const res1 = await app.request(
      '/api/scans/scan-pack-1/ocr',
      {
        method: 'POST',
        body: ocrFormData({ requestId: 'ocr-req-pack-1', gtin: '2000000000084' }),
      },
      env
    );
    expect(res1.status).toBe(200);
    const ocr1 = OcrJobResponseSchema.parse(await res1.json());
    expect(ocr1.status).toBe('completed');
    expect(ocr1.analysis?.outcome).toBe('ambiguous_proposal');
    expect(ocr1.analysis?.isUncertain).toBe(true);
    expect(ocr1.analysis?.candidates.map((c) => c.normalizedMark)).toEqual([
      'DE BY-016 EG',
      'DE BY-018 EG',
    ]);
    expect(fake.calls()).toBe(1);

    // Verify NO observation was silently persisted before user confirmation!
    const beforeConfirmLookup = (await (
      await app.request('/api/lookup?gtin=2000000000084', {}, env)
    ).json()) as LookupResponse;
    expect(beforeConfirmLookup.observations).toHaveLength(0);

    // 2. Retry same requestId with same image -> cached response, ZERO extra Vertex call!
    const res1Retry = await app.request(
      '/api/scans/scan-pack-1/ocr',
      {
        method: 'POST',
        body: ocrFormData({ requestId: 'ocr-req-pack-1', gtin: '2000000000084' }),
      },
      env
    );
    expect(res1Retry.status).toBe(200);
    expect(fake.calls()).toBe(1);

    // 3. Reuse same requestId with DIFFERENT image bytes -> 409 conflict!
    const conflict = await app.request(
      '/api/scans/scan-pack-1/ocr',
      {
        method: 'POST',
        body: ocrFormData({
          requestId: 'ocr-req-pack-1',
          gtin: '2000000000084',
          bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x99, 0x99, 0xff, 0xd9]),
        }),
      },
      env
    );
    expect(conflict.status).toBe(409);

    // 4. Recovery via GET /api/scans/:id/ocr/:requestId
    const recovered = await app.request('/api/scans/scan-pack-1/ocr/ocr-req-pack-1', {}, env);
    expect(recovered.status).toBe(200);
    expect(OcrJobResponseSchema.parse(await recovered.json()).requestId).toBe('ocr-req-pack-1');

    // 5. User confirms DE BY-018 EG for pack 1, and DE BY-016 EG for pack 2
    const confirm1 = await app.request(
      '/api/scans/scan-pack-1/observation',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gtin: '2000000000084',
          action: 'confirm',
          rawMark: 'DE BY-018 EG',
          readMethod: 'ocr',
          ocrRequestId: 'ocr-req-pack-1',
        }),
      },
      env
    );
    expect(confirm1.status).toBe(200);
    const confirmed1 = ConfirmScanObservationResponseSchema.parse(await confirm1.json());
    expect(confirmed1.scan.evaluation?.involvedActors.map((a) => a.actorId)).toEqual([
      'actor-test-fac-018',
    ]);

    const confirm2 = await app.request(
      '/api/scans/scan-pack-2/observation',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gtin: '2000000000084',
          action: 'confirm',
          rawMark: 'DE BY-016 EG',
          readMethod: 'manual_mark',
        }),
      },
      env
    );
    expect(confirm2.status).toBe(200);
    const confirmed2 = ConfirmScanObservationResponseSchema.parse(await confirm2.json());
    expect(confirmed2.scan.evaluation?.involvedActors.map((a) => a.actorId)).toEqual([
      'actor-test-fac-016',
    ]);

    // 6. Now user corrects pack 1 from DE BY-018 EG to legacy DE EFP-18 EG -> pack 2 remains untouched!
    const correct1 = await app.request(
      '/api/scans/scan-pack-1/observation',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gtin: '2000000000084',
          action: 'confirm',
          rawMark: 'DE EFP-18 EG',
          readMethod: 'manual_mark',
        }),
      },
      env
    );
    expect(correct1.status).toBe(200);

    const afterCorrectionLookup = (await (
      await app.request('/api/lookup?gtin=2000000000084', {}, env)
    ).json()) as LookupResponse;
    expect(afterCorrectionLookup.observations).toHaveLength(2);
    const obsPack1 = afterCorrectionLookup.observations.find(
      (o) => o.id === 'obs-scan-scan-pack-1'
    );
    const obsPack2 = afterCorrectionLookup.observations.find(
      (o) => o.id === 'obs-scan-scan-pack-2'
    );
    expect(obsPack1?.normalizedMark).toBe('DE EFP-18 EG');
    expect(obsPack1?.resolvedActorId).toBe('actor-test-fac-018');
    expect(obsPack2?.normalizedMark).toBe('DE BY-016 EG');
    expect(obsPack2?.resolvedActorId).toBe('actor-test-fac-016');

    // Barcode-only lookup now sees two different establishments -> needsOvalHint = true (A07)!
    expect(afterCorrectionLookup.evaluation.needsOvalHint).toBe(true);
    expect(afterCorrectionLookup.evaluation.involvedActors).toHaveLength(0);

    // 7. AI usage endpoint tracks token usage, reasoning tokens, and confirmed assignment cost!
    const usageRes = await app.request('/api/ai/usage', {}, env);
    expect(usageRes.status).toBe(200);
    const usage = AiUsageSummarySchema.parse(await usageRes.json());
    expect(usage.configured).toBe(true);
    const ocrStats = usage.features.find((f) => f.feature === 'ocr')!;
    expect(ocrStats.completedCount).toBe(1);
    expect(ocrStats.thoughtsTokens).toBe(60);
    expect(ocrStats.successfulAssignments).toBe(1);
    expect(ocrStats.costPerAssignmentMicroUsd).toBe(170);
  });

  it('defers OCR with 202 when daily quota is exhausted and rejects invalid/non-image uploads with 400', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const fake = makeFakeVertexClient(async () => ({
      ok: true,
      extraction: {
        marks: [],
        brandText: null,
        productName: null,
        manufacturerText: null,
        imageIssues: [],
      },
      usage: {
        promptTokens: 500,
        outputTokens: 30,
        thoughtsTokens: 0,
        totalTokens: 530,
        estimatedCostMicroUsd: 62,
        latencyMs: 250,
        model: 'gemini-helium',
      },
    }));

    const app = createApp({ now: () => FIXED_NOW, vertexOcrClient: fake.client });
    const env = makeEnv(db, { AI_OCR_DAILY_LIMIT: '1' });

    // Non-image bytes rejected before touching quota!
    const badImg = await app.request(
      '/api/scans/scan-bad-img/ocr',
      {
        method: 'POST',
        body: ocrFormData({
          requestId: 'ocr-req-bad-img',
          gtin: '2000000000084',
          bytes: new TextEncoder().encode('not-an-image'),
        }),
      },
      env
    );
    expect(badImg.status).toBe(400);
    expect(fake.calls()).toBe(0);

    // First valid OCR uses the 1 daily slot
    const first = await app.request(
      '/api/scans/scan-q-1/ocr',
      {
        method: 'POST',
        body: ocrFormData({ requestId: 'ocr-req-q-1', gtin: '2000000000084' }),
      },
      env
    );
    expect(first.status).toBe(200);
    expect(fake.calls()).toBe(1);

    // Second valid OCR -> 202 deferred with ocr_quota_exceeded, zero Vertex call!
    const second = await app.request(
      '/api/scans/scan-q-2/ocr',
      {
        method: 'POST',
        body: ocrFormData({ requestId: 'ocr-req-q-2', gtin: '2000000000084' }),
      },
      env
    );
    expect(second.status).toBe(202);
    const secondBody = OcrJobResponseSchema.parse(await second.json());
    expect(secondBody.status).toBe('queued');
    expect(secondBody.errorCode).toBe('ocr_quota_exceeded');
    expect(secondBody.retryAfterSeconds).toBeGreaterThan(0);
    expect(fake.calls()).toBe(1);
  });
});

describe('Recovery and scan identity', () => {
  const gtin = '2000000000084';
  const scanId = 'scan-recovery';
  const requestId = 'ocr-recovery';
  const patch = (fields: Record<string, unknown> = {}) => ({
    method: 'PATCH',
    body: JSON.stringify({ gtin, action: 'confirm', rawMark: 'DE BY-016 EG', ...fields }),
  });

  it('A04: preserves a deferred lookup until it finishes, then accepts the correction', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const env = makeEnv(db);
    const unknown = '4006381333931';
    let time = FIXED_NOW.getTime();
    let calls = 0;
    const app = createApp({
      now: () => new Date(time),
      fetchFn: async () =>
        ++calls === 1
          ? new Response('', { status: 429, headers: { 'Retry-After': '60' } })
          : Response.json({ status: 1, product: { code: unknown, product_name: 'Käse' } }),
    });
    const submit = () =>
      app.request(
        '/api/scans',
        {
          method: 'POST',
          body: JSON.stringify({ id: scanId, gtin: unknown, scannedAt: FIXED_NOW.toISOString() }),
        },
        env
      );
    const confirm = () =>
      app.request(`/api/scans/${scanId}/observation`, patch({ gtin: unknown }), env);
    expect((await submit()).status).toBe(202);
    expect((await confirm()).status).toBe(409);
    expect(await db.prepare('SELECT status, raw_mark FROM scan_jobs').first()).toEqual({
      status: 'queued',
      raw_mark: null,
    });
    time += 3600_000;
    expect((await submit()).status).toBe(200);
    expect(calls).toBe(2);
    const confirmed = ConfirmScanObservationResponseSchema.parse(await (await confirm()).json());
    expect(confirmed.observationId).toBe(`obs-scan-${scanId}`);
    expect(confirmed.scan.catalogLookupStatus).toBe('off_hit');
  });

  it('A08: rejects mismatched GTINs and unrelated OCR references before changing observations', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const env = makeEnv(db);
    const fake = makeFakeVertexClient(async () => {
      throw new Error('conflicting upload');
    });
    const app = createApp({ now: () => FIXED_NOW, vertexOcrClient: fake.client });
    const url = `/api/scans/${scanId}/observation`;
    expect((await app.request(url, patch(), env)).status).toBe(200);
    const mismatchedUpload = await app.request(
      `/api/scans/${scanId}/ocr`,
      {
        method: 'POST',
        body: ocrFormData({ requestId, gtin: '2000000000077' }),
      },
      env
    );
    expect(mismatchedUpload.status).toBe(409);
    expect(fake.calls()).toBe(0);
    for (const action of ['confirm', 'reject']) {
      expect((await app.request(url, patch({ gtin: '2000000000077', action }), env)).status).toBe(
        409
      );
    }
    await db
      .prepare(`INSERT INTO ocr_jobs
      (request_id, scan_id, gtin, image_sha256, status, created_at, updated_at)
      VALUES (?, 'another-scan', ?, 'hash', 'completed', ?, ?)`)
      .bind(requestId, gtin, FIXED_NOW.toISOString(), FIXED_NOW.toISOString())
      .run();
    const wrongOcr = patch({ readMethod: 'ocr', ocrRequestId: requestId, rawMark: 'DE BY-018 EG' });
    expect((await app.request(url, wrongOcr, env)).status).toBe(409);
    await db
      .prepare('UPDATE ocr_jobs SET scan_id = ?, gtin = ? WHERE request_id = ?')
      .bind(scanId, '2000000000077', requestId)
      .run();
    expect((await app.request(url, wrongOcr, env)).status).toBe(409);
    expect(
      await db
        .prepare('SELECT gtin, raw_mark, confirmation_status FROM pack_observations WHERE id = ?')
        .bind(`obs-scan-${scanId}`)
        .first()
    ).toMatchObject({ gtin, raw_mark: 'DE BY-016 EG', confirmation_status: 'confirmed' });
  });

  it('A03: only allows retry after an interrupted OCR lock expires, using the same request ID', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const env = makeEnv(db);
    let time = FIXED_NOW.getTime();
    const fake = makeFakeVertexClient(async () => ({
      ok: true,
      extraction: {
        marks: [],
        imageIssues: [],
        brandText: null,
        productName: null,
        manufacturerText: null,
      },
      usage: {
        promptTokens: 1,
        outputTokens: 1,
        thoughtsTokens: 0,
        totalTokens: 2,
        estimatedCostMicroUsd: 1,
        latencyMs: 1,
        model: 'test',
      },
    }));
    const app = createApp({ now: () => new Date(time), vertexOcrClient: fake.client });
    const url = `/api/scans/${scanId}/ocr`;
    const upload = () =>
      app.request(url, { method: 'POST', body: ocrFormData({ requestId, gtin }) }, env);
    const status = async () =>
      OcrJobResponseSchema.parse(await (await app.request(`${url}/${requestId}`, {}, env)).json());
    // Simulate interruption after the lock was acquired, before a result was persisted.
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', VALID_JPEG)).toString('hex');
    await db
      .prepare(`INSERT INTO ocr_jobs
      (request_id, scan_id, gtin, image_sha256, status, lock_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'processing', ?, ?, ?)`)
      .bind(
        requestId,
        scanId,
        gtin,
        hash,
        new Date(time + 35000).toISOString(),
        FIXED_NOW.toISOString(),
        FIXED_NOW.toISOString()
      )
      .run();
    expect((await status()).status).toBe('processing');
    expect((await upload()).status).toBe(202);
    time += 35000;
    expect((await status()).status).toBe('queued');
    expect((await upload()).status).toBe(200);
    expect((await status()).status).toBe('completed');
    expect(fake.calls()).toBe(1);
  });
});
