export function slugId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function addDaysIso(iso: string, days: number): string {
  const ms = Date.parse(iso);
  return new Date((Number.isFinite(ms) ? ms : Date.now()) + days * 86_400_000).toISOString();
}
