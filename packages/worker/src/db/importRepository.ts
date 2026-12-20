import {
  dipIdentity, nextResearchAt, validateImportBatch,
  type DipImportBatchRequest, type ImportRun, type PrtrImportBatchRequest, type VerifiedIncidentBatchRequest,
} from '@impact-scan/shared';
import { planDipImport } from './dipVersions.js';
import { slugId, UPDATE_EXISTING_EVIDENCE } from './researchUtils.js';
import { publishVersion } from './repository.js';

export class ImportRepository {
  constructor(private readonly db: D1Database) {}

  private async validateActors(ids: (string | null)[], errors: string[]) {
    const unique = [...new Set(ids)];
    if (!unique.length) return;
    const count = await this.db.prepare(
      'SELECT COUNT(*) AS count FROM actors WHERE id IN (SELECT value FROM json_each(?))'
    ).bind(JSON.stringify(unique)).first<number>('count');
    if (count !== unique.length) errors.push('Fehlende oder unbekannte Akteurs-ID im Import.');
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

  private async recordFailedImportRun(params: {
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

    const corporate = batch.records.filter(r => r.donorKind === 'legal_entity');
    await this.validateActors([...batch.checkedActorIds, ...corporate.map(r => r.actorId)], validation.errors);
    const dedup = await planDipImport(this.db, batch.records);
    validation.errors.push(...dedup.errors);
    if (validation.errors.length) {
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

    const importRunId = `imp-dip-${slugId(batch.importVersion)}-${crypto.randomUUID().slice(0, 8)}`;
    const recheckBy = nextResearchAt(nowIso);
    const statements: D1PreparedStatement[] = [];

    const retractions = [...dedup.superseded].flatMap(key => {
      const previous = dedup.bySource.get(key);
      return previous && !previous.retractedAt ? [previous.id] : [];
    });
    if (retractions.length) {
      statements.push(this.db.prepare(
        'UPDATE events SET retracted_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND retracted_at IS NULL'
      ).bind(nowIso, JSON.stringify(retractions)));
    }

    let importedCount = 0;
    for (const rec of dedup.accepted) {
      const eventId = dedup.bySource.get(rec.sourceKey)?.id ?? `ev-dip-${crypto.randomUUID()}`;
      const evidenceId = eventId.replace(/^ev-/, 'evid-');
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

      importedCount++;

      statements.push(
        this.db
          .prepare(
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Deutscher Bundestag/Bundesrat – DIP', ?, ?, ?, ?, ?, ?, 'DIP-Nutzungsbedingungen: Quelle Deutscher Bundestag/Bundesrat – DIP, Originaldokument unverändert, eigene Auswertung', ?, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
            `INSERT INTO events
             (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at, dip_identity)
             VALUES (?, ?, 'political_donation', ?, ?, ?, 'Deutschland', ?, ?, ?, 'official_disclosure', NULL, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title, summary = excluded.summary, retracted_at = excluded.retracted_at,
               dip_identity = excluded.dip_identity, donation_json = excluded.donation_json,
               occurred_on = excluded.occurred_on, period_start = excluded.period_start, period_end = excluded.period_end`
          )
          .bind(
            eventId,
            rec.actorId,
            rec.reportType,
            `Unternehmensspende an ${rec.recipient} (${rec.documentNumber})`,
            summary,
            rec.donationDate ?? rec.noticeReceivedDate ?? rec.publishedAt,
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
            nowIso,
            dipIdentity(rec)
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
    const checkEvidenceId = `evid-dip-run-${crypto.randomUUID()}`;
    if (batch.checkedActorIds.length > 0) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Deutscher Bundestag/Bundesrat – DIP', ?, 'https://www.bundestag.de/parlament/praesidium/parteienfinanzierung/fundstellen50000', ?, ?, NULL, ?, 'DIP-Nutzungsbedingungen; fehlender Treffer bedeutet nur keine veröffentlichte Meldung im geprüften Zeitraum', NULL, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
      statements.push(this.db.prepare(
        "DELETE FROM statement_evidence WHERE statement_type = 'check_record' AND statement_id = ? AND stance = 'supports'"
      ).bind(checkId));
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO check_records
             (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by)
             VALUES (?, ?, 'political_donation:major_35k', ?, ?, ?, ?, '[]',
               CASE WHEN EXISTS (
                 SELECT 1 FROM events WHERE actor_id = ? AND category = 'political_donation'
                   AND event_type = 'single_major_donation' AND retracted_at IS NULL
                   AND date(occurred_on) BETWEEN date(?) AND date(?)
               ) THEN 'findings' ELSE 'no_findings' END, ?, ?)`
          )
          .bind(
            checkId,
            actorId,
            batch.periodStart ?? null,
            batch.periodEnd ?? nowIso,
            batch.sourceVersion ?? batch.importVersion,
            `Bundestag DIP Einzelspenden > 35.000 € (${batch.checkedPeriod})`,
            actorId,
            batch.periodStart ?? null,
            batch.periodEnd ?? nowIso,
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
          `${importedCount} Unternehmensmeldungen übernommen, ${dedup.skippedPrivateCount} Privatspenden ausgelassen, ${dedup.superseded.size} ältere Fassungen ersetzt.`
        ),
      publishVersion(this.db, nowIso)
    );

    await this.db.batch(statements);
    return {
      ok: true,
      importRunId,
      importedCount,
      skippedPrivateCount: dedup.skippedPrivateCount,
      supersededCount: dedup.superseded.size,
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
    await this.validateActors(batch.records.map(r => r.actorId), validation.errors);
    if (validation.errors.length) {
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
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Umweltbundesamt PRTR (thru.de)', ?, ?, ?, ?, ?, ?, 'thru.de Nutzungsbedingungen; unveränderte standortbezogene Emissionsangabe ohne Verstoßwertung', NULL, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
      publishVersion(this.db, nowIso)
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
    await this.validateActors(batch.records.map(r => r.actorId), validation.errors);
    if (validation.errors.length) {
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
      const eventId = rec.id ?? `ev-inc-${slugId(rec.actorId)}-${slugId(rec.caseNumber)}`;
      const evidenceId = rec.evidence.id ?? `evid-${eventId}`;
      const citationLocator = `${rec.authorityOrCourt}, Az. ${rec.caseNumber}: ${rec.evidence.citationLocator}`;

      importedCount++;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
            null, // Only the event is retracted; the document may support other incidents.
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
      publishVersion(this.db, nowIso)
    );

    await this.db.batch(statements);
    return { ok: true, importRunId, importedCount };
  }
}
