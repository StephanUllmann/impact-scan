import { shiftMonths } from './research.js';
import type { CheckRecord } from './schemas.js';

export function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function isValidAt(
  validFrom: string | null,
  validTo: string | null,
  targetMs: number
): boolean {
  const fromMs = parseIsoMs(validFrom);
  const toMs = parseIsoMs(validTo);
  if (fromMs !== null && fromMs > targetMs) return false;
  if (toMs !== null && toMs < targetMs) return false;
  return true;
}

export function isHistoricalOnly(validTo: string | null, evalMs: number): boolean {
  const toMs = parseIsoMs(validTo);
  return toMs !== null && toMs < evalMs;
}

export function isExpiredAt(recheckBy: string | null, evalMs: number): boolean {
  const expiryMs = parseIsoMs(recheckBy);
  return expiryMs !== null && expiryMs < evalMs;
}

export function formatMonthYearDe(iso: string): string {
  const ms = parseIsoMs(iso);
  if (ms === null) return iso;
  const d = new Date(ms);
  const months = [
    'Januar',
    'Februar',
    'März',
    'April',
    'Mai',
    'Juni',
    'Juli',
    'August',
    'September',
    'Oktober',
    'November',
    'Dezember',
  ];
  return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** A check must cover the whole historical window as of the source's reporting date. */
export function coverageExpiry(check: CheckRecord, months: number, now: number): number | null {
  const start = parseIsoMs(check.periodStart);
  const end = parseIsoMs(check.periodEnd);
  const checked = parseIsoMs(check.checkedAt);
  const deadline = parseIsoMs(check.recheckBy);
  if (
    start === null ||
    end === null ||
    checked === null ||
    checked > now ||
    end > checked ||
    start > shiftMonths(end, -months) ||
    shiftMonths(end, 1) <= checked ||
    !check.sourceVersion?.trim() ||
    !check.coverageScope.trim() ||
    (check.recheckBy !== null && deadline === null)
  )
    return null;
  return Math.min(shiftMonths(checked, 1), deadline ?? Infinity);
}
