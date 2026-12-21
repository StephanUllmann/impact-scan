import type {
  Actor,
  GleifConsolidation,
  LobbyregisterEntrySummary,
  WikidataEntityCandidate,
} from '@impact-scan/shared';
import { addDaysIso, slugId, UPDATE_EXISTING_EVIDENCE } from './researchUtils.js';
import { publishVersion } from './repository.js';

export class SourceRepository {
  constructor(private readonly db: D1Database) {}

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
          'UPDATE actors SET external_ids_json = json_patch(external_ids_json, ?), aliases_json = ?, updated_at = ? WHERE id = ?'
        )
        .bind(JSON.stringify(nextExternalIds), JSON.stringify(nextAliases), nowIso, actor.id),
      this.db
        .prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, 'Wikidata', ?, ?, ?, ?, NULL, ?, 'CC0 1.0 (Wikidata strukturierte Daten); Kandidatenhinweis – Primärquelle separat prüfen', NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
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
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'Wikipedia (de)', ?, ?, ?, ?, NULL, ?, 'Nur Verweis auf Seiten-ID und Revision; kein Artikeltext kopiert (CC BY-SA 4.0)', NULL, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
            `INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at,is_person)
             VALUES (?, 'legal_entity', ?, NULL, NULL, 'unknown', ?, '[]', ?, ?,?)
             ON CONFLICT(id) DO UPDATE SET
               name = CASE WHEN actors.name = '' THEN excluded.name ELSE actors.name END,
               updated_at = excluded.updated_at`
          )
          .bind(
            targetActorId,
            claim.targetLabel,
            JSON.stringify({ wikidata_qid: claim.targetQid }),
            nowIso,
            nowIso,
            claim.targetIsPerson ? 1 : 0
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
      publishVersion(this.db, nowIso)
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
      lei,
    };

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          'UPDATE actors SET external_ids_json = json_patch(external_ids_json, ?), updated_at = ? WHERE id = ?'
        )
        .bind(JSON.stringify(nextExternalIds), nowIso, actor.id),
      // A successful lookup covers both levels, including missing parents and reporting exceptions.
      this.db
        .prepare(`
        DELETE FROM statement_evidence
        WHERE statement_type = 'actor_relationship' AND stance = 'supports'
          AND evidence_id GLOB 'ev-gleif-*'
          AND statement_id IN (
            SELECT id FROM actor_relationships WHERE source_actor_id = ?
              AND role = 'consolidated_by' AND id GLOB 'rel-gleif-*'
          )
      `)
        .bind(actor.id),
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
            `INSERT INTO evidence
             (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
             VALUES (?, 'GLEIF Level 2', ?, ?, ?, ?, NULL, ?, 'CC0 1.0 (GLEIF LEI Data Terms of Use)', NULL, ?)
             ${UPDATE_EXISTING_EVIDENCE}`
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
      // Retire only former GLEIF links without independent support.
      this.db
        .prepare(`
        UPDATE actor_relationships SET evidence_status = 'revoked', checked_at = ?
        WHERE source_actor_id = ? AND role = 'consolidated_by' AND id GLOB 'rel-gleif-*'
          AND evidence_status = 'confirmed' AND NOT EXISTS (
            SELECT 1 FROM statement_evidence se JOIN evidence e ON e.id = se.evidence_id
            WHERE se.statement_type = 'actor_relationship' AND se.statement_id = actor_relationships.id
              AND se.stance = 'supports' AND e.retracted_at IS NULL
          )
      `)
        .bind(nowIso, actor.id),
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
      publishVersion(this.db, nowIso)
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
        .prepare(
          'UPDATE actors SET external_ids_json = json_patch(external_ids_json, ?), updated_at = ? WHERE id = ?'
        )
        .bind(JSON.stringify(nextExternalIds), nowIso, actor.id),
      this.db
        .prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, 'Lobbyregister beim Deutschen Bundestag', ?, ?, ?, ?, ?, ?, '§ 4 LobbyRG – nur gezielter Verweis auf Organisation, Version und Vorhaben; keine Personenlisten oder Anhänge', NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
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
      publishVersion(this.db, nowIso),
    ];

    await this.db.batch(statements);
    return { eventId, importRunId };
  }
}
