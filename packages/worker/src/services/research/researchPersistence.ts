import {
  isPrimaryLinkEvidence,
  type Actor,
  type AnalyzedActor,
  type AnalyzedFinding,
  type CompanyAnalysisOutput,
  type Product,
} from '@impact-scan/shared';
import type { OpenDataSourceItem } from '../../ai/vertexCompanyAnalyzer.js';
import { publishVersion } from '../../db/repository.js';
import { addDaysIso, slugId, UPDATE_EXISTING_EVIDENCE } from '../../db/researchUtils.js';
import { normalizeCompanyName } from '../yaleCeliClient.js';
import {
  normalizeIsoDate,
  prepareFindingsForPersistence,
  sha256Hex,
  stableActorId,
} from './findingMapper.js';
import { splitBrandTerms } from './openDataCollector.js';

export async function autoLinkId(gtin: string, actorId: string): Promise<string> {
  const hash = await sha256Hex(`${gtin}\0${actorId}`, 16);
  return `pal-auto-${gtin}-${hash}`;
}

export async function autoRelId(
  sourceActorId: string,
  role: string,
  targetActorId: string
): Promise<string> {
  const hash = await sha256Hex(`${sourceActorId}\0${role}\0${targetActorId}`, 20);
  return `rel-auto-${hash}`;
}

/**
 * Finds an unambiguous, already-confirmed brand-owner actor that was recently researched.
 * - Never matches on retailer/store hints (uses brandOwnerHint if present, otherwise brandText).
 * - Requires an existing confirmed `brand_owned_by` link supported by non-retracted primary link evidence.
 * - Returns null if zero or multiple distinct confirmed actors match.
 */
export async function findCachedActorForBrand(
  db: D1Database,
  params: { brandText: string | null; brandOwnerHint: string | null },
  nowMs: number
): Promise<Actor | null> {
  const cacheTerms = params.brandOwnerHint?.trim()
    ? splitBrandTerms(null, params.brandOwnerHint)
    : splitBrandTerms(params.brandText, null);
  const normalizedTerms = new Set(
    cacheTerms.map(normalizeCompanyName).filter((t) => t.length >= 3)
  );
  if (normalizedTerms.size === 0) return null;

  const cutoffIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT DISTINCT
         a.id, a.kind, a.name, a.legal_form, a.seat, a.company_size, a.external_ids_json, a.aliases_json,
         ev.source_name AS ev_source_name, ev.url AS ev_url, ev.citation_locator AS ev_citation_locator
       FROM actors a
       JOIN research_jobs rj ON rj.actor_id = a.id
       JOIN product_actor_links pal ON pal.actor_id = a.id
       JOIN statement_evidence se ON se.statement_type = 'product_actor_link' AND se.statement_id = pal.id AND se.stance = 'supports'
       JOIN evidence ev ON ev.id = se.evidence_id
       WHERE a.is_person=0 AND rj.status = 'completed'
         AND rj.updated_at >= ?
         AND pal.role = 'brand_owned_by'
         AND pal.evidence_status = 'confirmed'
         AND ev.retracted_at IS NULL`
    )
    .bind(cutoffIso)
    .all<Record<string, unknown>>();

  const matchedActors = new Map<string, Actor>();
  for (const r of res.results ?? []) {
    const hasPrimary = isPrimaryLinkEvidence({
      sourceName: String(r.ev_source_name ?? ''),
      url: (r.ev_url as string | null) ?? null,
      citationLocator: String(r.ev_citation_locator ?? ''),
    });
    if (!hasPrimary) continue;

    const actorId = String(r.id);
    if (matchedActors.has(actorId)) continue;

    const name = String(r.name);
    let aliases: string[] = [];
    let externalIds: Record<string, string> = {};
    try {
      aliases = JSON.parse(String(r.aliases_json ?? '[]')) as string[];
      externalIds = JSON.parse(String(r.external_ids_json ?? '{}')) as Record<string, string>;
    } catch {
      // ignore malformed json
    }

    const actorNames = [name, ...aliases].map(normalizeCompanyName).filter((t) => t.length >= 3);
    if (actorNames.some((n) => normalizedTerms.has(n))) {
      matchedActors.set(actorId, {
        id: actorId,
        kind: r.kind as Actor['kind'],
        name,
        legalForm: (r.legal_form as string | null) ?? null,
        seat: (r.seat as string | null) ?? null,
        companySize: (r.company_size as Actor['companySize']) ?? 'unknown',
        externalIds,
        aliases,
      });
    }
  }

  if (matchedActors.size !== 1) {
    return null;
  }
  return matchedActors.values().next().value ?? null;
}

/**
 * Links a sibling product to an already-researched confirmed actor as a reviewable candidate
 * (never silently confirming or fabricating primary evidence).
 */
export async function linkProductToExistingActor(
  db: D1Database,
  product: Product,
  actor: Actor,
  nowIso: string
): Promise<void> {
  const recheckBy = addDaysIso(nowIso, 30);
  const linkId = await autoLinkId(product.gtin, actor.id);
  const evId = `ev-ai-reuse-${await sha256Hex(`${product.gtin}\0${actor.id}`, 20)}`;

  await db.batch([
    db
      .prepare(
        `INSERT INTO evidence
         (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
         VALUES (?, 'Automatisierte Marken-Zuordnung', ?, NULL, ?, ?, NULL, ?, 'Automatischer Kandidat auf Basis einer bereits bestätigten Marke; erfordert Bestätigung mit Primärbeleg.', NULL, ?)
         ${UPDATE_EXISTING_EVIDENCE}`
      )
      .bind(
        evId,
        product.gtin,
        nowIso.slice(0, 10),
        `Marke „${product.brandText ?? product.name}“ als Kandidat dem bereits recherchierten Unternehmen „${actor.name}“ zugeordnet.`,
        nowIso,
        nowIso
      ),
    db
      .prepare(
        `INSERT INTO product_actor_links
         (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
         VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?, 'candidate', ?)
         ON CONFLICT(id) DO UPDATE SET
           checked_at = excluded.checked_at,
           recheck_by = excluded.recheck_by
         WHERE product_actor_links.evidence_status = 'candidate'`
      )
      .bind(
        linkId,
        product.id,
        actor.id,
        product.productType === 'book' ? 'published_by' : 'brand_owned_by',
        nowIso,
        recheckBy,
        nowIso
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
         VALUES ('product_actor_link', ?, ?, 'supports')`
      )
      .bind(linkId, evId),
    publishVersion(db, nowIso),
  ]);
}

/**
 * Removes automatic candidates this run no longer supports. They are deleted, not revoked:
 * 'revoked' and 'retracted_at' are user decisions that later runs must respect.
 */
function deleteStaleLinks(db: D1Database, productId: string, keepId: string | null) {
  return db
    .prepare(
      `DELETE FROM product_actor_links
       WHERE product_id = ? AND id LIKE 'pal-auto-%' AND id IS NOT ? AND evidence_status = 'candidate'
         AND NOT EXISTS (
           SELECT 1 FROM statement_evidence se
           WHERE se.statement_type = 'product_actor_link' AND se.statement_id = product_actor_links.id
             AND se.evidence_id NOT LIKE 'ev-ai-%' AND se.evidence_id NOT LIKE 'ev-open-%'
         )`
    )
    .bind(productId, keepId);
}

function deleteOrphanedCitations(db: D1Database) {
  return db.prepare(
    `DELETE FROM statement_evidence
     WHERE (statement_type = 'product_actor_link' AND statement_id LIKE 'pal-auto-%'
            AND statement_id NOT IN (SELECT id FROM product_actor_links))
        OR (statement_type = 'actor_relationship' AND statement_id LIKE 'rel-auto-%'
            AND statement_id NOT IN (SELECT id FROM actor_relationships))
        OR (statement_type = 'event' AND statement_id LIKE 'evt-auto-%'
            AND statement_id NOT IN (SELECT id FROM events))`
  );
}

export async function persistResearchAnalysis(
  db: D1Database,
  params: {
    product: Product;
    entities?: import('../wikidataClient.js').WikidataRichEntity[];
    allSources: OpenDataSourceItem[];
    analysis: CompanyAnalysisOutput;
    localFindings: AnalyzedFinding[];
    nowIso: string;
  }
): Promise<{ brandActorId: string | null; brandActorName: string | null; findingsCount: number }> {
  const { product, allSources, analysis, localFindings, nowIso } = params;

  if (!analysis.brandOwner) {
    await db.batch([
      deleteStaleLinks(db, product.id, null),
      deleteOrphanedCitations(db),
      publishVersion(db, nowIso),
    ]);
    return { brandActorId: null, brandActorName: null, findingsCount: 0 };
  }

  const recheckBy = addDaysIso(nowIso, 30);
  const brandOwner = analysis.brandOwner;
  const brandActorId = stableActorId(brandOwner);
  const statements: D1PreparedStatement[] = [];

  const upsertActorStmt = (actor: AnalyzedActor, actorId: string) => {
    const extIds: Record<string, string> = {};
    if (actor.wikidataQid && /^Q\d+$/i.test(actor.wikidataQid.trim())) {
      extIds.wikidata_qid = actor.wikidataQid.trim().toUpperCase();
    }
    if (actor.lei && /^[A-Z0-9]{20}$/i.test(actor.lei.trim())) {
      extIds.lei = actor.lei.trim().toUpperCase();
    }
    const brandAliases = Array.from(
      new Set([
        ...actor.aliases.map((a) => a.trim()).filter(Boolean),
        ...(actorId === brandActorId ? splitBrandTerms(product.brandText) : []),
      ])
    ).slice(0, 15);

    return db
      .prepare(
        `INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           legal_form = COALESCE(excluded.legal_form, actors.legal_form),
           seat = COALESCE(excluded.seat, actors.seat),
           company_size = CASE WHEN excluded.company_size <> 'unknown' THEN excluded.company_size ELSE actors.company_size END,
           external_ids_json = json_patch(actors.external_ids_json, excluded.external_ids_json),
           aliases_json = excluded.aliases_json,
           updated_at = excluded.updated_at WHERE actors.is_person=0`
      )
      .bind(
        actorId,
        actor.kind,
        actor.name.trim(),
        actor.legalForm?.trim() || null,
        actor.seat?.trim() || null,
        actor.companySize,
        JSON.stringify(extIds),
        JSON.stringify(brandAliases),
        nowIso,
        nowIso
      );
  };

  statements.push(upsertActorStmt(brandOwner, brandActorId));

  // Persist open-data sources with collision-resistant SHA-256 IDs
  const evidenceIdByUrl = new Map<string, string>();
  const sourcesByUrl = new Map<string, OpenDataSourceItem>();
  for (const src of allSources) {
    sourcesByUrl.set(src.url, src);
    const evId = `ev-open-${await sha256Hex(
      JSON.stringify([src.sourceName, src.url, src.datasetId ?? null, src.documentVersion ?? null]),
      24
    )}`;
    evidenceIdByUrl.set(src.url, evId);
    statements.push(
      db
        .prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
        )
        .bind(
          evId,
          src.sourceName,
          src.datasetId ?? null,
          src.url,
          src.documentVersion ?? nowIso.slice(0, 10),
          `${src.sourceName}: ${src.datasetId ?? src.url}`,
          src.publishedAt ?? null,
          nowIso,
          src.usageRestriction,
          nowIso
        )
    );
  }

  // Model synthesis note (explicitly non-primary evidence per Phase 0 Rule 4)
  const linkEvId = `ev-ai-link-${await sha256Hex(`${product.gtin}\0${brandActorId}`, 20)}`;
  const primaryOpenUrl =
    allSources.find((s) => s.sourceName === 'GLEIF LEI-Register')?.url ??
    allSources.find((s) => s.sourceName === 'Wikidata')?.url ??
    null;

  statements.push(
    db
      .prepare(
        `INSERT INTO evidence
         (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
         VALUES (?, 'KI-gestützte Quellenauswertung (Gemini)', ?, ?, ?, ?, NULL, ?, 'Automatischer Kandidat aus offenen Quellen; kein Primärbeleg bis zur Bestätigung.', NULL, ?)
         ${UPDATE_EXISTING_EVIDENCE}`
      )
      .bind(
        linkEvId,
        product.gtin,
        primaryOpenUrl,
        nowIso.slice(0, 10),
        `Markenzuordnung für „${product.name}“ (${brandOwner.name}, Konfidenz: ${brandOwner.linkConfidence}).`,
        nowIso,
        nowIso
      )
  );

  // Always store AI-inferred product_actor_link as 'candidate' (preserving manual confirmed/disputed/revoked reviews)
  const linkId = await autoLinkId(product.gtin, brandActorId);
  statements.push(
    deleteStaleLinks(db, product.id, linkId),
    db
      .prepare(
        `INSERT INTO product_actor_links
         (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
         VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?, 'candidate', ?)
         ON CONFLICT(id) DO UPDATE SET
           checked_at = excluded.checked_at,
           recheck_by = excluded.recheck_by
         WHERE product_actor_links.evidence_status = 'candidate'`
      )
      .bind(
        linkId,
        product.id,
        brandActorId,
        product.productType === 'book' ? 'published_by' : 'brand_owned_by',
        nowIso,
        recheckBy,
        nowIso
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
         VALUES ('product_actor_link', ?, ?, 'supports')`
      )
      .bind(linkId, linkEvId)
  );

  for (const src of allSources) {
    if (['Wikidata', 'GLEIF LEI-Register', 'Wikipedia'].includes(src.sourceName)) {
      const evId = evidenceIdByUrl.get(src.url);
      if (evId) {
        statements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
               VALUES ('product_actor_link', ?, ?, 'supports')`
            )
            .bind(linkId, evId)
        );
      }
    }
  }

  // Optional parent group relationship (always candidate; never fabricates valid_from)
  let parentActorId: string | null = null;
  let activeRelId: string | null = null;
  if (
    analysis.parentGroup &&
    normalizeCompanyName(analysis.parentGroup.name) !== normalizeCompanyName(brandOwner.name)
  ) {
    const parent = analysis.parentGroup;
    parentActorId = stableActorId(parent);
    statements.push(upsertActorStmt(parent, parentActorId));

    activeRelId = await autoRelId(brandActorId, parent.relationshipRole, parentActorId);
    const relValidFrom = normalizeIsoDate(parent.validFrom);

    statements.push(
      db
        .prepare(
          `INSERT INTO actor_relationships
           (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'candidate', ?)
           ON CONFLICT(id) DO UPDATE SET
             valid_from = excluded.valid_from,
             checked_at = excluded.checked_at,
             recheck_by = excluded.recheck_by
           WHERE actor_relationships.evidence_status = 'candidate'`
        )
        .bind(
          activeRelId,
          brandActorId,
          parent.relationshipRole,
          parentActorId,
          relValidFrom,
          nowIso,
          recheckBy,
          nowIso
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('actor_relationship', ?, ?, 'supports')`
        )
        .bind(activeRelId, linkEvId)
    );
  }

  // P127 is an ownership hint. Voting rights and effective control require independent proof.
  for (const entry of params.entities ?? []) {
    const company = 'actor-wd-' + entry.qid.toLowerCase();
    const citation = evidenceIdByUrl.get(entry.entity.sourceUrl);
    if (!citation || (company !== brandActorId && company !== parentActorId)) continue;
    for (const claim of entry.entity.claims) {
      if (!claim.targetIsPerson || claim.property !== 'P127' || claim.isHistorical) continue;
      const person = 'actor-wd-' + claim.targetQid.toLowerCase();
      const relation = `person-${company}-${person}`;
      statements.push(
        db
          .prepare(`INSERT OR IGNORE INTO actors(id,kind,is_person,name,external_ids_json,created_at,updated_at)
          VALUES (?,'legal_entity',1,?,?,?,?)`)
          .bind(
            person,
            claim.targetLabel,
            JSON.stringify({ wikidata_qid: claim.targetQid }),
            nowIso,
            nowIso
          ),
        db
          .prepare(`INSERT OR IGNORE INTO actor_relationships(id,source_actor_id,role,target_actor_id,valid_from,valid_to,checked_at,recheck_by,evidence_status,created_at)
          VALUES (?,?,'owned_by',?,?,?,?,?,'candidate',?)`)
          .bind(
            relation,
            company,
            person,
            claim.validFrom,
            claim.validTo,
            nowIso,
            recheckBy,
            nowIso
          ),
        db
          .prepare(
            "INSERT OR IGNORE INTO statement_evidence VALUES ('actor_relationship',?,?,'supports')"
          )
          .bind(relation, citation)
      );
    }
  }

  // Remove stale candidate auto-relationships from brandActorId
  statements.push(
    db
      .prepare(
        `DELETE FROM actor_relationships
         WHERE source_actor_id = ?
           AND id LIKE 'rel-auto-%'
           AND id IS NOT ?
           AND evidence_status = 'candidate'
           AND NOT EXISTS (
             SELECT 1 FROM statement_evidence se
             WHERE se.statement_type = 'actor_relationship'
               AND se.statement_id = actor_relationships.id
               AND se.evidence_id NOT LIKE 'ev-ai-%'
           )`
      )
      .bind(brandActorId, activeRelId)
  );

  // Prepare & persist validated findings (AI-grounded + deterministic local findings)
  const combinedFindings = [...analysis.findings, ...localFindings];
  const preparedFindings = await prepareFindingsForPersistence({
    findings: combinedFindings,
    brandActorId,
    parentActorId,
    sourcesByUrl,
  });

  const activeEventIdsByActor = new Map<string, string[]>();
  activeEventIdsByActor.set(brandActorId, []);
  if (parentActorId) {
    activeEventIdsByActor.set(parentActorId, []);
  }

  for (const item of preparedFindings) {
    const actorEventList = activeEventIdsByActor.get(item.targetActorId) ?? [];
    actorEventList.push(item.eventId);
    activeEventIdsByActor.set(item.targetActorId, actorEventList);

    statements.push(
      db
        .prepare(
          `INSERT INTO evidence
           (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ${UPDATE_EXISTING_EVIDENCE}`
        )
        .bind(
          item.findingEvId,
          item.srcMeta.sourceName,
          item.srcMeta.datasetId ?? null,
          item.finding.sourceUrl,
          item.srcMeta.documentVersion ?? nowIso.slice(0, 10),
          item.finding.citationLocator.slice(0, 400),
          item.srcMeta.publishedAt ?? null,
          nowIso,
          item.srcMeta.usageRestriction,
          nowIso
        ),
      db
        .prepare(
          `INSERT INTO events
           (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             summary = excluded.summary,
             occurred_on = excluded.occurred_on,
             period_start = excluded.period_start,
             period_end = excluded.period_end,
             procedural_status = excluded.procedural_status,
             donation_json = excluded.donation_json`
        )
        .bind(
          item.eventId,
          item.targetActorId,
          item.mapped.category,
          item.mapped.eventType,
          item.finding.title.slice(0, 160),
          item.finding.summary.slice(0, 500),
          item.mapped.occurredOn,
          item.mapped.periodStart,
          item.mapped.periodEnd,
          item.mapped.proceduralStatus,
          item.mapped.donationJson,
          nowIso
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('event', ?, ?, 'supports')`
        )
        .bind(item.eventId, item.findingEvId)
    );
  }

  // Delete obsolete auto-generated events that are no longer supported by this refresh,
  // preserving any event that has manual review evidence attached.
  for (const [actorId, activeEventIds] of activeEventIdsByActor.entries()) {
    statements.push(
      db
        .prepare(
          `DELETE FROM events
           WHERE actor_id = ?
             AND id LIKE 'evt-auto-%'
             AND retracted_at IS NULL
             AND id NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (
               SELECT 1 FROM statement_evidence se
               WHERE se.statement_type = 'event'
                 AND se.statement_id = events.id
                 AND se.evidence_id NOT LIKE 'ev-finding-%'
             )`
        )
        .bind(actorId, JSON.stringify(activeEventIds))
    );
  }
  statements.push(deleteOrphanedCitations(db));

  // Persist check records (non-finding automated checks stay honestly marked 'incomplete')
  for (const chk of analysis.checkedCriteria.slice(0, 8)) {
    const checkId = `chk-auto-${await sha256Hex(`${brandActorId}\0${chk.criterion}`, 20)}`;
    const outcome = chk.outcome === 'findings' ? 'findings' : 'incomplete';
    const gaps =
      chk.gaps.length > 0
        ? chk.gaps
        : outcome === 'incomplete'
          ? ['Automatische Prüfung offener Quellen – keine vollständige amtliche Vollprüfung.']
          : [];
    statements.push(
      db
        .prepare(
          `INSERT INTO check_records
           (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             period_end = excluded.period_end,
             source_version = excluded.source_version,
             coverage_scope = excluded.coverage_scope,
             gaps_json = excluded.gaps_json,
             outcome = excluded.outcome,
             checked_at = excluded.checked_at,
             recheck_by = excluded.recheck_by`
        )
        .bind(
          checkId,
          brandActorId,
          chk.criterion,
          nowIso,
          `open-gemini-${nowIso.slice(0, 10)}`,
          chk.coverageScope.slice(0, 240),
          JSON.stringify(gaps),
          outcome,
          nowIso,
          recheckBy
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO statement_evidence (statement_type, statement_id, evidence_id, stance)
           VALUES ('check_record', ?, ?, 'supports')`
        )
        .bind(checkId, linkEvId)
    );
  }

  // Audit entries & snapshot version bump
  const rjobId = `rjob-${slugId(brandActorId)}-wikidata`;
  const importRunId = `imp-auto-${product.gtin}-${crypto.randomUUID().slice(0, 8)}`;
  const findingsCount = preparedFindings.length;
  statements.push(
    db
      .prepare(
        `INSERT INTO research_jobs
         (id, actor_id, scope, status, attempts, lock_expires_at, source_version, result_summary, result_json, error_code, retry_after_seconds, created_at, updated_at)
         VALUES (?, ?, 'wikidata', 'completed', 1, NULL, ?, ?, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(actor_id, scope) DO UPDATE SET
           status = 'completed',
           attempts = attempts + 1,
           lock_expires_at = NULL,
           source_version = excluded.source_version,
           result_summary = excluded.result_summary,
           error_code = NULL,
           updated_at = excluded.updated_at`
      )
      .bind(
        rjobId,
        brandActorId,
        `open-gemini-${nowIso.slice(0, 10)}`,
        `${brandOwner.name}: ${findingsCount} Hinweis(e)/Befund(e) aus ${allSources.length} offenen Quellen.`,
        nowIso,
        nowIso
      ),
    db
      .prepare(
        `INSERT INTO import_runs
         (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
         VALUES (?, 'Offene Quellen & Gemini-Auswertung', ?, 'Stichtag', ?, 'success', ?, 'Freigegebene offene Quellen (Wikidata CC0/GLEIF CC0/Bundestag/Wikipedia nur Verweis) + lokale Abgleiche (Yale CELI/Lobbyregister)', ?)`
      )
      .bind(
        importRunId,
        `open-gemini-${nowIso.slice(0, 10)}`,
        nowIso,
        `auto-${product.gtin}-${nowIso.slice(0, 10)}`,
        `${product.name} → ${brandOwner.name}: ${findingsCount} Eintrag/Einträge aus ${allSources.length} Quellen.`
      ),
    publishVersion(db, nowIso)
  );

  await db.batch(statements);
  return {
    brandActorId,
    brandActorName: brandOwner.name,
    findingsCount,
  };
}
