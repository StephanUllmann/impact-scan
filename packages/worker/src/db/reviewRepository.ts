import {
  isPrimaryLinkEvidence,
  type EvidenceInput,
  type PendingReviewItem,
  type StatementReviewRequest,
} from '@impact-scan/shared';
import { EVIDENCE_CONFLICT, insertManualEvidence, publishEvidenceBatch } from './manualEvidence.js';
import { addDaysIso } from './researchUtils.js';
import { publishVersion } from './repository.js';

const linkTables = {
  product_actor_link: 'product_actor_links',
  actor_relationship: 'actor_relationships',
} as const;

type LinkProof = Pick<EvidenceInput, 'sourceName' | 'url' | 'citationLocator'>;

export class ReviewRepository {
  constructor(private readonly db: D1Database) {}

  /**
   * Lists open candidates and disputed statements for human verification without blocking scans.
   */
  async listPendingReviewItems(): Promise<PendingReviewItem[]> {
    const [actorsRes, productsRes, linksRes, relsRes, eventsRes, seRes] = await Promise.all([
      this.db.prepare('SELECT id, name FROM actors').all<{ id: string; name: string }>(),
      this.db
        .prepare('SELECT id, name, gtin FROM products')
        .all<{ id: string; name: string; gtin: string }>(),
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
          `SELECT e.id, e.actor_id, e.category, e.event_type, e.title, e.created_at
           FROM events e
           WHERE e.retracted_at IS NULL
             AND (e.event_type GLOB 'owner_*' OR EXISTS (
               SELECT 1 FROM statement_evidence se JOIN evidence proof ON proof.id = se.evidence_id
               WHERE proof.retracted_at IS NULL AND se.statement_type = 'event' AND se.statement_id = e.id AND se.stance = 'disputes'
             ))`
        )
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          'SELECT statement_type, statement_id, stance FROM statement_evidence se JOIN evidence e ON e.id = se.evidence_id WHERE e.retracted_at IS NULL'
        )
        .all<{ statement_type: string; statement_id: string; stance: string }>(),
    ]);

    const actorNames = new Map((actorsRes.results ?? []).map((a) => [a.id, a.name]));
    const productNames = new Map(
      (productsRes.results ?? []).map((p) => [p.id, `${p.name} (${p.gtin})`])
    );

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
        status: c.disputes ? 'disputed' : 'candidate',
        summary: String(ev.title),
        actorId,
        actorName: actorNames.get(actorId) ?? actorId,
        relatedLabel: null,
        roleOrCategory: String(ev.event_type).startsWith('owner_')
          ? 'legacy_owner'
          : String(ev.category),
        checkedAt: String(ev.created_at),
        evidenceCount: c.supports,
        disputeCount: c.disputes,
      });
    }

    return items;
  }

  private async hasPrimarySupport(type: keyof typeof linkTables, id: string) {
    const rows = await this.db
      .prepare(`
      SELECT e.source_name AS sourceName, e.url, e.citation_locator AS citationLocator
      FROM statement_evidence se JOIN evidence e ON e.id = se.evidence_id
      WHERE se.statement_type = ? AND se.statement_id = ? AND se.stance = 'supports'
        AND e.retracted_at IS NULL
    `)
      .bind(type, id)
      .all<LinkProof>();
    return rows.results.some(isPrimaryLinkEvidence);
  }

  private async reopenUnsupportedLinks(evidenceId: string, nowIso: string) {
    const rows = await this.db
      .prepare(`
      SELECT se.evidence_id AS proofId, affected.statement_type AS type, affected.statement_id AS id,
             e.source_name AS sourceName, e.url, e.citation_locator AS citationLocator
      FROM statement_evidence affected
      JOIN statement_evidence se USING (statement_type, statement_id)
      JOIN evidence e ON e.id = se.evidence_id
      WHERE affected.evidence_id = ? AND affected.stance = 'supports'
        AND affected.statement_type IN ('product_actor_link', 'actor_relationship')
        AND se.stance = 'supports' AND e.retracted_at IS NULL
    `)
      .bind(evidenceId)
      .all<LinkProof & { proofId: string; type: keyof typeof linkTables; id: string }>();
    const updates: D1PreparedStatement[] = [];
    for (const [type, table] of Object.entries(linkTables)) {
      const links = rows.results.filter((row) => row.type === type);
      const affected = new Set(links.map((row) => row.id));
      for (const row of links) {
        if (row.proofId !== evidenceId && isPrimaryLinkEvidence(row)) affected.delete(row.id);
      }
      if (affected.size) {
        updates.push(
          this.db
            .prepare(`
          UPDATE ${table} SET evidence_status = 'candidate', checked_at = ?
          WHERE evidence_status = 'confirmed' AND id IN (SELECT value FROM json_each(?))
        `)
            .bind(nowIso, JSON.stringify([...affected]))
        );
      }
    }
    return updates;
  }

  /**
   * Confirms a candidate, marks a statement disputed with counter-evidence, or revokes/retracts
   * a statement or evidence record, publishing a new snapshot version immediately.
   */
  async reviewStatement(params: {
    req: StatementReviewRequest;
    nowIso: string;
  }): Promise<
    { ok: true; newEvidenceId: string | null } | { ok: false; errorCode: string; message: string }
  > {
    const { req, nowIso } = params;
    const statements: D1PreparedStatement[] = [];
    let newEvidenceId: string | null = null;

    const addEvidence = (ev: EvidenceInput, stance: 'supports' | 'disputes') => {
      if (req.statementType === 'evidence') return;
      const evId = ev.id ?? `evid-rev-${crypto.randomUUID().slice(0, 12)}`;
      newEvidenceId = evId;
      statements.push(
        insertManualEvidence(this.db, { ...ev, id: evId }, nowIso, 'review'),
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
        ...(await this.reopenUnsupportedLinks(req.statementId, nowIso)),
        publishVersion(this.db, nowIso)
      );
      await this.db.batch(statements);
      return { ok: true, newEvidenceId: null };
    }

    const publishReview = async () => {
      statements.push(publishVersion(this.db, nowIso));
      if (!(await publishEvidenceBatch(this.db, statements))) {
        return { ok: false as const, errorCode: 'evidence_conflict', message: EVIDENCE_CONFLICT };
      }
      return { ok: true as const, newEvidenceId };
    };

    if (req.action === 'confirm') {
      statements.push(
        this.db
          .prepare(
            "DELETE FROM statement_evidence WHERE statement_type = ? AND statement_id = ? AND stance = 'disputes'"
          )
          .bind(req.statementType, req.statementId)
      );
    }

    if (req.statementType === 'product_actor_link' || req.statementType === 'actor_relationship') {
      const table = linkTables[req.statementType];
      const exists = await this.db
        .prepare(`SELECT id FROM ${table} WHERE id = ?`)
        .bind(req.statementId)
        .first<{ id: string }>();
      if (!exists) {
        return { ok: false, errorCode: 'not_found', message: 'Verknüpfung nicht gefunden.' };
      }

      if (req.action === 'confirm') {
        const supported = req.evidence
          ? isPrimaryLinkEvidence(req.evidence)
          : await this.hasPrimarySupport(req.statementType, req.statementId);
        if (!supported) {
          return {
            ok: false,
            errorCode: 'primary_evidence_required',
            message:
              'Für die Bestätigung einer Verbindung ist mindestens ein gültiger Primärbeleg erforderlich.',
          };
        }
        if (req.evidence) addEvidence(req.evidence, 'supports');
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
            .prepare(
              `UPDATE ${table} SET evidence_status = 'disputed', checked_at = ? WHERE id = ?`
            )
            .bind(nowIso, req.statementId)
        );
      } else {
        statements.push(
          this.db
            .prepare(`UPDATE ${table} SET evidence_status = 'revoked', checked_at = ? WHERE id = ?`)
            .bind(nowIso, req.statementId)
        );
      }

      return publishReview();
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
        this.db
          .prepare('UPDATE events SET retracted_at = ? WHERE id = ?')
          .bind(nowIso, req.statementId)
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
    }

    return publishReview();
  }
}
