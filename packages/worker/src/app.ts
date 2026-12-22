import { bodyLimit } from 'hono/body-limit';
import { Hono } from 'hono';
import {
  CreateScanRequestSchema,
  ManualProductSchema,
  catalogPlan,
  needsModel,
  DecisionUpsertRequestSchema,
  evaluateProduct,
  findActorsForHealthMark,
  parseHealthMark,
  validateGtin,
  collectEvidence,
  type CurrentPackContext,
  type LookupResponse,
  type PersonalDecision,
  type ScanJobResponse,
} from '@impact-scan/shared';
import { registerAuth } from './auth/accessCode.js';
import { publishVersion, ImpactScanRepository, type ScanJobRow } from './db/repository.js';
import { registerObservationRoutes } from './routes/observations.js';
import { registerOwnershipRoutes } from './routes/ownership.js';
import { registerOcrRoutes } from './routes/ocr.js';
import { registerResearchRoutes } from './routes/research.js';
import { lookupCatalog } from './services/catalog.js';
import { ProductResearchService } from './services/productResearch.js';
import type { AppEnv, WorkerDeps } from './types.js';

/**
 * Rebuilds the answer to a stored scan for the person asking. Scan ids are visible to everyone in
 * the snapshot (obs-scan-<id>), so an evaluation with personal decisions is never stored with the job.
 */
async function storedScan(
  repo: ImpactScanRepository,
  job: ScanJobRow,
  userId: string
): Promise<ScanJobResponse> {
  const response: ScanJobResponse = {
    id: job.id,
    gtin: job.gtin,
    rawMark: job.raw_mark,
    scannedAt: job.scanned_at,
    status: job.status,
    catalogLookupStatus: job.catalog_lookup_status,
    evaluation: null,
    product: null,
    evidence: [],
    errorCode: job.error_code,
    retryAfterSeconds: job.retry_after_seconds,
    updatedAt: job.updated_at,
  };
  if (job.status !== 'completed') return response;

  const [data, personalDecisions] = await Promise.all([
    repo.loadFullSnapshotData(),
    repo.listPersonalDecisions(userId),
  ]);
  const mark = job.raw_mark ? parseHealthMark(job.raw_mark) : null;
  const evaluation = evaluateProduct({
    gtin: job.gtin,
    data,
    personalDecisions,
    evaluationDate: job.updated_at,
    currentPack: mark?.ok ? { rawMark: mark.mark.raw, normalizedMark: mark.mark.normalized } : null,
  });
  return {
    ...response,
    evaluation,
    product: data.products.find((p) => p.gtin === job.gtin) ?? null,
    evidence: collectEvidence(data.evidence, evaluation.evidenceIds),
  };
}

export function createApp(deps: WorkerDeps = {}) {
  const fetchFn: typeof fetch = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? (() => new Date());

  const app = new Hono<AppEnv>();

  // Health endpoint (lightweight, checks D1)
  app.get('/api/health', async (c) => {
    try {
      const repo = new ImpactScanRepository(c.env.DB);
      const meta = await repo.getSnapshotMetaRow();
      return c.json({ ok: true, snapshotVersion: meta.version, ruleVersion: meta.ruleVersion });
    } catch {
      return c.json({ ok: false, error: 'db_unavailable' }, 503);
    }
  });

  registerAuth(app, now);

  app.use('/api/*', async (c, next) => {
    const path = c.req.path;
    const maxSize = /^\/api\/scans\/[^/]+\/ocr$/.test(path)
      ? 1200 * 1024
      : path.startsWith('/api/imports/') || path === '/api/research/extract-document'
        ? 256 * 1024
        : 32 * 1024;
    return bodyLimit({ maxSize })(c, next);
  });

  registerOcrRoutes(app, deps);
  registerObservationRoutes(app, now);
  registerResearchRoutes(app, deps);
  registerOwnershipRoutes(app, now);

  app.put('/api/products/:gtin', async (c) => {
    const code = validateGtin(c.req.param('gtin'));
    const input = ManualProductSchema.safeParse(await c.req.json().catch(() => null));
    if (!code.ok || !input.success)
      return c.json({ error: 'invalid_product', message: 'Produktangaben prüfen.' }, 400);
    const { name, brandText, productType } = input.data;
    const time = now().toISOString();
    const db = c.env.DB;
    const saved = await db
      .prepare(`INSERT INTO products(id,gtin,name,brand_text,product_type,source,created_at,updated_at)
       VALUES (?,?,?,?,?,'manual',?,?)
       ON CONFLICT(gtin) DO UPDATE SET name=excluded.name,brand_text=excluded.brand_text,
       product_type=excluded.product_type,updated_at=excluded.updated_at,source='manual',source_url=NULL,source_updated_at=NULL
       WHERE (products.source='manual' OR (products.source='open_products_facts' AND
         (products.name='Produkt '||products.gtin OR products.name=products.brand_text||' ('||products.gtin||')')))
       AND NOT EXISTS(SELECT 1 FROM product_actor_links WHERE product_id=products.id AND evidence_status<>'revoked')`)
      .bind('prod-' + code.gtin, code.gtin, name, brandText || null, productType, time, time)
      .run();
    if (!saved.meta.changes)
      return c.json(
        {
          error: 'product_exists',
          message:
            'Das Produkt ist bereits im Katalog oder einer Firma zugeordnet. Bitte neu abgleichen.',
        },
        409
      );
    await publishVersion(db, time).run();
    return c.json({ saved: true });
  });

  // Retry legacy food-only misses without creating new scan jobs or spending AI quota.
  app.post('/api/catalog/retry', async (c) => {
    const repo = new ImpactScanRepository(c.env.DB);
    const data = await repo.loadFullSnapshotData();
    const pending = data.catalogChecks?.filter((row) => row.scope === 'food').slice(0, 3) ?? [];
    let processed = 0;
    const blockedScopes = new Set<string>();
    for (const { gtin } of pending) {
      const product = data.products.find((p) => p.gtin === gtin) ?? null;
      const plan = catalogPlan(data, gtin, product, now().getTime());
      if (Array.isArray(plan) && plan[0] && blockedScopes.has(plan[0])) continue;
      const result = await lookupCatalog(repo, data, gtin, now(), c.env, fetchFn);
      if (result.status !== 'deferred') {
        processed++;
        await c.env.DB.batch([
          c.env.DB.prepare("DELETE FROM catalog_checks WHERE gtin=? AND scope='food'").bind(gtin),
          publishVersion(c.env.DB, now().toISOString()),
        ]);
      } else if (result.errorCode.endsWith('_rate_limited')) {
        const limited = result.errorCode.replace(/_rate_limited$/, '');
        blockedScopes.add(limited === 'off' ? 'facts' : limited);
      }
    }
    return c.json({ processed });
  });

  // Read-only fast lookup (zero cost-triggering writes!)
  app.get('/api/lookup', async (c) => {
    const rawGtin = c.req.query('gtin') ?? '';
    const gtinCheck = validateGtin(rawGtin);
    if (!gtinCheck.ok) {
      return c.json({ error: gtinCheck.code, message: gtinCheck.message }, 400);
    }

    const rawMark = c.req.query('mark')?.trim() || null;
    let currentPack: CurrentPackContext | null = null;
    if (rawMark) {
      const parsed = parseHealthMark(rawMark);
      if (!parsed.ok) {
        return c.json({ error: 'invalid_health_mark', message: parsed.reason }, 400);
      }
      currentPack = {
        rawMark: parsed.mark.raw,
        normalizedMark: parsed.mark.normalized,
      };
    }

    const repo = new ImpactScanRepository(c.env.DB);
    const [data, decisions, meta] = await Promise.all([
      repo.loadFullSnapshotData(),
      repo.listPersonalDecisions(c.get('user').id),
      repo.getSnapshotMetaRow(),
    ]);

    const product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
    const observations = product ? data.observations.filter((o) => o.productId === product.id) : [];

    const evaluation = evaluateProduct({
      gtin: gtinCheck.gtin,
      data,
      personalDecisions: decisions,
      evaluationDate: now().toISOString(),
      currentPack,
    });

    const evidence = collectEvidence(data.evidence, evaluation.evidenceIds);

    const payload: LookupResponse = {
      found: product !== null,
      gtin: gtinCheck.gtin,
      product,
      observations,
      evaluation,
      evidence,
      snapshotVersion: meta.version,
    };

    return c.json(payload);
  });

  // Idempotent scan ingestion (keyed by client-generated scan UUID)
  app.post('/api/scans', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsedBody = CreateScanRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige Scan-Anfrage.',
          issues: parsedBody.error.issues,
        },
        400
      );
    }

    const req = parsedBody.data;
    const gtinCheck = validateGtin(req.gtin);
    if (!gtinCheck.ok) {
      return c.json({ error: gtinCheck.code, message: gtinCheck.message }, 400);
    }

    let parsedMark: ReturnType<typeof parseHealthMark> | null = null;
    if (req.rawMark && req.rawMark.trim().length > 0) {
      parsedMark = parseHealthMark(req.rawMark);
      if (!parsedMark.ok) {
        return c.json({ error: 'invalid_health_mark', message: parsedMark.reason }, 400);
      }
    }

    const repo = new ImpactScanRepository(c.env.DB);
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    // Must outlast catalog lookup, open sources and Gemini, or a retry repeats the paid research.
    const lockExpiresAt = new Date(nowDate.getTime() + 120_000).toISOString();

    const lockResult = await repo.createOrLockScanJob({
      id: req.id,
      gtin: gtinCheck.gtin,
      rawMark: parsedMark?.ok ? parsedMark.mark.raw : null,
      readMethod: parsedMark?.ok ? 'manual_mark' : req.readMethod,
      scannedAt: req.scannedAt,
      nowIso,
      lockExpiresAt,
    });

    if (lockResult.action === 'existing') {
      const existing = lockResult.row;
      if (
        existing.gtin !== gtinCheck.gtin ||
        existing.raw_mark !== (parsedMark?.ok ? parsedMark.mark.raw : null)
      ) {
        return c.json({ error: 'scan_id_conflict' }, 409);
      }
      return c.json(
        await storedScan(repo, existing, c.get('user').id),
        existing.status === 'queued' || existing.status === 'processing' ? 202 : 200
      );
    }

    // Load current D1 snapshot data
    let data = await repo.loadFullSnapshotData();
    let product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
    let catalogLookupStatus: ScanJobResponse['catalogLookupStatus'] = product
      ? 'local_hit'
      : 'skipped';

    const lookup = await lookupCatalog(repo, data, gtinCheck.gtin, nowDate, c.env, fetchFn);
    const offBrandOwner = lookup.status === 'found' ? lookup.brandOwner : null;
    const offStores = lookup.status === 'found' ? lookup.stores : null;
    if (lookup.status === 'found') {
      data = await repo.loadFullSnapshotData();
      product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
    }
    if (lookup.status === 'miss') catalogLookupStatus = 'off_not_found';
    if (lookup.status === 'found') catalogLookupStatus = 'off_hit';
    if (lookup.status === 'deferred') {
      const deferredResponse: ScanJobResponse = {
        id: req.id,
        gtin: gtinCheck.gtin,
        rawMark: parsedMark?.ok ? parsedMark.mark.raw : null,
        scannedAt: req.scannedAt,
        status: 'queued',
        catalogLookupStatus: 'off_deferred',
        evaluation: null,
        product: null,
        evidence: [],
        errorCode: lookup.errorCode,
        retryAfterSeconds: lookup.retryAfterSeconds,
        updatedAt: nowIso,
      };
      await repo.finishScanJob({
        attempt: lockResult.row.attempts,
        id: req.id,
        status: 'queued',
        catalogLookupStatus: 'off_deferred',
        errorCode: deferredResponse.errorCode,
        retryAfterSeconds: lookup.retryAfterSeconds,
        nowIso,
      });
      return c.json(deferredResponse, 202);
    }

    // Automatic Way A + Way B company research when product has brand/owner data and no linked actor yet
    if (product && !needsModel(product) && (product.brandText || offBrandOwner)) {
      const hasLinkedActor = data.productActorLinks.some(
        (l) => l.productId === product!.id && l.evidenceStatus !== 'revoked'
      );
      if (!hasLinkedActor) {
        let researchFailed = false;
        try {
          const researchService = new ProductResearchService(c.env, deps);
          const researchOutcome = await researchService.researchProduct({
            product,
            brandOwnerHint: offBrandOwner,
            storesHint: offStores,
            scanId: req.id,
          });
          researchFailed =
            researchOutcome.status === 'failed' || researchOutcome.status === 'quota_exceeded';
          if (
            researchOutcome.ran &&
            (researchOutcome.status === 'completed' || researchOutcome.status === 'reused') &&
            researchOutcome.actorId
          ) {
            data = await repo.loadFullSnapshotData();
            product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? product;
          }
        } catch {
          // Never fail a scan when optional open-data / Gemini research encounters an error
          researchFailed = true;
        }
        if (researchFailed) await repo.recheckTomorrow(gtinCheck.gtin, nowIso);
      }
    }

    // Save pack-specific manual mark observation if provided and product exists
    let currentPack: CurrentPackContext | null = null;
    if (parsedMark?.ok) {
      const matchingActors = findActorsForHealthMark(data.actors, parsedMark.mark);
      const resolvedActorId = matchingActors.length === 1 ? matchingActors[0]!.id : null;
      const ambiguousIds = matchingActors.length > 1 ? matchingActors.map((a) => a.id) : [];

      currentPack = {
        rawMark: parsedMark.mark.raw,
        normalizedMark: parsedMark.mark.normalized,
        resolvedActorId,
        ambiguousCandidateActorIds: ambiguousIds,
      };

      if (product) {
        await repo.saveManualPackObservation({
          scanId: req.id,
          productId: product.id,
          gtin: gtinCheck.gtin,
          observedAt: req.scannedAt,
          mark: parsedMark.mark,
          resolvedActorId,
          ambiguousCandidateActorIds: ambiguousIds,
          nowIso,
        });
        data = await repo.loadFullSnapshotData();
      }
    }

    const decisions = await repo.listPersonalDecisions(c.get('user').id);
    const evaluation = evaluateProduct({
      gtin: gtinCheck.gtin,
      data,
      personalDecisions: decisions,
      evaluationDate: nowIso,
      currentPack,
    });

    const evidence = collectEvidence(data.evidence, evaluation.evidenceIds);

    const completedAt = now().toISOString();
    const response: ScanJobResponse = {
      id: req.id,
      gtin: gtinCheck.gtin,
      rawMark: parsedMark?.ok ? parsedMark.mark.raw : null,
      scannedAt: req.scannedAt,
      status: 'completed',
      catalogLookupStatus,
      evaluation,
      product,
      evidence,
      errorCode: null,
      retryAfterSeconds: null,
      updatedAt: completedAt,
    };

    await repo.finishScanJob({
      attempt: lockResult.row.attempts,
      id: req.id,
      status: 'completed',
      catalogLookupStatus,
      errorCode: null,
      retryAfterSeconds: null,
      nowIso: completedAt,
    });

    return c.json(response, 200);
  });

  // Retrieve scan status/result by client Auftrags-ID (for recovery after lost response / A03)
  app.get('/api/scans/:id', async (c) => {
    const id = c.req.param('id');
    const repo = new ImpactScanRepository(c.env.DB);
    const job = await repo.getScanJob(id);
    if (!job) {
      return c.json({ error: 'scan_not_found', message: 'Scan-Auftrag nicht gefunden.' }, 404);
    }

    return c.json(await storedScan(repo, job, c.get('user').id), 200);
  });

  // Versioned snapshot metadata
  app.get('/api/snapshot/meta', async (c) => {
    const repo = new ImpactScanRepository(c.env.DB);
    return c.json(await repo.getSnapshotMeta());
  });

  app.get('/api/snapshot', async (c) => {
    const repo = new ImpactScanRepository(c.env.DB);
    const payload = await repo.getPublishedSnapshot();
    const etag = `"${payload.meta.version}-${payload.meta.sha256.slice(0, 16)}"`;
    if (c.req.header('If-None-Match') === etag) {
      return c.body(null, 304, { ETag: etag });
    }
    return c.json(payload, 200, { ETag: etag, 'Cache-Control': 'no-cache' });
  });

  // Personal decisions (stored separately from source data!)
  app.get('/api/decisions', async (c) => {
    const repo = new ImpactScanRepository(c.env.DB);
    const decisions = await repo.listPersonalDecisions(c.get('user').id);
    return c.json({ decisions });
  });

  app.put('/api/decisions/:id', async (c) => {
    const id = c.req.param('id').trim();
    if (!id || id.length > 128) {
      return c.json({ error: 'invalid_id', message: 'Ungültige Entscheidungs-ID.' }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = DecisionUpsertRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige persönliche Regel.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const nowIso = now().toISOString();
    const decision: PersonalDecision = {
      id,
      targetType: parsed.data.targetType,
      targetId: parsed.data.targetId,
      decisionKind: parsed.data.decisionKind,
      overrideStatus: parsed.data.overrideStatus ?? null,
      donationRule: parsed.data.donationRule ?? null,
      note: parsed.data.note ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const repo = new ImpactScanRepository(c.env.DB);
    const saved = await repo.upsertPersonalDecision(c.get('user').id, decision);
    return c.json({ decision: saved }, 200);
  });

  app.delete('/api/decisions/:id', async (c) => {
    const id = c.req.param('id').trim();
    const repo = new ImpactScanRepository(c.env.DB);
    const deleted = await repo.deletePersonalDecision(c.get('user').id, id);
    if (!deleted) {
      return c.json({ error: 'not_found', message: 'Eintrag nicht gefunden.' }, 404);
    }
    return c.json({ ok: true, id });
  });

  // Serve PWA static assets when running in Cloudflare Workers with [assets]
  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ error: 'not_found' }, 404);
  });

  return app;
}
