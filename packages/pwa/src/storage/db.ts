import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_RULE_PROFILE,
  SnapshotPayloadSchema,
  computeSnapshotDataHash,
  type EvaluationResult,
  type EvidenceRecord,
  type OcrAnalysisResult,
  type PersonalDecision,
  type ReadMethod,
  DEFAULT_TOPICS,
  topicCriterion,
  type RuleProfile,
  type SnapshotPayload,
} from '@impact-scan/shared';

export type ScanSyncState =
  | 'local_resolved'
  | 'pending_upload'
  | 'syncing'
  | 'synced'
  | 'auth_required'
  | 'retry_scheduled'
  | 'error';

export type LocalOcrSyncState =
  | 'pending_upload'
  | 'uploading'
  | 'retry_scheduled'
  | 'auth_required'
  | 'proposal_ready'
  | 'confirmed'
  | 'dismissed'
  | 'error';

export interface LocalOcrState {
  requestId: string;
  state: LocalOcrSyncState;
  analysis: OcrAnalysisResult | null;
  errorCode: string | null;
  message: string | null;
  attempts: number;
  nextRetryAt: string | null;
  updatedAt: string;
}

export interface PendingObservationAction {
  revision: string;
  action: 'confirm' | 'reject';
  rawMark: string | null;
  readMethod: 'ocr' | 'manual_mark';
  ocrRequestId: string | null;
  note: string | null;
  updatedAt: string;
}

export interface PendingOcrImageRecord {
  requestId: string;
  scanId: string;
  gtin: string;
  bytes: ArrayBuffer;
  mimeType: string;
  createdAt: string;
}

export interface LocalScanEntry {
  id: string; // Stable client-generated UUID (Auftrags-ID)
  gtin: string;
  scannedAt: string;
  rawMark: string | null;
  readMethod: ReadMethod;
  syncState: ScanSyncState;
  revisions?: {
    changedAt: string;
    status: EvaluationResult['effectiveStatus'];
    reason: string;
    productName: string | null;
  }[];
  productName: string | null;
  evaluation: EvaluationResult | null;
  evidence: EvidenceRecord[];
  catalogLookupStatus: 'local_hit' | 'off_hit' | 'off_not_found' | 'off_deferred' | 'skipped';
  attempts: number;
  nextRetryAt: string | null;
  lastError: string | null;
  updatedAt: string;
  ocr?: LocalOcrState | null;
  // Corrections must not change the idempotent payload of an unfinished scan.
  originalScan?: Pick<LocalScanEntry, 'rawMark' | 'readMethod'>;
  pendingObservationAction?: PendingObservationAction | null;
}

interface ImpactScanDbSchema extends DBSchema {
  meta: {
    key: string;
    value: { key: string; value: unknown };
  };
  snapshots: {
    key: string;
    value: SnapshotPayload;
  };
  scan_history: {
    key: string;
    value: LocalScanEntry;
    indexes: { 'by-scannedAt': string; 'by-gtin': string };
  };
  decision_changes: {
    key: string;
    value: { id: string; revision: string; decision: PersonalDecision | null };
  };
  personal_decisions: {
    key: string;
    value: PersonalDecision;
  };
  pending_ocr_images: {
    key: string;
    value: PendingOcrImageRecord;
  };
}

export class StorageWriteError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'StorageWriteError';
  }
}

export class SnapshotIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotIntegrityError';
  }
}

/** The local data no longer belongs to the person whose data the calling tab shows. */
export class DeviceOwnerChangedError extends Error {
  constructor() {
    super(
      'Die Daten auf diesem Gerät haben sich in einem anderen Tab geändert. Bitte wiederholen.'
    );
    this.name = 'DeviceOwnerChangedError';
  }
}

const OWNER_CHANNEL = 'impact-scan-owner';

/** Tells every open tab, including this one, to load the local data again. */
function announceOwnerChange(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(OWNER_CHANNEL);
  channel.postMessage(null);
  channel.close();
}

export function onOwnerChange(listener: () => void): (() => void) | undefined {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(OWNER_CHANNEL);
  channel.onmessage = listener;
  return () => channel.close();
}

/**
 * Call this inside the transaction that writes, before the first write. A check in a separate
 * transaction would let another tab change the person in between.
 */
async function assertOwner(
  meta: { get(key: string): Promise<{ value?: unknown } | undefined> },
  owner: string | null
): Promise<void> {
  if (((await meta.get('userId'))?.value ?? null) === owner) return;
  announceOwnerChange();
  throw new DeviceOwnerChangedError();
}

const DB_NAME = 'impact-scan-local';
const DB_VERSION = 3;

let dbPromise: Promise<IDBPDatabase<ImpactScanDbSchema>> | null = null;

export function getLocalDb(dbName: string = DB_NAME): Promise<IDBPDatabase<ImpactScanDbSchema>> {
  if (dbName === DB_NAME && dbPromise) {
    return dbPromise;
  }
  const opened = openDB<ImpactScanDbSchema>(dbName, DB_VERSION, {
    async upgrade(db, oldVersion, _, tx) {
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('snapshots')) {
        db.createObjectStore('snapshots', { keyPath: 'meta.version' });
      }
      if (!db.objectStoreNames.contains('scan_history')) {
        const store = db.createObjectStore('scan_history', { keyPath: 'id' });
        store.createIndex('by-scannedAt', 'scannedAt');
        store.createIndex('by-gtin', 'gtin');
      }
      if (!db.objectStoreNames.contains('personal_decisions')) {
        db.createObjectStore('personal_decisions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('decision_changes')) {
        const changes = db.createObjectStore('decision_changes', { keyPath: 'id' });
        // v1 did not distinguish offline edits from acknowledged decisions.
        if (oldVersion === 1) {
          for (const decision of await tx.objectStore('personal_decisions').getAll()) {
            await changes.put({ id: decision.id, revision: crypto.randomUUID(), decision });
          }
        }
      }
      if (!db.objectStoreNames.contains('pending_ocr_images')) {
        db.createObjectStore('pending_ocr_images', { keyPath: 'requestId' });
      }
    },
  });
  if (dbName === DB_NAME) {
    dbPromise = opened;
  }
  return opened;
}

export function resetDbHandleForTests(): void {
  dbPromise = null;
}

function wrapStorageError(err: unknown): never {
  if (err instanceof DeviceOwnerChangedError) throw err;
  const isQuota =
    err instanceof DOMException &&
    (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED');
  if (isQuota) {
    throw new StorageWriteError(
      'Speichern fehlgeschlagen – lokaler Speicher ist voll. Vorherige Daten bleiben erhalten.',
      err
    );
  }
  throw new StorageWriteError(
    'Speichern fehlgeschlagen – lokaler Zugriff auf den Gerätespeicher nicht möglich.',
    err
  );
}

export async function getActiveSnapshot(
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<SnapshotPayload | null> {
  const conn = db ?? (await getLocalDb());
  const tx = conn.transaction(['meta', 'snapshots']);
  const activeMeta = await tx.objectStore('meta').get('activeSnapshotVersion');
  const version = typeof activeMeta?.value === 'string' ? activeMeta.value : null;
  if (!version) return null;
  return (await tx.objectStore('snapshots').get(version)) ?? null;
}

export async function getLastSyncAt(db?: IDBPDatabase<ImpactScanDbSchema>): Promise<string | null> {
  const conn = db ?? (await getLocalDb());
  const rec = await conn.get('meta', 'lastSyncAt');
  return typeof rec?.value === 'string' ? rec.value : null;
}

/**
 * Verifies schema AND SHA-256 hash BEFORE atomically installing a new snapshot.
 * If validation fails or storage throws QuotaExceededError, the previous valid snapshot,
 * scan history, and personal decisions remain completely untouched (A05).
 */
export async function installVerifiedSnapshot(
  rawPayload: unknown,
  nowIso: string = new Date().toISOString(),
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<SnapshotPayload> {
  const parsed = SnapshotPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new SnapshotIntegrityError(
      'Neuer Offline-Stand ist unvollständig oder ungültig – vorheriger Stand bleibt aktiv.'
    );
  }

  const snapshot = parsed.data;
  const computedHash = await computeSnapshotDataHash(snapshot.data);
  if (computedHash !== snapshot.meta.sha256) {
    throw new SnapshotIntegrityError(
      'Prüfsumme des neuen Offline-Stands stimmt nicht – vorheriger Stand bleibt aktiv.'
    );
  }

  const conn = db ?? (await getLocalDb());
  try {
    const tx = conn.transaction(['snapshots', 'meta'], 'readwrite');
    const snapStore = tx.objectStore('snapshots');
    const metaStore = tx.objectStore('meta');

    await snapStore.put(snapshot);
    await metaStore.put({ key: 'activeSnapshotVersion', value: snapshot.meta.version });
    await metaStore.put({ key: 'lastSyncAt', value: nowIso });

    // Remove superseded snapshots only inside the atomic commit after activating the new one
    const allKeys = await snapStore.getAllKeys();
    for (const key of allKeys) {
      if (key !== snapshot.meta.version) {
        await snapStore.delete(key);
      }
    }

    await tx.done;
    return snapshot;
  } catch (err) {
    wrapStorageError(err);
  }
}

export async function getRuleProfile(db?: IDBPDatabase<ImpactScanDbSchema>): Promise<RuleProfile> {
  const conn = db ?? (await getLocalDb());
  const rec = await conn.get('meta', 'ruleProfile');
  if (rec?.value && typeof rec.value === 'object') {
    const saved = rec.value as Partial<RuleProfile>;
    // Profiles saved before topics existed get the new topics switched on, once.
    const activeCriteria =
      saved.topics || !saved.activeCriteria
        ? (saved.activeCriteria ?? DEFAULT_RULE_PROFILE.activeCriteria)
        : [...DEFAULT_TOPICS.map((t) => topicCriterion(t.id)), ...saved.activeCriteria];
    return {
      ...DEFAULT_RULE_PROFILE,
      ...saved,
      topics: (saved.topics ?? DEFAULT_TOPICS).map((topic) =>
        topic.id === 'far_right' && topic.label === 'Rechte und rechtsextreme Parteien'
          ? { ...topic, label: DEFAULT_TOPICS.find((t) => t.id === 'far_right')!.label }
          : topic
      ),
      activeCriteria,
      ruleVersion: DEFAULT_RULE_PROFILE.ruleVersion,
    };
  }
  return { ...DEFAULT_RULE_PROFILE };
}

export async function saveRuleProfile(
  profile: RuleProfile,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<void> {
  const conn = db ?? (await getLocalDb());
  try {
    const tx = conn.transaction('meta', 'readwrite');
    await assertOwner(tx.store, owner);
    await Promise.all([tx.store.put({ key: 'ruleProfile', value: profile }), tx.done]);
  } catch (err) {
    wrapStorageError(err);
  }
}

export async function listLocalDecisions(
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<PersonalDecision[]> {
  const conn = db ?? (await getLocalDb());
  const all = await conn.getAll('personal_decisions');
  return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function changeDecision(
  id: string,
  decision: PersonalDecision | null,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
) {
  const conn = db ?? (await getLocalDb());
  try {
    const tx = conn.transaction(['meta', 'personal_decisions', 'decision_changes'], 'readwrite');
    await assertOwner(tx.objectStore('meta'), owner);
    const local = tx.objectStore('personal_decisions');
    await Promise.all([
      decision ? local.put(decision) : local.delete(id),
      tx.objectStore('decision_changes').put({ id, revision: crypto.randomUUID(), decision }),
      tx.done,
    ]);
  } catch (err) {
    wrapStorageError(err);
  }
}

export function saveLocalDecision(
  decision: PersonalDecision,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
) {
  return changeDecision(decision.id, decision, owner, db);
}

export function deleteLocalDecision(
  id: string,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
) {
  return changeDecision(id, null, owner, db);
}

/** The person whose decisions and scans are stored on this device. */
export async function getDeviceUserId(): Promise<string | null> {
  const rec = await (await getLocalDb()).get('meta', 'userId');
  return typeof rec?.value === 'string' ? rec.value : null;
}

/** Assigns unowned local data to this person. Returns false if it belongs to somebody else. */
export async function claimDevice(userId: string): Promise<boolean> {
  const tx = (await getLocalDb()).transaction('meta', 'readwrite');
  const owner = (await tx.store.get('userId'))?.value;
  if (!owner) await tx.store.put({ key: 'userId', value: userId });
  await tx.done;
  if (!owner) announceOwnerChange();
  return !owner || owner === userId;
}

export async function listDecisionChanges(userId: string) {
  const tx = (await getLocalDb()).transaction(['meta', 'decision_changes']);
  const owner = (await tx.objectStore('meta').get('userId'))?.value;
  return owner === userId ? tx.objectStore('decision_changes').getAll() : [];
}

export async function reconcileDecisions(
  userId: string,
  remote: PersonalDecision[],
  sent: Map<string, string>
) {
  const conn = await getLocalDb();
  const tx = conn.transaction(['meta', 'personal_decisions', 'decision_changes'], 'readwrite');
  // The device can be cleared for another person while the request is running.
  if ((await tx.objectStore('meta').get('userId'))?.value !== userId) return;
  const changes = tx.objectStore('decision_changes');
  const local = tx.objectStore('personal_decisions');
  const pending = new Set<string>();
  for (const change of await changes.getAll()) {
    // An edit made while the network request was running wins over its old acknowledgement.
    if (sent.get(change.id) === change.revision) await changes.delete(change.id);
    else pending.add(change.id);
  }
  const remoteIds = new Set(remote.map((d) => d.id));
  for (const id of await local.getAllKeys()) {
    if (!pending.has(id) && !remoteIds.has(id)) await local.delete(id);
  }
  for (const decision of remote) {
    if (!pending.has(decision.id)) await local.put(decision);
  }
  await tx.done;
}

export async function listScanHistory(
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<LocalScanEntry[]> {
  const conn = db ?? (await getLocalDb());
  const entries = await conn.getAll('scan_history');
  return entries.sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
}

export async function getScanEntry(
  id: string,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<LocalScanEntry | null> {
  const conn = db ?? (await getLocalDb());
  return (await conn.get('scan_history', id)) ?? null;
}

export async function saveScanEntry(
  entry: LocalScanEntry,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<void> {
  const conn = db ?? (await getLocalDb());
  try {
    const tx = conn.transaction(['meta', 'scan_history'], 'readwrite');
    await assertOwner(tx.objectStore('meta'), owner);
    await Promise.all([tx.objectStore('scan_history').put(entry), tx.done]);
  } catch (err) {
    wrapStorageError(err);
  }
}

/**
 * Creates a new local scan entry OR reuses an already open pending entry
 * for the same GTIN + rawMark so scanning an unknown product twice offline
 * produces exactly ONE queued job and ONE history entry (A02).
 */
export async function createOrReusePendingScan(
  entry: LocalScanEntry,
  owner: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<{ entry: LocalScanEntry; reused: boolean }> {
  const conn = db ?? (await getLocalDb());
  try {
    const tx = conn.transaction(['meta', 'scan_history'], 'readwrite');
    await assertOwner(tx.objectStore('meta'), owner);
    const history = tx.objectStore('scan_history');
    const existing = await history.index('by-gtin').getAll(entry.gtin);
    const match = existing.find((e) => hasOpenScan(e) && e.rawMark === entry.rawMark);
    if (!match) await history.add(entry);
    await tx.done;
    return { entry: match ?? entry, reused: Boolean(match) };
  } catch (err) {
    wrapStorageError(err);
  }
}

export function hasOpenOcr(entry: LocalScanEntry): boolean {
  const state = entry.ocr?.state;
  return (
    state === 'pending_upload' ||
    state === 'uploading' ||
    state === 'retry_scheduled' ||
    state === 'auth_required'
  );
}

export function hasOpenScan(entry: LocalScanEntry): boolean {
  return (
    entry.syncState === 'pending_upload' ||
    entry.syncState === 'syncing' ||
    entry.syncState === 'retry_scheduled' ||
    entry.syncState === 'auth_required'
  );
}

export function hasPendingWork(entry: LocalScanEntry): boolean {
  return hasOpenScan(entry) || hasOpenOcr(entry) || Boolean(entry.pendingObservationAction);
}

// Read and merge in one transaction. A late response cannot recreate a cleared
// scan, or leave a temporary image behind when its job is replaced or closed.
// This needs no owner check: scan ids are random and a person switch deletes all entries.
export async function updateScanEntry(
  id: string,
  update: (current: LocalScanEntry) => LocalScanEntry,
  image?: Omit<PendingOcrImageRecord, 'scanId' | 'gtin'>
): Promise<LocalScanEntry | null> {
  const conn = await getLocalDb();
  const tx = conn.transaction(['scan_history', 'pending_ocr_images'], 'readwrite');
  const history = tx.objectStore('scan_history');
  const images = tx.objectStore('pending_ocr_images');
  const current = await history.get(id);
  if (!current) return null;
  const next = update(current);
  if (next === current) return current;

  try {
    const removeImage =
      current.ocr &&
      hasOpenOcr(current) &&
      (current.ocr.requestId !== next.ocr?.requestId || !hasOpenOcr(next));
    await Promise.all([
      removeImage && current.ocr && images.delete(current.ocr.requestId),
      image && images.put({ ...image, scanId: id, gtin: current.gtin }),
      history.put(next),
      tx.done,
    ]);
    return next;
  } catch (err) {
    wrapStorageError(err);
  }
}

export async function getPendingOcrImage(
  requestId: string,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<PendingOcrImageRecord | null> {
  const conn = db ?? (await getLocalDb());
  return (await conn.get('pending_ocr_images', requestId)) ?? null;
}

export async function listPendingOcrImages(
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<PendingOcrImageRecord[]> {
  const conn = db ?? (await getLocalDb());
  return await conn.getAll('pending_ocr_images');
}

/**
 * Clears all local IndexedDB data ("Gerät leeren"). The cached app shell stays, it is needed to start offline.
 * On a change of person, the empty device is assigned to the next one in the same transaction.
 * Deletes nothing if the data no longer belongs to `owner`, the person the user was asked about.
 */
export async function clearAllLocalData(
  owner: string | null,
  nextUserId?: string | null,
  db?: IDBPDatabase<ImpactScanDbSchema>
): Promise<void> {
  const conn = db ?? (await getLocalDb());
  const tx = conn.transaction(
    [
      'meta',
      'snapshots',
      'scan_history',
      'personal_decisions',
      'decision_changes',
      'pending_ocr_images',
    ],
    'readwrite'
  );
  await assertOwner(tx.objectStore('meta'), owner);
  await Promise.all([
    tx.objectStore('meta').clear(),
    nextUserId && tx.objectStore('meta').put({ key: 'userId', value: nextUserId }),
    tx.objectStore('snapshots').clear(),
    tx.objectStore('scan_history').clear(),
    tx.objectStore('personal_decisions').clear(),
    tx.objectStore('decision_changes').clear(),
    tx.objectStore('pending_ocr_images').clear(),
    tx.done,
  ]);
  announceOwnerChange();
}
