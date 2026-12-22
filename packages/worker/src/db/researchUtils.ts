export function slugId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function addDaysIso(iso: string, days: number): string {
  const ms = Date.parse(iso);
  return new Date((Number.isFinite(ms) ? ms : Date.now()) + days * 86_400_000).toISOString();
}

// INSERT OR REPLACE would delete the row first and cascade to every statement citing this evidence.
export const UPDATE_EXISTING_EVIDENCE = `ON CONFLICT(id) DO UPDATE SET
  source_name = excluded.source_name, dataset_id = excluded.dataset_id, url = excluded.url,
  document_version = excluded.document_version, citation_locator = excluded.citation_locator,
  published_at = excluded.published_at, retrieved_at = excluded.retrieved_at,
  usage_restriction = excluded.usage_restriction,
  retracted_at = COALESCE(evidence.retracted_at, excluded.retracted_at)`;
