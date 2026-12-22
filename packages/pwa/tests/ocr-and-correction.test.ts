import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeSnapshotDataHash,
  RULE_VERSION,
  type OcrJobResponse,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { ImpactScanApiClient } from '../src/services/api.js';
import { computeCropPixels } from '../src/services/imageCrop.js';
import {
  confirmPackMarkForScan,
  dismissOcrProposalForScan,
  performScan,
  runFullSync,
  submitLabelPhotoForScan,
} from '../src/services/syncManager.js';
import {
  claimDevice,
  clearAllLocalData,
  getDeviceUserId,
  getPendingOcrImage,
  getScanEntry,
  installVerifiedSnapshot,
  listPendingOcrImages,
  resetDbHandleForTests,
} from '../src/storage/db.js';

const NOW = new Date('2026-12-20T10:00:00Z');
const SAMPLE_BLOB = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9])], {
  type: 'image/jpeg',
});

async function makePhase2Snapshot(): Promise<SnapshotPayload> {
  const data: SnapshotPayload['data'] = {
    products: [
      {
        id: 'prod-test-a08',
        gtin: '2000000000084',
        name: '[Test] Schnittkäse (A08 016/018)',
        brandText: 'Hofkäse Beispiel',
        source: 'phase2_test_fixture',
        sourceUpdatedAt: '2026-12-20T09:00:00Z',
      },
    ],
    observations: [],
    actors: [
      {
        id: 'actor-test-fac-016',
        kind: 'facility',
        name: 'Käserei Almblick 016 GmbH',
        legalForm: 'GmbH',
        seat: 'Bayern',
        companySize: 'medium',
        externalIds: { health_mark: 'DE BY-016 EG' },
        aliases: [],
      },
      {
        id: 'actor-test-fac-018',
        kind: 'facility',
        name: 'Käserei Talhof 018 GmbH',
        legalForm: 'GmbH',
        seat: 'Bayern',
        companySize: 'medium',
        externalIds: { health_mark: 'DE BY-018 EG', health_mark_legacy: 'DE EFP-18 EG' },
        aliases: [],
      },
    ],
    productActorLinks: [],
    actorRelationships: [],
    events: [],
    evidence: [],
    statementEvidence: [],
    checkRecords: [],
  };
  return {
    meta: {
      version: 'snap-phase2-v1',
      publishedAt: '2026-12-20T09:00:00Z',
      ruleVersion: RULE_VERSION,
      sha256: await computeSnapshotDataHash(data),
      counts: {
        products: data.products.length,
        observations: 0,
        actors: data.actors.length,
        events: 0,
        evidence: 0,
      },
    },
    data,
  };
}

describe('Phase 2 PWA image crop math, offline OCR queue, image deletion & per-pack correction', () => {
  beforeEach(async () => {
    resetDbHandleForTests();
    await clearAllLocalData(await getDeviceUserId());
    await installVerifiedSnapshot(await makePhase2Snapshot(), NOW.toISOString());
  });

  it('computes bounded crop pixel coordinates without upscaling', () => {
    const downscaled = computeCropPixels(
      4000,
      3000,
      { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      1024
    );
    expect(downscaled.sx).toBe(1000);
    expect(downscaled.sy).toBe(750);
    expect(downscaled.sw).toBe(2000);
    expect(downscaled.sh).toBe(1500);
    expect(downscaled.dw).toBe(1024);
    expect(downscaled.dh).toBe(768);

    const small = computeCropPixels(600, 400, { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, 1024);
    expect(small.dw).toBe(300);
    expect(small.dh).toBe(200);
  });

  it('queues label photo offline, resumes online without double upload, deletes image blob after extraction, and keeps A08 corrections isolated per pack', async () => {
    let ocrUploads = 0;
    let patchCalls = 0;

    const ambiguousOcrResponse: OcrJobResponse = {
      requestId: '',
      scanId: '',
      gtin: '2000000000084',
      status: 'completed',
      analysis: {
        outcome: 'ambiguous_proposal',
        isUncertain: true,
        primaryReading: {
          rawText: 'DE BY-016 EG',
          normalizedMark: 'DE BY-016 EG',
          matchKey: 'DE:BY-016',
          countryCode: 'DE',
          establishmentCode: 'BY-016',
          formatKind: 'de_state',
          confidence: 'medium',
          isAlternative: false,
          matchedActors: [
            { id: 'actor-test-fac-016', name: 'Käserei Almblick 016 GmbH', seat: 'Bayern' },
          ],
          warnings: ['Reflexion / Glanzstelle'],
        },
        candidates: [
          {
            rawText: 'DE BY-016 EG',
            normalizedMark: 'DE BY-016 EG',
            matchKey: 'DE:BY-016',
            countryCode: 'DE',
            establishmentCode: 'BY-016',
            formatKind: 'de_state',
            confidence: 'medium',
            isAlternative: false,
            matchedActors: [
              { id: 'actor-test-fac-016', name: 'Käserei Almblick 016 GmbH', seat: 'Bayern' },
            ],
            warnings: ['Reflexion / Glanzstelle'],
          },
          {
            rawText: 'DE BY-018 EG',
            normalizedMark: 'DE BY-018 EG',
            matchKey: 'DE:BY-018',
            countryCode: 'DE',
            establishmentCode: 'BY-018',
            formatKind: 'de_state',
            confidence: 'medium',
            isAlternative: true,
            matchedActors: [
              { id: 'actor-test-fac-018', name: 'Käserei Talhof 018 GmbH', seat: 'Bayern' },
            ],
            warnings: ['Alternative Lesart aus demselben Ausschnitt.'],
          },
        ],
        ignoredRawMarks: [],
        issues: ['reflection', 'uncertain_digit'],
        brandText: 'Hofkäse Beispiel',
        productName: 'Schnittkäse',
        manufacturerText: null,
        summaryMessage: 'Unsichere Lesung (DE BY-016 EG oder DE BY-018 EG) – bitte prüfen.',
      },
      usage: null,
      errorCode: null,
      message: 'Unsichere Lesung (DE BY-016 EG oder DE BY-018 EG) – bitte prüfen.',
      retryAfterSeconds: null,
      updatedAt: NOW.toISOString(),
    };

    const snap = await makePhase2Snapshot();
    const apiClient = new ImpactScanApiClient({
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/snapshot/meta')) {
          return Response.json(snap.meta);
        }
        if (url.endsWith('/api/snapshot')) {
          return Response.json(snap);
        }
        if (url.endsWith('/api/me')) return Response.json({ id: 'admin', role: 'admin' });
        if (url.endsWith('/api/decisions')) {
          return Response.json({ decisions: [] });
        }
        if (url.includes('/ocr') && init?.method === 'POST') {
          ocrUploads++;
          const form = init.body as FormData;
          const reqId = String(form.get('requestId'));
          const scanId = url.split('/api/scans/')[1]!.split('/ocr')[0]!;
          return Response.json({
            ...ambiguousOcrResponse,
            requestId: reqId,
            scanId,
          });
        }
        if (url.includes('/observation') && init?.method === 'PATCH') {
          patchCalls++;
          const body = JSON.parse(String(init.body)) as { rawMark: string; gtin: string };
          const scanId = url.split('/api/scans/')[1]!.split('/observation')[0]!;
          return Response.json({
            action: 'confirm',
            observationId: `obs-scan-${scanId}`,
            scan: {
              id: scanId,
              gtin: body.gtin,
              rawMark: body.rawMark,
              scannedAt: NOW.toISOString(),
              status: 'completed',
              catalogLookupStatus: 'local_hit',
              evaluation: null,
              product: snap.data.products[0],
              evidence: [],
              errorCode: null,
              retryAfterSeconds: null,
              updatedAt: NOW.toISOString(),
            },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    // Scan two separate packs of the same GTIN
    const pack1 = await performScan({
      owner: await getDeviceUserId(),
      gtin: '2000000000084',
      apiClient,
      isOnline: false,
      now: () => NOW,
    });
    const pack2 = await performScan({
      owner: await getDeviceUserId(),
      gtin: '2000000000084',
      apiClient,
      isOnline: false,
      now: () => new Date(NOW.getTime() + 1000),
    });

    // Attach cropped label photo to pack 1 while offline
    const queued = await submitLabelPhotoForScan({
      scanId: pack1.entry.id,
      imageBlob: SAMPLE_BLOB,
      apiClient,
      isOnline: false,
      now: () => NOW,
    });
    expect(queued.entry.ocr?.state).toBe('pending_upload');
    expect(await getPendingOcrImage(queued.entry.ocr!.requestId)).not.toBeNull();
    expect(ocrUploads).toBe(0);

    // Come back online -> runFullSync uploads OCR photo, receives ambiguous proposal, and DELETES local image blob!
    await runFullSync({ apiClient, now: () => NOW });
    expect(ocrUploads).toBe(1);
    expect(await listPendingOcrImages()).toHaveLength(0); // Zero photo archive!

    const afterOcrPack1 = await getScanEntry(pack1.entry.id);
    expect(afterOcrPack1?.ocr?.state).toBe('proposal_ready');
    expect(afterOcrPack1?.rawMark).toBeNull(); // Uncertain hit NOT auto-assigned!
    expect(afterOcrPack1?.evaluation?.involvedActors).toHaveLength(0);

    // Confirm DE BY-018 EG for pack 1 -> pack 1 gets Talhof 018, pack 2 stays untouched!
    await confirmPackMarkForScan({
      scanId: pack1.entry.id,
      rawMark: 'DE BY-018 EG',
      readMethod: 'ocr',
      ocrRequestId: afterOcrPack1?.ocr?.requestId ?? null,
      apiClient,
      isOnline: true,
      now: () => NOW,
    });
    expect(patchCalls).toBe(1);

    const finalPack1 = await getScanEntry(pack1.entry.id);
    const finalPack2 = await getScanEntry(pack2.entry.id);
    expect(finalPack1?.rawMark).toBe('DE BY-018 EG');
    expect(finalPack1?.evaluation?.involvedActors.map((a) => a.actorId)).toEqual([
      'actor-test-fac-018',
    ]);
    expect(finalPack1?.ocr?.state).toBe('confirmed');
    expect(finalPack2?.rawMark).toBeNull();
    expect(finalPack2?.evaluation?.involvedActors).toHaveLength(0);
  });

  it('deletes queued image blob immediately when user discards an offline OCR photo', async () => {
    const apiClient = new ImpactScanApiClient({
      fetchFn: async () => new Response('offline', { status: 503 }),
    });
    const scan = await performScan({
      owner: await getDeviceUserId(),
      gtin: '2000000000084',
      apiClient,
      isOnline: false,
      now: () => NOW,
    });
    const queued = await submitLabelPhotoForScan({
      scanId: scan.entry.id,
      imageBlob: SAMPLE_BLOB,
      apiClient,
      isOnline: false,
      now: () => NOW,
    });
    expect(await listPendingOcrImages()).toHaveLength(1);

    await dismissOcrProposalForScan({ scanId: scan.entry.id, now: () => NOW });
    expect(await listPendingOcrImages()).toHaveLength(0);
    const updated = await getScanEntry(scan.entry.id);
    expect(updated?.ocr?.state).toBe('dismissed');
    expect(queued.entry.ocr?.requestId).toBeTruthy();
  });

  const gtin = '2000000000084';
  const now = () => NOW;
  function makeClient() {
    const apiClient = new ImpactScanApiClient({
      fetchFn: async () => {
        throw new Error('offline');
      },
    });
    vi.spyOn(apiClient, 'getSnapshotMeta').mockImplementation(
      async () => (await makePhase2Snapshot()).meta
    );
    vi.spyOn(apiClient, 'listDecisions').mockResolvedValue([]);
    return apiClient;
  }

  function result(
    scanId: string,
    requestId: string,
    status: OcrJobResponse['status']
  ): OcrJobResponse {
    return {
      scanId,
      requestId,
      gtin,
      status,
      analysis: null,
      usage: null,
      errorCode: null,
      message: null,
      retryAfterSeconds: null,
      updatedAt: NOW.toISOString(),
    };
  }

  it.each(['confirm', 'discard', 'replace', 'clear', 'late failure'] as const)(
    'ignores stale OCR writes after %s',
    async (action) => {
      const apiClient = makeClient();
      const { entry } = await performScan({
        owner: await getDeviceUserId(),
        gtin,
        apiClient,
        isOnline: false,
        now,
      });
      const scanId = entry.id;
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const submit = vi
        .spyOn(apiClient, 'submitScanOcr')
        .mockImplementation(async ({ requestId }) => {
          await gate;
          if (action === 'late failure') throw new Error('network');
          return result(scanId, requestId, 'completed');
        });
      const photo = { scanId, apiClient, now, imageBlob: SAMPLE_BLOB };
      const upload = submitLabelPhotoForScan({ ...photo, isOnline: true });
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      if (action === 'confirm') {
        await confirmPackMarkForScan({
          scanId,
          apiClient,
          now,
          isOnline: false,
          rawMark: 'DE BY-018 EG',
          readMethod: 'manual_mark',
        });
      } else if (action === 'replace') {
        await submitLabelPhotoForScan({ ...photo, isOnline: false });
      } else if (action === 'clear') {
        await clearAllLocalData(await getDeviceUserId());
      } else {
        await dismissOcrProposalForScan({ scanId, now });
      }
      const before = await getScanEntry(scanId);
      finish();
      await upload;
      expect(await getScanEntry(scanId)).toEqual(before);
      expect(await listPendingOcrImages()).toHaveLength(action === 'replace' ? 1 : 0);
    }
  );

  it('keeps only the next person’s scan and queued photo when a previous OCR result arrives', async () => {
    const apiClient = makeClient();
    await claimDevice('admin');
    const scan = (owner: string) => performScan({ owner, gtin, apiClient, isOnline: false, now });
    const photo = (scanId: string, isOnline: boolean) =>
      submitLabelPhotoForScan({ scanId, apiClient, now, imageBlob: SAMPLE_BLOB, isOnline });
    const first = await scan('admin');
    let nextId = '';
    vi.spyOn(apiClient, 'submitScanOcr').mockImplementationOnce(async ({ scanId, requestId }) => {
      await clearAllLocalData('admin', 'friend');
      nextId = (await scan('friend')).entry.id;
      await photo(nextId, false);
      return result(scanId, requestId, 'completed');
    });
    await photo(first.entry.id, true);
    expect(await getScanEntry(first.entry.id)).toBeNull();
    expect((await getScanEntry(nextId))?.ocr?.state).toBe('pending_upload');
    expect(await listPendingOcrImages()).toMatchObject([{ scanId: nextId }]);
  });

  it('A03: polls a live job, retries an expired one and recovers a completed response without resending', async () => {
    const apiClient = makeClient();
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin,
      apiClient,
      isOnline: false,
      now,
    });
    const post = vi.spyOn(apiClient, 'submitScanOcr').mockRejectedValue(new Error('response lost'));
    const { entry: pending } = await submitLabelPhotoForScan({
      scanId: entry.id,
      apiClient,
      imageBlob: SAMPLE_BLOB,
      now,
      isOnline: true,
    });
    const id = pending.ocr!.requestId;
    vi.spyOn(apiClient, 'getScanOcrStatus')
      .mockResolvedValueOnce(result(entry.id, id, 'processing'))
      .mockResolvedValueOnce(result(entry.id, id, 'queued'))
      .mockResolvedValueOnce(result(entry.id, id, 'completed'));
    const sync = () => runFullSync({ apiClient, now, forceRetry: true });
    await sync();
    expect(post).toHaveBeenCalledTimes(1);
    await sync();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![0].requestId).toBe(id);
    await sync();
    expect(post).toHaveBeenCalledTimes(2);
    expect((await getScanEntry(entry.id))?.ocr?.state).toBe('proposal_ready');
    expect(await listPendingOcrImages()).toHaveLength(0);
  });

  it('A04: retries the original barcode request before syncing a correction made while deferred', async () => {
    const apiClient = makeClient();
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin: '4006381333931',
      apiClient,
      isOnline: false,
      now,
    });
    const scan = {
      id: entry.id,
      gtin: entry.gtin,
      scannedAt: entry.scannedAt,
      rawMark: null,
      status: 'completed',
      catalogLookupStatus: 'off_hit',
      evaluation: null,
      evidence: [],
      product: null,
      errorCode: null,
      retryAfterSeconds: null,
      updatedAt: NOW.toISOString(),
    } as const;
    const post = vi
      .spyOn(apiClient, 'submitScan')
      .mockResolvedValueOnce({
        ...scan,
        evidence: [],
        status: 'queued',
        catalogLookupStatus: 'off_deferred',
      })
      .mockResolvedValue({ ...scan, evidence: [] });
    const patch = vi.spyOn(apiClient, 'confirmScanObservation').mockResolvedValue({
      action: 'confirm',
      scan: { ...scan, evidence: [] },
      observationId: 'obs',
    });
    await runFullSync({ apiClient, now });
    await confirmPackMarkForScan({
      scanId: entry.id,
      apiClient,
      isOnline: true,
      rawMark: 'DE BY-018 EG',
      readMethod: 'manual_mark',
      now,
    });
    await runFullSync({ apiClient, now });
    expect(patch).not.toHaveBeenCalled();
    await runFullSync({ apiClient, now, forceRetry: true });
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(patch).toHaveBeenCalledExactlyOnceWith(
      entry.id,
      expect.objectContaining({ rawMark: 'DE BY-018 EG' })
    );
    expect(await getScanEntry(entry.id)).toMatchObject({
      syncState: 'synced',
      rawMark: 'DE BY-018 EG',
      pendingObservationAction: null,
    });
  });

  it('orders two confirmations on the same scan even when they share a timestamp', async () => {
    const apiClient = makeClient();
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin,
      apiClient,
      isOnline: false,
      now,
    });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const applied: (string | null | undefined)[] = [];
    vi.spyOn(apiClient, 'confirmScanObservation').mockImplementation(async (id, body) => {
      if (body.rawMark === 'DE BY-016 EG') await gate;
      applied.push(body.rawMark);
      return {
        action: 'confirm',
        observationId: 'obs',
        scan: {
          id,
          gtin,
          scannedAt: entry.scannedAt,
          rawMark: body.rawMark ?? null,
          status: 'completed',
          catalogLookupStatus: 'local_hit',
          evaluation: null,
          product: null,
          evidence: [],
          errorCode: null,
          retryAfterSeconds: null,
          updatedAt: NOW.toISOString(),
        },
      };
    });
    const confirm = (rawMark: string) =>
      confirmPackMarkForScan({
        scanId: entry.id,
        rawMark,
        readMethod: 'manual_mark',
        apiClient,
        now,
        isOnline: true,
      });
    const first = confirm('DE BY-016 EG');
    await vi.waitFor(() => expect(apiClient.confirmScanObservation).toHaveBeenCalledOnce());
    const second = confirm('DE BY-018 EG');
    await vi.waitFor(async () =>
      expect((await getScanEntry(entry.id))?.rawMark).toBe('DE BY-018 EG')
    );
    finish();
    await Promise.all([first, second]);
    expect(applied).toEqual(['DE BY-016 EG', 'DE BY-018 EG']);
    expect(await getScanEntry(entry.id)).toMatchObject({
      rawMark: 'DE BY-018 EG',
      pendingObservationAction: null,
    });
  });

  it('releases the local photo when recovery finds a terminal OCR failure', async () => {
    const apiClient = makeClient();
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin,
      apiClient,
      isOnline: false,
      now,
    });
    const post = vi.spyOn(apiClient, 'submitScanOcr').mockRejectedValue(new Error('response lost'));
    const { entry: pending } = await submitLabelPhotoForScan({
      scanId: entry.id,
      apiClient,
      imageBlob: SAMPLE_BLOB,
      now,
      isOnline: true,
    });
    vi.spyOn(apiClient, 'getScanOcrStatus').mockResolvedValue({
      ...result(entry.id, pending.ocr!.requestId, 'failed'),
      errorCode: 'vertex_invalid_response',
    });
    await runFullSync({ apiClient, now, forceRetry: true });
    expect(post).toHaveBeenCalledOnce();
    expect((await getScanEntry(entry.id))?.ocr?.state).toBe('error');
    expect(await listPendingOcrImages()).toHaveLength(0);
  });

  it('does not attach a manual correction to an unsent image or accept a superseded proposal', async () => {
    const apiClient = makeClient();
    const { entry } = await performScan({
      owner: await getDeviceUserId(),
      gtin,
      apiClient,
      isOnline: false,
      now,
    });
    const photo = { scanId: entry.id, imageBlob: SAMPLE_BLOB, apiClient, isOnline: false, now };
    const first = await submitLabelPhotoForScan(photo);
    const second = await submitLabelPhotoForScan(photo);
    const confirm = { scanId: entry.id, rawMark: 'DE BY-018 EG', apiClient, isOnline: false, now };
    await expect(
      confirmPackMarkForScan({
        ...confirm,
        readMethod: 'ocr',
        ocrRequestId: first.entry.ocr!.requestId,
      })
    ).rejects.toThrow('nicht mehr aktuell');
    const corrected = await confirmPackMarkForScan({
      ...confirm,
      readMethod: 'manual_mark',
      ocrRequestId: second.entry.ocr!.requestId,
    });
    expect(corrected.entry.pendingObservationAction?.ocrRequestId).toBeNull();
    expect(await listPendingOcrImages()).toHaveLength(0);
  });
});
