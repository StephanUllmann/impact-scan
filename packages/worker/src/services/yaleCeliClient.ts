export type YaleCeliGrade = 'F' | 'D' | 'C' | 'B' | 'A';

export interface YaleCeliEntry {
  companyName: string;
  normalizedName: string;
  grade: YaleCeliGrade;
  category: string;
  action: string;
  industry: string;
  country: string;
}

export interface YaleCeliMatch extends YaleCeliEntry {
  sourceUrl: string;
  retrievedAt: string;
}

export const DEFAULT_YALE_CELI_URL =
  'https://som.yale.edu/story/2022/over-1000-companies-have-curtailed-operations-russia-some-remain';

const GRADE_SECTIONS: Array<{ heading: string; grade: YaleCeliGrade; category: string }> = [
  { heading: 'Digging In', grade: 'F', category: 'Digging In (Grade F)' },
  { heading: 'Buying Time', grade: 'D', category: 'Buying Time (Grade D)' },
  { heading: 'Scaling Back', grade: 'C', category: 'Scaling Back (Grade C)' },
  { heading: 'Suspension', grade: 'B', category: 'Suspension (Grade B)' },
  { heading: 'Withdrawal', grade: 'A', category: 'Withdrawal (Grade A)' },
];

const LEGAL_SUFFIX_RE =
  /\b(?:ag|gmbh|se|sa|s\.a\.|s\.p\.a\.|inc|corp|corporation|ltd|limited|plc|llc|nv|n\.v\.|bv|b\.v\.|kg|ohg|co|group|gruppe|holding|holdings|international|deutschland|germany|europe)\b/gi;

export function normalizeCompanyName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(LEGAL_SUFFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&shy;/gi, '')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseYaleCeliHtml(html: string): YaleCeliEntry[] {
  const entries: YaleCeliEntry[] = [];
  const sectionPositions: Array<{ idx: number; grade: YaleCeliGrade; category: string }> = [];

  for (const sec of GRADE_SECTIONS) {
    const re = new RegExp(`<h[23][^>]*>\\s*${sec.heading}\\s*<\\/h[23]>`, 'i');
    const match = re.exec(html);
    if (match) {
      sectionPositions.push({ idx: match.index, grade: sec.grade, category: sec.category });
    }
  }
  sectionPositions.sort((a, b) => a.idx - b.idx);

  for (let i = 0; i < sectionPositions.length; i++) {
    const start = sectionPositions[i]!.idx;
    const end = sectionPositions[i + 1]?.idx ?? html.length;
    const chunk = html.slice(start, end);
    const { grade, category } = sectionPositions[i]!;

    const rowRe = /<tr[^>]*class="[^"]*table__row[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch: RegExpExecArray | null;
    while ((rowMatch = rowRe.exec(chunk)) !== null) {
      const cells: string[] = [];
      const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowMatch[1]!)) !== null) {
        cells.push(decodeHtmlEntities(cellMatch[1]!));
      }
      if (cells.length >= 2 && cells[0]) {
        const companyName = cells[0];
        const normalizedName = normalizeCompanyName(companyName);
        if (!normalizedName) continue;
        entries.push({
          companyName,
          normalizedName,
          grade,
          category,
          action: cells[1] ?? '',
          industry: cells[2] ?? '',
          country: cells[3] ?? '',
        });
      }
    }
  }

  return entries;
}

interface CacheEntry {
  url: string;
  entries: YaleCeliEntry[];
  fetchedAtMs: number;
  retrievedAt: string;
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let sharedCache: CacheEntry | null = null;

export function clearYaleCeliCacheForTests() {
  sharedCache = null;
}

/**
 * Fetches and parses the freely available Yale CELI Russia Corporate Tracker page.
 * Caches the parsed table in Worker isolate memory for 6 hours to avoid redundant fetches.
 */
export class YaleCeliClient {
  constructor(
    private readonly url: string = DEFAULT_YALE_CELI_URL,
    private readonly userAgent: string = 'impact-scan/0.4 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  private async loadEntries(): Promise<{ entries: YaleCeliEntry[]; retrievedAt: string } | null> {
    const nowMs = this.now().getTime();
    if (
      sharedCache &&
      sharedCache.url === this.url &&
      nowMs - sharedCache.fetchedAtMs < CACHE_TTL_MS
    ) {
      return { entries: sharedCache.entries, retrievedAt: sharedCache.retrievedAt };
    }

    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(this.url, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(6_000),
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;

    let html: string;
    try {
      html = await res.text();
    } catch {
      return null;
    }

    const entries = parseYaleCeliHtml(html);
    if (entries.length === 0) return null;

    const retrievedAt = this.now().toISOString();
    sharedCache = { url: this.url, entries, fetchedAtMs: nowMs, retrievedAt };
    return { entries, retrievedAt };
  }

  async findMatches(companyNames: string[]): Promise<YaleCeliMatch[]> {
    const targets = Array.from(
      new Set(companyNames.map(normalizeCompanyName).filter((n) => n.length >= 3))
    );
    if (targets.length === 0) return [];

    const loaded = await this.loadEntries();
    if (!loaded) return [];

    const matches: YaleCeliMatch[] = [];
    const seen = new Set<string>();

    for (const entry of loaded.entries) {
      if (entry.normalizedName.length < 3) continue;
      const isMatch = targets.some((target) => {
        if (entry.normalizedName === target) return true;
        // Require whole-token containment for longer names to avoid false positives like "air" in "fair"
        if (target.length >= 4 && entry.normalizedName.length >= 4) {
          const entryTokens = entry.normalizedName.split(' ');
          const targetTokens = target.split(' ');
          if (entryTokens.length === 1 && targetTokens.includes(entryTokens[0]!)) return true;
          if (targetTokens.length === 1 && entryTokens.includes(targetTokens[0]!)) return true;
        }
        return false;
      });
      if (isMatch && !seen.has(entry.companyName)) {
        seen.add(entry.companyName);
        matches.push({
          ...entry,
          sourceUrl: this.url,
          retrievedAt: loaded.retrievedAt,
        });
      }
    }

    return matches.slice(0, 8);
  }
}
