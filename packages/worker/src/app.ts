import { Hono } from 'hono';
import {
  CreateScanRequestSchema,
  DecisionUpsertRequestSchema,
  computeSnapshotDataHash,
  evaluateProduct,
  parseHealthMark,
  validateGtin,
  type CurrentPackContext,
  type EvidenceRecord,
  type LookupResponse,
  type PersonalDecision,
  type ScanJobResponse,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { createAccessAuthMiddleware } from './auth/access.js';
import { ImpactScanRepository } from './db/repository.js';
import { OpenFoodFactsClient } from './services/openFoodFacts.js';
import type { Env, WorkerDeps } from './types.js';

function collectReferencedEvidence(
  allEvidence: EvidenceRecord[],
  referencedIds: string[],
  gtin: string
): EvidenceRecord[] {
  const idSet = new Set(referencedIds);
  // Also include product-level OFF evidence if present
  idSet.add(`ev-off-${gtin}`);
  return allEvidence.filter((e) => idSet.has(e.id));
}

export function createApp(deps: WorkerDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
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
    const observations = product
      ? data.observations.filter((o) => o.productId === product.id)
      : [];

    const evaluation = evaluateProduct({
      gtin: gtinCheck.gtin,
      data,
      personalDecisions: decisions,
      evaluationDate: now().toISOString(),
      currentPack,
    });

    const evidence = collectReferencedEvidence(
      data.evidence,
      evaluation.evidenceIds,
      gtinCheck.gtin
    );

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
        { error: 'validation_error', message: 'Ungültige Scan-Anfrage.', issues: parsedBody.error.issues },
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
      if (existing.result_json) {
        try {
          return c.json(JSON.parse(existing.result_json) as ScanJobResponse, 200);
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

    // Targeted Open Food Facts API v3 lookup ONLY when GTIN is unknown locally
    if (!product) {
      const offClient = new OpenFoodFactsClient(
        c.env.OFF_API_BASE_URL || 'https://world.openfoodfacts.org',
        c.env.OFF_USER_AGENT || 'impact-scan/0.1 (private grocery lookup)',
        fetchFn,
        now
      );
      const offRes = await offClient.fetchProduct(gtinCheck.gtin);

      if (offRes.status === 'found') {
        catalogLookupStatus = 'off_hit';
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
        catalogLookupStatus = 'off_not_found';
      } else {
        // Rate limited or transient error: keep job queued for later retry (A04)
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
          errorCode:
            offRes.status === 'rate_limited' ? 'off_rate_limited' : offRes.errorCode,
          retryAfterSeconds: offRes.retryAfterSeconds,
          updatedAt: nowIso,
        };
        await repo.finishScanJob({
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

    // Save pack-specific manual mark observation if provided and product exists
    let currentPack: CurrentPackContext | null = null;
    if (parsedMark?.ok) {
      const matchingActors = data.actors.filter(
        (a) => a.externalIds.health_mark === parsedMark!.mark.normalized
      );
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

    if (catalogLookupStatus === 'off_not_found') {
      evaluation.primaryReason = 'Produkt weder im Bestand noch bei Open Food Facts gefunden.';
      if (!evaluation.gaps.includes('Kein Eintrag bei Open Food Facts (HTTP 404).')) {
        evaluation.gaps.push('Kein Eintrag bei Open Food Facts (HTTP 404).');
      }
    }

    const evidence = collectReferencedEvidence(
      data.evidence,
      evaluation.evidenceIds,
      gtinCheck.gtin
    );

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
    const [meta, data] = await Promise.all([
      repo.getSnapshotMetaRow(),
      repo.loadFullSnapshotData(),
    ]);
    const sha256 = await computeSnapshotDataHash(data);
    return c.json({
      version: meta.version,
      publishedAt: meta.publishedAt,
      ruleVersion: meta.ruleVersion,
      sha256,
      counts: {
        products: data.products.length,
        observations: data.observations.length,
        actors: data.actors.length,
        events: data.events.length,
        evidence: data.evidence.length,
      },
    });
  });

  // Full verified snapshot with SHA-256 checksum & ETag support
  app.get('/api/snapshot', async (c) => {
    const repo = new ImpactScanRepository(c.env.DB);
    const [meta, data] = await Promise.all([
      repo.getSnapshotMetaRow(),
      repo.loadFullSnapshotData(),
    ]);
    const sha256 = await computeSnapshotDataHash(data);
    const etag = `"${meta.version}-${sha256.slice(0, 16)}"`;

    if (c.req.header('If-None-Match') === etag) {
      return c.body(null, 304, { ETag: etag });
    }

    const payload: SnapshotPayload = {
      meta: {
        version: meta.version,
        publishedAt: meta.publishedAt,
        ruleVersion: meta.ruleVersion,
        sha256,
        counts: {
          products: data.products.length,
          observations: data.observations.length,
          actors: data.actors.length,
          events: data.events.length,
          evidence: data.evidence.length,
        },
      },
      data,
    };

    return c.json(payload, 200, {
      ETag: etag,
      'Cache-Control': 'no-cache',
    });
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
        { error: 'validation_error', message: 'Ungültige persönliche Regel.', issues: parsed.error.issues },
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
