import {
  DEFAULT_RULE_PROFILE,
  evaluateProduct,
  personalStatus,
  type EvaluationResult,
  catalogState,
  parseHealthMark,
  type CurrentPackContext,
  collectEvidence,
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
  getScanEntry,
  saveScanEntry,
  type LocalScanEntry,
} from '../storage/db.js';
import { syncDecisions } from './decisionSync.js';
import { AccessExpiredError, ApiError, ImpactScanApiClient } from './api.js';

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

function buildCurrentPackFromMark(rawMark: string | null): CurrentPackContext | null {
  if (!rawMark || !rawMark.trim()) return null;
  const parsed = parseHealthMark(rawMark);
  if (!parsed.ok) return null;
  return {
    rawMark: parsed.mark.raw,
    normalizedMark: parsed.mark.normalized,
  };
}

function localResult(
  snapshot: SnapshotPayload, gtin: string, rawMark: string | null, evaluationDate: string,
  ruleProfile: RuleProfile, personalDecisions: PersonalDecision[]
) {
  const evaluation = evaluateProduct({
    gtin, data: snapshot.data, ruleProfile, personalDecisions, evaluationDate,
    currentPack: buildCurrentPackFromMark(rawMark),
  });
  const evidence = collectEvidence(snapshot.data.evidence, evaluation.evidenceIds);
  return { evaluation, evidence };
}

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

  const state = snapshot
    ? catalogState(snapshot.data, params.gtin, localProduct, Date.parse(nowIso))
    : 'due';
  const resolved = state !== 'due' && !rawMark;
  const preview = snapshot && (localProduct || state === 'miss')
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
    catalogLookupStatus: state === 'miss' ? 'off_not_found' : localProduct ? 'local_hit' : 'skipped',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: nowIso,
  };

  if (resolved) {
    await saveScanEntry(pendingDraft);
    return { entry: pendingDraft, reused: false, authRequired: false };
  }

  const { entry, reused } = await createOrReusePendingScan(pendingDraft);
  if (!params.isOnline || reused) {
    return { entry, reused, authRequired: entry.syncState === 'auth_required' };
  }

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
  return apiClient.submitScan({
    id: entry.id, gtin: entry.gtin, scannedAt: entry.scannedAt,
    rawMark: entry.rawMark, readMethod: entry.readMethod,
  });
}

// Before the first snapshot, a server answer can use a different profile. Do not
// present that verdict as a local evaluation while waiting for the source data.
function provisionalEvaluation(
  evaluation: EvaluationResult | null, profile: RuleProfile, decisions: PersonalDecision[]
): EvaluationResult | null {
  if (!evaluation) return null;
  const { gtin, checkedScope, automaticStatus } = evaluation;
  const compatible = evaluation.ruleVersion === profile.ruleVersion &&
    profile.violationLookbackMonths === DEFAULT_RULE_PROFILE.violationLookbackMonths &&
    checkedScope.length === profile.activeCriteria.length &&
    profile.activeCriteria.every(c => checkedScope.includes(c)) &&
    automaticStatus !== 'avoid' && !profile.excludedActorIds.length && !profile.donationExclusions.length &&
    !decisions.some(d => d.decisionKind === 'exclusion_actor' || d.decisionKind === 'exclusion_donation');
  if (compatible) return { ...evaluation, ...personalStatus(gtin, automaticStatus, decisions) };
  const reason = 'Lokale Regeln werden nach dem nächsten Datenabgleich ausgewertet.';
  return {
    ...evaluation,
    automaticStatus: 'unknown',
    ...personalStatus(gtin, 'unknown', decisions),
    primaryReason: reason,
    checkedScope: [], hits: [], gaps: Array.from(new Set([reason, ...evaluation.gaps])),
    staleLastCheckedAt: null, stalePriorStatus: null,
  };
}

async function uploadSingleScan(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date
): Promise<{ entry: LocalScanEntry; authRequired: boolean; needSnapshotRefresh: boolean }> {
  const nowDate = now();
  const nowIso = nowDate.toISOString();

  try {
    const serverRes = await submitOrRecover(entry, apiClient);
    if (serverRes.status === 'completed') {
      const [snapshot, profile, decisions] = await Promise.all([
        getActiveSnapshot(), getRuleProfile(), listLocalDecisions(),
      ]);
      const known = snapshot?.data.products.some(p => p.gtin === entry.gtin);
      const result = snapshot && known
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
      await saveScanEntry(updated);
      return {
        entry: updated,
        authRequired: false,
        needSnapshotRefresh: !known || serverRes.catalogLookupStatus !== 'local_hit' || entry.rawMark !== null,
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

  // Decision changes are independent of whether the catalog changed or passed validation.
  if (!authRequired) {
    try {
      await syncDecisions(params.apiClient);
    } catch (err) {
      authRequired = err instanceof AccessExpiredError;
      errorMessage ??= err instanceof Error ? err.message : 'Regelabgleich fehlgeschlagen.';
    }
  }

  if (!authRequired) {
    const history = await listScanHistory();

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

  const evalDate = now().toISOString();

  for (const item of history) {
    if (
      item.syncState !== 'local_resolved' &&
      item.syncState !== 'synced'
    ) {
      continue;
    }
    if (!snapshot) {
      const evaluation = provisionalEvaluation(item.evaluation, ruleProfile, decisions);
      await saveScanEntry({ ...item, evaluation });
      continue;
    }
    const product = snapshot.data.products.find(p => p.gtin === item.gtin);
    const result = localResult(snapshot, item.gtin, item.rawMark, evalDate, ruleProfile, decisions);
    await saveScanEntry({
      ...item,
      productName: product?.name ?? item.productName,
      ...result,
    });
  }
}
