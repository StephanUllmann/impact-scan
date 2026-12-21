import {
  RULE_VERSION,
  nextResearchAt,
  computeSnapshotDataHash,
  SnapshotMetaSchema,
  SnapshotDataSchema,
  type SnapshotMeta,
  type SnapshotPayload,
  type Actor,
  type ActorRelationship,
  type CheckRecord,
  type DonationData,
  type DonationExclusionRule,
  type EventRecord,
  type EvidenceRecord,
  type ImportRun,
  type OcrJobResponse,
  type PackObservation,
  type ParsedHealthMark,
  type PersonalDecision,
  type Product,
  type ProductType,
  type CatalogScope,
  type ProductActorLink,
  type ScanJobResponse,
  type SnapshotData,
  type StatementEvidenceLink,
} from '@impact-scan/shared';
import { UPDATE_EXISTING_EVIDENCE } from './researchUtils.js';

export function publishVersion(db: D1Database, nowIso: string) {
  return db
    .prepare(
      'INSERT OR REPLACE INTO snapshot_meta (id, version, published_at, rule_version) VALUES (1, ?, ?, ?)'
    )
    .bind(crypto.randomUUID(), nowIso, RULE_VERSION);
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ScanJobRow {
  id: string;
  gtin: string;
  raw_mark: string | null;
  read_method: string;
  scanned_at: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  catalog_lookup_status: 'local_hit' | 'off_hit' | 'off_not_found' | 'off_deferred' | 'skipped';
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  attempts: number;
  lock_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OcrJobRow {
  request_id: string;
  scan_id: string;
  gtin: string;
  image_sha256: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  attempts: number;
  lock_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export class ImpactScanRepository {
  constructor(
    private readonly db: D1Database,
    private readonly icecatEnabled = false
  ) {}

  async getSnapshotMetaRow(): Promise<{
    version: string;
    publishedAt: string;
    ruleVersion: string;
  }> {
    const row = await this.db
      .prepare('SELECT version, published_at, rule_version FROM snapshot_meta WHERE id = 1')
      .first<{ version: string; published_at: string; rule_version: string }>();

    if (!row) {
      return {
        version: 'empty-v0',
        publishedAt: new Date(0).toISOString(),
        ruleVersion: RULE_VERSION,
      };
    }
    return {
      version: row.version,
      publishedAt: row.published_at,
      ruleVersion: row.rule_version,
    };
  }

  async getSnapshotMeta(): Promise<SnapshotMeta> {
    const row = await this.db
      .prepare('SELECT cached_json FROM snapshot_meta WHERE id = 1')
      .first<{ cached_json: string | null }>();
    if (row?.cached_json) {
      const meta = SnapshotMetaSchema.parse(JSON.parse(row.cached_json));
      if (meta.version.endsWith('-icecat') === this.icecatEnabled) return meta;
    }
    return (await this.getPublishedSnapshot()).meta;
  }

  async getPublishedSnapshot(): Promise<SnapshotPayload> {
    // Writers replace the metadata row in the same batch, invalidating the digest.
    // Retry if a publication raced with the individual table reads.
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.getSnapshotMetaRow();
      // Match the exact field order used by the PWA before it verifies the digest.
      const data = SnapshotDataSchema.parse(await this.loadFullSnapshotData());
      const meta: SnapshotMeta = {
        ...row,
        version: this.icecatEnabled ? row.version + '-icecat' : row.version,
        sha256: await computeSnapshotDataHash(data),
        counts: {
          products: data.products.length,
          observations: data.observations.length,
          actors: data.actors.length,
          events: data.events.length,
          evidence: data.evidence.length,
        },
      };
      if (row.version === 'empty-v0') return { meta, data };
      const saved = await this.db
        .prepare('UPDATE snapshot_meta SET cached_json = ? WHERE id = 1 AND version = ?')
        .bind(JSON.stringify(meta), row.version)
        .run();
      if (saved.meta.changes) return { meta, data };
    }
    throw new Error('Datenstand wird gerade aktualisiert.');
  }

  async loadFullSnapshotData(): Promise<SnapshotData> {
    const [
      productsRes,
      observationsRes,
      actorsRes,
      productActorLinksRes,
      actorRelationshipsRes,
      eventsRes,
      evidenceRes,
      statementEvidenceRes,
      checkRecordsRes,
      checks,
      importRunsRes,
    ] = await Promise.all([
      this.db
        .prepare(
          'SELECT id, gtin, name, brand_text, product_type, source_url, source, source_updated_at FROM products ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes FROM pack_observations ORDER BY observed_at, id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          "SELECT id, CASE WHEN is_person THEN 'person' ELSE kind END AS kind, name, legal_form, seat, company_size, external_ids_json, aliases_json FROM actors ORDER BY id"
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status FROM product_actor_links ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, source_actor_id, control_basis,role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status FROM actor_relationships ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, actor_id, category, support_proof_json,event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at FROM events ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at FROM evidence ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT statement_type, statement_id, evidence_id, stance FROM statement_evidence ORDER BY statement_type, statement_id, evidence_id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by FROM check_records ORDER BY id'
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT gtin, scope, found, next_check_at FROM catalog_checks WHERE next_check_at IS NOT NULL ORDER BY gtin, scope'
        )
        .all<{ gtin: string; scope: string; found: number; next_check_at: string }>(),
      this.db
        .prepare(
          'SELECT id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes FROM import_runs ORDER BY fetched_at DESC, id DESC LIMIT 50'
        )
        .all<Record<string, unknown>>(),
    ]);

    const products: Product[] = (productsRes.results ?? []).map((r) => ({
      id: String(r.id),
      gtin: String(r.gtin),
      name: String(r.name),
      brandText: (r.brand_text as string | null) ?? null,
      productType: r.product_type as Product['productType'],
      sourceUrl: (r.source_url as string | null) ?? null,
      source: String(r.source),
      sourceUpdatedAt: (r.source_updated_at as string | null) ?? null,
    }));

    const observations: PackObservation[] = (observationsRes.results ?? []).map((r) => ({
      id: String(r.id),
      productId: String(r.product_id),
      gtin: String(r.gtin),
      observedAt: String(r.observed_at),
      rawMark: (r.raw_mark as string | null) ?? null,
      normalizedMark: (r.normalized_mark as string | null) ?? null,
      countryCode: (r.country_code as string | null) ?? null,
      establishmentCode: (r.establishment_code as string | null) ?? null,
      readMethod: r.read_method as PackObservation['readMethod'],
      confirmationStatus: r.confirmation_status as PackObservation['confirmationStatus'],
      resolvedActorId: (r.resolved_actor_id as string | null) ?? null,
      ambiguousCandidateActorIds: parseJsonSafe<string[]>(
        r.ambiguous_candidate_actor_ids_json as string | null,
        []
      ),
      notes: (r.notes as string | null) ?? null,
    }));

    const actors: Actor[] = (actorsRes.results ?? []).map((r) => ({
      id: String(r.id),
      kind: r.kind as Actor['kind'],
      name: String(r.name),
      legalForm: (r.legal_form as string | null) ?? null,
      seat: (r.seat as string | null) ?? null,
      companySize: (r.company_size as Actor['companySize']) ?? 'unknown',
      externalIds: parseJsonSafe<Record<string, string>>(r.external_ids_json as string | null, {}),
      aliases: parseJsonSafe<string[]>(r.aliases_json as string | null, []),
    }));

    const productActorLinks: ProductActorLink[] = (productActorLinksRes.results ?? []).map((r) => ({
      id: String(r.id),
      productId: String(r.product_id),
      observationId: (r.observation_id as string | null) ?? null,
      actorId: String(r.actor_id),
      role: r.role as ProductActorLink['role'],
      validFrom: (r.valid_from as string | null) ?? null,
      validTo: (r.valid_to as string | null) ?? null,
      checkedAt: String(r.checked_at),
      recheckBy: (r.recheck_by as string | null) ?? null,
      evidenceStatus: r.evidence_status as ProductActorLink['evidenceStatus'],
    }));

    const actorRelationships: ActorRelationship[] = (actorRelationshipsRes.results ?? []).map(
      (r) => ({
        id: String(r.id),
        sourceActorId: String(r.source_actor_id),
        controlBasis: (r.control_basis as string | null) ?? null,
        role: r.role as ActorRelationship['role'],
        targetActorId: String(r.target_actor_id),
        validFrom: (r.valid_from as string | null) ?? null,
        validTo: (r.valid_to as string | null) ?? null,
        checkedAt: String(r.checked_at),
        recheckBy: (r.recheck_by as string | null) ?? null,
        evidenceStatus: r.evidence_status as ActorRelationship['evidenceStatus'],
      })
    );

    const events: EventRecord[] = (eventsRes.results ?? []).map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      category: r.category as EventRecord['category'],
      eventType: String(r.event_type),
      supportProof: parseJsonSafe<EventRecord['supportProof']>(
        r.support_proof_json as string | null,
        null
      ),
      title: String(r.title),
      summary: String(r.summary),
      location: (r.location as string | null) ?? null,
      occurredOn: (r.occurred_on as string | null) ?? null,
      periodStart: (r.period_start as string | null) ?? null,
      periodEnd: (r.period_end as string | null) ?? null,
      proceduralStatus: r.procedural_status as EventRecord['proceduralStatus'],
      remediationNote: (r.remediation_note as string | null) ?? null,
      donation: parseJsonSafe<DonationData | null>(r.donation_json as string | null, null),
      retractedAt: (r.retracted_at as string | null) ?? null,
    }));

    const evidence: EvidenceRecord[] = (evidenceRes.results ?? []).map((r) => ({
      id: String(r.id),
      sourceName: String(r.source_name),
      datasetId: (r.dataset_id as string | null) ?? null,
      url: (r.url as string | null) ?? null,
      documentVersion: (r.document_version as string | null) ?? null,
      citationLocator: String(r.citation_locator),
      publishedAt: (r.published_at as string | null) ?? null,
      retrievedAt: String(r.retrieved_at),
      usageRestriction: (r.usage_restriction as string | null) ?? null,
      retractedAt: (r.retracted_at as string | null) ?? null,
    }));

    const statementEvidence: StatementEvidenceLink[] = (statementEvidenceRes.results ?? []).map(
      (r) => ({
        statementType: r.statement_type as StatementEvidenceLink['statementType'],
        statementId: String(r.statement_id),
        evidenceId: String(r.evidence_id),
        stance: r.stance as StatementEvidenceLink['stance'],
      })
    );

    const checkRecords: CheckRecord[] = (checkRecordsRes.results ?? []).map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      criterion: String(r.criterion),
      periodStart: (r.period_start as string | null) ?? null,
      periodEnd: (r.period_end as string | null) ?? null,
      sourceVersion: (r.source_version as string | null) ?? null,
      coverageScope: String(r.coverage_scope),
      gaps: parseJsonSafe<string[]>(r.gaps_json as string | null, []),
      outcome: r.outcome as CheckRecord['outcome'],
      checkedAt: String(r.checked_at),
      recheckBy: (r.recheck_by as string | null) ?? null,
    }));

    const importRuns: ImportRun[] = (importRunsRes.results ?? []).map((r) => ({
      id: String(r.id),
      sourceName: String(r.source_name),
      sourceVersion: (r.source_version as string | null) ?? null,
      checkedPeriod: (r.checked_period as string | null) ?? null,
      fetchedAt: String(r.fetched_at),
      outcome: r.outcome as ImportRun['outcome'],
      importVersion: String(r.import_version),
      usageRestriction: (r.usage_restriction as string | null) ?? null,
      notes: (r.notes as string | null) ?? null,
    }));

    return {
      products,
      observations,
      actors,
      productActorLinks,
      actorRelationships,
      events,
      evidence,
      statementEvidence,
      checkRecords,
      catalogChecks: checks.results.map((r) => ({
        gtin: r.gtin,
        scope: r.scope,
        found: Boolean(r.found),
        nextCheckAt: r.next_check_at,
      })),
      icecatEnabled: this.icecatEnabled,
      ...(importRuns.length > 0 ? { importRuns } : {}),
    };
  }

  async listPersonalDecisions(): Promise<PersonalDecision[]> {
    const res = await this.db
      .prepare(
        'SELECT id, target_type, target_id, decision_kind, override_status, donation_rule_json, note, created_at, updated_at FROM personal_decisions ORDER BY updated_at DESC'
      )
      .all<Record<string, unknown>>();

    return (res.results ?? []).map((r) => ({
      id: String(r.id),
      targetType: r.target_type as PersonalDecision['targetType'],
      targetId: String(r.target_id),
      decisionKind: r.decision_kind as PersonalDecision['decisionKind'],
      overrideStatus: (r.override_status as PersonalDecision['overrideStatus']) ?? null,
      donationRule: parseJsonSafe<DonationExclusionRule | null>(
        r.donation_rule_json as string | null,
        null
      ),
      note: (r.note as string | null) ?? null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  async upsertPersonalDecision(decision: PersonalDecision): Promise<PersonalDecision> {
    await this.db
      .prepare(
        `INSERT INTO personal_decisions
         (id, target_type, target_id, decision_kind, override_status, donation_rule_json, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           target_type = excluded.target_type,
           target_id = excluded.target_id,
           decision_kind = excluded.decision_kind,
           override_status = excluded.override_status,
           donation_rule_json = excluded.donation_rule_json,
           note = excluded.note,
           updated_at = excluded.updated_at`
      )
      .bind(
        decision.id,
        decision.targetType,
        decision.targetId,
        decision.decisionKind,
        decision.overrideStatus,
        decision.donationRule ? JSON.stringify(decision.donationRule) : null,
        decision.note,
        decision.createdAt,
        decision.updatedAt
      )
      .run();
    return decision;
  }

  async deletePersonalDecision(id: string): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM personal_decisions WHERE id = ?').bind(id).run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async getScanJob(id: string): Promise<ScanJobRow | null> {
    return await this.db
      .prepare('SELECT * FROM scan_jobs WHERE id = ?')
      .bind(id)
      .first<ScanJobRow>();
  }

  async createOrLockScanJob(params: {
    id: string;
    gtin: string;
    rawMark: string | null;
    readMethod: string;
    scannedAt: string;
    nowIso: string;
    lockExpiresAt: string;
  }): Promise<{ action: 'acquired' | 'existing'; row: ScanJobRow }> {
    const acquired = await this.db
      .prepare(
        `INSERT INTO scan_jobs
       (id, gtin, raw_mark, read_method, scanned_at, status, catalog_lookup_status, attempts, lock_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'processing', 'skipped', 1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = 'processing', attempts = attempts + 1,
         lock_expires_at = excluded.lock_expires_at, updated_at = excluded.updated_at,
         result_json = NULL, retry_after_seconds = NULL, error_code = NULL
       WHERE scan_jobs.gtin = excluded.gtin AND scan_jobs.raw_mark IS excluded.raw_mark
         AND scan_jobs.status <> 'completed'
         AND (scan_jobs.lock_expires_at IS NULL OR scan_jobs.lock_expires_at <= excluded.updated_at)
       RETURNING *`
      )
      .bind(
        params.id,
        params.gtin,
        params.rawMark,
        params.readMethod,
        params.scannedAt,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso
      )
      .first<ScanJobRow>();
    if (acquired) return { action: 'acquired', row: acquired };
    const existing = await this.getScanJob(params.id);
    if (!existing) throw new Error('Scan-Auftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishScanJob(params: {
    id: string;
    attempt: number;
    status: ScanJobRow['status'];
    catalogLookupStatus: ScanJobRow['catalog_lookup_status'];
    result: ScanJobResponse | null;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE scan_jobs
         SET status = ?,
             catalog_lookup_status = ?,
             result_json = ?,
             error_code = ?,
             retry_after_seconds = ?,
             lock_expires_at = ?,
             updated_at = ?
         WHERE id = ? AND attempts = ? AND status = 'processing'`
      )
      .bind(
        params.status,
        params.catalogLookupStatus,
        params.result ? JSON.stringify(params.result) : null,
        params.errorCode,
        params.retryAfterSeconds,
        params.retryAfterSeconds
          ? new Date(Date.parse(params.nowIso) + params.retryAfterSeconds * 1000).toISOString()
          : null,
        params.nowIso,
        params.id,
        params.attempt
      )
      .run();
  }

  async claimCatalogLookup(gtin: string, now: Date, scope: string): Promise<boolean> {
    const result = await this.db
      .prepare(
        `INSERT INTO catalog_checks (gtin, scope, busy_until) VALUES (?, ?, ?)
       ON CONFLICT(gtin,scope) DO UPDATE SET busy_until = excluded.busy_until
       WHERE (next_check_at IS NULL OR next_check_at <= ?) AND (busy_until IS NULL OR busy_until <= ?)`
      )
      .bind(
        gtin,
        scope,
        new Date(now.getTime() + 30000).toISOString(),
        now.toISOString(),
        now.toISOString()
      )
      .run();
    return result.meta.changes === 1;
  }

  async reserveCatalogRequest(scope: string, now: number): Promise<number | null> {
    if (scope === 'facts') return this.reserveOffRequest(now);
    const slot = await this.db
      .prepare(`INSERT INTO catalog_limits(scope,available_at) VALUES (?,?)
      ON CONFLICT(scope) DO UPDATE SET available_at=excluded.available_at WHERE available_at<=?`)
      .bind(scope, now + 1000, now)
      .run();
    if (slot.meta.changes) return null;
    const available = await this.db
      .prepare('SELECT available_at FROM catalog_limits WHERE scope=?')
      .bind(scope)
      .first<number>('available_at');
    return Math.max(1, Math.ceil(((available ?? now) - now) / 1000));
  }

  async reserveOffRequest(now: number): Promise<number | null> {
    await this.db
      .prepare(
        'DELETE FROM off_requests WHERE requested_at <= ? AND COALESCE(blocked_until, 0) <= ?'
      )
      .bind(now - 60000, now)
      .run();
    // One conditional insert serializes admission across Worker instances.
    const result = await this.db
      .prepare(
        `INSERT INTO off_requests (requested_at)
       SELECT ? WHERE (SELECT COUNT(*) FROM off_requests WHERE requested_at > ?) < 15
       AND NOT EXISTS (SELECT 1 FROM off_requests WHERE blocked_until > ?)`
      )
      .bind(now, now - 60000, now)
      .run();
    if (result.meta.changes === 1) return null;
    const row = await this.db
      .prepare(
        'SELECT MIN(requested_at) AS oldest, MAX(blocked_until) AS blocked FROM off_requests'
      )
      .first<{ oldest: number; blocked: number | null }>();
    const until = row?.blocked ?? (row?.oldest ?? now) + 60000;
    return Math.max(1, Math.ceil((until - now) / 1000));
  }

  async deferCatalogLookup(
    gtin: string,
    until: Date,
    blockAll: boolean,
    scope: string
  ): Promise<void> {
    if (blockAll && scope !== 'facts') {
      await this.db
        .prepare('UPDATE catalog_limits SET available_at=MAX(available_at,?) WHERE scope=?')
        .bind(until.getTime(), scope)
        .run();
    } else if (blockAll) {
      await this.db
        .prepare('UPDATE off_requests SET blocked_until = MAX(COALESCE(blocked_until, 0), ?)')
        .bind(until.getTime())
        .run();
    }
    await this.db
      .prepare('UPDATE catalog_checks SET busy_until = ? WHERE gtin = ? AND scope=?')
      .bind(until.toISOString(), gtin, scope)
      .run();
  }

  private publishCheck(gtin: string, found: boolean, nowIso: string, scope: string) {
    return [
      this.db
        .prepare(
          'UPDATE catalog_checks SET found = ?, next_check_at = ?, busy_until = NULL WHERE gtin = ? AND scope=?'
        )
        .bind(found ? 1 : 0, nextResearchAt(nowIso), gtin, scope),
      publishVersion(this.db, nowIso),
    ];
  }

  async saveCatalogMiss(gtin: string, nowIso: string, scope: string) {
    await this.db.batch(this.publishCheck(gtin, false, nowIso, scope));
  }

  async saveCatalogProduct(params: {
    scope: CatalogScope;
    source: string;
    productType: ProductType;
    sourceName: string;
    gtin: string;
    name: string;
    brandText: string | null;
    validMarks: ParsedHealthMark[];
    ignoredCodes: string[];
    lastModifiedAt: string | null;
    sourceUrl: string;
    nowIso: string;
  }): Promise<string> {
    const productId = `prod-${params.gtin}`;
    const evidenceId = `ev-${params.scope === 'facts' ? 'off' : params.scope}-${params.gtin}`;

    const ignoredNote =
      params.ignoredCodes.length > 0
        ? ` Ignorierte Nicht-Betriebskürzel: ${params.ignoredCodes.join(', ')}.`
        : '';

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `DELETE FROM statement_evidence WHERE statement_type = 'pack_observation' AND statement_id IN
           (SELECT id FROM pack_observations WHERE gtin = ? AND read_method = 'off_candidate')`
        )
        .bind(params.gtin),
      this.db
        .prepare("DELETE FROM pack_observations WHERE gtin = ? AND read_method = 'off_candidate'")
        .bind(params.gtin),
      this.db
        .prepare(`UPDATE evidence SET retracted_at = ?
        WHERE dataset_id = ? AND source_name = 'Open Food Facts API v3' AND id <> ? AND retracted_at IS NULL`)
        .bind(params.nowIso, params.gtin, evidenceId),
      this.db
        .prepare(
          `INSERT INTO products (id, gtin, name, brand_text, product_type, source_url, source, source_updated_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(gtin) DO UPDATE SET
             name = excluded.name,
             brand_text = excluded.brand_text, product_type=excluded.product_type, source_url=excluded.source_url, source=excluded.source,
             source_updated_at = excluded.source_updated_at,
             updated_at = excluded.updated_at WHERE products.source<>'manual'`
        )
        .bind(
          productId,
          params.gtin,
          params.name,
          params.brandText,
          params.productType,
          params.sourceUrl,
          params.source,
          params.lastModifiedAt ?? params.nowIso,
          params.nowIso,
          params.nowIso
        ),
      this.db
        .prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
        )
        .bind(
          evidenceId,
          params.sourceName,
          params.gtin,
          params.sourceUrl,
          params.lastModifiedAt ?? params.nowIso,
          params.scope === 'facts'
            ? `Felder: code, product_name, brands, emb_codes.${ignoredNote}`
            : `Katalogeintrag ${params.gtin}`,
          params.lastModifiedAt,
          params.nowIso,
          params.scope === 'facts'
            ? 'ODbL 1.0 (Open Facts Contributors)'
            : 'Katalogangabe, kein Eigentumsnachweis',
          params.nowIso
        ),
    ];

    for (let idx = 0; idx < params.validMarks.length; idx++) {
      const m = params.validMarks[idx]!;
      const obsId = `obs-off-${params.gtin}-${idx + 1}`;
      statements.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO pack_observations
             (id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen; kein amtlich bestätigter Registertreffer.', ?)`
          )
          .bind(
            obsId,
            productId,
            params.gtin,
            params.nowIso,
            m.raw,
            m.normalized,
            m.countryCode,
            m.establishmentCode,
            params.nowIso
          ),
        this.db
          .prepare(
            `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('pack_observation', ?, ?, 'supports')`
          )
          .bind(obsId, evidenceId)
      );
    }

    statements.push(...this.publishCheck(params.gtin, true, params.nowIso, params.scope));
    await this.db.batch(statements);
    return productId;
  }

  async saveManualPackObservation(params: {
    scanId: string;
    productId: string;
    gtin: string;
    observedAt: string;
    mark: ParsedHealthMark;
    resolvedActorId: string | null;
    ambiguousCandidateActorIds: string[];
    nowIso: string;
    readMethod?: 'manual_mark' | 'ocr';
    note?: string | null;
  }): Promise<string> {
    const obsId = `obs-scan-${params.scanId}`;
    const readMethod = params.readMethod ?? 'manual_mark';
    const note =
      params.note?.trim() ||
      (readMethod === 'ocr'
        ? 'Per Etiketten-OCR erfasst und vom Nutzer für diese Packung bestätigt.'
        : 'Manuell am Regal erfasstes Kennzeichen dieser Packung.');
    const confirmationStatus =
      params.ambiguousCandidateActorIds.length > 1
        ? 'disputed'
        : params.resolvedActorId
          ? 'confirmed'
          : 'unconfirmed';

    await this.db.batch([
      this.db
        .prepare(
          `INSERT OR REPLACE INTO pack_observations
           (id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          obsId,
          params.productId,
          params.gtin,
          params.observedAt,
          params.mark.raw,
          params.mark.normalized,
          params.mark.countryCode,
          params.mark.establishmentCode,
          readMethod,
          confirmationStatus,
          params.resolvedActorId,
          JSON.stringify(params.ambiguousCandidateActorIds),
          note,
          params.nowIso
        ),
      publishVersion(this.db, params.nowIso),
    ]);
    return obsId;
  }

  async rejectPackObservation(scanId: string, nowIso: string): Promise<string | null> {
    const obsId = `obs-scan-${scanId}`;
    const existing = await this.db
      .prepare('SELECT id FROM pack_observations WHERE id = ?')
      .bind(obsId)
      .first<{ id: string }>();
    if (!existing) return null;

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE pack_observations
           SET confirmation_status = 'rejected',
               resolved_actor_id = NULL,
               ambiguous_candidate_actor_ids_json = '[]'
           WHERE id = ?`
        )
        .bind(obsId),
      publishVersion(this.db, nowIso),
    ]);
    return obsId;
  }

  async getOrCreateLocalScan(
    id: string,
    gtin: string,
    nowIso: string,
    productFound: boolean
  ): Promise<ScanJobRow> {
    const inserted = await this.db
      .prepare(
        `INSERT INTO scan_jobs
       (id, gtin, scanned_at, status, catalog_lookup_status, created_at, updated_at)
       VALUES (?, ?, ?, 'completed', ?, ?, ?)
       ON CONFLICT(id) DO NOTHING RETURNING *`
      )
      .bind(id, gtin, nowIso, productFound ? 'local_hit' : 'skipped', nowIso, nowIso)
      .first<ScanJobRow>();
    const job = inserted ?? (await this.getScanJob(id));
    if (!job) throw new Error('Scan-Auftrag fehlt.');
    return job;
  }

  async updateConfirmedScanResult(params: {
    scanId: string;
    gtin: string;
    rawMark: string | null;
    readMethod: 'barcode_only' | 'manual_mark' | 'ocr';
    result: ScanJobResponse;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE scan_jobs SET raw_mark = ?, read_method = ?, result_json = ?, updated_at = ?
       WHERE id = ? AND gtin = ? AND status = 'completed'`
      )
      .bind(
        params.rawMark,
        params.readMethod,
        JSON.stringify(params.result),
        params.nowIso,
        params.scanId,
        params.gtin
      )
      .run();
  }

  async getOcrJob(requestId: string): Promise<OcrJobRow | null> {
    return await this.db
      .prepare('SELECT * FROM ocr_jobs WHERE request_id = ?')
      .bind(requestId)
      .first<OcrJobRow>();
  }

  async createOrLockOcrJob(params: {
    requestId: string;
    scanId: string;
    gtin: string;
    imageSha256: string;
    nowIso: string;
    lockExpiresAt: string;
  }): Promise<{ action: 'acquired' | 'existing'; row: OcrJobRow }> {
    const acquired = await this.db
      .prepare(
        `INSERT INTO ocr_jobs
         (request_id, scan_id, gtin, image_sha256, status, attempts, lock_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'processing', 1, ?, ?, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           status = 'processing',
           attempts = attempts + 1,
           lock_expires_at = excluded.lock_expires_at,
           updated_at = excluded.updated_at,
           result_json = NULL,
           retry_after_seconds = NULL,
           error_code = NULL
         WHERE ocr_jobs.scan_id = excluded.scan_id
           AND ocr_jobs.gtin = excluded.gtin
           AND ocr_jobs.image_sha256 = excluded.image_sha256
           AND ocr_jobs.status <> 'completed'
           AND (ocr_jobs.lock_expires_at IS NULL OR ocr_jobs.lock_expires_at <= excluded.updated_at)
         RETURNING *`
      )
      .bind(
        params.requestId,
        params.scanId,
        params.gtin,
        params.imageSha256,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso
      )
      .first<OcrJobRow>();

    if (acquired) return { action: 'acquired', row: acquired };
    const existing = await this.getOcrJob(params.requestId);
    if (!existing) throw new Error('OCR-Auftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishOcrJob(params: {
    requestId: string;
    attempt: number;
    status: OcrJobRow['status'];
    result: OcrJobResponse | null;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE ocr_jobs
         SET status = ?,
             result_json = ?,
             error_code = ?,
             retry_after_seconds = ?,
             lock_expires_at = ?,
             updated_at = ?
         WHERE request_id = ? AND attempts = ? AND status = 'processing'`
      )
      .bind(
        params.status,
        params.result ? JSON.stringify(params.result) : null,
        params.errorCode,
        params.retryAfterSeconds,
        params.retryAfterSeconds
          ? new Date(Date.parse(params.nowIso) + params.retryAfterSeconds * 1000).toISOString()
          : null,
        params.nowIso,
        params.requestId,
        params.attempt
      )
      .run();
  }
}
