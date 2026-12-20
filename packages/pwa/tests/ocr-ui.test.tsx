import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DetailSheet } from '../src/components/DetailSheet.js';
import { ScannerView } from '../src/components/ScannerView.js';
import type { LocalScanEntry } from '../src/storage/db.js';

afterEach(cleanup);

function makeA08EntryWithOcrProposal(): LocalScanEntry {
  return {
    id: 'scan-a08-pack-1',
    gtin: '2000000000084',
    scannedAt: '2026-12-20T10:00:00Z',
    rawMark: null,
    readMethod: 'barcode_only',
    syncState: 'local_resolved',
    productName: '[Test] Schnittkäse (A08 016/018)',
    evaluation: {
      gtin: '2000000000084',
      productName: '[Test] Schnittkäse (A08 016/018)',
      effectiveStatus: 'unknown',
      automaticStatus: 'unknown',
      isPersonalOverride: false,
      personalOverrideNote: null,
      primaryReason: 'Betrieb dieser Packung unklar.',
      hits: [],
      infoNotes: [],
      gaps: ['Kein konkreter Herstellungs- oder Abfüllbetrieb für diese Packung belegt.'],
      involvedActors: [],
      evidenceIds: [],
      checkedScope: ['environment', 'labor'],
      earliestExpiry: null,
      stalePriorStatus: null,
      staleLastCheckedAt: null,
      needsOvalHint: true,
      ruleVersion: '2026-12-phase1-v2',
      evaluatedAt: '2026-12-20T10:00:00Z',
    },
    evidence: [],
    catalogLookupStatus: 'local_hit',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: '2026-12-20T10:00:00Z',
    ocr: {
      requestId: 'ocr-req-a08-1',
      state: 'proposal_ready',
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
      errorCode: null,
      message: 'Unsichere Lesung (DE BY-016 EG oder DE BY-018 EG) – bitte prüfen.',
      attempts: 1,
      nextRetryAt: null,
      updatedAt: '2026-12-20T10:00:05Z',
    },
  };
}

describe('Phase 2 non-blocking OCR proposal & A08 correction UI', () => {
  it('allows immediate barcode scanning without blocking modal even when OCR proposal is ready', async () => {
    const entry = makeA08EntryWithOcrProposal();
    const onScan = vi.fn(async () => {});
    const onOpenDetail = vi.fn();

    render(
      <ScannerView
        latestScan={entry}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={onScan}
        onOpenDetail={onOpenDetail}
      />
    );

    // Proposal notice is visible inline without blocking the scanner
    expect(screen.getByText(/Unsichere Lesung/i)).toBeTruthy();

    // User can scan another GTIN immediately without answering any modal!
    const input = screen.getByLabelText(/Barcode manuell eingeben/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3017620422003' } });
    fireEvent.click(screen.getByRole('button', { name: 'Prüfen' }));
    expect(onScan).toHaveBeenCalledWith('3017620422003');
  });

  it('A08 DetailSheet shows both 016 and 018 candidates with reflection warning and supports confirm, edit, and dismiss', async () => {
    const entry = makeA08EntryWithOcrProposal();
    const onConfirmPackMark = vi.fn(async () => {});
    const onUploadLabelPhoto = vi.fn(async () => {});
    const onDismissOcr = vi.fn(async () => {});

    render(
      <DetailSheet
        entry={entry}
        topics={[]}
        existingOverride={null}
        onClose={vi.fn()}
        onConfirmPackMark={onConfirmPackMark}
        onUploadLabelPhoto={onUploadLabelPhoto}
        onDismissOcr={onDismissOcr}
        onSaveOverride={vi.fn(async () => {})}
        onRemoveOverride={vi.fn(async () => {})}
      />
    );

    // Shows uncertain proposal warning and both candidates with DB actor names
    expect(screen.getByText(/nicht automatisch übernommen/i)).toBeTruthy();
    expect(screen.getByText(/Käserei Almblick 016 GmbH/i)).toBeTruthy();
    expect(screen.getByText(/Käserei Talhof 018 GmbH/i)).toBeTruthy();
    expect(screen.getAllByText(/Reflexion \/ Glanzstelle/i).length).toBeGreaterThan(0);

    // One-tap confirmation of candidate DE BY-018 EG
    const confirm018Btn = screen.getByRole('button', { name: /DE BY-018 EG übernehmen/i });
    fireEvent.click(confirm018Btn);
    await waitFor(() => {
      expect(onConfirmPackMark).toHaveBeenCalledWith(
        'scan-a08-pack-1',
        'DE BY-018 EG',
        'ocr',
        'ocr-req-a08-1'
      );
    });

    // Editing a candidate pre-fills input for manual correction
    const edit016Btn = screen.getByRole('button', { name: /DE BY-016 EG bearbeiten/i });
    fireEvent.click(edit016Btn);
    const markInput = screen.getByLabelText(
      /Identitätskennzeichen manuell eingeben/i
    ) as HTMLInputElement;
    expect(markInput.value).toBe('DE BY-016 EG');

    // User fixes digit manually and submits
    fireEvent.change(markInput, { target: { value: 'DE EFP-18 EG' } });
    fireEvent.click(screen.getByRole('button', { name: /^Übernehmen$/i }));
    await waitFor(() => {
      expect(onConfirmPackMark).toHaveBeenCalledWith(
        'scan-a08-pack-1',
        'DE EFP-18 EG',
        'manual_mark',
        'ocr-req-a08-1'
      );
    });

    // Dismissing proposal
    fireEvent.click(screen.getByRole('button', { name: /Vorschlag verwerfen/i }));
    expect(onDismissOcr).toHaveBeenCalledWith('scan-a08-pack-1');
  });
});
