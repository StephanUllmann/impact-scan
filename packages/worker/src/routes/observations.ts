import type { Hono } from 'hono';
import {
  ConfirmScanObservationRequestSchema,
  collectEvidence,
  evaluateProduct,
  findActorsForHealthMark,
  parseHealthMark,
  validateGtin,
  type ConfirmScanObservationResponse,
  type CurrentPackContext,
  type ScanJobResponse,
} from '@impact-scan/shared';
import { AiUsageRepository } from '../db/aiUsage.js';
import { ImpactScanRepository } from '../db/repository.js';
import type { Env } from '../types.js';

export function registerObservationRoutes(app: Hono<{ Bindings: Env }>, now: () => Date) {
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

    if (req.ocrRequestId) {
      const ocr = await repo.getOcrJob(req.ocrRequestId);
      if (
        !ocr ||
        ocr.scan_id !== scanId ||
        ocr.gtin !== gtinCheck.gtin ||
        ocr.status !== 'completed'
      ) {
        return c.json({ error: 'ocr_request_conflict' }, 409);
      }
    }

    const parsedMark = req.action === 'confirm' ? parseHealthMark(req.rawMark ?? '') : null;
    if (parsedMark && !parsedMark.ok) {
      return c.json({ error: 'invalid_health_mark', message: parsedMark.reason }, 400);
    }

    let data = await repo.loadFullSnapshotData();
    const product = data.products.find((p) => p.gtin === gtinCheck.gtin) ?? null;

    // A snapshot hit can be local-only. Bind the ID before writing any observations.
    const existingJob = await repo.getOrCreateLocalScan(
      scanId,
      gtinCheck.gtin,
      nowIso,
      Boolean(product)
    );
    if (existingJob.gtin !== gtinCheck.gtin) {
      return c.json({ error: 'scan_id_conflict' }, 409);
    }
    if (existingJob.status !== 'completed') {
      return c.json({ error: 'scan_pending', message: 'Produktrecherche noch offen.' }, 409);
    }

    let observationId: string | null = null;
    let currentPack: CurrentPackContext | null = null;
    let finalRawMark: string | null = null;
    let finalReadMethod: 'barcode_only' | 'manual_mark' | 'ocr' = 'barcode_only';

    if (parsedMark) {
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

    const scanResponse: ScanJobResponse = {
      id: scanId,
      gtin: gtinCheck.gtin,
      rawMark: finalRawMark,
      scannedAt: existingJob.scanned_at,
      status: 'completed',
      catalogLookupStatus: existingJob.catalog_lookup_status,
      evaluation,
      product,
      evidence,
      errorCode: null,
      retryAfterSeconds: null,
      updatedAt: nowIso,
    };

    await repo.updateConfirmedScanResult({
      scanId,
      gtin: gtinCheck.gtin,
      rawMark: finalRawMark,
      readMethod: finalReadMethod,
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
}
