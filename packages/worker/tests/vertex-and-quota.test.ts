import { createApp } from '../src/app.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createTestD1 } from './helpers/sqliteD1.js';
import { parseVertexConfig, VertexTokenProvider } from '../src/ai/vertexAuth.js';
import { VertexOcrClient } from '../src/ai/vertexClient.js';
import { AiUsageRepository } from '../src/db/aiUsage.js';
import type { Env } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  path.resolve(__dirname, '../migrations/0001_init.sql'),
  path.resolve(__dirname, '../migrations/0002_catalog.sql'),
  path.resolve(__dirname, '../migrations/0003_phase2_ocr.sql'),
];

async function generateTestPemPrivateKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let binary = '';
  for (const b of pkcs8) binary += String.fromCharCode(b);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`;
}

describe('VertexTokenProvider & config parsing', () => {
  it('returns null when Vertex configuration is absent so app remains usable without AI', () => {
    const db = createTestD1(MIGRATIONS);
    const env: Env = { DB: db, ALLOW_DEV_AUTH: 'true' };
    expect(parseVertexConfig(env)).toBeNull();
  });

  it('defaults to gemini-helium on global endpoint with LOW thinking level and updated pricing', () => {
    const db = createTestD1(MIGRATIONS);
    const env: Env = {
      DB: db,
      ALLOW_DEV_AUTH: 'true',
      VERTEX_PROJECT_ID: 'impact-scan-private',
      VERTEX_CLIENT_EMAIL: 'ocr@impact-scan-private.iam.gserviceaccount.com',
      VERTEX_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nTEST\\n-----END PRIVATE KEY-----',
    };
    const cfg = parseVertexConfig(env);
    expect(cfg).not.toBeNull();
    expect(cfg?.ocrModel).toBe('gemini-helium');
    expect(cfg?.location).toBe('global');
    expect(cfg?.thinkingLevel).toBe('LOW');
    expect(cfg?.maxOutputTokens).toBe(1024);
    expect(cfg?.inputPricePer1mMicroUsd).toBe(1_500_000);
    expect(cfg?.outputPricePer1mMicroUsd).toBe(7_500_000);
  });

  it('signs RS256 service-account JWT, caches OAuth token until expiry buffer, and invokes fetch without binding this to class instance', async () => {
    const privateKey = await generateTestPemPrivateKey();
    let nowMs = Date.parse('2026-12-20T10:00:00Z');
    let tokenCalls = 0;

    // Simulate Cloudflare Workers workerd brand-check on globalThis.fetch
    const mockFetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation: function called with incorrect this reference');
      }
      const url = typeof input === 'string' ? input : input.toString();
      expect(url).toBe('https://oauth2.googleapis.com/token');
      const body = String(init?.body ?? '');
      expect(body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');
      expect(body).toContain('assertion=');
      tokenCalls++;
      return Response.json({
        access_token: `ya29.test-token-${tokenCalls}`,
        expires_in: 3600,
        token_type: 'Bearer',
      });
    } as typeof fetch;

    const provider = new VertexTokenProvider(
      {
        projectId: 'impact-scan-private',
        location: 'global',
        ocrModel: 'gemini-helium',
        thinkingLevel: 'LOW',
        clientEmail: 'ocr@impact-scan-private.iam.gserviceaccount.com',
        privateKey,
        maxOutputTokens: 1024,
        uiTimeoutMs: 10_000,
        bgTimeoutMs: 25_000,
        inputPricePer1mMicroUsd: 1_500_000,
        outputPricePer1mMicroUsd: 7_500_000,
      },
      mockFetch,
      () => new Date(nowMs)
    );

    const t1 = await provider.getAccessToken();
    expect(t1).toBe('ya29.test-token-1');
    expect(tokenCalls).toBe(1);

    // 30 min later -> still cached
    nowMs += 30 * 60 * 1000;
    expect(await provider.getAccessToken()).toBe('ya29.test-token-1');
    expect(tokenCalls).toBe(1);

    // 59.5 min after issue (within 60s safety window) -> refreshes
    nowMs += 29.5 * 60 * 1000;
    expect(await provider.getAccessToken()).toBe('ya29.test-token-2');
    expect(tokenCalls).toBe(2);
  });
});

describe('VertexOcrClient multimodal structured JSON & error handling', () => {
  it('calls global gemini-helium Vertex endpoint with thinkingLevel, bounded JSON schema, strict fetch binding, and tracks reasoning tokens', async () => {
    const privateKey = await generateTestPemPrivateKey();
    const seenUrls: string[] = [];

    const mockFetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation: function called with incorrect this reference');
      }
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      if (url.includes('oauth2.googleapis.com')) {
        return Response.json({ access_token: 'ya29.ok', expires_in: 3600 });
      }
      const reqJson = JSON.parse(String(init?.body ?? '{}')) as {
        generationConfig?: {
          maxOutputTokens?: number;
          responseMimeType?: string;
          temperature?: number;
          thinkingConfig?: { thinkingLevel?: string };
        };
      };
      expect(reqJson.generationConfig?.responseMimeType).toBe('application/json');
      expect(reqJson.generationConfig?.maxOutputTokens).toBe(1024);
      expect(reqJson.generationConfig?.thinkingConfig?.thinkingLevel).toBe('LOW');
      expect(reqJson.generationConfig?.temperature).toBeUndefined();

      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    marks: [
                      {
                        rawText: 'DE BY-016 EG',
                        confidence: 'medium',
                        alternativeReadings: ['DE BY-018 EG'],
                        ambiguousChars: [{ readChar: '6', alternatives: ['8'], reason: 'Glanz' }],
                        issues: ['reflection', 'uncertain_digit'],
                      },
                    ],
                    brandText: 'Hofkäse',
                    productName: 'Schnittkäse',
                    manufacturerText: null,
                    imageIssues: ['reflection'],
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 1200,
          candidatesTokenCount: 150,
          thoughtsTokenCount: 80,
          totalTokenCount: 1430,
        },
      });
    } as typeof fetch;

    const client = new VertexOcrClient(
      {
        projectId: 'my-proj',
        location: 'global',
        ocrModel: 'gemini-helium',
        thinkingLevel: 'LOW',
        clientEmail: 'ocr@my-proj.iam.gserviceaccount.com',
        privateKey,
        maxOutputTokens: 1024,
        uiTimeoutMs: 8_000,
        bgTimeoutMs: 25_000,
        inputPricePer1mMicroUsd: 1_500_000,
        outputPricePer1mMicroUsd: 7_500_000,
      },
      mockFetch,
      () => new Date('2026-12-20T10:00:00Z')
    );

    const res = await client.extractLabel(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(seenUrls[1]).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-helium:generateContent'
    );
    expect(res.extraction.marks[0]?.rawText).toBe('DE BY-016 EG');
    expect(res.usage.promptTokens).toBe(1200);
    expect(res.usage.outputTokens).toBe(150);
    expect(res.usage.thoughtsTokens).toBe(80);
    expect(res.usage.totalTokens).toBe(1430);
    // Input: 1200 * 1_500_000 / 1_000_000 = 1800; Output+Thoughts: 230 * 7_500_000 / 1_000_000 = 1725 => 3525 microUSD
    expect(res.usage.estimatedCostMicroUsd).toBe(3525);
  });

  it('classifies HTTP 429 rate limits with Retry-After cleanly', async () => {
    const privateKey = await generateTestPemPrivateKey();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('oauth2.googleapis.com')) {
        return Response.json({ access_token: 'ya29.ok', expires_in: 3600 });
      }
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '90' } });
    };

    const client = new VertexOcrClient(
      {
        projectId: 'my-proj',
        location: 'global',
        ocrModel: 'gemini-helium',
        thinkingLevel: 'LOW',
        clientEmail: 'ocr@my-proj.iam.gserviceaccount.com',
        privateKey,
        maxOutputTokens: 1024,
        uiTimeoutMs: 8_000,
        bgTimeoutMs: 25_000,
        inputPricePer1mMicroUsd: 1_500_000,
        outputPricePer1mMicroUsd: 7_500_000,
      },
      mockFetch
    );

    const res = await client.extractLabel(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errorCode).toBe('vertex_rate_limited');
    expect(res.retryable).toBe(true);
    expect(res.retryAfterSeconds).toBe(90);
  });
});

describe('AiUsageRepository atomic daily quotas & telemetry', () => {
  it('reserves OCR and document_extraction quotas independently and blocks atomically at limit', async () => {
    const db = createTestD1(MIGRATIONS);
    const usage = new AiUsageRepository(db);
    const now = new Date('2026-12-20T22:00:00Z'); // 2 hours until next UTC midnight

    // Reserve 2 OCR slots up to limit=2
    const r1 = await usage.reserveDailySlot('ocr', 2, now);
    const r2 = await usage.reserveDailySlot('ocr', 2, now);
    const r3 = await usage.reserveDailySlot('ocr', 2, now);

    expect(r1).toEqual({ allowed: true, usageDate: '2026-12-20', reservedCount: 1 });
    expect(r2).toEqual({ allowed: true, usageDate: '2026-12-20', reservedCount: 2 });
    expect(r3.allowed).toBe(false);
    if (!r3.allowed) {
      expect(r3.retryAfterSeconds).toBe(7200);
    }

    // Separate feature quota ('document_extraction') is unaffected!
    const doc1 = await usage.reserveDailySlot('document_extraction', 1, now);
    expect(doc1).toEqual({ allowed: true, usageDate: '2026-12-20', reservedCount: 1 });

    // Record completion + confirm assignment and verify cost-per-assignment summary
    await usage.recordAttempt({
      id: 'log-1',
      usageDate: '2026-12-20',
      feature: 'ocr',
      requestId: 'ocr-req-1',
      scanId: 'scan-1',
      model: 'gemini-helium',
      location: 'global',
      status: 'succeeded',
      attempt: 1,
      promptTokens: 1000,
      outputTokens: 120,
      thoughtsTokens: 60,
      estimatedCostMicroUsd: 200,
      latencyMs: 650,
      errorCode: null,
      nowIso: now.toISOString(),
    });
    await usage.markAssignmentConfirmed('ocr-req-1');

    const summary = await usage.getUsageSummary({
      today: '2026-12-20',
      ocrDailyLimit: 2,
      docDailyLimit: 1,
      configured: true,
      model: 'gemini-helium',
      location: 'global',
    });

    const ocrFeat = summary.features.find((f) => f.feature === 'ocr')!;
    expect(ocrFeat.reservedCount).toBe(2);
    expect(ocrFeat.completedCount).toBe(1);
    expect(ocrFeat.thoughtsTokens).toBe(60);
    expect(ocrFeat.successfulAssignments).toBe(1);
    expect(ocrFeat.costPerAssignmentMicroUsd).toBe(200);
  });
});

it('reuses OAuth across OCR requests within an app and refreshes on credential changes', async () => {
  const env: Env = {
    DB: createTestD1(MIGRATIONS),
    ALLOW_DEV_AUTH: 'true',
    VERTEX_PROJECT_ID: 'test',
    VERTEX_CLIENT_EMAIL: 'first@example.test',
    VERTEX_PRIVATE_KEY: await generateTestPemPrivateKey(),
  };
  let exchanges = 0;
  const app = createApp({
    fetchFn: async (url) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        return Response.json({ access_token: `token-${++exchanges}`, expires_in: 3600 });
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"marks":[]}' }] } }] });
    },
  });
  async function upload(id: string) {
    const body = new FormData();
    body.set('requestId', id);
    body.set('gtin', '2000000000084');
    body.set('image', new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), 'label.jpg');
    expect(
      (await app.request('/api/scans/test-scan/ocr', { method: 'POST', body }, { ...env })).status
    ).toBe(200);
  }
  await upload('request-1');
  await upload('request-2');
  expect(exchanges).toBe(1);
  env.VERTEX_CLIENT_EMAIL = 'second@example.test';
  await upload('request-3');
  expect(exchanges).toBe(2);
});
