import type { Product, SnapshotData } from './schemas.js';

/** Same UTC time next month, clamped to the last day of shorter months. */
export function shiftMonths(timestamp: number, months: number): number {
  const date = new Date(timestamp);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months, 1);
  const last = new Date(date);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, last.getUTCDate()));
  return date.getTime();
}

export function nextResearchAt(checkedAt: string): string {
  return new Date(shiftMonths(Date.parse(checkedAt), 1)).toISOString();
}

export function catalogState(
  data: SnapshotData,
  gtin: string,
  product: Product | null,
  now: number
): 'hit' | 'miss' | 'due' {
  if (product && product.source !== 'open_food_facts') return 'hit';
  const check = data.catalogChecks?.find((c) => c.gtin === gtin);
  if (!check || Date.parse(check.nextCheckAt) <= now) return 'due';
  if (!check.found) return 'miss';
  return product ? 'hit' : 'due';
}
