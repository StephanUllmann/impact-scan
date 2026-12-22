import { catalogState, type ReadMethod, type User } from '@impact-scan/shared';
import {
  createOrReusePendingScan,
  getActiveSnapshot,
  getRuleProfile,
  getScanEntry,
  hasOpenOcr,
  hasOpenScan,
  hasPendingWork,
  listLocalDecisions,
  listScanHistory,
  saveScanEntry,
  updateScanEntry,
  type LocalScanEntry,
} from '../storage/db.js';
import { generateScanId } from './scanId.js';
import { uploadSingleOcrJob } from './ocrSync.js';
import { syncPendingObservation } from './observationSync.js';
import {
  localResult,
  provisionalEvaluation,
  reevaluateHistoryLocally,
  syncSnapshotFromServer,
} from './snapshotSync.js';
import { syncDecisions } from './decisionSync.js';
import { AccessExpiredError, ApiError, ImpactScanApiClient } from './api.js';

export { submitLabelPhotoForScan, dismissOcrProposalForScan } from './ocrSync.js';
export { confirmPackMarkForScan } from './observationSync.js';
export { reevaluateHistoryLocally, syncSnapshotFromServer } from './snapshotSync.js';

export interface SyncReport {
  snapshotUpdated: boolean;
  snapshotVersion: string | null;
  flushedCount: number;
  pendingCount: number;
  authRequired: boolean;
  /** Null if the server could not confirm who is signed in. */
  user: User | null;
  errorMessage: string | null;
}

export async function performScan(params: {
  gtin: string;
  rawMark?: string | null;
  readMethod?: ReadMethod;
  /** The person whose data the calling tab shows. */
  owner: string | null;
  apiClient: ImpactScanApiClient;
  isOnline: boolean;
  /** Called when a stored answer can be shown while the server still checks. */
  onPreview?: (entry: LocalScanEntry) => void;
  now?: () => Date;
}): Promise<{ entry: LocalScanEntry; reused: boolean; authRequired: boolean }> {
  const now = params.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const rawMark = params.rawMark?.trim() || null;
  const readMethod: ReadMethod = rawMark ? 'manual_mark' : (params.readMethod ?? 'barcode_only');

  const [snapshot, decisions, ruleProfile] = await Promise.all([
    getActiveSnapshot(),
    listLocalDecisions(),
    getRuleProfile(),
  ]);

  const localProduct = snapshot?.data.products.find((p) => p.gtin === params.gtin) ?? null;

  const state = snapshot
    ? catalogState(snapshot.data, params.gtin, localProduct, Date.parse(nowIso))
    : 'due';
  const resolved = state !== 'due' && !rawMark;
  const preview =
    snapshot && (localProduct || state === 'miss')
      ? localResult(snapshot, params.gtin, rawMark, nowIso, ruleProfile, decisions)
      : { evaluation: null, evidence: [] };

  const pendingDraft: LocalScanEntry = {
    id: generateScanId(),
    gtin: params.gtin,
    scannedAt: nowIso,
    rawMark,
    readMethod,
    syncState: resolved ? 'local_resolved' : params.isOnline ? 'syncing' : 'pending_upload',
    productName: localProduct?.name ?? null,
    ...preview,
    catalogLookupStatus:
      state === 'miss' ? 'off_not_found' : localProduct ? 'local_hit' : 'skipped',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: nowIso,
  };

  if (resolved) {
    await saveScanEntry(pendingDraft, params.owner);
    return { entry: pendingDraft, reused: false, authRequired: false };
  }

  const { entry, reused } = await createOrReusePendingScan(pendingDraft, params.owner);
  if (!params.isOnline || reused) {
    return { entry, reused, authRequired: entry.syncState === 'auth_required' };
  }

  if (entry.evaluation) params.onPreview?.(entry);
  const submitted = await uploadSingleScan(entry, params.apiClient, now);
  if (submitted.needSnapshotRefresh) {
    try {
      await syncSnapshotFromServer(params.apiClient, now);
      await reevaluateHistoryLocally(now);
    } catch (err) {
      // The confirmed scan survives a failed refresh. Startup sync will retry the snapshot.
      if (err instanceof AccessExpiredError) submitted.authRequired = true;
    }
  }
  return {
    entry: (await getScanEntry(entry.id)) ?? submitted.entry,
    reused,
    authRequired: submitted.authRequired,
  };
}

async function submitOrRecover(entry: LocalScanEntry, apiClient: ImpactScanApiClient) {
  if (entry.attempts > 0 && entry.syncState === 'pending_upload') {
    try {
      const known = await apiClient.getScanStatus(entry.id);
      if (known.status === 'completed' || known.status === 'processing') return known;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
  }
  const original = entry.originalScan ?? entry;
  return apiClient.submitScan({
    id: entry.id,
    gtin: entry.gtin,
    scannedAt: entry.scannedAt,
    rawMark: original.rawMark,
    readMethod: original.readMethod,
  });
}

type ScanUpload = { entry: LocalScanEntry; authRequired: boolean; needSnapshotRefresh: boolean };

const runningUploads = new Map<string, Promise<ScanUpload>>();

/** A scan and a background sync can pick the same entry. Both then share one request. */
function uploadSingleScan(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date
): Promise<ScanUpload> {
  const running = runningUploads.get(entry.id);
  if (running) return running;
  const upload = uploadCurrentScan(entry, apiClient, now).finally(() =>
    runningUploads.delete(entry.id)
  );
  runningUploads.set(entry.id, upload);
  return upload;
}

async function uploadCurrentScan(
  listed: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date
): Promise<ScanUpload> {
  // The caller's copy may be older than an upload that has finished since.
  const entry = await getScanEntry(listed.id);
  // A person switch may have cleared the queue while another scan was uploading.
  if (!entry) return { entry: listed, authRequired: false, needSnapshotRefresh: false };
  if (!hasOpenScan(entry)) return { entry, authRequired: false, needSnapshotRefresh: false };
  const nowDate = now();
  const nowIso = nowDate.toISOString();

  // Merge only catalog fields. OCR and manual edits can finish during the request.
  const saveCatalogResult = async (result: LocalScanEntry) => {
    const saved = await updateScanEntry(entry.id, (current) => {
      if (!hasOpenScan(current) || current.attempts !== entry.attempts) return current;
      return {
        ...current,
        syncState: result.syncState,
        catalogLookupStatus: result.catalogLookupStatus,
        productName: result.productName,
        attempts: result.attempts,
        nextRetryAt: result.nextRetryAt,
        lastError: result.lastError,
        updatedAt: result.updatedAt,
        originalScan: result.syncState === 'synced' ? undefined : current.originalScan,
        ...(current.rawMark === entry.rawMark && result.syncState === 'synced'
          ? { evaluation: result.evaluation, evidence: result.evidence }
          : {}),
      };
    });
    return saved ?? entry;
  };

  try {
    const serverRes = await submitOrRecover(entry, apiClient);
    if (serverRes.status === 'completed') {
      const [snapshot, profile, decisions] = await Promise.all([
        getActiveSnapshot(),
        getRuleProfile(),
        listLocalDecisions(),
      ]);
      const known = snapshot?.data.products.some((p) => p.gtin === entry.gtin);
      const result =
        snapshot && known
          ? localResult(snapshot, entry.gtin, entry.rawMark, nowIso, profile, decisions)
          : {
              evaluation: provisionalEvaluation(serverRes.evaluation, profile, decisions),
              evidence: serverRes.evidence,
            };
      const updated: LocalScanEntry = {
        ...entry,
        syncState: 'synced',
        productName: serverRes.product?.name ?? entry.productName,
        ...result,
        catalogLookupStatus: serverRes.catalogLookupStatus,
        attempts: entry.attempts + 1,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowIso,
      };
      const saved = await saveCatalogResult(updated);
      return {
        entry: saved,
        authRequired: false,
        needSnapshotRefresh:
          !known || serverRes.catalogLookupStatus !== 'local_hit' || entry.rawMark !== null,
      };
    }

    // Server queued/deferred (e.g. OFF rate limit 429 or transient error — A04)
    const delaySec = serverRes.retryAfterSeconds ?? 60;
    const nextRetryAt = new Date(nowDate.getTime() + delaySec * 1000).toISOString();
    const updated: LocalScanEntry = {
      ...entry,
      syncState: 'retry_scheduled',
      catalogLookupStatus: serverRes.catalogLookupStatus,
      attempts: entry.attempts + 1,
      nextRetryAt,
      lastError: serverRes.errorCode ?? 'off_deferred',
      updatedAt: nowIso,
    };
    const saved = await saveCatalogResult(updated);
    return { entry: saved, authRequired: false, needSnapshotRefresh: false };
  } catch (err) {
    if (err instanceof AccessExpiredError) {
      // Preserve scan locally and flag auth required (A03)
      const updated: LocalScanEntry = {
        ...entry,
        syncState: 'auth_required',
        lastError: err.message,
        updatedAt: nowIso,
      };
      const saved = await saveCatalogResult(updated);
      return { entry: saved, authRequired: true, needSnapshotRefresh: false };
    }

    // Network interruption or transient error: exponential backoff up to 15 min
    const nextAttempts = entry.attempts + 1;
    const backoffSeconds = Math.min(900, 15 * Math.pow(2, Math.min(nextAttempts - 1, 6)));
    const nextRetryAt = new Date(nowDate.getTime() + backoffSeconds * 1000).toISOString();
    const updated: LocalScanEntry = {
      ...entry,
      syncState: 'pending_upload',
      attempts: nextAttempts,
      nextRetryAt,
      lastError: err instanceof Error ? err.message : 'Verbindung unterbrochen',
      updatedAt: nowIso,
    };
    const saved = await saveCatalogResult(updated);
    return { entry: saved, authRequired: false, needSnapshotRefresh: false };
  }
}

/**
 * Resumes pending/retryable/auth-blocked scans and refreshes the offline snapshot.
 * Called on app startup, visibilitychange (foreground), and online event.
 */
export async function runFullSync(params: {
  apiClient: ImpactScanApiClient;
  forceRetry?: boolean;
  now?: () => Date;
}): Promise<SyncReport> {
  const now = params.now ?? (() => new Date());
  const nowMs = now().getTime();
  let snapshotUpdated = false;
  let snapshotVersion: string | null = (await getActiveSnapshot())?.meta.version ?? null;
  let flushedCount = 0;
  let authRequired = false;
  let user: User | null = null;
  let errorMessage: string | null = null;

  try {
    const snapRes = await syncSnapshotFromServer(params.apiClient, now);
    snapshotUpdated = snapRes.updated;
    snapshotVersion = snapRes.version;
  } catch (err) {
    if (err instanceof AccessExpiredError) {
      authRequired = true;
      errorMessage = err.message;
    } else {
      errorMessage = err instanceof Error ? err.message : 'Abgleich fehlgeschlagen.';
    }
  }

  // Decision changes are independent of whether the catalog changed or passed validation.
  if (!authRequired) {
    try {
      user = await syncDecisions(params.apiClient);
    } catch (err) {
      authRequired = err instanceof AccessExpiredError;
      errorMessage ??= err instanceof Error ? err.message : 'Regelabgleich fehlgeschlagen.';
    }
  }

  if (!authRequired) {
    const history = await listScanHistory();

    const uploadable = history.filter((item) => {
      if (!hasOpenScan(item)) return false;
      if (params.forceRetry) return true;
      if (!item.nextRetryAt) return true;
      return Date.parse(item.nextRetryAt) <= nowMs;
    });

    let needRefreshAfterScans = false;
    if ((await getActiveSnapshot())?.data.catalogChecks?.some((c) => c.scope === 'food')) {
      try {
        await params.apiClient.retryCatalog();
        needRefreshAfterScans = true;
      } catch (err) {
        authRequired = err instanceof AccessExpiredError;
        errorMessage ??= 'Frühere Kataloganfragen werden beim nächsten Abgleich nachgeholt.';
      }
    }
    for (const item of uploadable) {
      const res = await uploadSingleScan(item, params.apiClient, now);
      if (res.authRequired) {
        authRequired = true;
        errorMessage = res.entry.lastError;
        break;
      }
      if (res.entry.syncState === 'synced') {
        flushedCount++;
        if (res.needSnapshotRefresh) needRefreshAfterScans = true;
      }
    }

    if (needRefreshAfterScans && !authRequired) {
      try {
        const snapRes = await syncSnapshotFromServer(params.apiClient, now);
        snapshotUpdated = snapshotUpdated || snapRes.updated;
        snapshotVersion = snapRes.version;
      } catch {
        // Keep previously installed valid snapshot
      }
    }

    // Resume pending / retryable / auth-blocked OCR label photos
    if (!authRequired) {
      const currentHistory = await listScanHistory();
      const ocrJobs = currentHistory.filter((item) => {
        const ocr = item.ocr;
        if (!ocr || !hasOpenOcr(item)) return false;
        if (params.forceRetry) return true;
        if (!ocr.nextRetryAt) return true;
        return Date.parse(ocr.nextRetryAt) <= nowMs;
      });

      for (const item of ocrJobs) {
        const res = await uploadSingleOcrJob(item, params.apiClient, now, 'background');
        if (res.authRequired) {
          authRequired = true;
          errorMessage = res.entry.ocr?.message ?? errorMessage;
          break;
        }
        if (res.entry.ocr?.state === 'proposal_ready') {
          flushedCount++;
        }
      }
    }

    // Flush any offline-confirmed pack observations (PATCH /api/scans/:id/observation)
    if (!authRequired) {
      const currentHistory = await listScanHistory();
      const obsPending = currentHistory.filter((item) => Boolean(item.pendingObservationAction));
      let obsUpdated = false;
      for (const item of obsPending) {
        const res = await syncPendingObservation(item, params.apiClient, now);
        if (res.authRequired) {
          authRequired = true;
          break;
        }
        if (res.synced) {
          flushedCount++;
          obsUpdated = true;
        }
      }
      if (obsUpdated && !authRequired) {
        try {
          const snapRes = await syncSnapshotFromServer(params.apiClient, now);
          snapshotUpdated = snapshotUpdated || snapRes.updated;
          snapshotVersion = snapRes.version;
        } catch {
          // Keep previously installed valid snapshot
        }
      }
    }
  }

  // Re-evaluate local history items against the latest snapshot & personal rules so UI stays consistent
  await reevaluateHistoryLocally(now);

  const latestHistory = await listScanHistory();
  const pendingCount = latestHistory.filter(hasPendingWork).length;

  return {
    snapshotUpdated,
    snapshotVersion,
    flushedCount,
    pendingCount,
    authRequired,
    user,
    errorMessage,
  };
}
