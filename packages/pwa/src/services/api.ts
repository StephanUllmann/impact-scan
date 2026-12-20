import { PersonalDecisionSchema, ScanJobResponseSchema, SnapshotMetaSchema } from '@impact-scan/shared';
import type {
  CreateScanRequest,
  DecisionUpsertRequest,
  PersonalDecision,
  ScanJobResponse,
  SnapshotMeta,
  SnapshotPayload,
} from '@impact-scan/shared';

export class AccessExpiredError extends Error {
  constructor(message = 'Access-Sitzung abgelaufen. Bitte erneut anmelden.') {
    super(message);
    this.name = 'AccessExpiredError';
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiClientDeps {
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

export class ImpactScanApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(deps: ApiClientDeps = {}) {
    this.baseUrl = (deps.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchFn = deps.fetchFn ?? fetch.bind(globalThis);
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<{ status: number; data: T; etag: string | null }> {
    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      credentials: 'include',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

    // Cloudflare Access redirects unauthenticated requests with 302 -> opaqueredirect
    if (
      response.type === 'opaqueredirect' ||
      response.status === 302 ||
      response.status === 401 ||
      response.status === 403
    ) {
      throw new AccessExpiredError();
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json') && response.status !== 304) {
      if (contentType.includes('text/html')) {
        throw new AccessExpiredError();
      }
      throw new ApiError(
        response.status,
        'unexpected_content_type',
        'Unerwartete Serverantwort.'
      );
    }

    if (response.status === 304) {
      return { status: 304, data: null as unknown as T, etag: response.headers.get('ETag') };
    }

    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok && response.status !== 202) {
      throw new ApiError(
        response.status,
        String(data.error ?? 'api_error'),
        String(data.message ?? `Serverfehler (${response.status}).`)
      );
    }

    return {
      status: response.status,
      data: data as T,
      etag: response.headers.get('ETag'),
    };
  }

  async getSnapshotMeta(): Promise<SnapshotMeta> {
    const res = await this.requestJson<SnapshotMeta>('/api/snapshot/meta');
    return SnapshotMetaSchema.parse(res.data);
  }

  async getSnapshot(): Promise<SnapshotPayload> {
    const res = await this.requestJson<SnapshotPayload>('/api/snapshot');
    return res.data;
  }

  async submitScan(req: CreateScanRequest): Promise<ScanJobResponse> {
    const res = await this.requestJson<ScanJobResponse>('/api/scans', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return ScanJobResponseSchema.parse(res.data);
  }

  async getScanStatus(id: string): Promise<ScanJobResponse> {
    const res = await this.requestJson<ScanJobResponse>(`/api/scans/${encodeURIComponent(id)}`);
    return ScanJobResponseSchema.parse(res.data);
  }

  async listDecisions(): Promise<PersonalDecision[]> {
    const res = await this.requestJson<{ decisions: PersonalDecision[] }>('/api/decisions');
    return PersonalDecisionSchema.array().parse(res.data.decisions);
  }

  async upsertDecision(id: string, body: DecisionUpsertRequest): Promise<PersonalDecision> {
    const res = await this.requestJson<{ decision: PersonalDecision }>(
      `/api/decisions/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      }
    );
    return res.data.decision;
  }

  async deleteDecision(id: string): Promise<void> {
    await this.requestJson<{ ok: boolean }>(`/api/decisions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }
}
