import type { GleifConsolidation, GleifCorroborationLevel } from '@impact-scan/shared';

export type GleifLookupResult =
  | {
      status: 'found';
      records: GleifConsolidation[];
      lei: string;
      entityName: string;
      seat: string | null;
    }
  | { status: 'not_found'; lei: string }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'transient_error'; errorCode: string; retryAfterSeconds: number };

type LookupFailure = Extract<GleifLookupResult, { status: 'rate_limited' | 'transient_error' }>;

function lookupFailure(error: {
  status: number;
  retryAfterSeconds?: number;
  errorCode: string;
}): LookupFailure {
  const retryAfterSeconds = error.retryAfterSeconds ?? 60;
  return error.status === 429
    ? { status: 'rate_limited', retryAfterSeconds }
    : { status: 'transient_error', errorCode: error.errorCode, retryAfterSeconds };
}

interface RawLeiRecord {
  id?: string;
  attributes?: {
    lei?: string;
    entity?: {
      legalName?: { name?: string };
      legalAddress?: { city?: string; country?: string };
      status?: string;
    };
  };
}

interface RawRelationshipRecord {
  attributes?: {
    relationship?: {
      relationshipType?: string;
      relationshipStatus?: string;
      relationshipPeriods?: Array<{
        startDate?: string;
        endDate?: string;
        periodType?: string;
      }>;
    };
    registration?: {
      corroborationLevel?: string;
      status?: string;
    };
  };
}

function parseCorroborationLevel(raw: string | undefined): GleifCorroborationLevel {
  if (
    raw === 'ENTITY_SUPPLIED_ONLY' ||
    raw === 'PARTIALLY_CORROBORATED' ||
    raw === 'FULLY_CORROBORATED'
  ) {
    return raw;
  }
  return 'UNKNOWN';
}

function formatSeat(addr?: { city?: string; country?: string }): string | null {
  const parts = [addr?.city?.trim(), addr?.country?.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * GLEIF Level 1 & Level 2 API client (CC0).
 * Records direct and ultimate accounting consolidations explicitly as `consolidated_by`,
 * preserving corroboration level (`ENTITY_SUPPLIED_ONLY` flagged as self-reported)
 * and never inferring equity ownership or control inheritance automatically.
 */
export class GleifClient {
  constructor(
    private readonly baseUrl: string = 'https://api.gleif.org/api/v1',
    private readonly userAgent: string = 'impact-scan/0.3 (private grocery lookup)',
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {}

  private async getJson(
    url: string
  ): Promise<
    | { ok: true; status: number; data: unknown }
    | { ok: false; status: number; retryAfterSeconds?: number; errorCode: string }
  > {
    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.api+json, application/json',
          'User-Agent': this.userAgent,
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return { ok: false, status: 0, errorCode: 'gleif_network_or_timeout' };
    }

    if (res.status === 404) {
      return { ok: false, status: 404, errorCode: 'gleif_not_found' };
    }
    if (res.status === 429) {
      const retry = Number.parseInt(res.headers.get('Retry-After') ?? '60', 10);
      return {
        ok: false,
        status: 429,
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : 60,
        errorCode: 'gleif_rate_limited',
      };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, errorCode: `gleif_http_${res.status}` };
    }

    try {
      return { ok: true, status: res.status, data: await res.json() };
    } catch {
      return { ok: false, status: res.status, errorCode: 'gleif_invalid_json' };
    }
  }

  private async fetchParentLevel(
    lei: string,
    childName: string,
    childSeat: string | null,
    childStatus: string,
    level: 'direct' | 'ultimate',
    nowIso: string
  ): Promise<GleifConsolidation | LookupFailure | null> {
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const relUrl = `${cleanBase}/lei-records/${encodeURIComponent(lei)}/${level}-parent-relationship`;
    const relRes = await this.getJson(relUrl);
    if (!relRes.ok) {
      if (relRes.status !== 404) return lookupFailure(relRes);
      const excUrl = `${cleanBase}/lei-records/${encodeURIComponent(lei)}/${level}-parent-reporting-exception`;
      const excRes = await this.getJson(excUrl);
      if (!excRes.ok) return excRes.status === 404 ? null : lookupFailure(excRes);
      const excData = (excRes.data as { data?: { attributes?: { reason?: string } } }).data;
      const reason = excData?.attributes?.reason ?? 'REPORTING_EXCEPTION';
      return {
        childLei: lei,
        childName,
        childSeat,
        childStatus,
        parentLei: null,
        parentName: null,
        parentSeat: null,
        relationshipType: 'REPORTING_EXCEPTION',
        relationshipStatus: null,
        corroborationLevel: 'UNKNOWN',
        isSelfReported: true,
        validFrom: null,
        validTo: null,
        reportingExceptionReason: reason,
        sourceUrl: excUrl,
        retrievedAt: nowIso,
      };
    }

    const relData = (relRes.data as { data?: RawRelationshipRecord }).data;
    const relAttrs = relData?.attributes;
    const relInfo = relAttrs?.relationship;
    const corroboration = parseCorroborationLevel(relAttrs?.registration?.corroborationLevel);

    const parentUrl = `${cleanBase}/lei-records/${encodeURIComponent(lei)}/${level}-parent`;
    const parentRes = await this.getJson(parentUrl);
    if (!parentRes.ok) return lookupFailure(parentRes);
    const parentRecord = (parentRes.data as { data?: RawLeiRecord }).data;
    const parentLei = parentRecord?.attributes?.lei ?? parentRecord?.id ?? null;
    const parentName = parentRecord?.attributes?.entity?.legalName?.name?.trim() ?? null;
    if (!parentLei || !parentName || !relInfo) {
      return {
        status: 'transient_error',
        errorCode: 'gleif_invalid_parent',
        retryAfterSeconds: 60,
      };
    }
    const parentSeat = formatSeat(parentRecord?.attributes?.entity?.legalAddress);

    const relPeriod =
      relInfo?.relationshipPeriods?.find((p) => p.periodType === 'RELATIONSHIP_PERIOD') ??
      relInfo?.relationshipPeriods?.[0];

    return {
      childLei: lei,
      childName,
      childSeat,
      childStatus,
      parentLei,
      parentName,
      parentSeat,
      relationshipType:
        level === 'direct' ? 'IS_DIRECTLY_CONSOLIDATED_BY' : 'IS_ULTIMATELY_CONSOLIDATED_BY',
      relationshipStatus: relInfo?.relationshipStatus ?? null,
      corroborationLevel: corroboration,
      isSelfReported: corroboration === 'ENTITY_SUPPLIED_ONLY',
      validFrom: relPeriod?.startDate?.slice(0, 10) ?? null,
      validTo: relPeriod?.endDate?.slice(0, 10) ?? null,
      reportingExceptionReason: null,
      sourceUrl: relUrl,
      retrievedAt: nowIso,
    };
  }

  async fetchConsolidation(lei: string): Promise<GleifLookupResult> {
    const cleanLei = lei.trim().toUpperCase();
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const recordUrl = `${cleanBase}/lei-records/${encodeURIComponent(cleanLei)}`;

    const recordRes = await this.getJson(recordUrl);
    if (!recordRes.ok) {
      if (recordRes.status === 404) {
        return { status: 'not_found', lei: cleanLei };
      }
      return lookupFailure(recordRes);
    }

    const entityRec = (recordRes.data as { data?: RawLeiRecord }).data;
    const entityName = entityRec?.attributes?.entity?.legalName?.name?.trim() || cleanLei;
    const seat = formatSeat(entityRec?.attributes?.entity?.legalAddress);
    const childStatus = entityRec?.attributes?.entity?.status ?? 'ACTIVE';
    const nowIso = this.now().toISOString();

    const [direct, ultimate] = await Promise.all([
      this.fetchParentLevel(cleanLei, entityName, seat, childStatus, 'direct', nowIso),
      this.fetchParentLevel(cleanLei, entityName, seat, childStatus, 'ultimate', nowIso),
    ]);

    const records: GleifConsolidation[] = [];
    let failure: LookupFailure | undefined;
    for (const result of [direct, ultimate]) {
      if (!result) continue;
      if ('status' in result) {
        if (!failure || result.retryAfterSeconds > failure.retryAfterSeconds) failure = result;
      } else {
        records.push(result);
      }
    }
    if (failure) return failure;
    return {
      status: 'found',
      lei: cleanLei,
      entityName,
      seat,
      records,
    };
  }

  async searchByName(
    name: string,
    limit = 3
  ): Promise<
    Array<{
      lei: string;
      legalName: string;
      seat: string | null;
      status: string;
      sourceUrl: string;
    }>
  > {
    const clean = name.trim();
    if (clean.length < 3) return [];
    const cleanBase = this.baseUrl.replace(/\/+$/, '');
    const url = `${cleanBase}/lei-records?filter[fulltext]=${encodeURIComponent(clean)}&page[size]=${limit}`;
    const res = await this.getJson(url);
    if (!res.ok) return [];
    const rows = (res.data as { data?: RawLeiRecord[] }).data ?? [];
    return rows
      .map((row) => {
        const lei = row.attributes?.lei ?? row.id ?? '';
        const legalName = row.attributes?.entity?.legalName?.name?.trim() ?? '';
        if (!lei || !legalName) return null;
        return {
          lei,
          legalName,
          seat: formatSeat(row.attributes?.entity?.legalAddress),
          status: row.attributes?.entity?.status ?? 'ACTIVE',
          sourceUrl: `${cleanBase}/lei-records/${encodeURIComponent(lei)}`,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
  }
}
