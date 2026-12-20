import type { MiddlewareHandler } from 'hono';
import type { Env } from '../types.js';

interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
}

interface JwksCacheEntry {
  keys: JwkKey[];
  expiresAtMs: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

function base64UrlToUint8Array(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLen);
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart<T>(part: string): T {
  const bytes = base64UrlToUint8Array(part);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

async function loadAccessJwks(
  teamDomain: string,
  fetchFn: typeof fetch
): Promise<JwkKey[]> {
  const cleanDomain = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const now = Date.now();
  const cached = jwksCache.get(cleanDomain);
  if (cached && cached.expiresAtMs > now) {
    return cached.keys;
  }

  const url = `https://${cleanDomain}/cdn-cgi/access/certs`;
  const resp = await fetchFn(url, {
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${resp.status})`);
  }
  const body = (await resp.json()) as { keys?: JwkKey[] };
  const keys = body.keys ?? [];
  jwksCache.set(cleanDomain, {
    keys,
    expiresAtMs: now + 5 * 60 * 1000,
  });
  return keys;
}

export async function verifyCloudflareAccessJwt(
  token: string,
  teamDomain: string,
  expectedAud: string,
  fetchFn: typeof fetch,
  nowMs: number = Date.now()
): Promise<{ ok: true; email?: string; sub?: string } | { ok: false; reason: string }> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed_jwt' };
  }

  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let payload: { aud?: string | string[]; exp?: number; nbf?: number; email?: string; sub?: string };

  try {
    header = decodeJwtPart(headerPart);
    payload = decodeJwtPart(payloadPart);
  } catch {
    return { ok: false, reason: 'invalid_jwt_encoding' };
  }

  if (header.alg !== 'RS256') {
    return { ok: false, reason: 'unsupported_alg' };
  }

  const audList = Array.isArray(payload.aud)
    ? payload.aud
    : payload.aud
      ? [payload.aud]
      : [];
  if (!audList.includes(expectedAud)) {
    return { ok: false, reason: 'invalid_audience' };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false, reason: 'token_expired' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) {
    return { ok: false, reason: 'token_not_yet_valid' };
  }

  let keys: JwkKey[];
  try {
    keys = await loadAccessJwks(teamDomain, fetchFn);
  } catch {
    return { ok: false, reason: 'jwks_unavailable' };
  }

  const matchingKey = keys.find((k) => (!header.kid || k.kid === header.kid) && k.kty === 'RSA');
  if (!matchingKey) {
    return { ok: false, reason: 'unknown_kid' };
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      matchingKey as JsonWebKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    const signature = base64UrlToUint8Array(signaturePart);
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      signature,
      signingInput
    );
    if (!valid) {
      return { ok: false, reason: 'invalid_signature' };
    }
    return { ok: true, email: payload.email, sub: payload.sub };
  } catch {
    return { ok: false, reason: 'verification_error' };
  }
}

export function createAccessAuthMiddleware(
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date()
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const teamDomain = c.env.CF_ACCESS_TEAM_DOMAIN?.trim() ?? '';
    const aud = c.env.CF_ACCESS_AUD?.trim() ?? '';
    const allowDevAuth = c.env.ALLOW_DEV_AUTH === 'true';

    // Explicit local development bypass only when configured and Access is not enforced
    if (allowDevAuth && (!teamDomain || !aud)) {
      await next();
      return;
    }

    if (!teamDomain || !aud) {
      return c.json(
        {
          error: 'access_not_configured',
          message:
            'Cloudflare Access ist nicht konfiguriert. Für lokalen Betrieb ALLOW_DEV_AUTH=true in .dev.vars setzen.',
        },
        401
      );
    }

    const jwtHeader =
      c.req.header('Cf-Access-Jwt-Assertion') ??
      c.req.header('CF-Access-JWT-Assertion') ??
      extractAccessCookie(c.req.header('Cookie'));

    if (!jwtHeader) {
      return c.json(
        {
          error: 'access_session_expired',
          message: 'Access-Sitzung fehlt oder ist abgelaufen. Bitte erneut anmelden.',
        },
        401
      );
    }

    const verified = await verifyCloudflareAccessJwt(
      jwtHeader,
      teamDomain,
      aud,
      fetchFn,
      now().getTime()
    );
    if (!verified.ok) {
      return c.json(
        {
          error: 'access_session_expired',
          reason: verified.reason,
          message: 'Access-Sitzung abgelaufen oder ungültig. Bitte erneut anmelden.',
        },
        401
      );
    }

    await next();
  };
}

function extractAccessCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'CF_Authorization') {
      return rest.join('=').trim() || null;
    }
  }
  return null;
}
