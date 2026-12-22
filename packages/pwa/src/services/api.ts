import {
  LoginResponseSchema,
  UserSchema,
  AiUsageSummarySchema,
  ConfirmScanObservationResponseSchema,
  OcrJobResponseSchema,
  PendingReviewItemSchema,
  PersonalDecisionSchema,
  ScanJobResponseSchema,
  SnapshotMetaSchema,
} from '@impact-scan/shared';
import type {
  LoginRequest,
  LoginResponse,
  User,
  OwnershipReport,
  ManualProduct,
  AiUsageSummary,
  ConfirmScanObservationRequest,
  ConfirmScanObservationResponse,
  CreateScanRequest,
  DecisionUpsertRequest,
  OcrJobResponse,
  PendingReviewItem,
  PersonalDecision,
  ScanJobResponse,
  SnapshotMeta,
  SnapshotPayload,
  StatementReviewRequest,
} from '@impact-scan/shared';

export class AccessExpiredError extends Error {
  constructor(message = 'Anmeldung fehlt oder ist abgelaufen. Bitte erneut anmelden.') {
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
  onLoginRequired?: () => void;
}

export class ImpactScanApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly onLoginRequired: (() => void) | undefined;

  constructor(deps: ApiClientDeps = {}) {
    this.baseUrl = (deps.baseUrl ?? '').replace(/\/+$/, '');
    this.onLoginRequired = deps.onLoginRequired;
    this.fetchFn = deps.fetchFn ?? fetch.bind(globalThis);
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<{ status: number; data: T; etag: string | null }> {
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      credentials: 'include',
      redirect: 'manual',
      // Weak signal can stall a request forever. The scan stays queued and is retried.
      signal: init.signal ?? AbortSignal.timeout(90_000),
      headers: {
        Accept: 'application/json',
        ...(init.body && !isFormData ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

    if (response.status === 401) {
      // Background requests and individual forms can handle errors without running a full sync.
      this.onLoginRequired?.();
      const body = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new AccessExpiredError(body?.message);
    }
    // A login service in front of the app redirects instead (302 -> opaqueredirect).
    if (response.type === 'opaqueredirect' || response.status === 302) {
      throw new AccessExpiredError();
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json') && response.status !== 304) {
      if (response.status !== 403 && contentType.includes('text/html')) {
        throw new AccessExpiredError();
      }
      throw new ApiError(response.status, 'unexpected_content_type', 'Unerwartete Serverantwort.');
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

  async login(req: LoginRequest): Promise<LoginResponse> {
    const res = await this.requestJson<LoginResponse>('/api/login', {
      method: 'POST',
      body: JSON.stringify(req),
    });
    return LoginResponseSchema.parse(res.data);
  }

  async getMe(): Promise<User> {
    const res = await this.requestJson<User>('/api/me');
    return UserSchema.parse(res.data);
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

  // Decisions name their owner. The server refuses them once somebody else is signed in.
  async listDecisions(userId: string): Promise<PersonalDecision[]> {
    const res = await this.requestJson<{ decisions: PersonalDecision[] }>('/api/decisions', {
      headers: { 'X-Impact-Scan-User': userId },
    });
    return PersonalDecisionSchema.array().parse(res.data.decisions);
  }

  async upsertDecision(
    userId: string,
    id: string,
    body: DecisionUpsertRequest
  ): Promise<PersonalDecision> {
    const res = await this.requestJson<{ decision: PersonalDecision }>(
      `/api/decisions/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        headers: { 'X-Impact-Scan-User': userId },
        body: JSON.stringify(body),
      }
    );
    return res.data.decision;
  }

  async deleteDecision(userId: string, id: string): Promise<void> {
    await this.requestJson<{ ok: boolean }>(`/api/decisions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'X-Impact-Scan-User': userId },
    });
  }

  async submitScanOcr(params: {
    scanId: string;
    requestId: string;
    gtin: string;
    imageBlob: Blob;
    mode?: 'ui' | 'background';
  }): Promise<OcrJobResponse> {
    const form = new FormData();
    form.set('requestId', params.requestId);
    form.set('gtin', params.gtin);
    form.set('mode', params.mode ?? 'ui');
    form.set('image', params.imageBlob, 'label.jpg');

    const res = await this.requestJson<OcrJobResponse>(
      `/api/scans/${encodeURIComponent(params.scanId)}/ocr`,
      {
        method: 'POST',
        body: form,
      }
    );
    return OcrJobResponseSchema.parse(res.data);
  }

  async getScanOcrStatus(scanId: string, requestId: string): Promise<OcrJobResponse> {
    const res = await this.requestJson<OcrJobResponse>(
      `/api/scans/${encodeURIComponent(scanId)}/ocr/${encodeURIComponent(requestId)}`
    );
    return OcrJobResponseSchema.parse(res.data);
  }

  async confirmScanObservation(
    scanId: string,
    body: ConfirmScanObservationRequest
  ): Promise<ConfirmScanObservationResponse> {
    const res = await this.requestJson<ConfirmScanObservationResponse>(
      `/api/scans/${encodeURIComponent(scanId)}/observation`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    );
    return ConfirmScanObservationResponseSchema.parse(res.data);
  }

  async getAiUsage(): Promise<AiUsageSummary> {
    const res = await this.requestJson<AiUsageSummary>('/api/ai/usage');
    return AiUsageSummarySchema.parse(res.data);
  }

  async listPendingReviews(): Promise<PendingReviewItem[]> {
    const res = await this.requestJson<{ items: PendingReviewItem[] }>('/api/review/pending');
    return PendingReviewItemSchema.array().parse(res.data.items);
  }

  async reviewStatement(
    body: StatementReviewRequest
  ): Promise<{ ok: boolean; snapshotVersion: string }> {
    const res = await this.requestJson<{ ok: boolean; snapshotVersion: string }>(
      '/api/review/statements',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
    return res.data;
  }

  async importOwnership(report: OwnershipReport) {
    await this.requestJson('/api/imports/ownership', {
      method: 'POST',
      body: JSON.stringify(report),
    });
  }

  async saveProduct(gtin: string, product: ManualProduct) {
    await this.requestJson('/api/products/' + encodeURIComponent(gtin), {
      method: 'PUT',
      body: JSON.stringify(product),
    });
  }

  async retryCatalog() {
    await this.requestJson('/api/catalog/retry', { method: 'POST' });
  }

  async researchProduct(
    gtin: string,
    forceRefresh = false
  ): Promise<{
    gtin: string;
    snapshotVersion: string;
    research: {
      ran: boolean;
      reusedCachedActor: boolean;
      actorId: string | null;
      findingsCount: number;
      sourcesChecked: number;
      status: 'completed' | 'reused' | 'skipped' | 'quota_exceeded' | 'failed';
      message: string;
      errorCode: string | null;
    };
  }> {
    const res = await this.requestJson<{
      gtin: string;
      snapshotVersion: string;
      research: {
        ran: boolean;
        reusedCachedActor: boolean;
        actorId: string | null;
        findingsCount: number;
        sourcesChecked: number;
        status: 'completed' | 'reused' | 'skipped' | 'quota_exceeded' | 'failed';
        message: string;
        errorCode: string | null;
      };
    }>(`/api/research/products/${encodeURIComponent(gtin)}`, {
      method: 'POST',
      body: JSON.stringify({ forceRefresh }),
    });
    return res.data;
  }
}
