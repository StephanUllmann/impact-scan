import type { User } from '@impact-scan/shared';
import { claimDevice, listDecisionChanges, reconcileDecisions } from '../storage/db.js';
import { AccessExpiredError, ApiError, type ImpactScanApiClient } from './api.js';

async function flush(api: ImpactScanApiClient): Promise<User> {
  const user = await api.getMe();
  if (!(await claimDevice(user.id))) {
    throw new AccessExpiredError('Auf diesem Gerät liegen noch Daten einer anderen Person.');
  }
  const sent = new Map<string, string>();
  for (const { id, revision, decision } of await listDecisionChanges(user.id)) {
    if (decision) {
      await api.upsertDecision(user.id, id, decision);
    } else {
      try {
        await api.deleteDecision(user.id, id);
      } catch (err) {
        // A previous DELETE may have succeeded before the connection dropped.
        if (!(err instanceof ApiError && err.status === 404 && err.code === 'not_found')) throw err;
      }
    }
    sent.set(id, revision);
  }
  await reconcileDecisions(user.id, await api.listDecisions(user.id), sent);
  return user;
}

// Serialize startup, foreground and user edits. Each run reads the newest persisted revisions.
let previous: Promise<unknown> = Promise.resolve();
export function syncDecisions(api: ImpactScanApiClient): Promise<User> {
  const task = previous.then(() => flush(api));
  previous = task.catch(() => {});
  return task;
}
