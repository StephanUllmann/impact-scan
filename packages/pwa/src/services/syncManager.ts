import {
  evaluateProduct,
  parseHealthMark,
  type CurrentPackContext,
  type EvidenceRecord,
  type PersonalDecision,
  type ReadMethod,
  type RuleProfile,
  type SnapshotPayload,
} from '@impact-scan/shared';
import {
  createOrReusePendingScan,
  getActiveSnapshot,
  getRuleProfile,
  installVerifiedSnapshot,
  listLocalDecisions,
  listScanHistory,
  saveLocalDecision,
  saveScanEntry,
  type LocalScanEntry,
} from '../storage/db.js';
import { AccessExpiredError, ImpactScanApiClient } from './api.js';

export interface SyncReport {
  snapshotUpdated: boolean;
  snapshotVersion: string | null;
  flushedCount: number;
  pendingCount: number;
  authRequired: boolean;
  errorMessage: string | null;
}

function generateScanId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `scan-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function collectEvidenceForEvaluation(
  snapshot: SnapshotPayload,
  evidenceIds: string[],
  gtin: string
): EvidenceRecord[] {
  const idSet = new Set(evidenceIds);
  idSet.add(`ev-off-${gtin}`);
  return snapshot.data.evidence.filter((e) => idSet.has(e.id));
}

function buildCurrentPackFromMark(rawMark: string | null): CurrentPackContext | null {
  if (!rawMark || !rawMark.trim()) return null;
  const parsed = parseHealthMark(rawMark);
  if (!parsed.ok) return null;
  return {
    rawMark: parsed.mark.raw,
    normalizedMark: parsed.mark.normalized,
  };
}

/**
 * Performs an immediate local-first scan.
 * - If the product is already in the verified local snapshot (and no new unrecorded manual mark is supplied),
 *   evaluates locally with ZERO network delay (A01).
 * - Otherwise persists a stable local scan job UUID BEFORE any network request so offline drops or
 *   Access session expiry never lose the scan (A02, A03).
 */
export async function performScan(params: {
  gtin: string;
  rawMark?: string | null;
  readMethod?: ReadMethod;
  apiClient: ImpactScanApiClient;
  isOnline: boolean;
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

  // Fast local path: product known locally AND no new manual mark to record on server
  if (snapshot && localProduct && !rawMark) {
    const evaluation = evaluateProduct({
      gtin: params.gtin,
      data: snapshot.data,
      ruleProfile,
      personalDecisions: decisions,
      evaluationDate: nowIso,
      currentPack: null,
    });
    const evidence = collectEvidenceForEvaluation(snapshot, evaluation.evidenceIds, params.gtin);

    const entry: LocalScanEntry = {
      id: generateScanId(),
      gtin: params.gtin,
      scannedAt: nowIso,
      rawMark: null,
      readMethod,
      syncState: 'local_resolved',
      productName: localProduct.name,
      evaluation,
      evidence,
      catalogLookupStatus: 'local_hit',
      attempts: 0,
      nextRetryAt: null,
      lastError: null,
      updatedAt: nowIso,
    };
    await saveScanEntry(entry);
    return { entry, reused: false, authRequired: false };
  }

  // Compute immediate local preview if product exists locally and user entered a pack mark
  const currentPack = buildCurrentPackFromMark(rawMark);
  const localPreviewEval =
    snapshot && localProduct
      ? evaluateProduct({
          gtin: params.gtin,
          data: snapshot.data,
          ruleProfile,
          personalDecisions: decisions,
          evaluationDate: nowIso,
          currentPack,
        })
      : null;

  const localPreviewEvidence =
    snapshot && localPreviewEval
      ? collectEvidenceForEvaluation(snapshot, localPreviewEval.evidenceIds, params.gtin)
      : [];

  // Persist local job BEFORE sending over network (with A02 duplicate suppression)
  const pendingDraft: LocalScanEntry = {
    id: generateScanId(),
    gtin: params.gtin,
    scannedAt: nowIso,
    rawMark,
    readMethod,
    syncState: params.isOnline ? 'syncing' : 'pending_upload',
    productName: localProduct?.name ?? null,
    evaluation: localPreviewEval,
    evidence: localPreviewEvidence,
    catalogLookupStatus: localProduct ? 'local_hit' : 'skipped',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: nowIso,
  };

  const { entry: savedEntry, reused } = await createOrReusePendingScan(pendingDraft);

  if (!params.isOnline) {
    return { entry: savedEntry, reused, authRequired: false };
  }

  // Attempt immediate online submission; never block or drop on failure
  const submitted = await uploadSingleScan(savedEntry, params.apiClient, ruleProfile, decisions, now);
  return {
    entry: submitted.entry,
    reused,
    authRequired: submitted.authRequired,
  };
}

async function uploadSingleScan(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  ruleProfile: RuleProfile,
  decisions: PersonalDecision[],
  now: () => Date
): Promise<{ entry: LocalScanEntry; authRequired: boolean; needSnapshotRefresh: boolean }> {
  const nowDate = now();
  const nowIso = nowDate.toISOString();

  try {
    const serverRes = await apiClient.submitScan({
      id: entry.id,
      gtin: entry.gtin,
      scannedAt: entry.scannedAt,
      rawMark: entry.rawMark,
      readMethod: entry.readMethod,
    });

    if (serverRes.status === 'completed') {
      // Re-evaluate against client's active ruleProfile if snapshot is present, or use server evaluation
      const updated: LocalScanEntry = {
        ...entry,
        syncState: 'synced',
        productName: serverRes.product?.name ?? entry.productName,
        evaluation: serverRes.evaluation,
        evidence: serverRes.evidence,
        catalogLookupStatus: serverRes.catalogLookupStatus,
        attempts: entry.attempts + 1,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowIso,
      };
      await saveScanEntry(updated);
      return {
        entry: updated,
        authRequired: false,
        needSnapshotRefresh: serverRes.catalogLookupStatus === 'off_hit' || entry.rawMark !== null,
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
    await saveScanEntry(updated);
    return { entry: updated, authRequired: false, needSnapshotRefresh: false };
  } catch (err) {
    if (err instanceof AccessExpiredError) {
      // Preserve scan locally and flag auth required (A03)
      const updated: LocalScanEntry = {
        ...entry,
        syncState: 'auth_required',
        lastError: err.message,
        updatedAt: nowIso,
      };
      await saveScanEntry(updated);
      return { entry: updated, authRequired: true, needSnapshotRefresh: false };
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
    await saveScanEntry(updated);
    return { entry: updated, authRequired: false, needSnapshotRefresh: false };
  }
}

export async function syncSnapshotFromServer(
  apiClient: ImpactScanApiClient,
  now: () => Date = () => new Date()
): Promise<{ updated: boolean; version: string | null }> {
  const current = await getActiveSnapshot();
  const remoteMeta = await apiClient.getSnapshotMeta();

  if (
    current &&
    current.meta.version === remoteMeta.version &&
    current.meta.sha256 === remoteMeta.sha256
  ) {
    return { updated: false, version: current.meta.version };
  }

  const fullPayload = await apiClient.getSnapshot();
  const installed = await installVerifiedSnapshot(fullPayload, now().toISOString());

  // Merge server-stored personal decisions without discarding local-only ones
  try {
    const serverDecisions = await apiClient.listDecisions();
    const localDecisions = await listLocalDecisions();
    const localMap = new Map(localDecisions.map((d) => [d.id, d]));

    for (const remoteDec of serverDecisions) {
      const localDec = localMap.get(remoteDec.id);
      if (!localDec || remoteDec.updatedAt > localDec.updatedAt) {
        await saveLocalDecision(remoteDec);
      }
    }
  } catch {
    // Non-fatal: keep local personal decisions intact
  }

  return { updated: true, version: installed.meta.version };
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

  if (!authRequired) {
    const [history, ruleProfile, decisions] = await Promise.all([
      listScanHistory(),
      getRuleProfile(),
      listLocalDecisions(),
    ]);

    const uploadable = history.filter((item) => {
      if (
        item.syncState !== 'pending_upload' &&
        item.syncState !== 'retry_scheduled' &&
        item.syncState !== 'auth_required' &&
        item.syncState !== 'syncing'
      ) {
        return false;
      }
      if (params.forceRetry) return true;
      if (!item.nextRetryAt) return true;
      return Date.parse(item.nextRetryAt) <= nowMs;
    });

    let needRefreshAfterScans = false;
    for (const item of uploadable) {
      const res = await uploadSingleScan(item, params.apiClient, ruleProfile, decisions, now);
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
  }

  // Re-evaluate local history items against the latest snapshot & personal rules so UI stays consistent
  await reevaluateHistoryLocally(now);

  const latestHistory = await listScanHistory();
  const pendingCount = latestHistory.filter(
    (h) =>
      h.syncState === 'pending_upload' ||
      h.syncState === 'retry_scheduled' ||
      h.syncState === 'auth_required' ||
      h.syncState === 'syncing'
  ).length;

  return {
    snapshotUpdated,
    snapshotVersion,
    flushedCount,
    pendingCount,
    authRequired,
    errorMessage,
  };
}

/**
 * Re-evaluates all completed/local history entries locally against the active snapshot,
 * active rule profile, and personal decisions (A11, A12, A17).
 */
export async function reevaluateHistoryLocally(
  now: () => Date = () => new Date()
): Promise<void> {
  const [snapshot, ruleProfile, decisions, history] = await Promise.all([
    getActiveSnapshot(),
    getRuleProfile(),
    listLocalDecisions(),
    listScanHistory(),
  ]);

  if (!snapshot) return;
  const evalDate = now().toISOString();

  for (const item of history) {
    if (
      item.syncState !== 'local_resolved' &&
      item.syncState !== 'synced'
    ) {
      continue;
    }
    const product = snapshot.data.products.find((p) => p.gtin === item.gtin);
    if (!product && item.catalogLookupStatus === 'off_not_found') {
      continue;
    }
    const evaluation = evaluateProduct({
      gtin: item.gtin,
      data: snapshot.data,
      ruleProfile,
      personalDecisions: decisions,
      evaluationDate: evalDate,
      currentPack: buildCurrentPackFromMark(item.rawMark),
    });
    const evidence = collectEvidenceForEvaluation(snapshot, evaluation.evidenceIds, item.gtin);
    await saveScanEntry({
      ...item,
      productName: product?.name ?? item.productName,
      evaluation,
      evidence,
    });
  }
}
