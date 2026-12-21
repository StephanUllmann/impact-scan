import type { Hono } from 'hono';
import {
  OwnershipReportSchema,
  isPrimaryLinkEvidence,
  nextResearchAt,
  validateGtin,
  type OwnershipReport,
} from '@impact-scan/shared';
import { insertManualEvidence } from '../db/manualEvidence.js';
import { publishVersion } from '../db/repository.js';
import type { Env } from '../types.js';

type Proof = OwnershipReport['publisher']['evidence'];

export function registerOwnershipRoutes(app: Hono<{ Bindings: Env }>, now: () => Date) {
  app.post('/api/imports/ownership', async (c) => {
    const parsed = OwnershipReportSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: 'invalid_report', message: 'Angaben oder Nachweise fehlen.' }, 400);
    const { gtin, publisher, group, person, action } = parsed.data;
    const nodes = group ? [publisher, group, person] : [publisher, person];
    const proofs = [
      ...nodes.map((n) => n.evidence),
      ...(action ? [action.evidence, action.classification] : []),
    ];
    const time = now().toISOString();
    if (
      !validateGtin(gtin).ok ||
      new Set(nodes.map((n) => n.id)).size !== nodes.length ||
      new Set(proofs.map((p) => p.id)).size !== proofs.length ||
      new Set(proofs.map((p) => p.url + '#' + p.citationLocator)).size !== proofs.length ||
      proofs.some((p) => !isPrimaryLinkEvidence(p)) ||
      nodes.some((n) => n.validTo && n.validTo < n.validFrom) ||
      (action && action.occurredOn > time.slice(0, 10))
    ) {
      return c.json(
        {
          error: 'invalid_proof',
          message: 'Gültigkeit, Identität und getrennte Primärnachweise prüfen.',
        },
        400
      );
    }
    const db = c.env.DB;
    const product = await db
      .prepare('SELECT id,product_type FROM products WHERE gtin=?')
      .bind(gtin)
      .first<{ id: string; product_type: string }>();
    if (!product) return c.json({ error: 'unknown_product' }, 404);
    const batch: D1PreparedStatement[] = proofs.map((proof) =>
      insertManualEvidence(db, proof, time, 'review')
    );
    function link(type: string, id: string, proof: Proof) {
      batch.push(
        db
          .prepare("INSERT OR IGNORE INTO statement_evidence VALUES(?,?,?,'supports')")
          .bind(type, id, proof.id)
      );
    }
    const recheck = nextResearchAt(time);
    for (const [index, n] of nodes.entries()) {
      // A conflicting identity triggers a unique-key failure and rolls back the complete batch.
      const kind = n === group ? 'group' : 'legal_entity';
      const flag = n === person ? 1 : 0;
      batch.push(
        db
          .prepare(`INSERT INTO actors(id,kind,name,is_person,created_at,updated_at)
 SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM actors WHERE id=? AND kind=? AND name=? AND is_person=?)`)
          .bind(n.id, kind, n.name, flag, time, time, n.id, kind, n.name, flag)
      );
      const parent = nodes[index - 1];
      const id = 'verified-' + n.evidence.id;
      if (!parent) {
        const role = product.product_type === 'book' ? 'published_by' : 'brand_owned_by';
        batch.push(
          db
            .prepare(`INSERT INTO product_actor_links(id,product_id,actor_id,role,valid_from,valid_to,checked_at,recheck_by,evidence_status,created_at)
 SELECT ?,?,?,?,?,?,?,?,'confirmed',? WHERE NOT EXISTS(SELECT 1 FROM product_actor_links WHERE id=? AND product_id=? AND actor_id=? AND role=? AND valid_from=? AND valid_to IS ? AND evidence_status='confirmed')`)
            .bind(
              id,
              product.id,
              n.id,
              role,
              n.validFrom,
              n.validTo ?? null,
              time,
              recheck,
              time,
              id,
              product.id,
              n.id,
              role,
              n.validFrom,
              n.validTo ?? null
            )
        );
        link('product_actor_link', id, n.evidence);
      } else {
        const basis = n === person ? person.control : 'group_control';
        batch.push(
          db
            .prepare(`INSERT INTO actor_relationships(id,source_actor_id,target_actor_id,role,valid_from,valid_to,checked_at,recheck_by,evidence_status,created_at,control_basis)
 SELECT ?,?,?,'controlled_by',?,?,?,?,'confirmed',?,? WHERE NOT EXISTS(SELECT 1 FROM actor_relationships WHERE id=? AND source_actor_id=? AND target_actor_id=? AND role='controlled_by' AND valid_from=? AND valid_to IS ? AND control_basis=? AND evidence_status='confirmed')`)
            .bind(
              id,
              parent.id,
              n.id,
              n.validFrom,
              n.validTo ?? null,
              time,
              recheck,
              time,
              basis,
              id,
              parent.id,
              n.id,
              n.validFrom,
              n.validTo ?? null,
              basis
            )
        );
        link('actor_relationship', id, n.evidence);
      }
    }
    if (action) {
      const id = 'verified-' + action.id;
      const kind = {
        donation: 'Spende',
        material_support: 'Sachleistung',
        organizational_support: 'Organisatorische Unterstützung',
      }[action.kind];
      const title = kind + ' für ' + action.recipient + ' (' + action.country + ')';
      const proof = JSON.stringify({
        action: action.evidence.id,
        classification: action.classification.id,
        recipient: action.recipient,
      });
      batch.push(
        db
          .prepare(`INSERT INTO events(id,actor_id,category,event_type,title,summary,location,occurred_on,procedural_status,created_at,support_proof_json)
 SELECT ?,?,'other','support:far_right',?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM events WHERE id=? AND actor_id=? AND category='other' AND event_type='support:far_right' AND occurred_on=? AND title=? AND support_proof_json=? AND procedural_status=? AND retracted_at IS NULL)`)
          .bind(
            id,
            person.id,
            title,
            title,
            action.country,
            action.occurredOn,
            action.proceduralStatus,
            time,
            proof,
            id,
            person.id,
            action.occurredOn,
            title,
            proof,
            action.proceduralStatus
          )
      );
      link('event', id, action.evidence);
      link('event', id, action.classification);
    }
    batch.push(publishVersion(db, time));
    try {
      await db.batch(batch);
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint'))
        return c.json(
          {
            error: 'identity_conflict',
            message: 'Identität oder Nachweis weicht vom gespeicherten Stand ab.',
          },
          409
        );
      throw err;
    }
    return c.json({ gtin, personId: person.id, eventId: action ? 'verified-' + action.id : null });
  });
}
