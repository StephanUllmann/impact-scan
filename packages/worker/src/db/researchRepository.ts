import {
  RULE_VERSION,
  deduplicateDipDonations,
  nextResearchAt,
  validateImportBatch,
  type Actor,
  type DipImportBatchRequest,
  type DocumentExtractionResponse,
  type EvidenceInput,
  type GleifConsolidation,
  type ImportRun,
  type LobbyregisterEntrySummary,
  type PendingReviewItem,
  type PrtrImportBatchRequest,
  type ResearchJob,
  type ResearchScope,
  type StatementReviewRequest,
  type VerifiedIncidentBatchRequest,
  type WikidataEntityCandidate,
} from '@impact-scan/shared';

export interface ResearchJobRow {
  id: string;
  actor_id: string;
  scope: ResearchScope;
  status: ResearchJob['status'];
  attempts: number;
  lock_expires_at: string | null;
  source_version: string | null;
  result_summary: string | null;
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  created_at: string;
  updated_at: string;
}

export interface DocExtractionJobRow {
  request_id: string;
  document_type: string;
  content_sha256: string;
  actor_id: string | null;
  status: DocumentExtractionResponse['status'];
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  attempts: number;
  lock_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function slugId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function addDaysIso(iso: string, days: number): string {
  const ms = Date.parse(iso);
  return new Date((Number.isFinite(ms) ? ms : Date.now()) + days * 86_400_000).toISOString();
}

function toResearchJob(row: ResearchJobRow): ResearchJob {
  return {
    id: row.id,
    actorId: row.actor_id,
    scope: row.scope,
    status: row.status,
    attempts: row.attempts,
    sourceVersion: row.source_version,
    resultSummary: row.result_summary,
    errorCode: row.error_code,
    retryAfterSeconds: row.retry_after_seconds,
    updatedAt: row.updated_at,
  };
}

export class ResearchRepository {
  constructor(private readonly db: D1Database) {}

  private publishVersion(nowIso: string) {
    return this.db
      .prepare(
        'INSERT OR REPLACE INTO snapshot_meta (id, version, published_at, rule_version) VALUES (1, ?, ?, ?)'
      )
      .bind(crypto.randomUUID(), nowIso, RULE_VERSION);
  }

  async getActor(actorId: string): Promise<Actor | null> {
    const r = await this.db
      .prepare(
        'SELECT id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json FROM actors WHERE id = ?'
      )
      .bind(actorId)
      .first<Record<string, unknown>>();
    if (!r) return null;
    return {
      id: String(r.id),
      kind: r.kind as Actor['kind'],
      name: String(r.name),
      legalForm: (r.legal_form as string | null) ?? null,
      seat: (r.seat as string | null) ?? null,
      companySize: (r.company_size as Actor['companySize']) ?? 'unknown',
      externalIds: parseJsonSafe<Record<string, string>>(r.external_ids_json as string | null, {}),
      aliases: parseJsonSafe<string[]>(r.aliases_json as string | null, []),
    };
  }

  async createOrLockResearchJob(params: {
    actorId: string;
    scope: ResearchScope;
    nowIso: string;
    lockExpiresAt: string;
    forceRefresh?: boolean;
  }): Promise<{ action: 'acquired' | 'existing'; row: ResearchJobRow }> {
    const id = `rjob-${slugId(params.actorId)}-${params.scope}`;
    const allowCompletedRefresh = params.forceRefresh ? 1 : 0;

    const acquired = await this.db
      .prepare(
        `INSERT INTO research_jobs
         (id, actor_id, scope, status, attempts, lock_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'processing', 1, ?, ?, ?)
         ON CONFLICT(actor_id, scope) DO UPDATE SET
           status = 'processing',
           attempts = attempts + 1,
           lock_expires_at = excluded.lock_expires_at,
           updated_at = excluded.updated_at,
           error_code = NULL,
           retry_after_seconds = NULL
         WHERE (research_jobs.status <> 'completed' OR ? = 1)
           AND (research_jobs.lock_expires_at IS NULL OR research_jobs.lock_expires_at <= excluded.updated_at)
         RETURNING *`
      )
      .bind(
        id,
        params.actorId,
        params.scope,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso,
        allowCompletedRefresh
      )
      .first<ResearchJobRow>();

    if (acquired) return { action: 'acquired', row: acquired };

    const existing = await this.db
      .prepare('SELECT * FROM research_jobs WHERE actor_id = ? AND scope = ?')
      .bind(params.actorId, params.scope)
      .first<ResearchJobRow>();
    if (!existing) throw new Error('Recherche-Auftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishResearchJob(params: {
    id: string;
    attempt: number;
    status: ResearchJobRow['status'];
    sourceVersion: string | null;
    resultSummary: string | null;
    resultPayload: unknown;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    const lockUntil = params.retryAfterSeconds
      ? new Date(Date.parse(params.nowIso) + params.retryAfterSeconds * 1000).toISOString()
      : null;
    await this.db
      .prepare(
        `UPDATE research_jobs
         SET status = ?,
             source_version = ?,
             result_summary = ?,
             result_json = ?,
             error_code = ?,
             retry_after_seconds = ?,
             lock_expires_at = ?,
             updated_at = ?
         WHERE id = ? AND attempts = ? AND status = 'processing'`
      )
      .bind(
        params.status,
        params.sourceVersion,
        params.resultSummary,
        params.resultPayload ? JSON.stringify(params.resultPayload) : null,
        params.errorCode,
        params.retryAfterSeconds,
        lockUntil,
        params.nowIso,
        params.id,
        params.attempt
      )
      .run();
  }

  async getResearchJob(id: string): Promise<ResearchJob | null> {
    const row = await this.db
      .prepare('SELECT * FROM research_jobs WHERE id = ?')
      .bind(id)
      .first<ResearchJobRow>();
    return row ? toResearchJob(row) : null;
  }

  async listResearchJobs(actorId?: string): Promise<ResearchJob[]> {
    const res = actorId
      ? await this.db
          .prepare('SELECT * FROM research_jobs WHERE actor_id = ? ORDER BY updated_at DESC LIMIT 100')
          .bind(actorId)
          .all<ResearchJobRow>()
      : await this.db
          .prepare('SELECT * FROM research_jobs ORDER BY updated_at DESC LIMIT 100')
          .all<ResearchJobRow>();
    return (res.results ?? []).map(toResearchJob);
  }

  async listImportRuns(limit = 50): Promise<ImportRun[]> {
    const res = await this.db
      .prepare(
        'SELECT id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes FROM import_runs ORDER BY fetched_at DESC, id DESC LIMIT ?'
      )
      .bind(limit)
      .all<Record<string, unknown>>();
    return (res.results ?? []).map((r) => ({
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
  }

  async recordFailedImportRun(params: {
    sourceName: string;
    sourceVersion: string | null;
    checkedPeriod: string | null;
    importVersion: string;
    usageRestriction: string | null;
    notes: string;
    nowIso: string;
  }): Promise<string> {
    const id = `imp-${slugId(params.sourceName)}-${crypto.randomUUID().slice(0, 8)}`;
    // Note: Failed import runs NEVER bump snapshot_meta or alter source tables!
    await this.db
      .prepare(
        `INSERT INTO import_runs
         (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
         VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)`
      )
      .bind(
        id,
        params.sourceName,
        params.sourceVersion,
        params.checkedPeriod,
        params.nowIso,
        params.importVersion,
        params.usageRestriction,
        params.notes
      )
      .run();
    return id;
  }

  /**
   * Publishes Wikidata & Wikipedia candidates atomically.
   * All relationships derived from Wikidata stay `evidence_status = 'candidate'`
   * until confirmed with primary evidence (Phase 0 rule).
   */
  async publishWikidataResearch(params: {
    actor: Actor;
    entity: WikidataEntityCandidate;
    nowIso: string;
  }): Promise<{ createdRelationships: number; importRunId: string }> {
    const { actor, entity, nowIso } = params;
    const recheckBy = addDaysIso(nowIso, 30);
    const importRunId = `imp-wikidata-${slugId(entity.qid)}-${crypto.randomUUID().slice(0, 8)}`;

    const nextExternalIds: Record<string, string> = {
      ...actor.externalIds,
      wikidata_qid: entity.qid,
    };
    if (entity.wikipediaDe) {
      nextExternalIds.wikipedia_de_page_id = String(entity.wikipediaDe.pageId);
      nextExternalIds.wikipedia_de_rev_id = String(entity.wikipediaDe.revisionId);
    }
    const nextAliases = Array.from(new Set([...actor.aliases, ...entity.aliases]));

    const wdEvidenceId = `ev-wd-${entity.qid}-r${entity.revisionId}`;
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          'UPDATE actors SET external_ids_json = ?, aliases_json = ?, updated_at = ? WHERE id = ?'
        )
        .bind(JSON.stringify(nextExternalIds), JSON.stringify(nextAliases), nowIso, actor.id),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, 'Wikidata', ?, ?, ?, ?, NULL, ?, 'CC0 1.0 (Wikidata strukturierte Daten); Kandidatenhinweis – Primärquelle separat prüfen', NULL, ?)`
        )
        .bind(
          wdEvidenceId,
          entity.qid,
          entity.sourceUrl,
          entity.revisionId > 0 ? `rev-${entity.revisionId}` : 'latest',
          `Wikidata ${entity.qid} (${entity.label}), Revision ${entity.revisionId}`,
          nowIso,
          nowIso
        ),
    ];

    if (entity.wikipediaDe) {
      const wpEvidenceId = `ev-wp-de-${entity.wikipediaDe.pageId}-r${entity.wikipediaDe.revisionId}`;
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Wikipedia (de)', ?, ?, ?, ?, NULL, ?, 'Nur Verweis auf Seiten-ID und Revision; kein Artikeltext kopiert (CC BY-SA 4.0)', NULL, ?)`
          )
          .bind(
            wpEvidenceId,
            String(entity.wikipediaDe.pageId),
            entity.wikipediaDe.url,
            `rev-${entity.wikipediaDe.revisionId}`,
            `dewiki Seite ${entity.wikipediaDe.pageId} („${entity.wikipediaDe.title}“), Revision ${entity.wikipediaDe.revisionId}`,
            nowIso,
            nowIso
          )
      );
    }

    let createdRelationships = 0;
    for (const claim of entity.claims) {
      const targetActorId = `actor-wd-${claim.targetQid.toLowerCase()}`;
      const relId = `rel-wd-${slugId(actor.id)}-${claim.property.toLowerCase()}-${claim.targetQid.toLowerCase()}`;
      createdRelationships++;

      statements.push(
        this.db
          .prepare(
            `INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at)
             VALUES (?, 'legal_entity', ?, NULL, NULL, 'unknown', ?, '[]', ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = CASE WHEN actors.name = '' THEN excluded.name ELSE actors.name END,
               updated_at = excluded.updated_at`
          )
          .bind(
            targetActorId,
            claim.targetLabel,
            JSON.stringify({ wikidata_qid: claim.targetQid }),
            nowIso,
            nowIso
          ),
        // Preserve already confirmed/disputed/revoked manual reviews; only insert/update if still candidate!
        this.db
          .prepare(
            `INSERT INTO actor_relationships
             (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?)
             ON CONFLICT(id) DO UPDATE SET
               valid_from = excluded.valid_from,
               valid_to = excluded.valid_to,
               checked_at = excluded.checked_at,
               recheck_by = excluded.recheck_by
             WHERE actor_relationships.evidence_status = 'candidate'`
          )
          .bind(
            relId,
            actor.id,
            claim.role,
            targetActorId,
            claim.validFrom,
            claim.validTo,
            nowIso,
            recheckBy,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('actor_relationship', ?, ?, 'supports')`
          )
          .bind(relId, wdEvidenceId)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'Wikidata / Wikipedia', ?, 'Stichtag', ?, 'success', ?, 'CC0 (Wikidata) / Link-only (Wikipedia)', ?)`
        )
        .bind(
          importRunId,
          `rev-${entity.revisionId}`,
          nowIso,
          `wikidata-${entity.qid}-r${entity.revisionId}`,
          `${createdRelationships} Kandidaten-Aussagen (P176/P127/P749) für ${actor.name} geladen.`
        ),
      this.publishVersion(nowIso)
    );

    await this.db.batch(statements);
    return { createdRelationships, importRunId };
  }

  /**
   * Publishes GLEIF Level 2 accounting consolidation relationships (`consolidated_by`).
   * Explicitly preserves self-reported status (`ENTITY_SUPPLIED_ONLY`) and NEVER creates
   * automatic ownership/control inheritance.
   */
  async publishGleifResearch(params: {
    actor: Actor;
    lei: string;
    records: GleifConsolidation[];
    nowIso: string;
  }): Promise<{ savedRelationships: number; importRunId: string }> {
    const { actor, lei, records, nowIso } = params;
    const recheckBy = addDaysIso(nowIso, 90);
    const importRunId = `imp-gleif-${slugId(lei)}-${crypto.randomUUID().slice(0, 8)}`;

    const nextExternalIds: Record<string, string> = {
      ...actor.externalIds,
      lei,
    };

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare('UPDATE actors SET external_ids_json = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(nextExternalIds), nowIso, actor.id),
    ];

    let savedRelationships = 0;
    for (const rec of records) {
      if (!rec.parentLei || !rec.parentName) {
        continue;
      }
      const parentActorId = `actor-lei-${rec.parentLei.toLowerCase()}`;
      const levelSlug =
        rec.relationshipType === 'IS_DIRECTLY_CONSOLIDATED_BY' ? 'direct' : 'ultimate';
      const relId = `rel-gleif-${slugId(actor.id)}-${levelSlug}-${rec.parentLei.toLowerCase()}`;
      const evId = `ev-gleif-${lei.toLowerCase()}-${levelSlug}`;
      const selfReportedNote = rec.isSelfReported
        ? 'Selbstauskunft (ENTITY_SUPPLIED_ONLY); bilanzielle Konsolidierung belegt keine konkrete Eigentumsquote.'
        : `Beleggrad: ${rec.corroborationLevel}; bilanzielle Konsolidierung belegt keine konkrete Eigentumsquote.`;

      savedRelationships++;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at)
             VALUES (?, 'group', ?, NULL, ?, 'unknown', ?, '[]', ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               seat = COALESCE(excluded.seat, actors.seat),
               updated_at = excluded.updated_at`
          )
          .bind(
            parentActorId,
            rec.parentName,
            rec.parentSeat,
            JSON.stringify({ lei: rec.parentLei }),
            nowIso,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'GLEIF Level 2', ?, ?, ?, ?, NULL, ?, 'CC0 1.0 (GLEIF LEI Data Terms of Use)', NULL, ?)`
          )
          .bind(
            evId,
            lei,
            rec.sourceUrl,
            rec.relationshipStatus ?? 'ACTIVE',
            `LEI ${lei} → ${rec.parentLei} (${rec.relationshipType}, Status ${rec.relationshipStatus ?? 'unbekannt'}). ${selfReportedNote}`,
            nowIso,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO actor_relationships
             (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
             VALUES (?, ?, 'consolidated_by', ?, ?, ?, ?, ?, 'confirmed', ?)`
          )
          .bind(
            relId,
            actor.id,
            parentActorId,
            rec.validFrom,
            rec.validTo,
            nowIso,
            recheckBy,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('actor_relationship', ?, ?, 'supports')`
          )
          .bind(relId, evId)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'GLEIF Level 2', ?, 'Stichtag', ?, 'success', ?, 'CC0 1.0 (GLEIF)', ?)`
        )
        .bind(
          importRunId,
          `lei-${lei}`,
          nowIso,
          `gleif-${lei}-${nowIso.slice(0, 10)}`,
          `${savedRelationships} Konsolidierungsbeziehung(en) für LEI ${lei} gespeichert (ohne automatische Kontrollvererbung).`
        ),
      this.publishVersion(nowIso)
    );

    await this.db.batch(statements);
    return { savedRelationships, importRunId };
  }

  /**
   * Publishes targeted Lobbyregister entry summary (NO bulk mirror, NO person lists/contacts/attachments).
   * Registration is strictly neutral (`neutral_registry`) and inactive entries are retracted/marked historical.
   */
  async publishLobbyregisterResearch(params: {
    actor: Actor;
    entry: LobbyregisterEntrySummary;
    nowIso: string;
  }): Promise<{ eventId: string; importRunId: string }> {
    const { actor, entry, nowIso } = params;
    const recheckBy = addDaysIso(nowIso, 30);
    const importRunId = `imp-lobby-${slugId(entry.registerNumber)}-${crypto.randomUUID().slice(0, 8)}`;
    const eventId = `ev-lobby-${slugId(actor.id)}-${entry.registerNumber.toLowerCase()}`;
    const evidenceId = `evid-lobby-${entry.registerNumber.toLowerCase()}-v${entry.version}`;
    const checkId = `chk-lobby-${slugId(actor.id)}`;

    const nextExternalIds: Record<string, string> = {
      ...actor.externalIds,
      lobbyregister_number: entry.registerNumber,
      lobbyregister_entry_id: entry.entryId,
      lobbyregister_version: String(entry.version),
    };

    const roleText =
      entry.representationRole === 'direct'
        ? 'direkte Interessenvertretung'
        : entry.representationRole === 'commissioned'
          ? 'Auftragsvertretung'
          : 'Verbandsmitgliedschaft';

    const projectsText =
      entry.regulatoryProjects.length > 0
        ? ` Konkrete Vorhaben: ${entry.regulatoryProjects.slice(0, 5).join('; ')}.`
        : '';

    const statusPrefix = entry.active
      ? 'Aktiver Eintrag'
      : 'Inaktiver/beendeter Eintrag (nicht mehr aktiv)';

    const summary = `${statusPrefix} im Lobbyregister (${entry.registerNumber}, Version ${entry.version}, ${roleText}). Registrierung ist neutral und kein Beleg für Parteispenden.${projectsText}`;

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare('UPDATE actors SET external_ids_json = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(nextExternalIds), nowIso, actor.id),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, 'Lobbyregister beim Deutschen Bundestag', ?, ?, ?, ?, ?, ?, '§ 4 LobbyRG – nur gezielter Verweis auf Organisation, Version und Vorhaben; keine Personenlisten oder Anhänge', NULL, ?)`
        )
        .bind(
          evidenceId,
          entry.registerNumber,
          entry.sourceUrl,
          `entry-${entry.entryId}-v${entry.version}`,
          `${entry.organizationName}, Registernummer ${entry.registerNumber}, Eintrags-ID ${entry.entryId}, Version ${entry.version}`,
          entry.lastUpdatedAt ?? entry.entryDate,
          nowIso,
          nowIso
        ),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO events
           (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
           VALUES (?, ?, 'lobbying', 'lobbyregister_entry', ?, ?, 'Berlin', ?, ?, NULL, 'neutral_registry', NULL, NULL, ?, ?)`
        )
        .bind(
          eventId,
          actor.id,
          `Lobbyregister ${entry.registerNumber} (v${entry.version})`,
          summary,
          entry.lastUpdatedAt?.slice(0, 10) ?? entry.entryDate,
          entry.entryDate,
          entry.active ? null : nowIso,
          nowIso
        ),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('event', ?, ?, 'supports')`
        )
        .bind(eventId, evidenceId),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO check_records
           (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by)
           VALUES (?, ?, 'lobbying', NULL, ?, ?, 'Gezielte Einzelabfrage Lobbyregister beim Deutschen Bundestag', '[]', ?, ?, ?)`
        )
        .bind(
          checkId,
          actor.id,
          nowIso,
          `${entry.registerNumber}-v${entry.version}`,
          entry.active ? 'findings' : 'no_findings',
          nowIso,
          recheckBy
        ),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('check_record', ?, ?, 'supports')`
        )
        .bind(checkId, evidenceId),
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'Lobbyregister beim Deutschen Bundestag', ?, 'Stichtag', ?, 'success', ?, '§ 4 LobbyRG – gezielte Einzelabfrage ohne Personenlisten', ?)`
        )
        .bind(
          importRunId,
          `${entry.registerNumber}-v${entry.version}`,
          nowIso,
          `lobby-${entry.registerNumber}-v${entry.version}`,
          `${entry.organizationName} (${entry.active ? 'aktiv' : 'inaktiv'}), ${entry.regulatoryProjects.length} Vorhaben.`
        ),
      this.publishVersion(nowIso),
    ];

    await this.db.batch(statements);
    return { eventId, importRunId };
  }

  /**
   * Versioned, validated Bundestag DIP corporate donation import (A15/A16).
   * - Never imports private individuals.
   * - Separates single major donations (>35k EUR) from annual summaries (>10k EUR).
   * - Keeps distinct recipients on the same day separate and retracts superseded preliminary records.
   * - Rejects empty/invalid batches before altering existing source data.
   */
  async publishDipDonationBatch(params: {
    batch: DipImportBatchRequest;
    nowIso: string;
  }): Promise<{
    ok: true;
    importRunId: string;
    importedCount: number;
    skippedPrivateCount: number;
    supersededCount: number;
    checkedActorsCount: number;
  } | { ok: false; errors: string[]; importRunId: string }> {
    const { batch, nowIso } = params;
    const validation = validateImportBatch({
      sourceName: 'Deutscher Bundestag/Bundesrat – DIP',
      importVersion: batch.importVersion,
      recordCount: batch.records.length,
      allowEmptyConfirmedZero: batch.allowEmptyConfirmedZero,
    });

    if (!validation.valid) {
      const importRunId = await this.recordFailedImportRun({
        sourceName: 'Deutscher Bundestag/Bundesrat – DIP',
        sourceVersion: batch.sourceVersion ?? batch.importVersion,
        checkedPeriod: batch.checkedPeriod,
        importVersion: batch.importVersion,
        usageRestriction: 'DIP-Nutzungsbedingungen (Quelle: Deutscher Bundestag/Bundesrat – DIP)',
        notes: validation.errors.join(' '),
        nowIso,
      });
      return { ok: false, errors: validation.errors, importRunId };
    }

    const dedup = deduplicateDipDonations(batch.records);
    const importRunId = `imp-dip-${slugId(batch.importVersion)}-${crypto.randomUUID().slice(0, 8)}`;
    const recheckBy = nextResearchAt(nowIso);
    const statements: D1PreparedStatement[] = [];

    // Retract any explicitly superseded source keys in D1
    for (const oldKey of dedup.supersededKeys) {
      const oldEventId = `ev-dip-${slugId(oldKey)}`;
      statements.push(
        this.db
          .prepare('UPDATE events SET retracted_at = ? WHERE id = ? AND retracted_at IS NULL')
          .bind(nowIso, oldEventId)
      );
    }

    const actorsWithFindings = new Set<string>();
    let importedCount = 0;

    for (const rec of dedup.accepted) {
      if (!rec.actorId) continue; // Only clearly attributed corporate donors (Phase 0 rule!)
      const actor = await this.getActor(rec.actorId);
      if (!actor) continue;

      const eventId = `ev-dip-${slugId(rec.sourceKey)}`;
      const evidenceId = `evid-dip-${slugId(rec.sourceKey)}`;
      const amountEur = (rec.amountCents / 100).toLocaleString('de-DE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const typeLabel =
        rec.reportType === 'single_major_donation'
          ? 'Einzelspende (> 35.000 €)'
          : 'Jahresbericht-Zuwendung (> 10.000 €)';
      const pageSuffix = rec.pageNumber ? `, S. ${rec.pageNumber}` : '';
      const citationLocator = `Deutscher Bundestag/Bundesrat – DIP, Drucksache ${rec.documentNumber}${pageSuffix} (${rec.documentVersion}); eigene strukturierte Aufbereitung.`;

      const dateParts: string[] = [];
      if (rec.donationDate) dateParts.push(`Eingang/Ankündigung: ${rec.donationDate}`);
      if (rec.noticeReceivedDate) dateParts.push(`Anzeige: ${rec.noticeReceivedDate}`);
      if (rec.publishedAt) dateParts.push(`Veröffentlicht: ${rec.publishedAt}`);

      const summary = `${typeLabel}: ${amountEur} ${rec.currency} von ${rec.donorName} an ${rec.recipient}${
        dateParts.length > 0 ? ` (${dateParts.join(', ')})` : ''
      }.`;

      if (!rec.retracted) {
        actorsWithFindings.add(rec.actorId);
      }
      importedCount++;

      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Deutscher Bundestag/Bundesrat – DIP', ?, ?, ?, ?, ?, ?, 'DIP-Nutzungsbedingungen: Quelle Deutscher Bundestag/Bundesrat – DIP, Originaldokument unverändert, eigene Auswertung', ?, ?)`
          )
          .bind(
            evidenceId,
            rec.documentNumber,
            rec.url,
            rec.documentVersion,
            citationLocator,
            rec.publishedAt,
            nowIso,
            rec.retracted ? nowIso : null,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO events
             (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
             VALUES (?, ?, 'political_donation', ?, ?, ?, 'Deutschland', ?, ?, ?, 'official_disclosure', NULL, ?, ?, ?)`
          )
          .bind(
            eventId,
            rec.actorId,
            rec.reportType,
            `Unternehmensspende an ${rec.recipient} (${rec.documentNumber})`,
            summary,
            rec.donationDate ?? rec.publishedAt,
            rec.periodStart,
            rec.periodEnd,
            JSON.stringify({
              amountCents: rec.amountCents,
              currency: rec.currency,
              recipient: rec.recipient,
              reportType: rec.reportType,
              sourceKey: rec.sourceKey,
              donorKind: 'legal_entity',
            }),
            rec.retracted ? nowIso : null,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('event', ?, ?, 'supports')`
          )
          .bind(eventId, evidenceId)
      );
    }

    // Record documented check coverage for every checked actor in this DIP period
    const checkEvidenceId = `evid-dip-run-${slugId(batch.importVersion)}`;
    if (batch.checkedActorIds.length > 0) {
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Deutscher Bundestag/Bundesrat – DIP', ?, 'https://www.bundestag.de/parlament/praesidium/parteienfinanzierung/fundstellen50000', ?, ?, NULL, ?, 'DIP-Nutzungsbedingungen; fehlender Treffer bedeutet nur keine veröffentlichte Meldung im geprüften Zeitraum', NULL, ?)`
          )
          .bind(
            checkEvidenceId,
            batch.importVersion,
            batch.sourceVersion ?? batch.importVersion,
            `Prüflauf DIP Parteienspenden (${batch.checkedPeriod})`,
            nowIso,
            nowIso
          )
      );
    }

    for (const actorId of batch.checkedActorIds) {
      const checkId = `chk-dip-${slugId(actorId)}`;
      const outcome = actorsWithFindings.has(actorId) ? 'findings' : 'no_findings';
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO check_records
             (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by)
             VALUES (?, ?, 'political_donation:major_35k', ?, ?, ?, ?, '[]', ?, ?, ?)`
          )
          .bind(
            checkId,
            actorId,
            batch.periodStart ?? null,
            batch.periodEnd ?? nowIso,
            batch.sourceVersion ?? batch.importVersion,
            `Bundestag DIP Einzelspenden > 35.000 € (${batch.checkedPeriod})`,
            outcome,
            nowIso,
            recheckBy
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('check_record', ?, ?, 'supports')`
          )
          .bind(checkId, checkEvidenceId)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'Deutscher Bundestag/Bundesrat – DIP', ?, ?, ?, 'success', ?, 'DIP-Nutzungsbedingungen', ?)`
        )
        .bind(
          importRunId,
          batch.sourceVersion ?? batch.importVersion,
          batch.checkedPeriod,
          nowIso,
          batch.importVersion,
          `${importedCount} Unternehmensmeldungen übernommen, ${dedup.skippedPrivateCount} Privatspenden ausgelassen, ${dedup.supersededKeys.length} ältere Fassungen ersetzt.`
        ),
      this.publishVersion(nowIso)
    );

    await this.db.batch(statements);
    return {
      ok: true,
      importRunId,
      importedCount,
      skippedPrivateCount: dedup.skippedPrivateCount,
      supersededCount: dedup.supersededKeys.length,
      checkedActorsCount: batch.checkedActorIds.length,
    };
  }

  /**
   * Publishes UBA PRTR / thru.de site-level environmental release disclosures.
   * Strictly stored as `procedural_status = 'official_disclosure'` (neutral info, NEVER orange/red!).
   */
  async publishPrtrBatch(params: {
    batch: PrtrImportBatchRequest;
    nowIso: string;
  }): Promise<
    | { ok: true; importRunId: string; importedCount: number }
    | { ok: false; errors: string[]; importRunId: string }
  > {
    const { batch, nowIso } = params;
    const validation = validateImportBatch({
      sourceName: 'Umweltbundesamt PRTR (thru.de)',
      importVersion: batch.importVersion,
      recordCount: batch.records.length,
    });
    if (!validation.valid) {
      const importRunId = await this.recordFailedImportRun({
        sourceName: 'Umweltbundesamt PRTR (thru.de)',
        sourceVersion: batch.sourceVersion ?? batch.importVersion,
        checkedPeriod: batch.checkedPeriod,
        importVersion: batch.importVersion,
        usageRestriction: 'thru.de Nutzungsbedingungen – bloße Emissionsmeldung belegt keinen Verstoß',
        notes: validation.errors.join(' '),
        nowIso,
      });
      return { ok: false, errors: validation.errors, importRunId };
    }

    const importRunId = `imp-prtr-${slugId(batch.importVersion)}-${crypto.randomUUID().slice(0, 8)}`;
    const statements: D1PreparedStatement[] = [];
    let importedCount = 0;

    for (const rec of batch.records) {
      const actor = await this.getActor(rec.actorId);
      if (!actor) continue;

      const eventId =
        rec.id ??
        `ev-prtr-${slugId(rec.facilityId)}-${rec.reportingYear}-${slugId(rec.pollutant)}-${rec.medium}`;
      const evidenceId = `evid-${eventId}`;
      const mediumDe =
        rec.medium === 'air'
          ? 'Luft'
          : rec.medium === 'water'
            ? 'Wasser'
            : rec.medium === 'soil'
              ? 'Boden'
              : 'Abfall';
      const summary = `PRTR-Standortmeldung (${rec.reportingYear}, ${rec.facilityName}, ${rec.location}): ${rec.pollutant} – ${rec.quantity} ${rec.unit} (${mediumDe}). Meldepflichtige Menge belegt keinen Verstoß und keine Produkt-Umweltbilanz.`;

      importedCount++;
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Umweltbundesamt PRTR (thru.de)', ?, ?, ?, ?, ?, ?, 'thru.de Nutzungsbedingungen; unveränderte standortbezogene Emissionsangabe ohne Verstoßwertung', NULL, ?)`
          )
          .bind(
            evidenceId,
            rec.facilityId,
            rec.sourceUrl,
            String(rec.reportingYear),
            `PRTR-Betrieb ${rec.facilityName} (${rec.facilityId}), Berichtsjahr ${rec.reportingYear}, Stoff: ${rec.pollutant}`,
            `${rec.reportingYear}-12-31`,
            rec.retrievedAt ?? nowIso,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO events
             (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
             VALUES (?, ?, 'environment', 'prtr_release', ?, ?, ?, ?, ?, ?, 'official_disclosure', NULL, NULL, NULL, ?)`
          )
          .bind(
            eventId,
            rec.actorId,
            `PRTR ${rec.reportingYear}: ${rec.pollutant} (${rec.quantity} ${rec.unit})`,
            summary,
            rec.location,
            `${rec.reportingYear}-12-31`,
            `${rec.reportingYear}-01-01`,
            `${rec.reportingYear}-12-31`,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('event', ?, ?, 'supports')`
          )
          .bind(eventId, evidenceId)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'Umweltbundesamt PRTR (thru.de)', ?, ?, ?, 'success', ?, 'thru.de Nutzungsbedingungen', ?)`
        )
        .bind(
          importRunId,
          batch.sourceVersion ?? batch.importVersion,
          batch.checkedPeriod,
          nowIso,
          batch.importVersion,
          `${importedCount} standortbezogene PRTR-Angaben als neutrale Hinweise übernommen.`
        ),
      this.publishVersion(nowIso)
    );

    await this.db.batch(statements);
    return { ok: true, importRunId, importedCount };
  }

  /**
   * Publishes verified individual environmental or labor incidents (authority decisions, court rulings,
   * remediations, or overturned rulings) with case number, authority/court, and primary evidence.
   */
  async publishVerifiedIncidents(params: {
    batch: VerifiedIncidentBatchRequest;
    nowIso: string;
  }): Promise<
    | { ok: true; importRunId: string; importedCount: number }
    | { ok: false; errors: string[]; importRunId: string }
  > {
    const { batch, nowIso } = params;
    const validation = validateImportBatch({
      sourceName: 'Geprüfte Einzelnachweise (Umwelt/Arbeit)',
      importVersion: batch.importVersion,
      recordCount: batch.records.length,
    });
    if (!validation.valid) {
      const importRunId = await this.recordFailedImportRun({
        sourceName: 'Geprüfte Einzelnachweise (Umwelt/Arbeit)',
        sourceVersion: batch.sourceVersion ?? batch.importVersion,
        checkedPeriod: batch.checkedPeriod,
        importVersion: batch.importVersion,
        usageRestriction: null,
        notes: validation.errors.join(' '),
        nowIso,
      });
      return { ok: false, errors: validation.errors, importRunId };
    }

    const importRunId = `imp-inc-${slugId(batch.importVersion)}-${crypto.randomUUID().slice(0, 8)}`;
    const statements: D1PreparedStatement[] = [];
    let importedCount = 0;

    for (const rec of batch.records) {
      const actor = await this.getActor(rec.actorId);
      if (!actor) continue;

      const eventId = rec.id ?? `ev-inc-${slugId(rec.actorId)}-${slugId(rec.caseNumber)}`;
      const evidenceId = rec.evidence.id ?? `evid-${eventId}`;
      const citationLocator = `${rec.authorityOrCourt}, Az. ${rec.caseNumber}: ${rec.evidence.citationLocator}`;

      importedCount++;
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            evidenceId,
            rec.evidence.sourceName,
            rec.evidence.datasetId ?? rec.caseNumber,
            rec.evidence.url ?? null,
            rec.evidence.documentVersion ?? null,
            citationLocator,
            rec.evidence.publishedAt ?? rec.occurredOn ?? null,
            rec.evidence.retrievedAt ?? nowIso,
            rec.evidence.usageRestriction ?? null,
            rec.retracted ? nowIso : null,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO events
             (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
          )
          .bind(
            eventId,
            rec.actorId,
            rec.category,
            rec.eventType,
            rec.title,
            `${rec.summary} (${rec.authorityOrCourt}, Az. ${rec.caseNumber})`,
            rec.location ?? null,
            rec.occurredOn ?? null,
            rec.periodStart ?? null,
            rec.periodEnd ?? null,
            rec.proceduralStatus,
            rec.remediationNote ?? null,
            rec.retracted ? nowIso : null,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES ('event', ?, ?, 'supports')`
          )
          .bind(eventId, evidenceId)
      );
    }

    statements.push(
      this.db
        .prepare(
          `INSERT INTO import_runs
           (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
           VALUES (?, 'Geprüfte Einzelnachweise (Umwelt/Arbeit)', ?, ?, ?, 'success', ?, NULL, ?)`
        )
        .bind(
          importRunId,
          batch.sourceVersion ?? batch.importVersion,
          batch.checkedPeriod,
          nowIso,
          batch.importVersion,
          `${importedCount} geprüfte Einzelnachweise (Umwelt/Arbeit) veröffentlicht.`
        ),
      this.publishVersion(nowIso)
    );

    await this.db.batch(statements);
    return { ok: true, importRunId, importedCount };
  }

  /**
   * Lists open candidates and disputed statements for human verification without blocking scans.
   */
  async listPendingReviewItems(): Promise<PendingReviewItem[]> {
    const [actorsRes, productsRes, linksRes, relsRes, eventsRes, seRes] = await Promise.all([
      this.db.prepare('SELECT id, name FROM actors').all<{ id: string; name: string }>(),
      this.db.prepare('SELECT id, name, gtin FROM products').all<{ id: string; name: string; gtin: string }>(),
      this.db
        .prepare(
          "SELECT id, product_id, actor_id, role, checked_at, evidence_status FROM product_actor_links WHERE evidence_status IN ('candidate', 'disputed') ORDER BY checked_at DESC"
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          "SELECT id, source_actor_id, role, target_actor_id, checked_at, evidence_status FROM actor_relationships WHERE evidence_status IN ('candidate', 'disputed') ORDER BY checked_at DESC"
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT e.id, e.actor_id, e.category, e.title, e.created_at
           FROM events e
           WHERE e.retracted_at IS NULL
             AND EXISTS (
               SELECT 1 FROM statement_evidence se
               WHERE se.statement_type = 'event' AND se.statement_id = e.id AND se.stance = 'disputes'
             )`
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare('SELECT statement_type, statement_id, stance FROM statement_evidence')
        .all<{ statement_type: string; statement_id: string; stance: string }>(),
    ]);

    const actorNames = new Map((actorsRes.results ?? []).map((a) => [a.id, a.name]));
    const productNames = new Map((productsRes.results ?? []).map((p) => [p.id, `${p.name} (${p.gtin})`]));

    const counts = new Map<string, { supports: number; disputes: number }>();
    for (const row of seRes.results ?? []) {
      const key = `${row.statement_type}:${row.statement_id}`;
      const cur = counts.get(key) ?? { supports: 0, disputes: 0 };
      if (row.stance === 'supports') cur.supports++;
      else if (row.stance === 'disputes') cur.disputes++;
      counts.set(key, cur);
    }

    const items: PendingReviewItem[] = [];

    for (const link of linksRes.results ?? []) {
      const id = String(link.id);
      const actorId = String(link.actor_id);
      const c = counts.get(`product_actor_link:${id}`) ?? { supports: 0, disputes: 0 };
      items.push({
        statementType: 'product_actor_link',
        statementId: id,
        status: link.evidence_status as PendingReviewItem['status'],
        summary: `${productNames.get(String(link.product_id)) ?? link.product_id} → ${actorNames.get(actorId) ?? actorId}`,
        actorId,
        actorName: actorNames.get(actorId) ?? actorId,
        relatedLabel: productNames.get(String(link.product_id)) ?? null,
        roleOrCategory: String(link.role),
        checkedAt: String(link.checked_at),
        evidenceCount: c.supports,
        disputeCount: c.disputes,
      });
    }

    for (const rel of relsRes.results ?? []) {
      const id = String(rel.id);
      const sourceId = String(rel.source_actor_id);
      const targetId = String(rel.target_actor_id);
      const c = counts.get(`actor_relationship:${id}`) ?? { supports: 0, disputes: 0 };
      items.push({
        statementType: 'actor_relationship',
        statementId: id,
        status: rel.evidence_status as PendingReviewItem['status'],
        summary: `${actorNames.get(sourceId) ?? sourceId} → ${actorNames.get(targetId) ?? targetId}`,
        actorId: sourceId,
        actorName: actorNames.get(sourceId) ?? sourceId,
        relatedLabel: actorNames.get(targetId) ?? targetId,
        roleOrCategory: String(rel.role),
        checkedAt: String(rel.checked_at),
        evidenceCount: c.supports,
        disputeCount: c.disputes,
      });
    }

    for (const ev of eventsRes.results ?? []) {
      const id = String(ev.id);
      const actorId = String(ev.actor_id);
      const c = counts.get(`event:${id}`) ?? { supports: 0, disputes: 0 };
      items.push({
        statementType: 'event',
        statementId: id,
        status: 'disputed',
        summary: String(ev.title),
        actorId,
        actorName: actorNames.get(actorId) ?? actorId,
        relatedLabel: null,
        roleOrCategory: String(ev.category),
        checkedAt: String(ev.created_at),
        evidenceCount: c.supports,
        disputeCount: c.disputes,
      });
    }

    return items;
  }

  /**
   * Confirms a candidate, marks a statement disputed with counter-evidence, or revokes/retracts
   * a statement or evidence record, publishing a new snapshot version immediately.
   */
  async reviewStatement(params: {
    req: StatementReviewRequest;
    nowIso: string;
  }): Promise<{ ok: true; newEvidenceId: string | null } | { ok: false; errorCode: string; message: string }> {
    const { req, nowIso } = params;
    const statements: D1PreparedStatement[] = [];
    let newEvidenceId: string | null = null;

    const addEvidence = (ev: EvidenceInput, stance: 'supports' | 'disputes') => {
      if (req.statementType === 'evidence') return;
      const evId = ev.id ?? `evid-rev-${crypto.randomUUID().slice(0, 12)}`;
      newEvidenceId = evId;
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
          )
          .bind(
            evId,
            ev.sourceName,
            ev.datasetId ?? null,
            ev.url ?? null,
            ev.documentVersion ?? null,
            ev.citationLocator,
            ev.publishedAt ?? null,
            ev.retrievedAt ?? nowIso,
            ev.usageRestriction ?? null,
            nowIso
          ),
        this.db
          .prepare(
            `INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
             VALUES (?, ?, ?, ?)`
          )
          .bind(req.statementType, req.statementId, evId, stance)
      );
    };

    if (req.statementType === 'evidence') {
      if (req.action !== 'revoke') {
        return {
          ok: false,
          errorCode: 'unsupported_evidence_action',
          message: 'Belege können nur widerrufen (revoke) werden.',
        };
      }
      const exists = await this.db
        .prepare('SELECT id FROM evidence WHERE id = ?')
        .bind(req.statementId)
        .first<{ id: string }>();
      if (!exists) {
        return { ok: false, errorCode: 'not_found', message: 'Beleg nicht gefunden.' };
      }
      statements.push(
        this.db
          .prepare('UPDATE evidence SET retracted_at = ? WHERE id = ?')
          .bind(nowIso, req.statementId),
        this.publishVersion(nowIso)
      );
      await this.db.batch(statements);
      return { ok: true, newEvidenceId: null };
    }

    if (req.statementType === 'product_actor_link' || req.statementType === 'actor_relationship') {
      const table =
        req.statementType === 'product_actor_link' ? 'product_actor_links' : 'actor_relationships';
      const exists = await this.db
        .prepare(`SELECT id FROM ${table} WHERE id = ?`)
        .bind(req.statementId)
        .first<{ id: string }>();
      if (!exists) {
        return { ok: false, errorCode: 'not_found', message: 'Verknüpfung nicht gefunden.' };
      }

      if (req.action === 'confirm') {
        if (req.evidence) {
          addEvidence(req.evidence, 'supports');
        } else {
          // Confirming requires at least one non-retracted primary supporting evidence record
          // (Wikidata/Wikipedia/OFF hints alone cannot promote a candidate to confirmed)!
          const sup = await this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM statement_evidence se
               JOIN evidence e ON e.id = se.evidence_id
               WHERE se.statement_type = ? AND se.statement_id = ? AND se.stance = 'supports'
                 AND e.retracted_at IS NULL
                 AND e.source_name NOT IN ('Wikidata', 'Wikipedia (de)', 'Open Food Facts API v3')`
            )
            .bind(req.statementType, req.statementId)
            .first<{ cnt: number }>();
          if (!sup || sup.cnt === 0) {
            return {
              ok: false,
              errorCode: 'primary_evidence_required',
              message: 'Für die Bestätigung einer Verbindung ist mindestens ein gültiger Primärbeleg erforderlich.',
            };
          }
        }
        statements.push(
          this.db
            .prepare(
              `UPDATE ${table} SET evidence_status = 'confirmed', checked_at = ?, recheck_by = ? WHERE id = ?`
            )
            .bind(nowIso, addDaysIso(nowIso, 90), req.statementId)
        );
      } else if (req.action === 'dispute') {
        if (req.evidence) addEvidence(req.evidence, 'disputes');
        statements.push(
          this.db
            .prepare(`UPDATE ${table} SET evidence_status = 'disputed', checked_at = ? WHERE id = ?`)
            .bind(nowIso, req.statementId)
        );
      } else {
        statements.push(
          this.db
            .prepare(`UPDATE ${table} SET evidence_status = 'revoked', checked_at = ? WHERE id = ?`)
            .bind(nowIso, req.statementId)
        );
      }

      statements.push(this.publishVersion(nowIso));
      await this.db.batch(statements);
      return { ok: true, newEvidenceId };
    }

    // Event review (dispute / revoke / confirm)
    const exists = await this.db
      .prepare('SELECT id FROM events WHERE id = ?')
      .bind(req.statementId)
      .first<{ id: string }>();
    if (!exists) {
      return { ok: false, errorCode: 'not_found', message: 'Ereignis nicht gefunden.' };
    }

    if (req.action === 'revoke') {
      statements.push(
        this.db.prepare('UPDATE events SET retracted_at = ? WHERE id = ?').bind(nowIso, req.statementId)
      );
    } else if (req.action === 'dispute') {
      if (req.evidence) {
        addEvidence(req.evidence, 'disputes');
      } else {
        addEvidence(
          {
            sourceName: 'Konfliktprüfung',
            citationLocator: req.reason?.trim() || 'Aussage als strittig markiert.',
            retrievedAt: nowIso,
          },
          'disputes'
        );
      }
    } else if (req.action === 'confirm') {
      if (req.evidence) addEvidence(req.evidence, 'supports');
      // Clear disputing stance if explicitly resolved/confirmed
      statements.push(
        this.db
          .prepare(
            "DELETE FROM statement_evidence WHERE statement_type = 'event' AND statement_id = ? AND stance = 'disputes'"
          )
          .bind(req.statementId)
      );
    }

    statements.push(this.publishVersion(nowIso));
    await this.db.batch(statements);
    return { ok: true, newEvidenceId };
  }

  async getDocExtractionJob(requestId: string): Promise<DocExtractionJobRow | null> {
    return await this.db
      .prepare('SELECT * FROM document_extraction_jobs WHERE request_id = ?')
      .bind(requestId)
      .first<DocExtractionJobRow>();
  }

  async createOrLockDocExtractionJob(params: {
    requestId: string;
    documentType: string;
    contentSha256: string;
    actorId: string | null;
    nowIso: string;
    lockExpiresAt: string;
  }): Promise<{ action: 'acquired' | 'existing'; row: DocExtractionJobRow }> {
    const acquired = await this.db
      .prepare(
        `INSERT INTO document_extraction_jobs
         (request_id, document_type, content_sha256, actor_id, status, attempts, lock_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'processing', 1, ?, ?, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           status = 'processing',
           attempts = attempts + 1,
           lock_expires_at = excluded.lock_expires_at,
           updated_at = excluded.updated_at,
           result_json = NULL,
           retry_after_seconds = NULL,
           error_code = NULL
         WHERE document_extraction_jobs.document_type = excluded.document_type
           AND document_extraction_jobs.content_sha256 = excluded.content_sha256
           AND document_extraction_jobs.status <> 'completed'
           AND (document_extraction_jobs.lock_expires_at IS NULL OR document_extraction_jobs.lock_expires_at <= excluded.updated_at)
         RETURNING *`
      )
      .bind(
        params.requestId,
        params.documentType,
        params.contentSha256,
        params.actorId,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso
      )
      .first<DocExtractionJobRow>();

    if (acquired) return { action: 'acquired', row: acquired };
    const existing = await this.getDocExtractionJob(params.requestId);
    if (!existing) throw new Error('Extraktionsauftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishDocExtractionJob(params: {
    requestId: string;
    attempt: number;
    status: DocExtractionJobRow['status'];
    result: DocumentExtractionResponse;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE document_extraction_jobs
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
        JSON.stringify(params.result),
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
