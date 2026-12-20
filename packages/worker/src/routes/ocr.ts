import type { Hono } from 'hono';
import {
  ConfirmScanObservationRequestSchema,
  collectEvidence,
  evaluateOcrResult,
  evaluateProduct,
  findActorsForHealthMark,
  parseHealthMark,
  validateGtin,
  type ConfirmScanObservationResponse,
  type CurrentPackContext,
  type OcrJobResponse,
  type ScanJobResponse,
} from '@impact-scan/shared';
import { parseVertexConfig } from '../ai/vertexAuth.js';
import { VertexOcrClient } from '../ai/vertexClient.js';
import { AiUsageRepository } from '../db/aiUsage.js';
import { ImpactScanRepository } from '../db/repository.js';
import type { Env, WorkerDeps } from '../types.js';

const MAX_IMAGE_BYTES = 1024 * 1024; // 1 MiB max compressed crop

function parseLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function detectImageMimeType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function registerOcrRoutes(app: Hono<{ Bindings: Env }>, deps: WorkerDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const now = deps.now ?? (() => new Date());

  const resolveVertexClient = (env: Env): VertexOcrClient | null => {
    if (deps.vertexOcrClient) return deps.vertexOcrClient;
    const config = parseVertexConfig(env);
    if (!config) return null;
    return new VertexOcrClient(config, fetchFn, now);
  };

  // Optional label photo OCR: bounded size, idempotent per requestId, atomic daily quota, never auto-confirms!
  app.post('/api/scans/:id/ocr', async (c) => {
    const scanId = c.req.param('id').trim();
    if (!scanId || scanId.length > 128) {
      return c.json({ error: 'invalid_scan_id', message: 'Ungültige Scan-ID.' }, 400);
    }

    const vertexClient = resolveVertexClient(c.env);
    if (!vertexClient) {
      return c.json(
        {
          error: 'ocr_not_configured',
          message:
            'Etiketten-OCR ist auf diesem Server nicht eingerichtet. Kennzeichen kann manuell eingegeben werden.',
        },
        503
      );
    }

    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json({ error: 'invalid_multipart', message: 'Ungültige Formulardaten.' }, 400);
    }

    const requestId = String(formData.get('requestId') ?? '').trim();
    if (requestId.length < 8 || requestId.length > 128) {
      return c.json(
        { error: 'invalid_request_id', message: 'Ungültige OCR-Auftrags-ID.' },
        400
      );
    }

    const rawGtin = String(formData.get('gtin') ?? '').trim();
    const gtinCheck = validateGtin(rawGtin);
    if (!gtinCheck.ok) {
      return c.json({ error: gtinCheck.code, message: gtinCheck.message }, 400);
    }

    const modeRaw = String(formData.get('mode') ?? 'ui').trim();
    const mode = modeRaw === 'background' ? 'background' : 'ui';

    const imageField = formData.get('image');
    if (!imageField || typeof imageField === 'string') {
      return c.json({ error: 'missing_image', message: 'Kein Etikettenbild übermittelt.' }, 400);
    }

    const arrayBuf = await imageField.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_IMAGE_BYTES) {
      return c.json(
        {
          error: 'invalid_image_size',
          message: 'Etikettenbild ist leer oder größer als 1 MB.',
        },
        400
      );
    }

    const imageBytes = new Uint8Array(arrayBuf);
    const detectedMime = detectImageMimeType(imageBytes);
    if (!detectedMime) {
      return c.json(
        {
          error: 'invalid_image_format',
          message: 'Nur JPEG-, PNG- oder WebP-Bilder werden unterstützt.',
        },
        400
      );
    }

    const imageSha256 = await sha256Hex(imageBytes);
    const repo = new ImpactScanRepository(c.env.DB);
    const aiUsage = new AiUsageRepository(c.env.DB);
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const lockExpiresAt = new Date(nowDate.getTime() + 35_000).toISOString();

    const lock = await repo.createOrLockOcrJob({
      requestId,
      scanId,
      gtin: gtinCheck.gtin,
      imageSha256,
      nowIso,
      lockExpiresAt,
    });

    if (lock.action === 'existing') {
      const existing = lock.row;
      if (
        existing.scan_id !== scanId ||
        existing.gtin !== gtinCheck.gtin ||
        existing.image_sha256 !== imageSha256
      ) {
        return c.json(
          {
            error: 'ocr_request_conflict',
            message: 'Diese OCR-Auftrags-ID gehört zu einem anderen Bild oder Scan.',
          },
          409
        );
      }

      if (existing.result_json) {
        try {
          const cached = JSON.parse(existing.result_json) as OcrJobResponse;
          return c.json(cached, existing.status === 'completed' ? 200 : 202);
        } catch {
          // Fall through
        }
      }

      const pending: OcrJobResponse = {
        requestId: existing.request_id,
        scanId: existing.scan_id,
        gtin: existing.gtin,
        status: existing.status,
        analysis: null,
        usage: null,
        errorCode: existing.error_code,
        message: null,
        retryAfterSeconds: existing.retry_after_seconds,
        updatedAt: existing.updated_at,
      };
      return c.json(pending, existing.status === 'processing' || existing.status === 'queued' ? 202 : 200);
    }

    // Reserve daily OCR slot atomically BEFORE contacting Vertex AI
    const ocrDailyLimit = parseLimit(c.env.AI_OCR_DAILY_LIMIT, 50);
    const slot = await aiUsage.reserveDailySlot('ocr', ocrDailyLimit, nowDate);
    if (!slot.allowed) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'ocr',
        requestId,
        scanId,
        model: vertexClient.config.ocrModel,
        location: vertexClient.config.location,
        status: 'quota_exceeded',
        attempt: lock.row.attempts,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: 0,
        errorCode: 'ocr_quota_exceeded',
        nowIso,
      });

      const deferred: OcrJobResponse = {
        requestId,
        scanId,
        gtin: gtinCheck.gtin,
        status: 'queued',
        analysis: null,
        usage: null,
        errorCode: 'ocr_quota_exceeded',
        message:
          'Tageskontingent für Etiketten-OCR ausgeschöpft – wird im nächsten Zeitraum nachgeholt oder manuell eingeben.',
        retryAfterSeconds: slot.retryAfterSeconds,
        updatedAt: nowIso,
      };

      await repo.finishOcrJob({
        requestId,
        attempt: lock.row.attempts,
        status: 'queued',
        result: deferred,
        errorCode: 'ocr_quota_exceeded',
        retryAfterSeconds: slot.retryAfterSeconds,
        nowIso,
      });
      return c.json(deferred, 202);
    }

    const ocrResult = await vertexClient.extractLabel(imageBytes, detectedMime, { mode });
    const finishedIso = now().toISOString();

    if (!ocrResult.ok) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'ocr',
        requestId,
        scanId,
        model: vertexClient.config.ocrModel,
        location: vertexClient.config.location,
        status: ocrResult.errorCode === 'vertex_timeout' ? 'timeout' : 'failed',
        attempt: lock.row.attempts,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: ocrResult.latencyMs,
        errorCode: ocrResult.errorCode,
        nowIso: finishedIso,
      });

      const jobStatus = ocrResult.retryable ? 'queued' : 'failed';
      const failedRes: OcrJobResponse = {
        requestId,
        scanId,
        gtin: gtinCheck.gtin,
        status: jobStatus,
        analysis: null,
        usage: null,
        errorCode: ocrResult.errorCode,
        message: ocrResult.message,
        retryAfterSeconds: ocrResult.retryAfterSeconds,
        updatedAt: finishedIso,
      };

      await repo.finishOcrJob({
        requestId,
        attempt: lock.row.attempts,
        status: jobStatus,
        result: failedRes,
        errorCode: ocrResult.errorCode,
        retryAfterSeconds: ocrResult.retryAfterSeconds,
        nowIso: finishedIso,
      });

      return c.json(failedRes, ocrResult.retryable ? 202 : 502);
    }

    // Deterministic candidate validation against D1 actors (never auto-confirms into pack_observations!)
    const snapshotData = await repo.loadFullSnapshotData();
    const analysis = evaluateOcrResult(ocrResult.extraction, snapshotData.actors);

    await aiUsage.recordAttempt({
      id: crypto.randomUUID(),
      usageDate: slot.usageDate,
      feature: 'ocr',
      requestId,
      scanId,
      model: ocrResult.usage.model,
      location: vertexClient.config.location,
      status: 'succeeded',
      attempt: lock.row.attempts,
      promptTokens: ocrResult.usage.promptTokens,
      outputTokens: ocrResult.usage.outputTokens,
      thoughtsTokens: ocrResult.usage.thoughtsTokens,
      estimatedCostMicroUsd: ocrResult.usage.estimatedCostMicroUsd,
      latencyMs: ocrResult.usage.latencyMs,
      errorCode: null,
      nowIso: finishedIso,
    });

    const response: OcrJobResponse = {
      requestId,
      scanId,
      gtin: gtinCheck.gtin,
      status: 'completed',
      analysis,
      usage: ocrResult.usage,
      errorCode: null,
      message: analysis.summaryMessage,
      retryAfterSeconds: null,
      updatedAt: finishedIso,
    };

    await repo.finishOcrJob({
      requestId,
      attempt: lock.row.attempts,
      status: 'completed',
      result: response,
      errorCode: null,
      retryAfterSeconds: null,
      nowIso: finishedIso,
    });

    return c.json(response, 200);
  });

  // Recover OCR job result after dropped connection or re-authentication (A03)
  app.get('/api/scans/:id/ocr/:requestId', async (c) => {
    const scanId = c.req.param('id').trim();
    const requestId = c.req.param('requestId').trim();
    const repo = new ImpactScanRepository(c.env.DB);
    const job = await repo.getOcrJob(requestId);
    if (!job || job.scan_id !== scanId) {
      return c.json({ error: 'ocr_job_not_found', message: 'OCR-Auftrag nicht gefunden.' }, 404);
    }

    if (job.result_json) {
      try {
        const parsed = JSON.parse(job.result_json) as OcrJobResponse;
        return c.json(parsed, job.status === 'completed' || job.status === 'failed' ? 200 : 202);
      } catch {
        // Fallback below
      }
    }

    const response: OcrJobResponse = {
      requestId: job.request_id,
      scanId: job.scan_id,
      gtin: job.gtin,
      status: job.status,
      analysis: null,
      usage: null,
      errorCode: job.error_code,
      message: null,
      retryAfterSeconds: job.retry_after_seconds,
      updatedAt: job.updated_at,
    };
    return c.json(response, job.status === 'completed' || job.status === 'failed' ? 200 : 202);
  });

  // Confirm, correct, or reject an observation ONLY for this specific scan/pack (A08 isolation)
  app.patch('/api/scans/:id/observation', async (c) => {
    const scanId = c.req.param('id').trim();
    if (!scanId || scanId.length > 128) {
      return c.json({ error: 'invalid_scan_id', message: 'Ungültige Scan-ID.' }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_json', message: 'Ungültiger JSON-Body.' }, 400);
    }

    const parsedBody = ConfirmScanObservationRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json(
        {
          error: 'validation_error',
          message: 'Ungültige Packungsangabe.',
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

    const repo = new ImpactScanRepository(c.env.DB);
    const aiUsage = new AiUsageRepository(c.env.DB);
    const nowIso = now().toISOString();

    let data = await repo.loadFullSnapshotData();
    const product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;

    let observationId: string | null = null;
    let currentPack: CurrentPackContext | null = null;
    let finalRawMark: string | null = null;
    let finalReadMethod: 'barcode_only' | 'manual_mark' | 'ocr' = 'barcode_only';

    if (req.action === 'confirm') {
      const rawMark = req.rawMark?.trim() ?? '';
      const parsedMark = parseHealthMark(rawMark);
      if (!parsedMark.ok) {
        return c.json({ error: 'invalid_health_mark', message: parsedMark.reason }, 400);
      }

      const matchingActors = findActorsForHealthMark(data.actors, parsedMark.mark);
      const resolvedActorId = matchingActors.length === 1 ? matchingActors[0]!.id : null;
      const ambiguousIds = matchingActors.length > 1 ? matchingActors.map((a) => a.id) : [];

      finalRawMark = parsedMark.mark.raw;
      finalReadMethod = req.readMethod;
      currentPack = {
        rawMark: parsedMark.mark.raw,
        normalizedMark: parsedMark.mark.normalized,
        resolvedActorId,
        ambiguousCandidateActorIds: ambiguousIds,
      };

      if (product) {
        observationId = await repo.saveManualPackObservation({
          scanId,
          productId: product.id,
          gtin: gtinCheck.gtin,
          observedAt: nowIso,
          mark: parsedMark.mark,
          resolvedActorId,
          ambiguousCandidateActorIds: ambiguousIds,
          nowIso,
          readMethod: req.readMethod,
          note: req.note ?? null,
        });
        data = await repo.loadFullSnapshotData();
      }

      if (req.ocrRequestId && resolvedActorId) {
        await aiUsage.markAssignmentConfirmed(req.ocrRequestId);
      }
    } else {
      observationId = await repo.rejectPackObservation(scanId, nowIso);
      if (observationId) {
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
    const evidence = collectEvidence(data.evidence, evaluation.evidenceIds);

    const existingJob = await repo.getScanJob(scanId);
    const scannedAt = existingJob?.scanned_at ?? nowIso;
    const catalogLookupStatus =
      existingJob?.catalog_lookup_status ?? (product ? 'local_hit' : 'skipped');

    const scanResponse: ScanJobResponse = {
      id: scanId,
      gtin: gtinCheck.gtin,
      rawMark: finalRawMark,
      scannedAt,
      status: 'completed',
      catalogLookupStatus,
      evaluation,
      product,
      evidence,
      errorCode: null,
      retryAfterSeconds: null,
      updatedAt: nowIso,
    };

    await repo.upsertConfirmedScanResult({
      scanId,
      gtin: gtinCheck.gtin,
      rawMark: finalRawMark,
      readMethod: finalReadMethod,
      scannedAt,
      result: scanResponse,
      nowIso,
    });

    const payload: ConfirmScanObservationResponse = {
      scan: scanResponse,
      observationId,
      action: req.action,
    };
    return c.json(payload, 200);
  });

  // AI usage & daily quota telemetry (tokens incl. reasoning, cost per successful assignment)
  app.get('/api/ai/usage', async (c) => {
    const vertexClient = resolveVertexClient(c.env);
    const aiUsage = new AiUsageRepository(c.env.DB);
    const today = now().toISOString().slice(0, 10);

    const summary = await aiUsage.getUsageSummary({
      today,
      ocrDailyLimit: parseLimit(c.env.AI_OCR_DAILY_LIMIT, 50),
      docDailyLimit: parseLimit(c.env.AI_DOC_DAILY_LIMIT, 20),
      configured: vertexClient !== null,
      model: vertexClient?.config.ocrModel ?? null,
      location: vertexClient?.config.location ?? null,
    });

    return c.json(summary, 200);
  });
}
