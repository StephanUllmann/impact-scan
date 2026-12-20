import { getLocalDb, reconcileDecisions } from '../storage/db.js';
import { ApiError, type ImpactScanApiClient } from './api.js';

async function flush(api: ImpactScanApiClient) {
  const db = await getLocalDb();
  const sent = new Map<string, string>();
  for (const { id, revision, decision } of await db.getAll('decision_changes')) {
    if (decision) {
      await api.upsertDecision(id, decision);
    } else {
      try {
        await api.deleteDecision(id);
      } catch (err) {
        // A previous DELETE may have succeeded before the connection dropped.
        if (!(err instanceof ApiError && err.status === 404 && err.code === 'not_found')) throw err;
      }
    }
    sent.set(id, revision);
  }
  await reconcileDecisions(await api.listDecisions(), sent);
}

// Serialize startup, foreground and user edits. Each run reads the newest persisted revisions.
let previous = Promise.resolve();
export function syncDecisions(api: ImpactScanApiClient): Promise<void> {
  const task = previous.then(() => flush(api));
  previous = task.catch(() => {});
  return task;
}
