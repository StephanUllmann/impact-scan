import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeSnapshotDataHash, RULE_VERSION, type OcrJobResponse, type SnapshotPayload } from '@impact-scan/shared';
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
  clearAllLocalData,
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
    await clearAllLocalData();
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

    const small = computeCropPixels(
      600,
      400,
      { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
      1024
    );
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
          matchedActors: [{ id: 'actor-test-fac-016', name: 'Käserei Almblick 016 GmbH', seat: 'Bayern' }],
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
            matchedActors: [{ id: 'actor-test-fac-016', name: 'Käserei Almblick 016 GmbH', seat: 'Bayern' }],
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
            matchedActors: [{ id: 'actor-test-fac-018', name: 'Käserei Talhof 018 GmbH', seat: 'Bayern' }],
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
    const pack1 = await performScan({ gtin: '2000000000084', apiClient, isOnline: false, now: () => NOW });
    const pack2 = await performScan({ gtin: '2000000000084', apiClient, isOnline: false, now: () => new Date(NOW.getTime() + 1000) });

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
    expect(finalPack1?.evaluation?.involvedActors.map((a) => a.actorId)).toEqual(['actor-test-fac-018']);
    expect(finalPack1?.ocr?.state).toBe('confirmed');
    expect(finalPack2?.rawMark).toBeNull();
    expect(finalPack2?.evaluation?.involvedActors).toHaveLength(0);
  });

  it('deletes queued image blob immediately when user discards an offline OCR photo', async () => {
    const apiClient = new ImpactScanApiClient({
      fetchFn: async () => new Response('offline', { status: 503 }),
    });
    const scan = await performScan({ gtin: '2000000000084', apiClient, isOnline: false, now: () => NOW });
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
});
