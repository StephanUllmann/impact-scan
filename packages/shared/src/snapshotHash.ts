import type { SnapshotData } from './schemas.js';

/**
 * Computes a deterministic SHA-256 hex digest of the snapshot data payload
 * using Web Crypto (available in both Cloudflare Workers and modern browsers).
 */
export async function computeSnapshotDataHash(data: SnapshotData): Promise<string> {
  const canonical = JSON.stringify(data);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
