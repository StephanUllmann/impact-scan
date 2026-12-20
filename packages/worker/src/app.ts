import { bodyLimit } from 'hono/body-limit';
import { Hono } from 'hono';
import {
  CreateScanRequestSchema,
  DecisionUpsertRequestSchema,
  catalogState,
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
import { createAccessAuthMiddleware } from './auth/access.js';
import { ImpactScanRepository } from './db/repository.js';
import { registerObservationRoutes } from './routes/observations.js';
import { registerOcrRoutes } from './routes/ocr.js';
import { registerResearchRoutes } from './routes/research.js';
import { OpenFoodFactsClient } from './services/openFoodFacts.js';
import { ProductResearchService } from './services/productResearch.js';
import type { Env, WorkerDeps } from './types.js';

export function createApp(deps: WorkerDeps = {}) {
  const fetchFn: typeof fetch = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? (() => new Date());

  const app = new Hono<{ Bindings: Env }>();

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

  // Protect all remaining /api/* routes via Cloudflare Access middleware
  app.use('/api/*', createAccessAuthMiddleware(fetchFn, now));

  app.get('/api/login', (c) => c.redirect('/'));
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
      repo.listPersonalDecisions(),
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
    const lockExpiresAt = new Date(nowDate.getTime() + 30_000).toISOString();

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
      if (existing.result_json) {
        try {
          return c.json(
            JSON.parse(existing.result_json) as ScanJobResponse,
            existing.status === 'completed' ? 200 : 202
          );
        } catch {
          // Fall through to structured response
        }
      }
      const pendingResponse: ScanJobResponse = {
        id: existing.id,
        gtin: existing.gtin,
        rawMark: existing.raw_mark,
        scannedAt: existing.scanned_at,
        status: existing.status,
        catalogLookupStatus: existing.catalog_lookup_status,
        evaluation: null,
        product: null,
        evidence: [],
        errorCode: existing.error_code,
        retryAfterSeconds: existing.retry_after_seconds,
        updatedAt: existing.updated_at,
      };
      return c.json(pendingResponse, existing.status === 'processing' ? 202 : 200);
    }

    // Load current D1 snapshot data
    let data = await repo.loadFullSnapshotData();
    let product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
    let catalogLookupStatus: ScanJobResponse['catalogLookupStatus'] = product
      ? 'local_hit'
      : 'skipped';

    let offBrandOwner: string | null = null;
    let offStores: string | null = null;

    const state = catalogState(data, gtinCheck.gtin, product, nowDate.getTime());
    if (state === 'miss') catalogLookupStatus = 'off_not_found';
    if (state === 'due') {
      const gtin = gtinCheck.gtin;
      const claimed = await repo.claimCatalogLookup(gtin, nowDate);
      const wait = claimed ? await repo.reserveOffRequest(nowDate.getTime()) : 5;
      const offRes =
        wait === null
          ? await new OpenFoodFactsClient(
              c.env.OFF_API_BASE_URL || 'https://world.openfoodfacts.org',
              c.env.OFF_USER_AGENT || 'impact-scan/0.1 (private grocery lookup)',
              fetchFn
            ).fetchProduct(gtin)
          : {
              status: 'transient_error' as const,
              errorCode: claimed ? 'off_rate_limited' : 'off_pending',
              retryAfterSeconds: wait,
            };

      if (offRes.status === 'found') {
        catalogLookupStatus = 'off_hit';
        offBrandOwner = offRes.brandOwner;
        offStores = offRes.stores;
        await repo.saveOpenFoodFactsProduct({
          gtin: offRes.gtin,
          name: offRes.name,
          brandText: offRes.brandText,
          validMarks: offRes.validMarks,
          ignoredCodes: offRes.ignoredCodes,
          lastModifiedAt: offRes.lastModifiedAt,
          sourceUrl: offRes.sourceUrl,
          nowIso,
        });
        data = await repo.loadFullSnapshotData();
        product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
      } else if (offRes.status === 'not_found') {
        // Definitive catalog miss: complete immediately without retry loop (A04)
        await repo.saveCatalogMiss(gtin, nowIso);
        catalogLookupStatus = 'off_not_found';
      } else {
        // Rate limited or transient error: keep job queued for later retry (A04)
        if (claimed) {
          await repo.deferCatalogLookup(
            gtin,
            new Date(nowDate.getTime() + offRes.retryAfterSeconds * 1000),
            offRes.status === 'rate_limited'
          );
        }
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
          errorCode: offRes.status === 'rate_limited' ? 'off_rate_limited' : offRes.errorCode,
          retryAfterSeconds: offRes.retryAfterSeconds,
          updatedAt: nowIso,
        };
        await repo.finishScanJob({
          attempt: lockResult.row.attempts,
          id: req.id,
          status: 'queued',
          catalogLookupStatus: 'off_deferred',
          result: deferredResponse,
          errorCode: deferredResponse.errorCode,
          retryAfterSeconds: offRes.retryAfterSeconds,
          nowIso,
        });
        return c.json(deferredResponse, 202);
      }
    }

    // Automatic Way A + Way B company research when product has brand/owner data and no linked actor yet
    if (product && (product.brandText || offBrandOwner)) {
      const hasLinkedActor = data.productActorLinks.some(
        (l) => l.productId === product!.id && l.evidenceStatus !== 'revoked'
      );
      if (!hasLinkedActor) {
        try {
          const researchService = new ProductResearchService(c.env, deps);
          const researchOutcome = await researchService.researchProduct({
            product,
            brandOwnerHint: offBrandOwner,
            storesHint: offStores,
            scanId: req.id,
          });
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
        }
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

    const decisions = await repo.listPersonalDecisions();
    const evaluation = evaluateProduct({
      gtin: gtinCheck.gtin,
      data,
      personalDecisions: decisions,
      evaluationDate: nowIso,
      currentPack,
    });

    if (catalogLookupStatus === 'off_not_found' && !product) {
      evaluation.primaryReason = 'Produkt weder im Bestand noch bei Open Food Facts gefunden.';
      if (!evaluation.gaps.includes('Kein Eintrag bei Open Food Facts (HTTP 404).')) {
        evaluation.gaps.push('Kein Eintrag bei Open Food Facts (HTTP 404).');
      }
    }

    const evidence = collectEvidence(data.evidence, evaluation.evidenceIds);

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
      updatedAt: nowIso,
    };

    await repo.finishScanJob({
      attempt: lockResult.row.attempts,
      id: req.id,
      status: 'completed',
      catalogLookupStatus,
      result: response,
      errorCode: null,
      retryAfterSeconds: null,
      nowIso,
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

    if (job.result_json) {
      try {
        return c.json(JSON.parse(job.result_json) as ScanJobResponse, 200);
      } catch {
        // Fallback below
      }
    }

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
    return c.json(response, 200);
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
    const decisions = await repo.listPersonalDecisions();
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
    const saved = await repo.upsertPersonalDecision(decision);
    return c.json({ decision: saved }, 200);
  });

  app.delete('/api/decisions/:id', async (c) => {
    const id = c.req.param('id').trim();
    const repo = new ImpactScanRepository(c.env.DB);
    const deleted = await repo.deletePersonalDecision(id);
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
