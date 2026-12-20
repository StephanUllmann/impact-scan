import { extractHealthMarks, type ParsedHealthMark } from '@impact-scan/shared';

export type OffLookupResult =
  | {
      status: 'found';
      gtin: string;
      name: string;
      brandText: string | null;
      validMarks: ParsedHealthMark[];
      ignoredCodes: string[];
      lastModifiedAt: string | null;
      sourceUrl: string;
    }
  | {
      status: 'not_found';
      gtin: string;
      sourceUrl: string;
    }
  | {
      status: 'rate_limited';
      retryAfterSeconds: number;
    }
  | {
      status: 'transient_error';
      errorCode: string;
      retryAfterSeconds: number;
    };

const MAX_REQUESTS_PER_MINUTE = 15;
const WINDOW_MS = 60_000;

export class OpenFoodFactsClient {
  private readonly requestTimestamps: number[] = [];

  constructor(
    private readonly baseUrl: string,
    private readonly userAgent: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date()
  ) {}

  private checkAndRecordRateLimit(): number | null {
    const nowMs = this.now().getTime();
    while (
      this.requestTimestamps.length > 0 &&
      nowMs - this.requestTimestamps[0]! >= WINDOW_MS
    ) {
      this.requestTimestamps.shift();
    }
    if (this.requestTimestamps.length >= MAX_REQUESTS_PER_MINUTE) {
      const oldest = this.requestTimestamps[0]!;
      return Math.max(1, Math.ceil((oldest + WINDOW_MS - nowMs) / 1000));
    }
    this.requestTimestamps.push(nowMs);
    return null;
  }

  async fetchProduct(gtin: string): Promise<OffLookupResult> {
    const retryWait = this.checkAndRecordRateLimit();
    if (retryWait !== null) {
      return { status: 'rate_limited', retryAfterSeconds: retryWait };
    }

    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const sourceUrl = `${cleanBase}/api/v3/product/${encodeURIComponent(
      gtin
    )}.json?fields=code,product_name,brands,emb_codes,last_modified_t`;

    let response: Response;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4500);
      try {
        response = await this.fetchFn(sourceUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': this.userAgent,
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'off_network_or_timeout',
        retryAfterSeconds: 30,
      };
    }

    if (response.status === 404) {
      return { status: 'not_found', gtin, sourceUrl };
    }

    if (response.status === 429) {
      const retryHeader = Number(response.headers.get('Retry-After') ?? '60');
      return {
        status: 'rate_limited',
        retryAfterSeconds: Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 60,
      };
    }

    if (!response.ok) {
      return {
        status: 'transient_error',
        errorCode: `off_http_${response.status}`,
        retryAfterSeconds: 60,
      };
    }

    let body: {
      status?: string;
      product?: {
        code?: string;
        product_name?: string;
        brands?: string;
        emb_codes?: string;
        last_modified_t?: number;
      };
    };

    try {
      body = (await response.json()) as typeof body;
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'off_invalid_json',
        retryAfterSeconds: 60,
      };
    }

    if (body.status === 'failure' || !body.product) {
      return { status: 'not_found', gtin, sourceUrl };
    }

    const rawName = body.product.product_name?.trim();
    const rawBrands = body.product.brands?.trim() || null;
    const name = rawName || (rawBrands ? `${rawBrands} (${gtin})` : `Produkt ${gtin}`);
    const parsedMarks = extractHealthMarks(body.product.emb_codes);
    const lastModifiedAt =
      typeof body.product.last_modified_t === 'number' && body.product.last_modified_t > 0
        ? new Date(body.product.last_modified_t * 1000).toISOString()
        : null;

    return {
      status: 'found',
      gtin,
      name,
      brandText: rawBrands,
      validMarks: parsedMarks.valid,
      ignoredCodes: parsedMarks.ignored,
      lastModifiedAt,
      sourceUrl,
    };
  }
}
