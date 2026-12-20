import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  computeSnapshotDataHash,
  RULE_VERSION,
  type SnapshotData,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { ImpactScanApiClient } from '../src/services/api.js';
import { performScan, runFullSync } from '../src/services/syncManager.js';
import {
  clearAllLocalData,
  getActiveSnapshot,
  installVerifiedSnapshot,
  listLocalDecisions,
  listScanHistory,
  resetDbHandleForTests,
  saveLocalDecision,
  SnapshotIntegrityError,
} from '../src/storage/db.js';

const FIXED_NOW = new Date('2026-12-20T10:00:00Z');

async function makeValidSnapshot(version: string, extraProducts: SnapshotData['products'] = []): Promise<SnapshotPayload> {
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
      { statementType: 'product_actor_link', statementId: 'pal-a10', evidenceId: 'ev-1', stance: 'supports' },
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
    await clearAllLocalData();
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
        if (url.endsWith('/api/snapshot/meta')) {
          return new Response(JSON.stringify(snap.meta), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/scans') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { id: string; gtin: string; scannedAt: string };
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
      gtin: '4008452027596',
      apiClient,
      isOnline: false,
      now: () => FIXED_NOW,
    });
    const second = await performScan({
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
    expect(report.flushedCount).toBe(1);
    expect(report.pendingCount).toBe(0);
    expect(submittedScanIds).toEqual([first.entry.id]);

    const history = await listScanHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.syncState).toBe('synced');
    expect(history[0]?.evaluation?.effectiveStatus).toBe('unknown');
  });

  it('A03: preserves pending scan across Access 401 expiry and resumes with identical scan ID after re-login', async () => {
    const snap = await makeValidSnapshot('v1');
    await installVerifiedSnapshot(snap, FIXED_NOW.toISOString());

    let authenticated = false;
    const seenIds: string[] = [];

    const apiClient = new ImpactScanApiClient({
      fetchFn: async (input, init) => {
        if (!authenticated) {
          return new Response(JSON.stringify({ error: 'access_session_expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/snapshot/meta')) {
          return new Response(JSON.stringify(snap.meta), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/scans')) {
          const body = JSON.parse(String(init?.body)) as { id: string; gtin: string; scannedAt: string };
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

    await saveLocalDecision({
      id: 'dec-keep',
      targetType: 'product',
      targetId: '2000000000107',
      decisionKind: 'override_status',
      overrideStatus: 'clear',
      donationRule: null,
      note: 'Muss erhalten bleiben',
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    });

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
