import { normalizeCompanyName } from './yaleCeliClient.js';

export interface BundestagDonationRow {
  party: string;
  amountCents: number;
  donorName: string;
  normalizedDonor: string;
  donatedOn: string | null;
  publishedOn: string | null;
  drucksache: string | null;
  sourceUrl: string;
  year: number;
  retrievedAt: string;
}

export const DEFAULT_BUNDESTAG_DONATIONS_BASE_URL =
  'https://www.bundestag.de/parlament/praesidium/parteienfinanzierung/fundstellen50000';

const LEGAL_FORM_RE =
  /\b(?:\w*mbH|\w*[Gg]esellschaft|AG|SE|KG|KGaA|OHG|UG|GbR|eG|Ltd|Inc|Stiftung|Verband)\b|\be\.\s?[VK]\.|\bS\.\s?A\.|\bB\.\s?V\./;

function decodeHtml(raw: string): string {
  return raw
    .replace(/&shy;/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseEuroAmountCents(text: string): number | null {
  const cleaned = text.replace(/\./g, '').replace(/\s+/g, ' ');
  const match = /(\d+)(?:,(\d{1,2}))?/.exec(cleaned);
  if (!match) return null;
  const euros = Number.parseInt(match[1]!, 10);
  const cents = match[2] ? Number.parseInt(match[2].padEnd(2, '0'), 10) : 0;
  if (!Number.isFinite(euros) || euros <= 0) return null;
  return euros * 100 + cents;
}

function parseGermanDate(text: string): string | null {
  const match = /(\d{2})\.(\d{2})\.(\d{4})/.exec(text);
  if (!match) return null;
  return `${match[3]}-${match[2]}-${match[1]}`;
}

/**
 * Extracts only the donor name (first line before <br>) and strips any street/city address
 * so personal addresses are never stored or forwarded.
 */
function extractDonorNameOnly(cellHtml: string): string {
  const beforeBreak = cellHtml.split(/<br\s*\/?>/i)[0] ?? cellHtml;
  return decodeHtml(beforeBreak);
}

export function parseBundestagDonationsHtml(
  html: string,
  year: number,
  pageUrl: string,
  retrievedAt: string
): BundestagDonationRow[] {
  const tbodyMatch = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(html);
  if (!tbodyMatch) return [];

  const rows: BundestagDonationRow[] = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRe.exec(tbodyMatch[1]!)) !== null) {
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    const rawCells: string[] = [];
    let tdMatch: RegExpExecArray | null;
    while ((tdMatch = tdRe.exec(trMatch[1]!)) !== null) {
      rawCells.push(tdMatch[1]!);
    }
    if (rawCells.length < 4) continue;

    const party = decodeHtml(rawCells[0]!);
    const amountCents = parseEuroAmountCents(decodeHtml(rawCells[1]!));
    const donorName = extractDonorNameOnly(rawCells[2]!);
    const donatedOn = parseGermanDate(decodeHtml(rawCells[3]!));
    const col5Raw = rawCells[4] ?? '';
    const publishedOn = parseGermanDate(decodeHtml(col5Raw));
    const pdfHref = /href="([^"]+\.pdf)"/i.exec(col5Raw)?.[1] ?? null;
    const drsMatch = /(\d{2}\/\d+)/.exec(decodeHtml(col5Raw));

    if (!party || !amountCents || !donorName) continue;
    const normalizedDonor = normalizeCompanyName(donorName);
    if (!normalizedDonor) continue;

    rows.push({
      party,
      amountCents,
      donorName,
      normalizedDonor,
      donatedOn,
      publishedOn,
      drucksache: drsMatch ? `Drs. ${drsMatch[1]}` : null,
      sourceUrl: pdfHref ? new URL(pdfHref, pageUrl).toString() : pageUrl,
      year,
      retrievedAt,
    });
  }

  return rows;
}

interface YearCache {
  key: string;
  rows: BundestagDonationRow[];
  fetchedAtMs: number;
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const yearCaches = new Map<string, YearCache>();

export function clearBundestagDonationsCacheForTests() {
  yearCaches.clear();
}

/**
 * Fetches freely available Deutscher Bundestag major party donations (Fundstellen >35k/50k EUR).
 * Never retains private street addresses; matches corporate/group names for Gemini verification.
 */
export class BundestagDonationsClient {
  constructor(
    private readonly baseUrl: string = DEFAULT_BUNDESTAG_DONATIONS_BASE_URL,
    private readonly userAgent: string = 'impact-scan/0.4 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  private async fetchYear(year: number): Promise<BundestagDonationRow[]> {
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const pageUrl = `${cleanBase}/${year}`;
    const nowMs = this.now().getTime();
    const cached = yearCaches.get(pageUrl);
    if (cached && nowMs - cached.fetchedAtMs < CACHE_TTL_MS) {
      return cached.rows;
    }

    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(pageUrl, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return [];
    }
    if (!res.ok) return [];

    let html: string;
    try {
      html = await res.text();
    } catch {
      return [];
    }

    const rows = parseBundestagDonationsHtml(html, year, pageUrl, this.now().toISOString());
    yearCaches.set(pageUrl, { key: pageUrl, rows, fetchedAtMs: nowMs });
    return rows;
  }

  async findMatches(companyNames: string[]): Promise<{
    matches: BundestagDonationRow[];
    checkedYears: number[];
    sourceUrls: string[];
  }> {
    const targets = Array.from(
      new Set(companyNames.map(normalizeCompanyName).filter((n) => n.length >= 4))
    );
    const currentYear = this.now().getUTCFullYear();
    const years = [currentYear, currentYear - 1, currentYear - 2];

    const perYear = await Promise.all(years.map((y) => this.fetchYear(y)));
    const checkedYears: number[] = [];
    const sourceUrls: string[] = [];
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const matches: BundestagDonationRow[] = [];

    for (let i = 0; i < years.length; i++) {
      const y = years[i]!;
      const rows = perYear[i]!;
      if (rows.length > 0) {
        checkedYears.push(y);
        sourceUrls.push(`${cleanBase}/${y}`);
      }
      if (targets.length === 0) continue;
      for (const row of rows) {
        const hit = targets.some((t) => {
          if (row.normalizedDonor === t) return true;
          // A shared surname must not link a private donor to a brand such as "Müller".
          if (!LEGAL_FORM_RE.test(row.donorName)) return false;
          const donorTokens = row.normalizedDonor.split(' ');
          const targetTokens = t.split(' ');
          if (targetTokens.length === 1 && targetTokens[0]!.length >= 5) {
            return donorTokens.includes(targetTokens[0]!);
          }
          return row.normalizedDonor.includes(t) && t.length >= 6;
        });
        if (hit) matches.push(row);
      }
    }

    return { matches: matches.slice(0, 12), checkedYears, sourceUrls };
  }
}
