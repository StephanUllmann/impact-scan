export interface DipDocumentRef {
  id: string;
  documentNumber: string; // e.g. "21/8910"
  title: string;
  publishedAt: string | null;
  updatedAt: string | null;
  pdfUrl: string | null;
  sourceAttribution: string;
}

export type DipSearchResult =
  | { status: 'not_configured' }
  | { status: 'found'; documents: DipDocumentRef[]; numFound: number }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'transient_error'; errorCode: string; retryAfterSeconds: number };

interface RawDipDocument {
  id?: string | number;
  dokumentnummer?: string;
  titel?: string;
  datum?: string;
  aktualisiert?: string;
  fundstelle?: {
    pdf_url?: string;
    dokumentnummer?: string;
  };
}

/**
 * Deutscher Bundestag DIP API client for Parteienspenden / Rechenschaftsberichte Drucksachen.
 * Gracefully reports `not_configured` when `DIP_API_KEY` is absent; attribution always cites
 * "Deutscher Bundestag/Bundesrat – DIP" per DIP terms of use.
 */
export class DipClient {
  constructor(
    private readonly apiKey: string | null,
    private readonly baseUrl: string = 'https://search.dip.bundestag.de/api/v1',
    private readonly userAgent: string = 'impact-scan/0.3 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  async searchDonationDocuments(params: {
    query?: string;
    sinceDate?: string;
    limit?: number;
  }): Promise<DipSearchResult> {
    if (!this.apiKey?.trim()) {
      return { status: 'not_configured' };
    }

    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const search = new URLSearchParams();
    search.set('f.titel', params.query?.trim() || 'Unterrichtung Parteispenden');
    if (params.sinceDate?.trim()) {
      search.set('f.datum.start', params.sinceDate.trim().slice(0, 10));
    }

    const url = `${cleanBase}/drucksache?${search.toString()}`;
    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `ApiKey ${this.apiKey.trim()}`,
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'dip_network_or_timeout',
        retryAfterSeconds: 60,
      };
    }

    if (res.status === 429) {
      const retry = Number.parseInt(res.headers.get('Retry-After') ?? '60', 10);
      return {
        status: 'rate_limited',
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 60,
      };
    }
    if (!res.ok) {
      return {
        status: 'transient_error',
        errorCode: `dip_http_${res.status}`,
        retryAfterSeconds: 60,
      };
    }

    let body: { numFound?: number; documents?: RawDipDocument[] };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'dip_invalid_json',
        retryAfterSeconds: 60,
      };
    }

    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const documents: DipDocumentRef[] = (body.documents ?? [])
      .slice(0, limit)
      .map((doc) => {
        const docNumber = (doc.dokumentnummer ?? doc.fundstelle?.dokumentnummer ?? '').trim();
        return {
          id: String(doc.id ?? docNumber),
          documentNumber: docNumber || String(doc.id ?? 'unbekannt'),
          title: (doc.titel ?? 'DIP-Drucksache').trim(),
          publishedAt: doc.datum?.slice(0, 10) ?? null,
          updatedAt: doc.aktualisiert ?? null,
          pdfUrl: doc.fundstelle?.pdf_url?.trim() ?? null,
          sourceAttribution: 'Deutscher Bundestag/Bundesrat – DIP',
        };
      });

    return {
      status: 'found',
      documents,
      numFound: typeof body.numFound === 'number' ? body.numFound : documents.length,
    };
  }
}
