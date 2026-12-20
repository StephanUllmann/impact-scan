import type { OcrJobResponse } from '@impact-scan/shared';
import {
  getPendingOcrImage,
  hasOpenOcr,
  updateScanEntry,
  type LocalOcrState,
  type LocalScanEntry,
} from '../storage/db.js';
import { AccessExpiredError, ApiError, ImpactScanApiClient } from './api.js';
import { generateScanId } from './scanId.js';

async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return await blob.arrayBuffer();
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Bild konnte nicht gelesen werden.'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Attaches a cropped label photo to a specific scan entry.
 * - Stores image temporarily ONLY while the OCR job is open (deleted after completion or discard).
 * - Never blocks barcode scanning; if offline or deferred, resumes on next sync.
 */
export async function submitLabelPhotoForScan(params: {
  scanId: string;
  imageBlob: Blob;
  apiClient: ImpactScanApiClient;
  isOnline: boolean;
  now?: () => Date;
}): Promise<{ entry: LocalScanEntry; authRequired: boolean }> {
  const now = params.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const requestId = generateScanId();
  const bytes = await blobToArrayBuffer(params.imageBlob);

  const initialOcr: LocalOcrState = {
    requestId,
    state: params.isOnline ? 'uploading' : 'pending_upload',
    analysis: null,
    errorCode: null,
    message: params.isOnline
      ? 'Etikettenausschnitt wird ausgewertet …'
      : 'Etikettenfoto für später gespeichert – wird online ausgewertet.',
    attempts: 0,
    nextRetryAt: null,
    updatedAt: nowIso,
  };

  const savedEntry = await updateScanEntry(
    params.scanId,
    (current) => ({
      ...current,
      ocr: initialOcr,
      updatedAt: nowIso,
    }),
    {
      requestId,
      bytes,
      mimeType: params.imageBlob.type || 'image/jpeg',
      createdAt: nowIso,
    }
  );
  if (!savedEntry) throw new Error('Scan-Eintrag nicht gefunden.');

  if (!params.isOnline) {
    return { entry: savedEntry, authRequired: false };
  }

  return await uploadSingleOcrJob(savedEntry, params.apiClient, now, 'ui');
}

export async function uploadSingleOcrJob(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date,
  mode: 'ui' | 'background'
): Promise<{ entry: LocalScanEntry; authRequired: boolean }> {
  const ocr = entry.ocr;
  if (!ocr) return { entry, authRequired: false };

  const nowDate = now();
  const updatedAt = nowDate.toISOString();
  const attempts = ocr.attempts + 1;
  const retryAt = (seconds: number) => new Date(nowDate.getTime() + seconds * 1000).toISOString();

  type Outcome = Pick<LocalOcrState, 'state' | 'message' | 'errorCode'> &
    Partial<Pick<LocalOcrState, 'analysis' | 'nextRetryAt'>>;
  const finish = async (change: Outcome) => {
    const saved = await updateScanEntry(entry.id, (current) => {
      if (!hasOpenOcr(current) || current.ocr?.requestId !== ocr.requestId) return current;
      if (current.ocr.attempts >= attempts && change.state !== 'proposal_ready') return current;
      return {
        ...current,
        updatedAt,
        ocr: { ...current.ocr, attempts, nextRetryAt: null, updatedAt, ...change },
      };
    });
    return { entry: saved ?? entry, authRequired: saved?.ocr?.state === 'auth_required' };
  };

  try {
    let serverRes: OcrJobResponse | null = null;
    // A03 recovery: check if a previous upload already completed on the server before re-sending image
    if (ocr.attempts > 0) {
      try {
        const known = await apiClient.getScanOcrStatus(entry.id, ocr.requestId);
        if (known.status === 'failed') {
          return finish({ state: 'error', errorCode: known.errorCode, message: known.message });
        }
        if (known.status === 'completed' || known.status === 'processing') {
          serverRes = known;
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    }

    if (!serverRes) {
      const pendingImg = await getPendingOcrImage(ocr.requestId);
      if (!pendingImg) {
        return finish({
          state: 'error',
          errorCode: 'local_image_missing',
          message:
            'Etikettenfoto nicht mehr lokal vorhanden. Nummer manuell eingeben oder neu aufnehmen.',
        });
      }

      serverRes = await apiClient.submitScanOcr({
        scanId: entry.id,
        requestId: ocr.requestId,
        gtin: entry.gtin,
        imageBlob: new Blob([pendingImg.bytes], { type: pendingImg.mimeType }),
        mode,
      });
    }

    if (serverRes.status === 'completed') {
      return finish({
        state: 'proposal_ready',
        analysis: serverRes.analysis,
        errorCode: null,
        message: serverRes.message ?? serverRes.analysis?.summaryMessage ?? null,
      });
    }
    return finish({
      state: 'retry_scheduled',
      errorCode: serverRes.errorCode ?? 'ocr_deferred',
      message:
        serverRes.message ??
        'Etiketten-OCR vorübergehend verschoben – wird automatisch erneut versucht.',
      nextRetryAt: retryAt(serverRes.retryAfterSeconds ?? 60),
    });
  } catch (err) {
    if (err instanceof AccessExpiredError) {
      return finish({
        state: 'auth_required',
        errorCode: 'access_session_expired',
        message: err.message,
      });
    }
    if (
      err instanceof ApiError &&
      (err.status < 500 || err.code === 'ocr_not_configured' || err.status === 502)
    ) {
      return finish({ state: 'error', errorCode: err.code, message: err.message });
    }
    return finish({
      state: 'pending_upload',
      errorCode: 'network_error',
      message: 'Verbindung unterbrochen – Etikettenfoto wird bei Netz erneut ausgewertet.',
      nextRetryAt: retryAt(Math.min(900, 15 * 2 ** Math.min(attempts - 1, 6))),
    });
  }
}

export async function dismissOcrProposalForScan(params: {
  scanId: string;
  now?: () => Date;
}): Promise<LocalScanEntry | null> {
  const updatedAt = (params.now?.() ?? new Date()).toISOString();
  return updateScanEntry(params.scanId, (current) => ({
    ...current,
    updatedAt,
    ocr: current.ocr ? { ...current.ocr, state: 'dismissed', nextRetryAt: null, updatedAt } : null,
  }));
}
