import { extractHealthMarks, type ParsedHealthMark } from '@impact-scan/shared';

export type OffLookupResult =
  | {
      status: 'found';
      gtin: string;
      name: string;
      brandText: string | null;
      brandOwner: string | null;
      stores: string | null;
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

export class OpenFoodFactsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly userAgent: string,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  async fetchProduct(gtin: string): Promise<OffLookupResult> {
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const sourceUrl = `${cleanBase}/api/v3/product/${encodeURIComponent(
      gtin
    )}.json?fields=code,product_name,brands,brand_owner,stores,emb_codes,last_modified_t`;

    let response: Response;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const doFetch = this.fetchFn;
      try {
        response = await doFetch(sourceUrl, {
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
        retryAfterSeconds:
          Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.min(86400, Math.ceil(retryHeader))
            : 60,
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
        brand_owner?: string;
        stores?: string;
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

    if (body?.status === 'failure' || !body?.product || typeof body.product !== 'object') {
      return { status: 'transient_error', errorCode: 'off_invalid_data', retryAfterSeconds: 60 };
    }

    const rawName = body.product.product_name?.trim();
    const rawBrands = body.product.brands?.trim() || null;
    const rawBrandOwner = body.product.brand_owner?.trim() || null;
    const rawStores = body.product.stores?.trim() || null;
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
      brandOwner: rawBrandOwner,
      stores: rawStores,
      validMarks: parsedMarks.valid,
      ignoredCodes: parsedMarks.ignored,
      lastModifiedAt,
      sourceUrl,
    };
  }
}
