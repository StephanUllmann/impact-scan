import { parseHealthMark } from '@impact-scan/shared';
import {
  getActiveSnapshot,
  getRuleProfile,
  getScanEntry,
  hasOpenScan,
  listLocalDecisions,
  updateScanEntry,
  type LocalScanEntry,
  type PendingObservationAction,
} from '../storage/db.js';
import { AccessExpiredError, ImpactScanApiClient } from './api.js';
import { localResult, reevaluateHistoryLocally, syncSnapshotFromServer } from './snapshotSync.js';

/**
 * Confirms or corrects the health mark for ONE specific scan/pack only (A08 isolation).
 * Never alters any other pack observation or history entry of the same GTIN.
 */
export async function confirmPackMarkForScan(params: {
  scanId: string;
  rawMark: string;
  readMethod: 'ocr' | 'manual_mark';
  ocrRequestId?: string | null;
  note?: string | null;
  apiClient: ImpactScanApiClient;
  isOnline: boolean;
  now?: () => Date;
}): Promise<{ entry: LocalScanEntry; authRequired: boolean }> {
  const now = params.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const parsed = parseHealthMark(params.rawMark);
  if (!parsed.ok) {
    throw new Error(parsed.reason);
  }

  const [snapshot, ruleProfile, decisions] = await Promise.all([
    getActiveSnapshot(),
    getRuleProfile(),
    listLocalDecisions(),
  ]);

  const updatedLocal = await updateScanEntry(params.scanId, (entry) => {
    const proposalId = entry.ocr?.state === 'proposal_ready' ? entry.ocr.requestId : null;
    if (
      params.readMethod === 'ocr' &&
      (!proposalId || (params.ocrRequestId && params.ocrRequestId !== proposalId))
    ) {
      throw new Error('Der OCR-Vorschlag ist nicht mehr aktuell.');
    }
    const localRes = snapshot
      ? localResult(snapshot, entry.gtin, parsed.mark.raw, nowIso, ruleProfile, decisions)
      : { evaluation: entry.evaluation, evidence: entry.evidence };
    const action: PendingObservationAction = {
      revision: crypto.randomUUID(),
      action: 'confirm',
      rawMark: parsed.mark.raw,
      readMethod: params.readMethod,
      ocrRequestId:
        params.readMethod === 'ocr' || params.ocrRequestId === proposalId ? proposalId : null,
      note: params.note ?? null,
      updatedAt: nowIso,
    };
    return {
      ...entry,
      ...localRes,
      originalScan: hasOpenScan(entry)
        ? (entry.originalScan ?? { rawMark: entry.rawMark, readMethod: entry.readMethod })
        : undefined,
      rawMark: parsed.mark.raw,
      readMethod: params.readMethod,
      ocr: entry.ocr
        ? { ...entry.ocr, state: 'confirmed', nextRetryAt: null, updatedAt: nowIso }
        : null,
      pendingObservationAction: action,
      updatedAt: nowIso,
    };
  });
  if (!updatedLocal) throw new Error('Scan-Eintrag nicht gefunden.');

  if (!params.isOnline) {
    return { entry: updatedLocal, authRequired: false };
  }

  const syncRes = await syncPendingObservation(updatedLocal, params.apiClient, now);
  if (syncRes.synced) {
    try {
      await syncSnapshotFromServer(params.apiClient, now);
      await reevaluateHistoryLocally(now);
    } catch {
      // Local entry already has the confirmed mark and evaluation
    }
  }
  return {
    entry: (await getScanEntry(updatedLocal.id)) ?? syncRes.entry,
    authRequired: syncRes.authRequired,
  };
}

// Serialize writes for the same pack across foreground edits and background sync.
// Read again when a queued write starts, since another edit may have replaced it.
const writes = new Map<string, Promise<void>>();

export async function syncPendingObservation(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date
) {
  const previous = writes.get(entry.id) ?? Promise.resolve();
  const task = previous.then(async () => {
    const current = await getScanEntry(entry.id);
    if (!current) return { entry, synced: false, authRequired: false };
    return flushObservation(current, apiClient, now);
  });
  const done = task.then(
    () => {},
    () => {}
  );
  writes.set(entry.id, done);
  try {
    return await task;
  } finally {
    if (writes.get(entry.id) === done) writes.delete(entry.id);
  }
}

async function flushObservation(
  entry: LocalScanEntry,
  apiClient: ImpactScanApiClient,
  now: () => Date
): Promise<{ entry: LocalScanEntry; synced: boolean; authRequired: boolean }> {
  const action = entry.pendingObservationAction;
  if (!action || hasOpenScan(entry)) return { entry, synced: false, authRequired: false };
  const nowIso = now().toISOString();

  try {
    await apiClient.confirmScanObservation(entry.id, {
      gtin: entry.gtin,
      action: action.action,
      rawMark: action.rawMark,
      readMethod: action.readMethod,
      ocrRequestId: action.ocrRequestId,
      note: action.note,
    });

    const cleared = await updateScanEntry(entry.id, (current) => {
      const pending = current.pendingObservationAction;
      if (!pending || pending.revision !== action.revision) return current;
      return { ...current, pendingObservationAction: null, updatedAt: nowIso };
    });
    return { entry: cleared ?? entry, synced: true, authRequired: false };
  } catch (err) {
    if (err instanceof AccessExpiredError) {
      return { entry, synced: false, authRequired: true };
    }
    return { entry, synced: false, authRequired: false };
  }
}
