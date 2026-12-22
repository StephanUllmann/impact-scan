import 'fake-indexeddb/auto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  computeSnapshotDataHash,
  DEFAULT_RULE_PROFILE,
  RULE_VERSION,
  type PersonalDecision,
  type SnapshotData,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { App } from '../src/App.js';
import { AccessExpiredError, ApiError, ImpactScanApiClient } from '../src/services/api.js';
import { syncDecisions } from '../src/services/decisionSync.js';
import {
  claimDevice,
  clearAllLocalData,
  createOrReusePendingScan,
  deleteLocalDecision,
  DeviceOwnerChangedError,
  getDeviceUserId,
  getRuleProfile,
  installVerifiedSnapshot,
  listDecisionChanges,
  listLocalDecisions,
  listPendingOcrImages,
  listScanHistory,
  saveLocalDecision,
  saveRuleProfile,
  saveScanEntry,
} from '../src/storage/db.js';
import { performScan, runFullSync, submitLabelPhotoForScan } from '../src/services/syncManager.js';

const decision = (note: string): PersonalDecision => ({
  id: 'override-product-2000000000107',
  targetType: 'product',
  targetId: '2000000000107',
  decisionKind: 'override_status',
  overrideStatus: 'avoid',
  donationRule: null,
  note,
  createdAt: '2026-12-20T10:00:00Z',
  updatedAt: '2026-12-20T10:00:00Z',
});

const data: SnapshotData = {
  products: [],
  observations: [],
  actors: [],
  productActorLinks: [],
  actorRelationships: [],
  events: [],
  evidence: [],
  statementEvidence: [],
  checkRecords: [],
};

/** A server double with the login rules of the Worker. The code of each person is `<id>-code`. */
async function startServer() {
  const snapshot: SnapshotPayload = {
    meta: {
      version: 'v1',
      publishedAt: '2026-12-20T09:00:00Z',
      ruleVersion: RULE_VERSION,
      sha256: await computeSnapshotDataHash(data),
      counts: { products: 0, observations: 0, actors: 0, events: 0, evidence: 0 },
    },
    data,
  };
  const server = {
    snapshot,
    cookie: null as string | null,
    decisions: { admin: [], friend: [] } as Record<string, PersonalDecision[]>,
    calls: [] as string[],
    /** Runs before a request is answered. */
    intercept: async (_call: string) => {},
  };
  const users = ['admin', 'friend'];
  const fetchFn: typeof fetch = async (url, init) => {
    const path = String(url);
    const call = `${init?.method ?? 'GET'} ${path}`;
    server.calls.push(call);
    await server.intercept(call);
    if (path === '/api/login') {
      const { code, deviceUserId } = JSON.parse(String(init?.body));
      const id = users.find((u) => code === `${u}-code` || code === `${u}-new-code`);
      if (!id) {
        return Response.json({ error: 'invalid_code', message: 'Code falsch.' }, { status: 401 });
      }
      const signedIn = !deviceUserId || deviceUserId === id;
      if (signedIn) server.cookie = id;
      return Response.json({ user: { id, role: id }, signedIn });
    }
    const user = server.cookie;
    const expected = new Headers(init?.headers).get('X-Impact-Scan-User');
    if (!user || (expected && expected !== user))
      return Response.json({ error: 'login_required' }, { status: 401 });
    if (path === '/api/me') return Response.json({ id: user, role: user });
    if (path === '/api/snapshot/meta') return Response.json(snapshot.meta);
    if (path === '/api/snapshot') return Response.json(snapshot);
    if (path === '/api/decisions') return Response.json({ decisions: server.decisions[user] });
    if (path.startsWith('/api/decisions/')) {
      const id = path.split('/').pop()!;
      const others = server.decisions[user]!.filter((d) => d.id !== id);
      const saved = init?.method === 'PUT' ? [{ id, ...JSON.parse(String(init.body)) }] : [];
      server.decisions[user] = [...others, ...saved];
      return Response.json({ decision: saved[0], ok: true });
    }
    if (path.startsWith('/api/review/') && user !== 'admin')
      return Response.json({ error: 'forbidden', message: 'Nur für Admins.' }, { status: 403 });
    if (path === '/api/review/pending') return Response.json({ items: [] });
    return Response.json({ error: 'not_found' }, { status: 404 });
  };
  vi.stubGlobal('fetch', fetchFn);
  return server;
}

async function signIn(code: string) {
  fireEvent.change(await screen.findByLabelText('Zugangscode'), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Anmelden' }));
}
const loginGone = () =>
  waitFor(() => expect(screen.queryByRole('form', { name: 'Anmelden' })).toBeNull());

/** Another tab switches to `userId`, and its notice has not reached this tab yet. */
async function switchUnnoticed(userId: string, note: string) {
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      postMessage() {}
      close() {}
    }
  );
  await clearAllLocalData(await getDeviceUserId(), userId);
  await saveLocalDecision(decision(note), userId);
  vi.stubGlobal('BroadcastChannel', RealBroadcastChannel);
}
const RealBroadcastChannel = BroadcastChannel;

/** Shows the stored data of the admin in the app, without a network. */
async function openOfflineAsAdmin(tab: RegExp) {
  await claimDevice('admin');
  await saveLocalDecision(decision('privat'), 'admin');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Themen/ }));
  await screen.findByText('privat');
  fireEvent.click(screen.getByRole('button', { name: tab }));
}

beforeEach(async () => clearAllLocalData(await getDeviceUserId()));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('asks for the code, reports a wrong one and keeps local data on the first login', async () => {
  const server = await startServer();
  await installVerifiedSnapshot(server.snapshot);
  await saveLocalDecision(decision('vor der Umstellung'), await getDeviceUserId());
  render(<App />);

  await signIn('wrong-code');
  expect(await screen.findByText('Code falsch.')).toBeTruthy();
  // The stored data stays usable without a login.
  expect(await listLocalDecisions()).toHaveLength(1);
  const offline = new ImpactScanApiClient();
  const scan = await performScan({
    owner: await getDeviceUserId(),
    gtin: '4006381333931',
    apiClient: offline,
    isOnline: false,
  });
  expect(scan.entry.syncState).toBe('pending_upload');

  await signIn('admin-code');
  await loginGone();
  expect(await getDeviceUserId()).toBe('admin');
  await waitFor(() =>
    expect(server.decisions.admin).toMatchObject([{ note: 'vor der Umstellung' }])
  );
});

it('opens saved data offline without contacting the server', async () => {
  const server = await startServer();
  await claimDevice('admin');
  await saveLocalDecision(decision('offline gespeichert'), await getDeviceUserId());
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  try {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: /Themen/ }));
    expect(await screen.findByText('offline gespeichert')).toBeTruthy();
    expect(server.calls).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

it('does not accept a login response after another tab has claimed the device', async () => {
  const server = await startServer();
  server.intercept = async (call) => {
    if (call === 'POST /api/login') await claimDevice('friend');
  };
  render(<App />);
  await signIn('admin-code');
  expect(await screen.findByText(/Die Person auf diesem Gerät hat gewechselt/)).toBeTruthy();
  expect(await getDeviceUserId()).toBe('friend');
  expect(server.calls).not.toContain('GET /api/decisions');
});

it('keeps local changes when the same person signs in with a new code', async () => {
  const server = await startServer();
  await claimDevice('admin');
  await saveLocalDecision(decision('offline'), await getDeviceUserId());
  render(<App />);
  await signIn('admin-new-code');
  await loginGone();
  await waitFor(() => expect(server.decisions.admin).toMatchObject([{ note: 'offline' }]));
});

it('deletes the data of the previous person only after confirmation and never uploads it', async () => {
  const server = await startServer();
  await claimDevice('admin');
  await saveLocalDecision(decision('privat'), await getDeviceUserId());
  const offline = new ImpactScanApiClient();
  await performScan({
    owner: await getDeviceUserId(),
    gtin: '4006381333931',
    apiClient: offline,
    isOnline: false,
  });
  server.decisions.friend = [decision('vom Freund')];
  render(<App />);

  await signIn('friend-code');
  expect(await screen.findByText(/Daten einer anderen Person/)).toBeTruthy();
  expect(screen.getByText(/offene Scans/)).toBeTruthy();
  fireEvent.submit(screen.getByRole('form', { name: 'Anmelden' }));
  fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
  expect(await listLocalDecisions()).toMatchObject([{ note: 'privat' }]);
  expect(server.cookie).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: /Themen/ }));
  fireEvent.change(screen.getByLabelText('Eigenes Thema'), { target: { value: 'alter Entwurf' } });
  await signIn('friend-code');
  fireEvent.click(await screen.findByRole('button', { name: 'Daten löschen und anmelden' }));
  await loginGone();
  await waitFor(async () =>
    expect(await listLocalDecisions()).toMatchObject([{ note: 'vom Freund' }])
  );
  expect(screen.queryByDisplayValue('alter Entwurf')).toBeNull();
  expect(await getDeviceUserId()).toBe('friend');
  expect(await listScanHistory()).toEqual([]);
  expect(server.decisions).toMatchObject({ admin: [], friend: [{ note: 'vom Freund' }] });
  expect(server.calls.some((c) => c.startsWith('PUT'))).toBe(false);
});

it('skips scans cleared by a person switch while another upload is running', async () => {
  const server = await startServer();
  server.cookie = 'admin';
  const apiClient = new ImpactScanApiClient();
  for (const gtin of ['4006381333931', '2000000000107']) {
    await performScan({ owner: await getDeviceUserId(), gtin, apiClient, isOnline: false });
  }
  server.intercept = async (call) => {
    if (call !== 'POST /api/scans') return;
    await clearAllLocalData(await getDeviceUserId(), 'friend');
    server.cookie = 'friend';
  };
  await runFullSync({ apiClient });
  expect(server.calls.filter((call) => call === 'POST /api/scans')).toHaveLength(1);
  expect(await listScanHistory()).toEqual([]);
});

it.each([
  ['before the upload', 'PUT /api/decisions/override-product-2000000000107'],
  ['before the server list arrives', 'GET /api/decisions'],
])('stops a running sync when the person changes %s', async (_name, moment) => {
  const server = await startServer();
  server.cookie = 'admin';
  server.decisions.friend = [decision('vom Freund')];
  await saveLocalDecision(decision('privat'), await getDeviceUserId());
  server.intercept = async (call) => {
    if (call !== moment) return;
    await clearAllLocalData(await getDeviceUserId(), 'friend');
    server.cookie = 'friend';
  };
  await expect(syncDecisions(new ImpactScanApiClient())).rejects.toThrow(AccessExpiredError);
  expect(server.decisions.friend).toMatchObject([{ note: 'vom Freund' }]);
  expect(await listLocalDecisions()).toEqual([]);
});

it('does not store a late server list of the previous person', async () => {
  const server = await startServer();
  server.cookie = 'admin';
  server.decisions.admin = [decision('privat')];
  // Cleared for the next person, whose login has not replaced the cookie yet.
  server.intercept = async (call) => {
    if (call === 'GET /api/decisions') await clearAllLocalData(await getDeviceUserId(), 'friend');
  };
  await syncDecisions(new ImpactScanApiClient());
  expect(await listLocalDecisions()).toEqual([]);
});

it('does not touch local data if somebody else is already signed in at app launch', async () => {
  const server = await startServer();
  await claimDevice('admin');
  await saveLocalDecision(decision('privat'), await getDeviceUserId());
  server.cookie = 'friend';
  render(<App />);
  expect(await screen.findByLabelText('Zugangscode')).toBeTruthy();
  expect(server.decisions.friend).toEqual([]);
  expect(await listLocalDecisions()).toMatchObject([{ note: 'privat' }]);
});

it('shows the form when a code is revoked between sync and the background usage request', async () => {
  const server = await startServer();
  server.cookie = 'friend';
  server.intercept = async (call) => {
    if (call === 'GET /api/ai/usage') server.cookie = null;
  };
  render(<App />);
  expect(await screen.findByLabelText('Zugangscode')).toBeTruthy();
});

it('hides admin areas from friends and does not treat a 403 as an expired login', async () => {
  const server = await startServer();
  await expect(new ImpactScanApiClient().listPendingReviews()).rejects.toThrow(AccessExpiredError);
  server.cookie = 'friend';
  const refused = new ImpactScanApiClient().listPendingReviews();
  await expect(refused).rejects.toThrow(ApiError);
  await expect(refused).rejects.toMatchObject({ status: 403, message: 'Nur für Admins.' });

  const htmlDenied = new ImpactScanApiClient({
    fetchFn: async () =>
      new Response('', { status: 403, headers: { 'Content-Type': 'text/html' } }),
  });
  await expect(htmlDenied.listPendingReviews()).rejects.toMatchObject({ status: 403 });

  server.calls = [];
  const view = render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Daten/ }));
  await waitFor(() => expect(server.calls).toContain('GET /api/ai/usage'));
  expect(server.calls.some((c) => c.includes('/api/review'))).toBe(false);
  expect(screen.queryByText('Eigentumsnachweise importieren')).toBeNull();
  view.unmount();

  await clearAllLocalData(await getDeviceUserId());
  server.cookie = 'admin';
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Daten/ }));
  expect(await screen.findByText('Eigentumsnachweise importieren')).toBeTruthy();
  expect(server.calls).toContain('GET /api/review/pending');
});

it('keeps the decision of the next person when a stale tab removes the old one', async () => {
  await openOfflineAsAdmin(/Themen/);
  await switchUnnoticed('friend', 'vom Freund');
  const changes = await listDecisionChanges('friend');

  fireEvent.click(screen.getByRole('button', { name: /Aufheben/ }));
  // The tab reports the change and shows the data that is stored now.
  expect(await screen.findByText('vom Freund')).toBeTruthy();
  expect(screen.queryByText('privat')).toBeNull();
  expect(screen.getByText(/in einem anderen Tab/)).toBeTruthy();
  expect(await listLocalDecisions()).toMatchObject([{ note: 'vom Freund' }]);
  expect(await listDecisionChanges('friend')).toEqual(changes);
});

it('keeps the rule profile of the next person when a stale tab changes a topic', async () => {
  await openOfflineAsAdmin(/Themen/);
  await switchUnnoticed('friend', 'vom Freund');
  fireEvent.click(screen.getAllByRole('checkbox')[0]!);
  expect(await screen.findByText('vom Freund')).toBeTruthy();
  expect(await getRuleProfile()).toEqual(DEFAULT_RULE_PROFILE);
});

it('does not clear the device for a stale tab', async () => {
  await openOfflineAsAdmin(/Daten/);
  fireEvent.click(screen.getByRole('button', { name: 'Gerät leeren' }));
  await switchUnnoticed('friend', 'vom Freund');
  fireEvent.click(screen.getByRole('button', { name: 'Endgültig leeren' }));
  expect(await screen.findAllByText(/in einem anderen Tab/)).not.toHaveLength(0);
  expect(await getDeviceUserId()).toBe('friend');
  expect(await listLocalDecisions()).toMatchObject([{ note: 'vom Freund' }]);
});

it('drops the data and drafts of the previous person as soon as another tab switches', async () => {
  await openOfflineAsAdmin(/Themen/);
  fireEvent.change(screen.getByLabelText('Eigenes Thema'), { target: { value: 'alter Entwurf' } });
  await clearAllLocalData('admin', 'friend');
  await waitFor(() => expect(screen.queryByText('privat')).toBeNull());
  expect(screen.queryByDisplayValue('alter Entwurf')).toBeNull();
});

it('refuses every local write for a person who no longer owns the device', async () => {
  const apiClient = new ImpactScanApiClient();
  await claimDevice('admin');
  const gtin = '4006381333931';
  const { entry } = await performScan({ gtin, owner: 'admin', apiClient, isOnline: false });
  await switchUnnoticed('friend', 'vom Freund');

  const writes = [
    () => saveLocalDecision(decision('privat'), 'admin'),
    () => deleteLocalDecision(decision('').id, 'admin'),
    () => saveRuleProfile({ ...DEFAULT_RULE_PROFILE, activeCriteria: [] }, 'admin'),
    () => saveScanEntry(entry, 'admin'),
    () => createOrReusePendingScan(entry, 'admin'),
    () => performScan({ gtin, owner: 'admin', apiClient, isOnline: false }),
    () => clearAllLocalData('admin', 'admin'),
    // A tab that shows data without an owner is stale as well.
    () => saveLocalDecision(decision('privat'), null),
  ];
  for (const write of writes) await expect(write()).rejects.toThrow(DeviceOwnerChangedError);
  const imageBlob = new Blob(['x'], { type: 'image/jpeg' });
  await expect(
    submitLabelPhotoForScan({ scanId: entry.id, imageBlob, apiClient, isOnline: false })
  ).rejects.toThrow('Scan-Eintrag nicht gefunden.');

  expect(await getDeviceUserId()).toBe('friend');
  expect(await listLocalDecisions()).toMatchObject([{ note: 'vom Freund' }]);
  expect(await listDecisionChanges('friend')).toHaveLength(1);
  expect(await getRuleProfile()).toEqual(DEFAULT_RULE_PROFILE);
  expect(await listScanHistory()).toEqual([]);
  expect(await listPendingOcrImages()).toEqual([]);
});

it.each(['while the question is open', 'right before the deletion'])(
  'asks again instead of deleting if the person changes %s',
  async (moment) => {
    const server = await startServer();
    await claimDevice('admin');
    await saveLocalDecision(decision('privat'), 'admin');
    render(<App />);
    await signIn('friend-code');
    const confirm = await screen.findByRole('button', { name: 'Daten löschen und anmelden' });

    if (moment === 'while the question is open') {
      await switchUnnoticed('third', 'neu');
    } else {
      server.intercept = async (call) => {
        if (call !== 'POST /api/login') return;
        server.intercept = async () => {};
        await switchUnnoticed('third', 'neu');
      };
    }
    fireEvent.click(confirm);
    expect(await screen.findByText(/Sie wurden nicht gelöscht/)).toBeTruthy();
    expect(await getDeviceUserId()).toBe('third');
    expect(await listLocalDecisions()).toMatchObject([{ note: 'neu' }]);
    expect(server.cookie).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Daten löschen und anmelden' }));
    await loginGone();
    expect(await getDeviceUserId()).toBe('friend');
    expect(await listLocalDecisions()).toEqual([]);
  }
);

it('does not send a stale tab deletion with the new cookie when the switch notice is lost', async () => {
  const server = await startServer();
  await claimDevice('admin');
  server.cookie = 'admin';
  server.decisions.admin = [decision('vorher')];
  server.decisions.friend = [decision('nachher')];
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Themen/ }));
  await screen.findByText('vorher');
  await waitFor(() => expect(server.calls).toContain('GET /api/ai/usage'));
  await switchUnnoticed('friend', 'nachher');
  server.cookie = 'friend';
  await syncDecisions(new ImpactScanApiClient());
  expect(screen.getByText('vorher')).toBeTruthy();
  fireEvent.click(screen.getByText('Aufheben'));
  expect(await screen.findByText('nachher')).toBeTruthy();
  expect(await listDecisionChanges('friend')).toEqual([]);
  expect(server.calls.some((call) => call.startsWith('DELETE'))).toBe(false);
  expect(server.decisions.friend).toMatchObject([{ note: 'nachher' }]);
});

it('does not transfer edits made after clearing the device to a different login', async () => {
  const server = await startServer();
  await claimDevice('admin');
  await saveLocalDecision(decision('alt'), 'admin');
  render(<App />);
  await screen.findByLabelText('Zugangscode');
  fireEvent.click(screen.getByRole('button', { name: /Daten/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Gerät leeren' }));
  fireEvent.click(screen.getByRole('button', { name: 'Endgültig leeren' }));
  await waitFor(async () => expect(await listLocalDecisions()).toEqual([]));
  await saveLocalDecision(decision('neu'), await getDeviceUserId());
  await signIn('friend-code');
  expect(await screen.findByText(/Daten einer anderen Person/)).toBeTruthy();
  expect(server.decisions.friend).toEqual([]);
  expect(await listLocalDecisions()).toMatchObject([{ note: 'neu' }]);
});

it('refreshes an offline tab on return even if the owner broadcast never arrived', async () => {
  await openOfflineAsAdmin(/Themen/);
  await switchUnnoticed('friend', 'nachher');
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByText('nachher')).toBeTruthy();
  expect(screen.queryByText('privat')).toBeNull();
});

it('supports local edits before the first login without BroadcastChannel', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /Themen/ }));
  fireEvent.change(screen.getByLabelText('Spendenempfänger'), { target: { value: 'Test' } });
  fireEvent.click(screen.getByText('Regel hinzufügen'));
  await waitFor(async () => expect(await listLocalDecisions()).toHaveLength(1));
  expect(await getDeviceUserId()).toBeNull();
  expect(await claimDevice('admin')).toBe(true);
  await expect(deleteLocalDecision('x', null)).rejects.toThrow(DeviceOwnerChangedError);
});

it('hides a pending barcode when another tab switches before the response', async () => {
  const server = await startServer();
  server.cookie = 'admin';
  await claimDevice('admin');
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.intercept = async (call) => {
    if (call === 'POST /api/scans') await gate;
  };
  render(<App />);
  await waitFor(() => expect(server.calls).toContain('GET /api/ai/usage'));
  fireEvent.change(screen.getByLabelText(/Testprodukt scannen/), {
    target: { value: '2000000000107' },
  });
  await waitFor(() => expect(server.calls).toContain('POST /api/scans'));
  try {
    expect(screen.getByText('Produkt 2000000000107')).toBeTruthy();
    await clearAllLocalData('admin', 'friend');
    await screen.findByText(/in einem anderen Tab/);
    expect(screen.queryByText('Produkt 2000000000107')).toBeNull();
  } finally {
    finish();
  }
});
