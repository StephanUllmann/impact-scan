import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeSnapshotDataHash,
  DEFAULT_RULE_PROFILE,
  evaluateProduct,
  type PersonalDecision,
  RULE_VERSION,
  type SnapshotData,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { ImpactScanApiClient } from '../src/services/api.js';
import { performScan, runFullSync } from '../src/services/syncManager.js';
import {
  clearAllLocalData,
  getDeviceUserId,
  deleteLocalDecision,
  saveRuleProfile,
  getActiveSnapshot,
  getLocalDb,
  installVerifiedSnapshot,
  listLocalDecisions,
  listScanHistory,
  resetDbHandleForTests,
  saveLocalDecision,
  SnapshotIntegrityError,
} from '../src/storage/db.js';

const FIXED_NOW = new Date('2026-12-20T10:00:00Z');

async function makeValidSnapshot(
  version: string,
  extraProducts: SnapshotData['products'] = []
): Promise<SnapshotPayload> {
  const data: SnapshotData = {
    products: [
      {
        id: 'prod-a10',
        gtin: '2000000000107',
        name: '[Test] Beispiel-Müsli',
        brandText: 'Nordkorn',
        source: 'phase1_test_fixture',
        sourceUpdatedAt: '2026-12-20T09:00:00Z',
      },
      ...extraProducts,
    ],
    observations: [],
    actors: [
      {
        id: 'actor-nordkorn',
        kind: 'legal_entity',
        name: 'Nordkorn Lebensmittel GmbH',
        legalForm: 'GmbH',
        seat: 'Bremen',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
    ],
    productActorLinks: [
      {
        id: 'pal-a10',
        productId: 'prod-a10',
        observationId: null,
        actorId: 'actor-nordkorn',
        role: 'brand_owned_by',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
    ],
    actorRelationships: [],
    events: [
      {
        id: 'evt-a10',
        actorId: 'actor-nordkorn',
        category: 'environment',
        eventType: 'fine',
        title: 'Abwasserverstoß',
        summary: 'Bestätigter Umweltverstoß',
        location: 'Bremen',
        occurredOn: '2025-12-15T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'final_ruling',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      },
    ],
    evidence: [
      {
        id: 'ev-1',
        sourceName: 'Testregister',
        datasetId: 'A10',
        url: null,
        documentVersion: 'v1',
        citationLocator: 'Bescheid 1',
        publishedAt: '2025-12-15T00:00:00Z',
        retrievedAt: '2026-12-20T09:00:00Z',
        usageRestriction: null,
        retractedAt: null,
      },
    ],
    statementEvidence: [
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a10',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      { statementType: 'event', statementId: 'evt-a10', evidenceId: 'ev-1', stance: 'supports' },
    ],
    checkRecords: [],
  };

  const sha256 = await computeSnapshotDataHash(data);
  return {
    meta: {
      version,
      publishedAt: '2026-12-20T09:00:00Z',
      ruleVersion: RULE_VERSION,
      sha256,
      counts: {
        products: data.products.length,
        observations: data.observations.length,
        actors: data.actors.length,
        events: data.events.length,
        evidence: data.evidence.length,
      },
    },
    data,
  };
}

describe('PWA offline storage, atomic snapshot swap, and queue resumption (A01–A05)', () => {
  beforeEach(async () => {
    resetDbHandleForTests();
    await clearAllLocalData(await getDeviceUserId());
  });

  it('A01: resolves known product completely offline without any network call', async () => {
    const snap = await makeValidSnapshot('v1');
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());

    let fetchCalled = false;
    const apiClient = new ImpactScanApiClient({
      fetchFn: async () => {
        fetchCalled = true;
        throw new Error('Should not call network for local offline hit');
      },
    });

    const result = await performScan({
      owner: await getDeviceUserId(),
      gtin: '2000000000107',
      apiClient,
      isOnline: false,
      now: () => FIXED_NOW,
    });

    expect(fetchCalled).toBe(false);
    expect(result.entry.syncState).toBe('local_resolved');
    expect(result.entry.evaluation?.effectiveStatus).toBe('concern');
    expect(result.entry.evaluation?.primaryReason).toContain('Markeninhaber');
  });

  it('A02: scanning unknown product twice offline creates ONE pending entry and resolves to ONE history result when online', async () => {
    const snap = await makeValidSnapshot('v1');
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());

    const submittedScanIds: string[] = [];
    const apiClient = new ImpactScanApiClient({
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
        if (url.endsWith('/api/decisions')) return Response.json({ decisions: [] });
        if (url.endsWith('/api/snapshot/meta')) {
          return new Response(JSON.stringify(snap.meta), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/scans') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            id: string;
            gtin: string;
            scannedAt: string;
          };
          submittedScanIds.push(body.id);
          return new Response(
            JSON.stringify({
              id: body.id,
              gtin: body.gtin,
              rawMark: null,
              scannedAt: body.scannedAt,
              status: 'completed',
              catalogLookupStatus: 'off_not_found',
              evaluation: {
                gtin: body.gtin,
                productName: null,
                effectiveStatus: 'unknown',
                automaticStatus: 'unknown',
                isPersonalOverride: false,
                personalOverrideNote: null,
                primaryReason: 'Produkt weder im Bestand noch bei Open Food Facts gefunden.',
                hits: [],
                infoNotes: [],
                gaps: ['Kein Eintrag bei Open Food Facts (HTTP 404).'],
                involvedActors: [],
                evidenceIds: [],
                checkedScope: ['environment', 'labor'],
                earliestExpiry: null,
                stalePriorStatus: null,
                staleLastCheckedAt: null,
                needsOvalHint: false,
                ruleVersion: RULE_VERSION,
                evaluatedAt: FIXED_NOW.toISOString(),
              },
              product: null,
              evidence: [],
              errorCode: null,
              retryAfterSeconds: null,
              updatedAt: FIXED_NOW.toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      },
    });

    // Offline scan 1 & immediate duplicate offline scan 2
    const first = await performScan({
      owner: await getDeviceUserId(),
      gtin: '4008452027596',
      apiClient,
      isOnline: false,
      now: () => FIXED_NOW,
    });
    const second = await performScan({
      owner: await getDeviceUserId(),
      gtin: '4008452027596',
      apiClient,
      isOnline: false,
      now: () => FIXED_NOW,
    });

    expect(second.reused).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    expect(await listScanHistory()).toHaveLength(1);

    // Come back online -> sync resumes and replaces the open entry in-place
    const report = await runFullSync({ apiClient, now: () => FIXED_NOW });
    expect(report.errorMessage).toBeNull();
    expect(report.flushedCount).toBe(1);
    expect(report.pendingCount).toBe(0);
    expect(submittedScanIds).toEqual([first.entry.id]);

    const history = await listScanHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.syncState).toBe('synced');
    expect(history[0]?.evaluation?.effectiveStatus).toBe('unknown');
  });

  // The server answers a scan ID that is still being processed with 'processing'.
  function slowScanServer(snap: SnapshotPayload) {
    let posts = 0;
    let finish = () => {};
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const apiClient = new ImpactScanApiClient({
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
        if (url.endsWith('/api/decisions')) return Response.json({ decisions: [] });
        if (url.endsWith('/api/snapshot/meta')) return Response.json(snap.meta);
        if (!url.endsWith('/api/scans')) return Response.json({}, { status: 404 });
        const first = ++posts === 1;
        if (first) await finished;
        const body = JSON.parse(String(init?.body)) as { id: string; gtin: string };
        return Response.json({
          ...body,
          rawMark: null,
          scannedAt: FIXED_NOW.toISOString(),
          status: first ? 'completed' : 'processing',
          catalogLookupStatus: 'off_not_found',
          evaluation: null,
          product: null,
          evidence: [],
          errorCode: null,
          retryAfterSeconds: null,
          updatedAt: FIXED_NOW.toISOString(),
        });
      },
    });
    return { apiClient, finish, posts: () => posts };
  }

  it('shares one upload when a sync runs during a scan', async () => {
    const snap = await makeValidSnapshot('v1');
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());
    const server = slowScanServer(snap);

    const scan = performScan({
      owner: await getDeviceUserId(),
      gtin: '4008452027596',
      apiClient: server.apiClient,
      isOnline: true,
      now: () => FIXED_NOW,
    });
    await vi.waitFor(() => expect(server.posts()).toBe(1));
    const sync = runFullSync({ apiClient: server.apiClient, now: () => FIXED_NOW });
    await new Promise((resolve) => setTimeout(resolve, 50));
    server.finish();
    await Promise.all([scan, sync]);

    expect(server.posts()).toBe(1);
    expect((await listScanHistory())[0]?.syncState).toBe('synced');
  });

  it('shows the stored answer while the server still checks', async () => {
    const snap = await makeValidSnapshot('v1');
    snap.data.products[0]!.source = 'open_food_facts';
    snap.data.catalogChecks = [
      { gtin: '2000000000107', scope: 'facts', found: true, nextCheckAt: '2026-12-01T00:00:00Z' },
    ];
    snap.meta.sha256 = await computeSnapshotDataHash(snap.data);
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());
    const server = slowScanServer(snap);

    const onPreview = vi.fn();
    const scan = performScan({
      owner: await getDeviceUserId(),
      gtin: '2000000000107',
      apiClient: server.apiClient,
      isOnline: true,
      onPreview,
      now: () => FIXED_NOW,
    });
    await vi.waitFor(() => expect(server.posts()).toBe(1));
    expect(onPreview.mock.calls[0]?.[0].evaluation.effectiveStatus).toBe('concern');
    server.finish();
    await scan;
  });

  it('A03: preserves pending scan across a 401 and resumes with identical scan ID after re-login', async () => {
    const snap = await makeValidSnapshot('v1');
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());

    let authenticated = false;
    const seenIds: string[] = [];

    const apiClient = new ImpactScanApiClient({
      fetchFn: async (input, init) => {
        if (!authenticated) {
          return new Response(JSON.stringify({ error: 'login_required' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
        if (url.endsWith('/api/decisions')) return Response.json({ decisions: [] });
        if (url.endsWith('/api/snapshot/meta')) {
          return new Response(JSON.stringify(snap.meta), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/scans')) {
          const body = JSON.parse(String(init?.body)) as {
            id: string;
            gtin: string;
            scannedAt: string;
          };
          seenIds.push(body.id);
          return new Response(
            JSON.stringify({
              id: body.id,
              gtin: body.gtin,
              rawMark: null,
              scannedAt: body.scannedAt,
              status: 'completed',
              catalogLookupStatus: 'off_not_found',
              evaluation: null,
              product: null,
              evidence: [],
              errorCode: null,
              retryAfterSeconds: null,
              updatedAt: FIXED_NOW.toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      },
    });

    const scanRes = await performScan({
      owner: await getDeviceUserId(),
      gtin: '4008452027596',
      apiClient,
      isOnline: true,
      now: () => FIXED_NOW,
    });
    expect(scanRes.authRequired).toBe(true);
    expect(scanRes.entry.syncState).toBe('auth_required');

    // User re-authenticates -> sync resumes with the SAME scan ID
    authenticated = true;
    const syncRes = await runFullSync({ apiClient, forceRetry: true, now: () => FIXED_NOW });
    expect(syncRes.authRequired).toBe(false);
    expect(syncRes.flushedCount).toBe(1);
    expect(seenIds).toEqual([scanRes.entry.id]);
  });

  it('A05: rejects corrupted snapshot checksum while keeping prior valid snapshot, history, and personal decisions intact', async () => {
    const validSnap = await makeValidSnapshot('v1-good');
    await installVerifiedSnapshot(validSnap, FIXED_NOW.toISOString());

    await saveLocalDecision(
      {
        id: 'dec-keep',
        targetType: 'product',
        targetId: '2000000000107',
        decisionKind: 'override_status',
        overrideStatus: 'clear',
        donationRule: null,
        note: 'Muss erhalten bleiben',
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
      },
      await getDeviceUserId()
    );

    // Tamper with snapshot data without updating sha256
    const corruptSnap: SnapshotPayload = {
      ...validSnap,
      meta: { ...validSnap.meta, version: 'v2-corrupt' },
      data: { ...validSnap.data, products: [] },
    };

    await expect(installVerifiedSnapshot(corruptSnap, FIXED_NOW.toISOString())).rejects.toThrow(
      SnapshotIntegrityError
    );

    // Previous valid snapshot and personal decisions remain completely intact
    const active = await getActiveSnapshot();
    expect(active?.meta.version).toBe('v1-good');
    expect(active?.data.products).toHaveLength(1);

    const decisions = await listLocalDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.id).toBe('dec-keep');
  });
});

describe('Concurrent scans, local profile and monthly research', () => {
  const now = () => FIXED_NOW;
  const gtin = '2000000000107';
  beforeEach(async () => {
    await clearAllLocalData(await getDeviceUserId());
  });

  it('creates a single pending entry when two offline scans overlap', async () => {
    const scan = async () =>
      performScan({
        owner: await getDeviceUserId(),
        gtin,
        apiClient: new ImpactScanApiClient(),
        now,
        isOnline: false,
      });
    const [a, b] = await Promise.all([scan(), scan()]);
    expect(a.entry.id).toBe(b.entry.id);
    expect(await listScanHistory()).toHaveLength(1);
  });

  it.each([true, false])(
    'serves a fresh OFF result locally and queues a refresh at expiry (found=%s)',
    async (found) => {
      const snap = await makeValidSnapshot('monthly');
      if (found) snap.data.products[0]!.source = 'open_food_facts';
      else snap.data.products = [];
      snap.meta.counts.products = snap.data.products.length;
      snap.data.catalogChecks = [{ gtin, found, nextCheckAt: '2027-01-20T10:00:00.000Z' }];
      snap.meta.sha256 = await computeSnapshotDataHash(snap.data);
      await installVerifiedSnapshot(snap);
      const apiClient = new ImpactScanApiClient();
      const local = await performScan({
        owner: await getDeviceUserId(),
        gtin,
        apiClient,
        now,
        isOnline: false,
      });
      expect(local.entry.syncState).toBe('local_resolved');
      expect(local.entry.catalogLookupStatus).toBe(found ? 'local_hit' : 'off_not_found');
      const due = await performScan({
        owner: await getDeviceUserId(),
        gtin,
        apiClient,
        now: () => new Date('2027-01-20T10:00:00Z'),
        isOnline: false,
      });
      expect(due.entry.syncState).toBe('pending_upload');
      if (found) expect(due.entry.evaluation?.effectiveStatus).toBe('concern');
    }
  );

  it('does not trust an older confirmed link backed only by an OFF catalog hint', async () => {
    const snap = await makeValidSnapshot('legacy');
    snap.data.evidence[0]!.sourceName = 'Open Food Facts API v3';
    const result = evaluateProduct({ gtin, data: snap.data, evaluationDate: now().toISOString() });
    expect(result.automaticStatus).toBe('unknown');
    expect(result.hits).toHaveLength(0);
  });

  it('keeps the active profile and personal override on successful manual mark uploads', async () => {
    const snap = await makeValidSnapshot('profile');
    const rawMark = 'DE BY-103 EG';
    snap.data.evidence.push({
      ...snap.data.evidence[0]!,
      id: 'ev-off',
      datasetId: gtin,
      sourceName: 'Open Food Facts API v3',
    });
    snap.meta.counts.evidence = snap.data.evidence.length;
    snap.meta.sha256 = await computeSnapshotDataHash(snap.data);
    await installVerifiedSnapshot(snap);
    await saveRuleProfile({ ...DEFAULT_RULE_PROFILE, activeCriteria: [] }, await getDeviceUserId());
    await saveLocalDecision(override, await getDeviceUserId());
    const evaluation = evaluateProduct({
      gtin,
      data: snap.data,
      evaluationDate: now().toISOString(),
    });
    expect(evaluation.effectiveStatus).toBe('concern');
    const apiClient = new ImpactScanApiClient({
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/meta')) return Response.json(snap.meta);
        return Response.json({
          ...JSON.parse(String(init?.body)),
          status: 'completed',
          catalogLookupStatus: 'local_hit',
          evaluation,
          evidence: [],
          product: snap.data.products[0],
          errorCode: null,
          retryAfterSeconds: null,
          updatedAt: now().toISOString(),
        });
      },
    });
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin,
      rawMark,
      now,
      apiClient,
      isOnline: true,
    });
    expect(entry.syncState).toBe('synced');
    expect(entry.evaluation).toMatchObject({
      automaticStatus: 'unknown',
      effectiveStatus: 'clear',
    });
    expect(entry.evidence.map((e) => e.id)).toEqual(expect.arrayContaining(['ev-1', 'ev-off']));
  });
});

const override: PersonalDecision = {
  id: 'my-override',
  targetType: 'product',
  targetId: '2000000000107',
  decisionKind: 'override_status',
  overrideStatus: 'clear',
  note: 'Offline',
  donationRule: null,
  createdAt: FIXED_NOW.toISOString(),
  updatedAt: FIXED_NOW.toISOString(),
};

describe('Durable personal decision sync', () => {
  it('replays offline writes after restart and never restores a deletion on snapshot update', async () => {
    await clearAllLocalData(await getDeviceUserId());
    let snap = await makeValidSnapshot('first');
    await installVerifiedSnapshot(snap);
    let server: PersonalDecision[] = [];
    let fail = true;
    const methods: string[] = [];
    const apiClient = new ImpactScanApiClient({
      fetchFn: async (url, init) => {
        if (String(url).endsWith('/meta')) return Response.json(snap.meta);
        if (String(url).endsWith('/snapshot')) return Response.json(snap);
        if (String(url).endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
        if (String(url).endsWith('/decisions')) return Response.json({ decisions: server });
        methods.push(init!.method!);
        if (fail) return Response.json({}, { status: 503 });
        server = init?.method === 'PUT' ? [override] : [];
        return Response.json({ decision: server[0], ok: true });
      },
    });
    const sync = () => runFullSync({ apiClient, now: () => FIXED_NOW });
    await saveLocalDecision(override, await getDeviceUserId());
    await sync();
    expect(await listLocalDecisions()).toEqual([override]);
    resetDbHandleForTests();
    fail = false;
    await sync();
    expect(server).toEqual([override]);
    fail = true;
    await deleteLocalDecision(override.id, await getDeviceUserId());
    snap = await makeValidSnapshot('next');
    await sync();
    expect(await listLocalDecisions()).toEqual([]);
    resetDbHandleForTests();
    fail = false;
    await sync();
    await sync();
    expect(server).toEqual([]);
    expect(methods).toEqual(['PUT', 'PUT', 'DELETE', 'DELETE']);
    server = [override];
    await sync();
    expect(await listLocalDecisions()).toEqual([override]);
    server = [];
    await sync();
    expect(await listLocalDecisions()).toEqual([]);
  });
});

it('retains a newer local edit made while the previous write was in flight', async () => {
  await clearAllLocalData(await getDeviceUserId());
  const snap = await makeValidSnapshot('concurrent');
  await installVerifiedSnapshot(snap);
  await saveLocalDecision(override, await getDeviceUserId());
  const latest = { ...override, note: 'Neuere Änderung' };
  const writes: string[] = [];
  let server = override;
  const apiClient = new ImpactScanApiClient({
    fetchFn: async (url, init) => {
      if (String(url).endsWith('/meta')) return Response.json(snap.meta);
      if (String(url).endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
      if (init?.method === 'PUT') {
        server = { ...override, ...JSON.parse(String(init.body)) };
        writes.push(server.note!);
        if (writes.length === 1) await saveLocalDecision(latest, await getDeviceUserId());
        return Response.json({ decision: server });
      }
      return Response.json({ decisions: [server] });
    },
  });
  await runFullSync({ apiClient });
  expect(await listLocalDecisions()).toEqual([latest]);
  await runFullSync({ apiClient });
  expect(writes).toEqual(['Offline', latest.note]);
});

it('A03 recovers the completed job after a lost response using GET without another POST', async () => {
  await clearAllLocalData(await getDeviceUserId());
  const snap = await makeValidSnapshot('recovery');
  await installVerifiedSnapshot(snap);
  const gtin = '4008452027596';
  const requests: string[] = [];
  const apiClient = new ImpactScanApiClient({
    fetchFn: async (url, init) => {
      const path = String(url);
      if (path.endsWith('/meta')) return Response.json(snap.meta);
      if (path.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
      if (path.endsWith('/decisions')) return Response.json({ decisions: [] });
      requests.push(path);
      if (init?.method === 'POST') throw new TypeError('Response lost');
      return Response.json({
        id: path.split('/').pop(),
        gtin,
        scannedAt: FIXED_NOW.toISOString(),
        rawMark: null,
        status: 'completed',
        catalogLookupStatus: 'off_not_found',
        errorCode: null,
        evaluation: null,
        product: null,
        evidence: [],
        retryAfterSeconds: null,
        updatedAt: FIXED_NOW.toISOString(),
      });
    },
  });
  const { entry } = await performScan({
    owner: await getDeviceUserId(),
    apiClient,
    gtin,
    isOnline: true,
    now: () => FIXED_NOW,
  });
  expect(entry.syncState).toBe('pending_upload');
  const report = await runFullSync({ apiClient, forceRetry: true });
  expect(report.flushedCount).toBe(1);
  expect(requests).toEqual(['/api/scans', '/api/scans/' + entry.id]);
});

it('preserves local rules when an online hit arrives before the first snapshot can be installed', async () => {
  await clearAllLocalData(await getDeviceUserId());
  const snap = await makeValidSnapshot('missing');
  const gtin = override.targetId;
  await saveLocalDecision(override, await getDeviceUserId());
  await saveRuleProfile({ ...DEFAULT_RULE_PROFILE, activeCriteria: [] }, await getDeviceUserId());
  const apiClient = new ImpactScanApiClient({
    fetchFn: async (_, init) => {
      if (init?.method !== 'POST') throw new TypeError('Offline');
      return Response.json({
        ...JSON.parse(String(init.body)),
        status: 'completed',
        catalogLookupStatus: 'local_hit',
        evaluation: evaluateProduct({
          gtin,
          data: snap.data,
          evaluationDate: FIXED_NOW.toISOString(),
        }),
        evidence: snap.data.evidence,
        product: snap.data.products[0],
        errorCode: null,
        retryAfterSeconds: null,
        updatedAt: FIXED_NOW.toISOString(),
      });
    },
  });
  const result = await performScan({
    owner: await getDeviceUserId(),
    gtin,
    isOnline: true,
    apiClient,
    now: () => FIXED_NOW,
  });
  expect(result.entry.evaluation).toMatchObject({
    effectiveStatus: 'clear',
    automaticStatus: 'unknown',
    isPersonalOverride: true,
    checkedScope: [],
    personalOverrideNote: 'Offline',
  });
  expect(result.entry.syncState).toBe('synced');
});

it('migrates pending rules from the original IndexedDB schema and clears the outbox on reset', async () => {
  const name = 'legacy-settings';
  const legacy = await openDB(name, 1, {
    upgrade(db) {
      db.createObjectStore('personal_decisions', { keyPath: 'id' });
    },
  });
  await legacy.put('personal_decisions', override);
  legacy.close();
  const migrated = await getLocalDb(name);
  expect(await migrated.get('personal_decisions', override.id)).toEqual(override);
  expect(await migrated.get('decision_changes', override.id)).toMatchObject({ decision: override });
  await clearAllLocalData(null, null, migrated);
  expect(await migrated.count('decision_changes')).toBe(0);
  migrated.close();
});
it('records dated changed answers once when evidence is withdrawn', async () => {
  await clearAllLocalData(await getDeviceUserId());
  const { reevaluateHistoryLocally } = await import('../src/services/snapshotSync.js');
  const snap = await makeValidSnapshot('before');
  await installVerifiedSnapshot(snap);
  const now = () => FIXED_NOW;
  const { entry } = await performScan({
    owner: await getDeviceUserId(),
    gtin: '2000000000107',
    apiClient: new ImpactScanApiClient(),
    now,
    isOnline: false,
  });
  const after = await makeValidSnapshot('after');
  after.data.events[0]!.retractedAt = FIXED_NOW.toISOString();
  after.meta.sha256 = await computeSnapshotDataHash(after.data);
  await installVerifiedSnapshot(after);
  await reevaluateHistoryLocally(now);
  await reevaluateHistoryLocally(now);
  const revised = (await listScanHistory()).find((row) => row.id === entry.id);
  expect(revised?.revisions).toHaveLength(1);
  expect(revised?.revisions?.[0]?.status).toBe('concern');
});
it('replays a migrated catalog miss into the same local entry and reopens the book offline', async () => {
  await clearAllLocalData(await getDeviceUserId());
  const gtin = '9783831047185';
  const before = await makeValidSnapshot('miss');
  before.data.catalogChecks = [
    { gtin, scope: 'facts', found: false, nextCheckAt: '2027-01-20T10:00:00.000Z' },
  ];
  before.meta.sha256 = await computeSnapshotDataHash(before.data);
  const old = structuredClone(before);
  old.data.catalogChecks![0]!.scope = 'food';
  old.meta.version = 'migrated';
  old.meta.sha256 = await computeSnapshotDataHash(old.data);
  const after = await makeValidSnapshot('found', [
    {
      id: 'p-book',
      gtin,
      name: 'Beispielbuch',
      brandText: 'Verlag',
      productType: 'book',
      source: 'dnb',
      sourceUpdatedAt: null,
    },
  ]);
  after.data.catalogChecks = [
    { gtin, scope: 'dnb', found: true, nextCheckAt: '2027-01-20T10:00:00.000Z' },
  ];
  after.meta.sha256 = await computeSnapshotDataHash(after.data);
  let snapshot = old;
  let retries = 0;
  const apiClient = new ImpactScanApiClient({
    fetchFn: async (input) => {
      const url = String(input);
      if (url.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
      if (url.endsWith('/api/decisions')) return Response.json({ decisions: [] });
      if (url.endsWith('/api/snapshot/meta')) return Response.json(snapshot.meta);
      if (url.endsWith('/api/snapshot')) return Response.json(snapshot);
      if (url.endsWith('/api/catalog/retry')) {
        snapshot = after;
        retries++;
        return Response.json({ processed: 1 });
      }
      throw Error('unexpected ' + url);
    },
  });
  const now = () => FIXED_NOW;
  await installVerifiedSnapshot(before);
  // Old clients considered a food-only miss final.
  const { saveScanEntry } = await import('../src/storage/db.js');
  await saveScanEntry(
    {
      id: 'old-book',
      gtin,
      rawMark: null,
      scannedAt: now().toISOString(),
      readMethod: 'barcode_only',
      syncState: 'synced',
      productName: null,
      evaluation: null,
      evidence: [],
      catalogLookupStatus: 'off_not_found',
      attempts: 1,
      nextRetryAt: null,
      lastError: null,
      updatedAt: now().toISOString(),
    },
    await getDeviceUserId()
  );
  await runFullSync({ apiClient, now });
  expect(retries).toBe(1);
  expect(await listScanHistory()).toMatchObject([{ id: 'old-book', productName: 'Beispielbuch' }]);
  const again = await performScan({
    owner: await getDeviceUserId(),
    gtin,
    apiClient,
    now,
    isOnline: false,
  });
  expect(again.entry.syncState).toBe('local_resolved');
});

it('does not apply an earlier owner’s override to scans read after a switch', async () => {
  const storage = await import('../src/storage/db.js');
  const { reevaluateHistoryLocally } = await import('../src/services/snapshotSync.js');
  await clearAllLocalData(await getDeviceUserId(), 'admin');
  const snapshot = await makeValidSnapshot('shared');
  await installVerifiedSnapshot(snapshot);
  await saveLocalDecision(override, 'admin');
  const now = () => FIXED_NOW;

  // Delay the history read until the next person has scanned the same product.
  const readHistory = storage.listScanHistory;
  const read = vi.spyOn(storage, 'listScanHistory').mockImplementationOnce(async () => {
    await clearAllLocalData('admin', 'friend');
    await installVerifiedSnapshot(snapshot);
    await performScan({
      owner: 'friend',
      gtin: override.targetId,
      apiClient: new ImpactScanApiClient(),
      isOnline: false,
      now,
    });
    return readHistory();
  });
  try {
    await reevaluateHistoryLocally(now);
    expect(await readHistory()).toMatchObject([{ evaluation: { effectiveStatus: 'concern' } }]);
  } finally {
    read.mockRestore();
  }
});
