import type { Env } from '../types.js';

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export type VertexThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH';

const VALID_THINKING_LEVELS = new Set<VertexThinkingLevel>([
  'MINIMAL',
  'LOW',
  'MEDIUM',
  'HIGH',
  'XHIGH',
]);

export interface VertexConfig {
  projectId: string;
  location: string;
  ocrModel: string;
  thinkingLevel?: VertexThinkingLevel;
  clientEmail: string;
  privateKey: string;
  maxOutputTokens: number;
  uiTimeoutMs: number;
  bgTimeoutMs: number;
  inputPricePer1mMicroUsd: number;
  outputPricePer1mMicroUsd: number;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(n, max);
}

function parseThinkingLevel(
  raw: string | undefined,
  ocrModel: string
): VertexThinkingLevel | undefined {
  const normalized = raw?.trim().toUpperCase();
  if (normalized && VALID_THINKING_LEVELS.has(normalized as VertexThinkingLevel)) {
    return normalized as VertexThinkingLevel;
  }
  return ocrModel.toLowerCase().includes('helium') ? 'LOW' : undefined;
}

/**
 * Parses Vertex AI configuration from Worker environment variables/secrets.
 * Returns null if Vertex is not configured so the app continues operating without AI.
 */
export function parseVertexConfig(env: Env): VertexConfig | null {
  let projectId = env.VERTEX_PROJECT_ID?.trim() || '';
  let clientEmail = env.VERTEX_CLIENT_EMAIL?.trim() || '';
  let privateKey = env.VERTEX_PRIVATE_KEY?.trim() || '';

  if (env.VERTEX_SERVICE_ACCOUNT_JSON?.trim()) {
    try {
      const parsed = JSON.parse(env.VERTEX_SERVICE_ACCOUNT_JSON) as Record<string, unknown>;
      if (!projectId && typeof parsed.project_id === 'string') {
        projectId = parsed.project_id.trim();
      }
      if (!clientEmail && typeof parsed.client_email === 'string') {
        clientEmail = parsed.client_email.trim();
      }
      if (!privateKey && typeof parsed.private_key === 'string') {
        privateKey = parsed.private_key.trim();
      }
    } catch {
      return null;
    }
  }

  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }

  const location = (env.VERTEX_LOCATION?.trim() || 'global').toLowerCase();
  const ocrModel = env.VERTEX_OCR_MODEL?.trim() || 'gemini-helium';
  const thinkingLevel = parseThinkingLevel(env.AI_OCR_THINKING_LEVEL, ocrModel);

  return {
    projectId,
    location,
    ocrModel,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    clientEmail,
    privateKey: privateKey.replace(/\\n/g, '\n'),
    maxOutputTokens: parsePositiveInt(env.AI_OCR_MAX_OUTPUT_TOKENS, 1024, 128, 4096),
    uiTimeoutMs: parsePositiveInt(env.AI_OCR_UI_TIMEOUT_MS, 10_000, 2_000, 30_000),
    bgTimeoutMs: parsePositiveInt(env.AI_OCR_BG_TIMEOUT_MS, 25_000, 5_000, 60_000),
    // Default rates aligned with Vertex AI Gemini Helium on the global endpoint ($1.50 / 1M input,
    // $7.50 / 1M output+thinking); override via env vars to match the active model's live pricing.
    inputPricePer1mMicroUsd: parsePositiveInt(
      env.AI_OCR_INPUT_PRICE_PER_1M_MICROUSD,
      1_500_000,
      1,
      100_000_000
    ),
    outputPricePer1mMicroUsd: parsePositiveInt(
      env.AI_OCR_OUTPUT_PRICE_PER_1M_MICROUSD,
      7_500_000,
      1,
      100_000_000
    ),
  };
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export class VertexAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VertexAuthError';
  }
}

/**
 * Signs Google Service Account JWT assertions with Web Crypto (RSASSA-PKCS1-v1_5 / SHA-256)
 * and caches OAuth2 access tokens in memory with a 60-second pre-expiry refresh buffer.
 */
export class VertexTokenProvider {
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;
  private importedKey: CryptoKey | null = null;

  constructor(
    private readonly config: VertexConfig,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  async getAccessToken(): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.cached && this.cached.expiresAtMs - 60_000 > nowMs) {
      return this.cached.accessToken;
    }

    if (this.inflight) {
      return this.inflight;
    }

    this.inflight = this.fetchFreshToken().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async getSigningKey(): Promise<CryptoKey> {
    if (this.importedKey) return this.importedKey;
    const der = pemToDer(this.config.privateKey);
    this.importedKey = await crypto.subtle.importKey(
      'pkcs8',
      der,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );
    return this.importedKey;
  }

  private async createSignedAssertion(): Promise<string> {
    const iat = Math.floor(this.now().getTime() / 1000);
    const exp = iat + 3600;

    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(
      JSON.stringify({
        iss: this.config.clientEmail,
        scope: CLOUD_PLATFORM_SCOPE,
        aud: GOOGLE_OAUTH_TOKEN_URL,
        iat,
        exp,
      })
    );

    const signingInput = `${header}.${payload}`;
    const key = await this.getSigningKey();
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      new TextEncoder().encode(signingInput)
    );

    return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
  }

  private async fetchFreshToken(): Promise<string> {
    const assertion = await this.createSignedAssertion();
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const doFetch = this.fetchFn;
    const response = await doFetch(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new VertexAuthError(`Vertex OAuth token exchange failed (HTTP ${response.status}).`);
    }

    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || !body.access_token) {
      throw new VertexAuthError('Vertex OAuth response missing access_token.');
    }

    const expiresInSec =
      typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
    const expiresAtMs = this.now().getTime() + expiresInSec * 1000;
    this.cached = {
      accessToken: body.access_token,
      expiresAtMs,
    };

    return body.access_token;
  }
}
