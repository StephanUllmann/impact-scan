import type { Hono } from 'hono';
import {
  ActorResearchRequestSchema,
  collectEvidence,
  DipImportBatchRequestSchema,
  DocumentExtractionRequestSchema,
  evaluateProduct,
  PrtrImportBatchRequestSchema,
  StatementReviewRequestSchema,
  validateGtin,
  VerifiedIncidentBatchRequestSchema,
  type DocumentExtractionResponse,
  type ResearchJob,
} from '@impact-scan/shared';
import { parseVertexConfig } from '../ai/vertexAuth.js';
import { VertexDocumentExtractor } from '../ai/vertexDocumentExtractor.js';
import { AiUsageRepository } from '../db/aiUsage.js';
import { DocumentJobs } from '../db/documentJobs.js';
import { ReviewRepository } from '../db/reviewRepository.js';
import { SourceRepository } from '../db/sourceRepository.js';
import { ImportRepository } from '../db/importRepository.js';
import { ImpactScanRepository } from '../db/repository.js';
import { ResearchRepository } from '../db/researchRepository.js';
import { DipClient } from '../services/dipClient.js';
import { GleifClient } from '../services/gleifClient.js';
import { LobbyregisterClient } from '../services/lobbyregisterClient.js';
import { OpenFoodFactsClient } from '../services/openFoodFacts.js';
import { ProductResearchService } from '../services/productResearch.js';
import { WikidataClient } from '../services/wikidataClient.js';
import type { Env, WorkerDeps } from '../types.js';

function parseLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function sha256Text(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function registerResearchRoutes(app: Hono<{ Bindings: Env }>, deps: WorkerDeps = {}) {
  const fetchFn: typeof fetch = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? (() => new Date());

  let cachedDocExtractor: VertexDocumentExtractor | null = null;
  const resolveDocExtractor = (env: Env): VertexDocumentExtractor | null => {
    if (deps.vertexDocExtractor) return deps.vertexDocExtractor;
    const config = parseVertexConfig(env);
    if (!config) {
      cachedDocExtractor = null;
      return null;
    }
    const extractor = cachedDocExtractor;
    if (
      extractor &&
      (Object.keys(config) as (keyof typeof config)[]).every(
        (key) => extractor.config[key] === config[key]
      )
    ) {
      return extractor;
    }
    cachedDocExtractor = new VertexDocumentExtractor(config, fetchFn, now);
    return cachedDocExtractor;
  };

  // On-demand open-data + Gemini product/company research (Way A + Way B)
  app.post('/api/research/products/:gtin', async (c) => {
    const gtinCheck = validateGtin(c.req.param('gtin') ?? '');
    if (!gtinCheck.ok) {
      return c.json({ error: gtinCheck.code, message: gtinCheck.message }, 400);
    }

    let forceRefresh = false;
    try {
      const raw = (await c.req.json()) as { forceRefresh?: unknown } | null;
      if (raw && typeof raw.forceRefresh === 'boolean') {
        forceRefresh = raw.forceRefresh;
      }
    } catch {
      // Optional empty body is allowed
    }

    const repo = new ImpactScanRepository(c.env.DB);
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    let data = await repo.loadFullSnapshotData();
    let product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;
    let offBrandOwner: string | null = null;
    let offStores: string | null = null;

    if (!product || forceRefresh) {
      const wait = await repo.reserveOffRequest(nowDate.getTime());
      if (wait !== null) {
        if (!product) {
          c.header('Retry-After', String(wait));
          return c.json(
            {
              error: 'off_rate_limited',
              message:
                'Open Food Facts ist vorübergehend gedrosselt. Bitte später erneut versuchen.',
              retryAfterSeconds: wait,
            },
            429
          );
        }
      } else {
        const offRes = await new OpenFoodFactsClient(
          c.env.OFF_API_BASE_URL || 'https://world.openfoodfacts.org',
          c.env.OFF_USER_AGENT || 'impact-scan/0.4 (private grocery lookup)',
          fetchFn
        ).fetchProduct(gtinCheck.gtin);
        if (offRes.status === 'found') {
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
          await repo.saveCatalogMiss(gtinCheck.gtin, nowIso);
        } else {
          await repo.deferCatalogLookup(
            gtinCheck.gtin,
            new Date(nowDate.getTime() + offRes.retryAfterSeconds * 1000),
            offRes.status === 'rate_limited'
          );
          if (!product) {
            c.header('Retry-After', String(offRes.retryAfterSeconds));
            return c.json(
              {
                error: offRes.status === 'rate_limited' ? 'off_rate_limited' : offRes.errorCode,
                message: 'Open Food Facts ist vorübergehend nicht erreichbar oder gedrosselt.',
                retryAfterSeconds: offRes.retryAfterSeconds,
              },
              offRes.status === 'rate_limited' ? 429 : 503
            );
          }
        }
      }
    }

    if (!product) {
      return c.json(
        {
          error: 'product_not_found',
          message: 'Produkt weder im Bestand noch bei Open Food Facts gefunden.',
        },
        404
      );
    }

    const researchService = new ProductResearchService(c.env, deps);
    const research = await researchService.researchProduct({
      product,
      brandOwnerHint: offBrandOwner,
      storesHint: offStores,
      forceRefresh,
    });

    const [updatedData, decisions, meta] = await Promise.all([
      repo.loadFullSnapshotData(),
      repo.listPersonalDecisions(),
      repo.getSnapshotMetaRow(),
    ]);
    const updatedProduct = updatedData.products.find((p) => p.gtin === gtinCheck.gtin) ?? product;
    const evaluation = evaluateProduct({
      gtin: gtinCheck.gtin,
      data: updatedData,
      personalDecisions: decisions,
      evaluationDate: now().toISOString(),
    });
    const evidence = collectEvidence(updatedData.evidence, evaluation.evidenceIds);

    return c.json(
      {
        gtin: gtinCheck.gtin,
        product: updatedProduct,
        evaluation,
        evidence,
        research,
        snapshotVersion: meta.version,
      },
      research.status === 'quota_exceeded' ? 429 : 200
    );
  });

  // Deduplicated actor research across Wikidata/Wikipedia, GLEIF, Lobbyregister, and DIP
  app.post('/api/research/actors/:actorId', async (c) => {
    const actorId = c.req.param('actorId').trim();
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = ActorResearchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige Recherche-Anfrage.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const researchRepo = new ResearchRepository(c.env.DB);
    const sources = new SourceRepository(c.env.DB);
    const actor = await researchRepo.getActor(actorId);
    if (!actor) {
      return c.json({ error: 'actor_not_found', message: 'Akteur nicht gefunden.' }, 404);
    }

    const req = parsed.data;
    const userAgent = c.env.OFF_USER_AGENT || 'impact-scan/0.3 (private grocery lookup)';
    const results: Array<{ scope: string; job: ResearchJob; details?: unknown }> = [];

    for (const scope of req.scopes) {
      const nowDate = now();
      const nowIso = nowDate.toISOString();
      const lockExpiresAt = new Date(nowDate.getTime() + 45_000).toISOString();

      const lock = await researchRepo.createOrLockResearchJob({
        actorId,
        scope,
        nowIso,
        lockExpiresAt,
        forceRefresh: req.forceRefresh,
      });

      if (lock.action === 'existing') {
        results.push({
          scope,
          job: {
            id: lock.row.id,
            actorId: lock.row.actor_id,
            scope: lock.row.scope,
            status: lock.row.status,
            attempts: lock.row.attempts,
            sourceVersion: lock.row.source_version,
            resultSummary: lock.row.result_summary,
            errorCode: lock.row.error_code,
            retryAfterSeconds: lock.row.retry_after_seconds,
            updatedAt: lock.row.updated_at,
          },
        });
        continue;
      }

      if (scope === 'wikidata') {
        const qid = req.wikidataQid ?? actor.externalIds.wikidata_qid;
        if (!qid) {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'failed',
            sourceVersion: null,
            resultSummary: 'Keine Wikidata Q-ID für diesen Akteur hinterlegt.',
            resultPayload: null,
            errorCode: 'missing_wikidata_qid',
            retryAfterSeconds: null,
            nowIso: now().toISOString(),
          });
        } else {
          const client = new WikidataClient(
            c.env.WIKIDATA_API_BASE_URL || 'https://www.wikidata.org/w/api.php',
            c.env.DEWIKI_API_BASE_URL || 'https://de.wikipedia.org/w/api.php',
            userAgent,
            fetchFn,
            now
          );
          const wdRes = await client.fetchEntity(qid);
          const doneIso = now().toISOString();
          if (wdRes.status === 'found') {
            const pub = await sources.publishWikidataResearch({
              actor,
              entity: wdRes.entity,
              nowIso: doneIso,
            });
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'completed',
              sourceVersion: `rev-${wdRes.entity.revisionId}`,
              resultSummary: `${pub.createdRelationships} Wikidata-Kandidaten (P176/P127/P749) gespeichert.`,
              resultPayload: wdRes.entity,
              errorCode: null,
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else if (wdRes.status === 'not_found') {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'failed',
              sourceVersion: null,
              resultSummary: `Wikidata-Eintrag ${qid} nicht gefunden.`,
              resultPayload: null,
              errorCode: 'wikidata_not_found',
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'queued',
              sourceVersion: null,
              resultSummary: 'Wikidata vorübergehend nicht erreichbar – später erneut versuchen.',
              resultPayload: null,
              errorCode:
                wdRes.status === 'rate_limited' ? 'wikidata_rate_limited' : wdRes.errorCode,
              retryAfterSeconds: wdRes.retryAfterSeconds,
              nowIso: doneIso,
            });
          }
        }
      } else if (scope === 'gleif') {
        const lei = req.lei ?? actor.externalIds.lei;
        if (!lei) {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'failed',
            sourceVersion: null,
            resultSummary: 'Keine LEI-Kennung für diesen Akteur hinterlegt.',
            resultPayload: null,
            errorCode: 'missing_lei',
            retryAfterSeconds: null,
            nowIso: now().toISOString(),
          });
        } else {
          const client = new GleifClient(
            c.env.GLEIF_API_BASE_URL || 'https://api.gleif.org/api/v1',
            userAgent,
            fetchFn,
            now
          );
          const gleifRes = await client.fetchConsolidation(lei);
          const doneIso = now().toISOString();
          if (gleifRes.status === 'found') {
            const pub = await sources.publishGleifResearch({
              actor,
              lei: gleifRes.lei,
              records: gleifRes.records,
              nowIso: doneIso,
            });
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'completed',
              sourceVersion: `lei-${gleifRes.lei}`,
              resultSummary: `${pub.savedRelationships} GLEIF-Konsolidierung(en) übernommen.`,
              resultPayload: gleifRes.records,
              errorCode: null,
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else if (gleifRes.status === 'not_found') {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'failed',
              sourceVersion: null,
              resultSummary: `LEI ${lei} bei GLEIF nicht gefunden.`,
              resultPayload: null,
              errorCode: 'gleif_not_found',
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'queued',
              sourceVersion: null,
              resultSummary: 'GLEIF vorübergehend nicht erreichbar.',
              resultPayload: null,
              errorCode:
                gleifRes.status === 'rate_limited' ? 'gleif_rate_limited' : gleifRes.errorCode,
              retryAfterSeconds: gleifRes.retryAfterSeconds,
              nowIso: doneIso,
            });
          }
        }
      } else if (scope === 'lobbyregister') {
        const regNum = req.lobbyregisterNumber ?? actor.externalIds.lobbyregister_number;
        const entryId = req.lobbyregisterEntryId ?? actor.externalIds.lobbyregister_entry_id;
        if (!regNum) {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'failed',
            sourceVersion: null,
            resultSummary: 'Keine Lobbyregister-Nummer (z. B. R002156) hinterlegt.',
            resultPayload: null,
            errorCode: 'missing_lobbyregister_number',
            retryAfterSeconds: null,
            nowIso: now().toISOString(),
          });
        } else {
          const client = new LobbyregisterClient(
            c.env.LOBBYREGISTER_BASE_URL || 'https://www.lobbyregister.bundestag.de',
            c.env.LOBBYREGISTER_API_KEY ?? null,
            userAgent,
            fetchFn,
            now
          );
          const lobbyRes = await client.fetchEntry(regNum, entryId);
          const doneIso = now().toISOString();
          if (lobbyRes.status === 'found') {
            await sources.publishLobbyregisterResearch({
              actor,
              entry: lobbyRes.entry,
              nowIso: doneIso,
            });
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'completed',
              sourceVersion: `${lobbyRes.entry.registerNumber}-v${lobbyRes.entry.version}`,
              resultSummary: `Lobbyregister ${lobbyRes.entry.registerNumber} (v${lobbyRes.entry.version}, ${
                lobbyRes.entry.active ? 'aktiv' : 'inaktiv'
              }) aktualisiert.`,
              resultPayload: lobbyRes.entry,
              errorCode: null,
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else if (lobbyRes.status === 'not_found') {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'failed',
              sourceVersion: null,
              resultSummary: `Lobbyregister-Eintrag ${regNum} nicht gefunden.`,
              resultPayload: null,
              errorCode: 'lobbyregister_not_found',
              retryAfterSeconds: null,
              nowIso: doneIso,
            });
          } else {
            await researchRepo.finishResearchJob({
              id: lock.row.id,
              attempt: lock.row.attempts,
              status: 'queued',
              sourceVersion: null,
              resultSummary: 'Lobbyregister vorübergehend nicht erreichbar.',
              resultPayload: null,
              errorCode:
                lobbyRes.status === 'rate_limited'
                  ? 'lobbyregister_rate_limited'
                  : lobbyRes.errorCode,
              retryAfterSeconds: lobbyRes.retryAfterSeconds,
              nowIso: doneIso,
            });
          }
        }
      } else if (scope === 'dip_donations') {
        const client = new DipClient(
          c.env.DIP_API_KEY ?? null,
          c.env.DIP_API_BASE_URL || 'https://search.dip.bundestag.de/api/v1',
          userAgent,
          fetchFn
        );
        const dipRes = await client.searchDonationDocuments({ query: actor.name, limit: 10 });
        const doneIso = now().toISOString();
        if (dipRes.status === 'not_configured') {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'failed',
            sourceVersion: null,
            resultSummary:
              'DIP_API_KEY nicht konfiguriert. Strukturierte DIP-Importe über /api/imports/dip-donations bleiben nutzbar.',
            resultPayload: null,
            errorCode: 'dip_not_configured',
            retryAfterSeconds: null,
            nowIso: doneIso,
          });
        } else if (dipRes.status === 'found') {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'completed',
            sourceVersion: `dip-${doneIso.slice(0, 10)}`,
            resultSummary: `${dipRes.documents.length} DIP-Drucksache(n) zur Prüfung gefunden.`,
            resultPayload: dipRes.documents,
            errorCode: null,
            retryAfterSeconds: null,
            nowIso: doneIso,
          });
        } else {
          await researchRepo.finishResearchJob({
            id: lock.row.id,
            attempt: lock.row.attempts,
            status: 'queued',
            sourceVersion: null,
            resultSummary: 'DIP-API vorübergehend nicht erreichbar.',
            resultPayload: null,
            errorCode: dipRes.status === 'rate_limited' ? 'dip_rate_limited' : dipRes.errorCode,
            retryAfterSeconds: dipRes.retryAfterSeconds,
            nowIso: doneIso,
          });
        }
      }

      const updatedJob = await researchRepo.getResearchJob(lock.row.id);
      if (updatedJob) {
        results.push({ scope, job: updatedJob });
      }
    }

    const repo = new ImpactScanRepository(c.env.DB);
    const meta = await repo.getSnapshotMetaRow();
    return c.json({ actorId, snapshotVersion: meta.version, jobs: results }, 200);
  });

  app.get('/api/research/jobs', async (c) => {
    const actorId = c.req.query('actorId')?.trim() || undefined;
    const repo = new ResearchRepository(c.env.DB);
    const jobs = await repo.listResearchJobs(actorId);
    return c.json({ jobs }, 200);
  });

  app.get('/api/research/jobs/:id', async (c) => {
    const id = c.req.param('id').trim();
    const repo = new ResearchRepository(c.env.DB);
    const job = await repo.getResearchJob(id);
    if (!job) {
      return c.json(
        { error: 'research_job_not_found', message: 'Recherche-Auftrag nicht gefunden.' },
        404
      );
    }
    return c.json({ job }, 200);
  });

  app.get('/api/imports', async (c) => {
    const repo = new ImportRepository(c.env.DB);
    const runs = await repo.listImportRuns(50);
    return c.json({ runs }, 200);
  });

  // Versioned, validated Bundestag DIP corporate donation batch import (A15/A16)
  app.post('/api/imports/dip-donations', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = DipImportBatchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültiger DIP-Import.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const repo = new ImportRepository(c.env.DB);
    const result = await repo.publishDipDonationBatch({
      batch: parsed.data,
      nowIso: now().toISOString(),
    });
    if (!result.ok) {
      return c.json(
        {
          error: 'import_rejected',
          message: result.errors.join(' '),
          importRunId: result.importRunId,
        },
        422
      );
    }

    const snap = await new ImpactScanRepository(c.env.DB).getSnapshotMetaRow();
    return c.json({ ...result, snapshotVersion: snap.version }, 200);
  });

  // Versioned, validated UBA PRTR / thru.de neutral environmental release import
  app.post('/api/imports/prtr', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = PrtrImportBatchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültiger PRTR-Import.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const repo = new ImportRepository(c.env.DB);
    const result = await repo.publishPrtrBatch({
      batch: parsed.data,
      nowIso: now().toISOString(),
    });
    if (!result.ok) {
      return c.json(
        {
          error: 'import_rejected',
          message: result.errors.join(' '),
          importRunId: result.importRunId,
        },
        422
      );
    }

    const snap = await new ImpactScanRepository(c.env.DB).getSnapshotMetaRow();
    return c.json({ ...result, snapshotVersion: snap.version }, 200);
  });

  // Versioned, validated verified environmental/labor incidents (authority decisions / court rulings)
  app.post('/api/imports/incidents', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = VerifiedIncidentBatchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültiger Einzelnachweis-Import.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const repo = new ImportRepository(c.env.DB);
    const result = await repo.publishVerifiedIncidents({
      batch: parsed.data,
      nowIso: now().toISOString(),
    });
    if (!result.ok) {
      return c.json(
        {
          error: 'import_rejected',
          message: result.errors.join(' '),
          importRunId: result.importRunId,
        },
        422
      );
    }

    const snap = await new ImpactScanRepository(c.env.DB).getSnapshotMetaRow();
    return c.json({ ...result, snapshotVersion: snap.version }, 200);
  });

  // Optional Vertex AI candidate extraction for explicitly approved documents only
  app.post('/api/research/extract-document', async (c) => {
    const extractor = resolveDocExtractor(c.env);
    if (!extractor) {
      return c.json(
        {
          error: 'doc_extraction_not_configured',
          message:
            'Vertex AI Dokumentextraktion ist nicht konfiguriert. Strukturierte Importe bleiben ohne KI nutzbar.',
        },
        503
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = DocumentExtractionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige Dokumentextraktions-Anfrage.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const req = parsed.data;
    const contentSha256 = await sha256Text(
      `${req.documentType}|${req.sourceName}|${req.documentReference}|${req.textExcerpt}`
    );
    const repo = new DocumentJobs(c.env.DB);
    const aiUsage = new AiUsageRepository(c.env.DB);
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const lockExpiresAt = new Date(
      nowDate.getTime() + 15_000 + extractor.config.bgTimeoutMs
    ).toISOString();

    const lock = await repo.createOrLockDocExtractionJob({
      requestId: req.requestId,
      documentType: req.documentType,
      contentSha256,
      actorId: req.actorId ?? null,
      nowIso,
      lockExpiresAt,
    });

    if (lock.action === 'existing') {
      const existing = lock.row;
      if (
        existing.document_type !== req.documentType ||
        existing.content_sha256 !== contentSha256
      ) {
        return c.json(
          {
            error: 'doc_extraction_conflict',
            message: 'Diese Auftrags-ID gehört zu einem anderen Dokumentauszug.',
          },
          409
        );
      }
      if (existing.result_json) {
        try {
          const cached = JSON.parse(existing.result_json) as DocumentExtractionResponse;
          return c.json(cached, existing.status === 'completed' ? 200 : 202);
        } catch {
          // Fall through
        }
      }
      const pending: DocumentExtractionResponse = {
        requestId: existing.request_id,
        status: existing.status,
        candidates: [],
        documentWarnings: [],
        requiresManualConfirmation: true,
        errorCode: existing.error_code,
        message: null,
        retryAfterSeconds: existing.retry_after_seconds,
        updatedAt: existing.updated_at,
      };
      return c.json(pending, 202);
    }

    // Reserve separate `document_extraction` daily quota atomically BEFORE calling Vertex AI
    const docDailyLimit = parseLimit(c.env.AI_DOC_DAILY_LIMIT, 20);
    const slot = await aiUsage.reserveDailySlot('document_extraction', docDailyLimit, nowDate);
    if (!slot.allowed) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId: req.requestId,
        scanId: null,
        model: extractor.config.ocrModel,
        location: extractor.config.location,
        status: 'quota_exceeded',
        attempt: lock.row.attempts,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: 0,
        errorCode: 'doc_quota_exceeded',
        nowIso,
      });

      const deferred: DocumentExtractionResponse = {
        requestId: req.requestId,
        status: 'queued',
        candidates: [],
        documentWarnings: [],
        requiresManualConfirmation: true,
        errorCode: 'doc_quota_exceeded',
        message: 'Tageskontingent für Dokumentextraktion ausgeschöpft.',
        retryAfterSeconds: slot.retryAfterSeconds,
        updatedAt: nowIso,
      };
      await repo.finishDocExtractionJob({
        requestId: req.requestId,
        attempt: lock.row.attempts,
        status: 'queued',
        result: deferred,
        errorCode: 'doc_quota_exceeded',
        retryAfterSeconds: slot.retryAfterSeconds,
        nowIso,
      });
      return c.json(deferred, 202);
    }

    const extRes = await extractor.extractFromApprovedDocument({
      documentType: req.documentType,
      sourceName: req.sourceName,
      documentReference: req.documentReference,
      textExcerpt: req.textExcerpt,
    });
    const finishedIso = now().toISOString();

    if (!extRes.ok) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId: req.requestId,
        scanId: null,
        model: extractor.config.ocrModel,
        location: extractor.config.location,
        status: extRes.errorCode === 'vertex_timeout' ? 'timeout' : 'failed',
        attempt: lock.row.attempts,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: extRes.latencyMs,
        errorCode: extRes.errorCode,
        nowIso: finishedIso,
      });

      const jobStatus = extRes.retryable ? 'queued' : 'failed';
      const failedRes: DocumentExtractionResponse = {
        requestId: req.requestId,
        status: jobStatus,
        candidates: [],
        documentWarnings: [],
        requiresManualConfirmation: true,
        errorCode: extRes.errorCode,
        message: extRes.message,
        retryAfterSeconds: extRes.retryAfterSeconds,
        updatedAt: finishedIso,
      };
      await repo.finishDocExtractionJob({
        requestId: req.requestId,
        attempt: lock.row.attempts,
        status: jobStatus,
        result: failedRes,
        errorCode: extRes.errorCode,
        retryAfterSeconds: extRes.retryAfterSeconds,
        nowIso: finishedIso,
      });
      return c.json(failedRes, extRes.retryable ? 202 : 502);
    }

    await aiUsage.recordAttempt({
      id: crypto.randomUUID(),
      usageDate: slot.usageDate,
      feature: 'document_extraction',
      requestId: req.requestId,
      scanId: null,
      model: extRes.usage.model,
      location: extractor.config.location,
      status: 'succeeded',
      attempt: lock.row.attempts,
      promptTokens: extRes.usage.promptTokens,
      outputTokens: extRes.usage.outputTokens,
      thoughtsTokens: extRes.usage.thoughtsTokens,
      estimatedCostMicroUsd: extRes.usage.estimatedCostMicroUsd,
      latencyMs: extRes.usage.latencyMs,
      errorCode: null,
      nowIso: finishedIso,
    });

    const response: DocumentExtractionResponse = {
      requestId: req.requestId,
      status: 'completed',
      candidates: extRes.output.candidates,
      documentWarnings: extRes.output.documentWarnings,
      requiresManualConfirmation: true,
      errorCode: null,
      message: `${extRes.output.candidates.length} Kandidat(en) mit Fundstelle extrahiert – manuelle Belegprüfung erforderlich.`,
      retryAfterSeconds: null,
      updatedAt: finishedIso,
    };
    await repo.finishDocExtractionJob({
      requestId: req.requestId,
      attempt: lock.row.attempts,
      status: 'completed',
      result: response,
      errorCode: null,
      retryAfterSeconds: null,
      nowIso: finishedIso,
    });

    return c.json(response, 200);
  });

  // Review queue for open candidates & conflicting/disputed statements
  app.get('/api/review/pending', async (c) => {
    const repo = new ReviewRepository(c.env.DB);
    const items = await repo.listPendingReviewItems();
    return c.json({ items }, 200);
  });

  app.post('/api/review/statements', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsed = StatementReviewRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige Prüfungsaktion.',
          issues: parsed.error.issues,
        },
        400
      );
    }

    const repo = new ReviewRepository(c.env.DB);
    const res = await repo.reviewStatement({
      req: parsed.data,
      nowIso: now().toISOString(),
    });
    if (!res.ok) {
      const status = res.errorCode === 'not_found' ? 404 : 422;
      return c.json({ error: res.errorCode, message: res.message }, status);
    }

    const snap = await new ImpactScanRepository(c.env.DB).getSnapshotMetaRow();
    return c.json(
      { ok: true, newEvidenceId: res.newEvidenceId, snapshotVersion: snap.version },
      200
    );
  });
}
