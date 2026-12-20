import type { LobbyregisterEntrySummary, LobbyregisterRole } from '@impact-scan/shared';

export type LobbyregisterLookupResult =
  | { status: 'found'; entry: LobbyregisterEntrySummary }
  | { status: 'not_found'; registerNumber: string }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'transient_error'; errorCode: string; retryAfterSeconds: number };

interface RawLobbyregisterPayload {
  registerNumber?: string;
  registerEntryDetails?: {
    registerEntryId?: number | string;
    version?: number;
    firstPublicationDate?: string;
    lastUpdateDate?: string;
    validFromDate?: string;
    activeLobbyist?: boolean;
    registerEntryActive?: boolean;
    detailPageUrl?: string;
  };
  lobbyistIdentity?: {
    name?: string;
    identity?: string;
  };
  activitiesAndInterests?: {
    activityOperationType?: string;
    legislativeProjects?: Array<{
      name?: string;
      title?: string;
      printedMattersNumber?: string;
    }>;
  };
  clientIdentity?: {
    present?: boolean;
  };
}

function deriveRepresentationRole(raw: RawLobbyregisterPayload): LobbyregisterRole {
  const opType = raw.activitiesAndInterests?.activityOperationType?.toUpperCase() ?? '';
  if (opType.includes('THIRD_PARTY') || raw.clientIdentity?.present) {
    return 'commissioned';
  }
  if (opType.includes('ASSOCIATION') || raw.lobbyistIdentity?.identity === 'ASSOCIATION') {
    return 'association_member';
  }
  return 'direct';
}

/**
 * Targeted single-entry Lobbyregister client (Phase 0 compliance:
 * NEVER mirrors the full register, NEVER extracts or stores person lists, contacts, or attachments;
 * preserves active/inactive state so superseded entries are never shown as active).
 */
export class LobbyregisterClient {
  constructor(
    private readonly baseUrl: string = 'https://www.lobbyregister.bundestag.de',
    private readonly apiKey: string | null = null,
    private readonly userAgent: string = 'impact-scan/0.3 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  async fetchEntry(registerNumber: string, entryId?: string): Promise<LobbyregisterLookupResult> {
    const cleanReg = registerNumber.trim().toUpperCase();
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const url = entryId?.trim()
      ? `${cleanBase}/sucheJson/${encodeURIComponent(cleanReg)}/${encodeURIComponent(entryId.trim())}`
      : `${cleanBase}/api/v2/registerentries/${encodeURIComponent(cleanReg)}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    if (this.apiKey?.trim()) {
      headers['Authorization'] = `Bearer ${this.apiKey.trim()}`;
    }

    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'lobbyregister_network_or_timeout',
        retryAfterSeconds: 60,
      };
    }

    if (res.status === 404) {
      return { status: 'not_found', registerNumber: cleanReg };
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
        errorCode: `lobbyregister_http_${res.status}`,
        retryAfterSeconds: 60,
      };
    }

    let raw: RawLobbyregisterPayload;
    try {
      raw = (await res.json()) as RawLobbyregisterPayload;
    } catch {
      return {
        status: 'transient_error',
        errorCode: 'lobbyregister_invalid_json',
        retryAfterSeconds: 60,
      };
    }

    const details = raw.registerEntryDetails;
    const resolvedEntryId = String(details?.registerEntryId ?? entryId ?? '').trim();
    const version = Number(details?.version ?? 1);
    const organizationName = raw.lobbyistIdentity?.name?.trim();
    if (!resolvedEntryId || !organizationName || !Number.isFinite(version) || version < 1) {
      return {
        status: 'transient_error',
        errorCode: 'lobbyregister_invalid_payload',
        retryAfterSeconds: 60,
      };
    }

    const projects = (raw.activitiesAndInterests?.legislativeProjects ?? [])
      .map((p) => {
        const title = (p.name ?? p.title ?? '').trim();
        const pm = p.printedMattersNumber?.trim();
        return title && pm ? `${title} (${pm})` : title;
      })
      .filter(Boolean)
      .slice(0, 25);

    const active = details?.activeLobbyist !== false && details?.registerEntryActive !== false;
    const sourceUrl =
      details?.detailPageUrl?.trim() ||
      `${cleanBase}/suche/${encodeURIComponent(cleanReg)}/${encodeURIComponent(resolvedEntryId)}`;

    return {
      status: 'found',
      entry: {
        registerNumber: cleanReg,
        entryId: resolvedEntryId,
        version: Math.trunc(version),
        organizationName,
        active,
        entryDate:
          details?.validFromDate?.slice(0, 10) ??
          details?.firstPublicationDate?.slice(0, 10) ??
          null,
        lastUpdatedAt: details?.lastUpdateDate ?? null,
        representationRole: deriveRepresentationRole(raw),
        regulatoryProjects: projects,
        sourceUrl,
        retrievedAt: this.now().toISOString(),
      },
    };
  }

  /**
   * Searches public Lobbyregister JSON endpoint (no API key required).
   * Strictly extracts organization summary & legislative projects only; never person lists or contacts.
   */
  async searchByName(name: string, limit = 3): Promise<LobbyregisterEntrySummary[]> {
    const clean = name.trim();
    if (clean.length < 3) return [];
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const url = `${cleanBase}/sucheDetailJson?q=${encodeURIComponent(clean)}&pageSize=${limit}`;
    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return [];
    }
    if (!res.ok) return [];

    let body: { results?: RawLobbyregisterPayload[] };
    try {
      body = (await res.json()) as { results?: RawLobbyregisterPayload[] };
    } catch {
      return [];
    }

    const retrievedAt = this.now().toISOString();
    const out: LobbyregisterEntrySummary[] = [];
    for (const raw of (body.results ?? []).slice(0, limit)) {
      const registerNumber = raw.registerNumber?.trim().toUpperCase();
      const details = raw.registerEntryDetails;
      const entryId = String(details?.registerEntryId ?? '').trim();
      const version = Number(details?.version ?? 1);
      const organizationName = raw.lobbyistIdentity?.name?.trim();
      if (!registerNumber || !entryId || !organizationName) continue;

      const projects = (raw.activitiesAndInterests?.legislativeProjects ?? [])
        .map((p) => {
          const title = (p.name ?? p.title ?? '').trim();
          const pm = p.printedMattersNumber?.trim();
          return title && pm ? `${title} (${pm})` : title;
        })
        .filter(Boolean)
        .slice(0, 10);

      const active = details?.activeLobbyist !== false && details?.registerEntryActive !== false;
      const sourceUrl =
        details?.detailPageUrl?.trim() ||
        `${cleanBase}/suche/${encodeURIComponent(registerNumber)}/${encodeURIComponent(entryId)}`;

      out.push({
        registerNumber,
        entryId,
        version: Number.isFinite(version) && version >= 1 ? Math.trunc(version) : 1,
        organizationName,
        active,
        entryDate:
          details?.validFromDate?.slice(0, 10) ??
          details?.firstPublicationDate?.slice(0, 10) ??
          null,
        lastUpdatedAt: details?.lastUpdateDate ?? null,
        representationRole: deriveRepresentationRole(raw),
        regulatoryProjects: projects,
        sourceUrl,
        retrievedAt,
      });
    }
    return out;
  }
}
