// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RULE_PROFILE,
  RULE_VERSION,
  evaluateProduct,
  type AiUsageSummary,
  type PendingReviewItem,
  type PersonalDecision,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { DataSyncView } from '../src/components/DataSyncView.js';
import { DetailSheet } from '../src/components/DetailSheet.js';
import { RulesView } from '../src/components/RulesView.js';
import type { LocalScanEntry } from '../src/storage/db.js';

afterEach(() => {
  cleanup();
});

const SAMPLE_SNAPSHOT: SnapshotPayload = {
  meta: {
    version: 'phase3-test-v1',
    publishedAt: '2026-12-20T12:00:00Z',
    ruleVersion: RULE_VERSION,
    sha256: 'a'.repeat(64),
    counts: { products: 1, observations: 0, actors: 1, events: 1, evidence: 2 },
  },
  data: {
    products: [
      {
        id: 'p1',
        gtin: '4008452027589',
        name: 'Testmilch',
        brandText: 'Testmarke',
        source: 'seed',
        sourceUpdatedAt: '2026-12-20T00:00:00Z',
      },
    ],
    observations: [],
    actors: [
      {
        id: 'a1',
        kind: 'legal_entity',
        name: 'Test Molkerei GmbH',
        legalForm: 'GmbH',
        seat: 'München',
        companySize: 'medium',
        externalIds: { wikidata_qid: 'Q12345' },
        aliases: [],
      },
    ],
    productActorLinks: [
      {
        id: 'pal1',
        productId: 'p1',
        observationId: null,
        actorId: 'a1',
        role: 'brand_owned_by',
        validFrom: '2020-01-01',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-01-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
    ],
    actorRelationships: [],
    events: [
      {
        id: 'ev-prtr-1',
        actorId: 'a1',
        category: 'environment',
        eventType: 'prtr_release',
        title: 'PRTR 2025: CO2',
        summary: 'PRTR-Standortmeldung (2025): CO2 – 120000 kg/Jahr (Luft).',
        location: 'München',
        occurredOn: '2025-12-31',
        periodStart: '2025-01-01',
        periodEnd: '2025-12-31',
        proceduralStatus: 'official_disclosure',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      },
    ],
    evidence: [
      {
        id: 'ev1',
        sourceName: 'Register',
        datasetId: '1',
        url: 'https://example.org',
        documentVersion: 'v1',
        citationLocator: 'HRB 123',
        publishedAt: '2026-12-01',
        retrievedAt: '2026-12-01T00:00:00Z',
        usageRestriction: null,
        retractedAt: null,
      },
      {
        id: 'ev2',
        sourceName: 'Umweltbundesamt PRTR (thru.de)',
        datasetId: 'PRTR-1',
        url: 'https://thru.de/betrieb/1',
        documentVersion: '2025',
        citationLocator: 'PRTR-Betrieb 1',
        publishedAt: '2025-12-31',
        retrievedAt: '2026-12-20T00:00:00Z',
        usageRestriction: 'thru.de Nutzungsbedingungen',
        retractedAt: null,
      },
    ],
    statementEvidence: [
      {
        statementType: 'product_actor_link',
        statementId: 'pal1',
        evidenceId: 'ev1',
        stance: 'supports',
      },
      { statementType: 'event', statementId: 'ev-prtr-1', evidenceId: 'ev2', stance: 'supports' },
      {
        statementType: 'check_record',
        statementId: 'chk-env',
        evidenceId: 'ev2',
        stance: 'supports',
      },
    ],
    checkRecords: [
      {
        id: 'chk-env',
        actorId: 'a1',
        criterion: 'environment',
        periodStart: '2023-12-01T00:00:00Z',
        periodEnd: '2026-12-20T00:00:00Z',
        sourceVersion: 'PRTR-2025',
        coverageScope: 'Umweltregister',
        gaps: [],
        outcome: 'no_findings',
        checkedAt: '2026-12-20T00:00:00Z',
        recheckBy: '2027-01-15T00:00:00Z',
      },
    ],
    importRuns: [
      {
        id: 'imp-1',
        sourceName: 'Deutscher Bundestag/Bundesrat – DIP',
        sourceVersion: 'dip-2026-12',
        checkedPeriod: '2026-01-01 bis 2026-12-20',
        fetchedAt: '2026-12-20T11:00:00Z',
        outcome: 'success',
        importVersion: 'dip-2026-12-v1',
        usageRestriction: 'DIP-Nutzungsbedingungen',
        notes: '2 Unternehmensmeldungen übernommen.',
      },
    ],
  },
};

describe('Phase 3 PWA UI (personal donation rules, category coverage, import runs & review queue)', () => {
  it('allows creating and removing personal corporate donation exclusion rules and changing lookback months', async () => {
    const onChangeProfile = vi.fn(async () => {});
    const onAddDonation = vi.fn(async () => {});
    const onRemoveDecision = vi.fn(async () => {});

    const existingDecisions: PersonalDecision[] = [
      {
        id: 'don-existing',
        targetType: 'rule',
        targetId: 'don-existing',
        decisionKind: 'exclusion_donation',
        overrideStatus: null,
        donationRule: {
          id: 'don-existing',
          recipient: 'Partei Alt',
          minAmountCents: 10_000_00,
          lookbackMonths: 24,
          roles: ['brand_owned_by'],
        },
        note: 'Eigene Spendenregel',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ];

    render(
      <RulesView
        ruleProfile={DEFAULT_RULE_PROFILE}
        actors={SAMPLE_SNAPSHOT.data.actors}
        decisions={existingDecisions}
        onChangeRuleProfile={onChangeProfile}
        onAddActorExclusion={async () => {}}
        onAddDonationExclusion={onAddDonation}
        onRemoveDecision={onRemoveDecision}
      />
    );

    // Change violation lookback period
    fireEvent.change(screen.getByLabelText(/Rückschaufrist für Verstöße/i), {
      target: { value: '24' },
    });
    expect(onChangeProfile).toHaveBeenCalledWith(
      expect.objectContaining({ violationLookbackMonths: 24 })
    );

    // Create new donation exclusion rule
    fireEvent.change(screen.getByLabelText('Spendenempfänger'), {
      target: { value: 'Partei B' },
    });
    fireEvent.change(screen.getByLabelText('Mindestbetrag in Euro'), {
      target: { value: '35000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Markeninhaber' }));
    fireEvent.click(screen.getByRole('button', { name: 'Regel hinzufügen' }));

    await waitFor(() => {
      expect(onAddDonation).toHaveBeenCalledWith(
        {
          recipient: 'Partei B',
          minAmountCents: 35_000_00,
          lookbackMonths: 60,
          roles: ['brand_owned_by'],
        },
        ''
      );
    });

    // Remove existing donation rule
    fireEvent.click(screen.getByRole('button', { name: 'Spendenregel Partei Alt entfernen' }));
    expect(onRemoveDecision).toHaveBeenCalledWith('don-existing');
  });

  it.each([
    ['2026-12-20', 36, 'Abgedeckt'],
    ['2026-12-15', 36, 'Teilweise'],
    ['2026-12-20', 60, 'Teilweise'],
  ] as const)(
    'shows coverage for check on %s and %i months alongside neutral PRTR',
    (day, months, status) => {
      const data = structuredClone(SAMPLE_SNAPSHOT.data);
      data.checkRecords[0]!.checkedAt = day + 'T00:00:00Z';
      const ruleProfile = { ...DEFAULT_RULE_PROFILE, violationLookbackMonths: months };
      const evaluation = evaluateProduct({
        gtin: '4008452027589',
        data,
        ruleProfile,
        evaluationDate: '2026-12-20T12:00:00Z',
      });

      const entry: LocalScanEntry = {
        id: 'scan-cov-1',
        gtin: '4008452027589',
        scannedAt: '2026-12-20T12:00:00Z',
        rawMark: null,
        readMethod: 'barcode_only',
        syncState: 'synced',
        productName: 'Testmilch',
        evaluation,
        evidence: SAMPLE_SNAPSHOT.data.evidence,
        catalogLookupStatus: 'local_hit',
        attempts: 1,
        nextRetryAt: null,
        lastError: null,
        updatedAt: '2026-12-20T12:00:00Z',
      };

      render(
        <DetailSheet
          entry={entry}
          topics={[]}
          snapshotData={data}
          coverageOptions={{ ruleProfile }}
          existingOverride={null}
          onClose={() => {}}
          onConfirmPackMark={async () => {}}
          onUploadLabelPhoto={async () => {}}
          onDismissOcr={async () => {}}
          onSaveOverride={async () => {}}
          onRemoveOverride={async () => {}}
        />
      );

      expect(screen.getByLabelText('Quellenabdeckung je Kategorie')).toBeTruthy();
      expect(screen.getByText('Umwelt')).toBeTruthy();
      expect(screen.getByText('Arbeit & Soziales')).toBeTruthy();
      expect(screen.getByText('Parteispenden')).toBeTruthy();
      expect(screen.getByText('Lobbyregister')).toBeTruthy();
      expect(screen.getByText(status)).toBeTruthy();
      expect(screen.getByText(/PRTR-Standortmeldung/)).toBeTruthy();
    }
  );

  it('renders category coverage, import runs, separate document_extraction quota, and candidate review actions in DataSyncView', async () => {
    const onReview = vi.fn(async () => {});
    const aiUsage: AiUsageSummary = {
      today: '2026-12-20',
      configured: true,
      model: 'gemini-helium',
      location: 'global',
      features: [
        {
          feature: 'ocr',
          usageDate: '2026-12-20',
          dailyLimit: 50,
          reservedCount: 2,
          completedCount: 2,
          failedCount: 0,
          promptTokens: 1000,
          outputTokens: 200,
          thoughtsTokens: 50,
          estimatedCostMicroUsd: 3375,
          successfulAssignments: 1,
          costPerAssignmentMicroUsd: 3375,
        },
        {
          feature: 'document_extraction',
          usageDate: '2026-12-20',
          dailyLimit: 20,
          reservedCount: 1,
          completedCount: 1,
          failedCount: 0,
          promptTokens: 800,
          outputTokens: 150,
          thoughtsTokens: 80,
          estimatedCostMicroUsd: 2925,
          successfulAssignments: 0,
          costPerAssignmentMicroUsd: null,
        },
      ],
    };
    const pendingReviews: PendingReviewItem[] = [
      {
        statementType: 'actor_relationship',
        statementId: 'rel-wd-1',
        status: 'candidate',
        summary: 'Test Molkerei GmbH → Holding AG',
        actorId: 'a1',
        actorName: 'Test Molkerei GmbH',
        relatedLabel: 'Holding AG',
        roleOrCategory: 'owned_by',
        checkedAt: '2026-12-20T10:00:00Z',
        evidenceCount: 1,
        disputeCount: 0,
      },
    ];

    render(
      <DataSyncView
        snapshot={SAMPLE_SNAPSHOT}
        lastSyncAt="2026-12-20T12:00:00Z"
        isOnline={true}
        isSyncing={false}
        pendingCount={0}
        lastError={null}
        aiUsage={aiUsage}
        pendingReviews={pendingReviews}
        onSyncNow={async () => {}}
        onReviewStatement={onReview}
        onClearDevice={async () => {}}
      />
    );

    expect(screen.getByText('Quellenabdeckung je Kategorie')).toBeTruthy();
    expect(screen.getByText(/Quellen-Importläufe \(1\)/)).toBeTruthy();
    expect(screen.getByText(/Deutscher Bundestag\/Bundesrat – DIP/)).toBeTruthy();
    expect(screen.getByText(/Dokumentextraktion heute/)).toBeTruthy();
    expect(screen.getByText(/Offene Kandidaten & Konflikte \(1\)/)).toBeTruthy();

    fireEvent.change(
      screen.getByLabelText(/Primärbeleg oder Grund für Test Molkerei GmbH → Holding AG/i),
      { target: { value: 'HRB 12345, Gesellschafterliste 2026' } }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Mit Beleg bestätigen' }));

    await waitFor(() => {
      expect(onReview).toHaveBeenCalledWith({
        statementType: 'actor_relationship',
        statementId: 'rel-wd-1',
        action: 'confirm',
        evidence: {
          sourceName: 'Manuelle Primärbeleg-Prüfung',
          citationLocator: 'HRB 12345, Gesellschafterliste 2026',
        },
      });
    });
  });
});
it('shows the publisher and hides the oval for books', () => {
  const data = structuredClone(SAMPLE_SNAPSHOT.data);
  const product = data.products[0]!;
  product.productType = 'book';
  product.brandText = 'Testverlag';
  render(
    <DetailSheet
      entry={{
        id: 'book',
        gtin: product.gtin,
        scannedAt: '2026-12-20',
        readMethod: 'barcode_only',
        rawMark: null,
        syncState: 'synced',
        productName: 'Testbuch',
        evaluation: null,
        evidence: [],
        catalogLookupStatus: 'local_hit',
        attempts: 0,
        nextRetryAt: null,
        lastError: null,
        updatedAt: '2026-12-20',
      }}
      topics={[]}
      snapshotData={data}
      existingOverride={null}
      onClose={vi.fn()}
      onConfirmPackMark={vi.fn()}
      onUploadLabelPhoto={vi.fn()}
      onDismissOcr={vi.fn()}
      onSaveOverride={vi.fn()}
      onRemoveOverride={vi.fn()}
    />
  );
  expect(screen.getByText('Verlag · Testverlag')).toBeTruthy();
  expect(screen.queryByText('Oval fotografieren')).toBeNull();
});
it('previews the ownership chain and requires explicit confirmation before import', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const node = (id: string) => ({
    id,
    name: 'Beispiel ' + id,
    validFrom: '2020-01-01',
    evidence: {
      id,
      sourceName: 'Testregister',
      citationLocator: 'Seite ' + id,
      url: 'https://example.org/' + id,
    },
  });
  render(
    <DataSyncView
      snapshot={SAMPLE_SNAPSHOT}
      lastSyncAt={null}
      isOnline
      isSyncing={false}
      pendingCount={0}
      lastError={null}
      onSyncNow={vi.fn()}
      onClearDevice={vi.fn()}
      onImportOwnership={submit}
    />
  );
  fireEvent.change(screen.getByLabelText('Geprüfte Angaben als JSON'), {
    target: {
      value: JSON.stringify({
        gtin: '4008452027589',
        publisher: node('Verlag'),
        person: { ...node('Person'), control: 'sole_owner' },
      }),
    },
  });
  expect(screen.getByText(/Beispiel Verlag → Beispiel Person/)).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Geprüfte Angaben übernehmen' }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
});
it('saves corrected photo suggestions only when explicitly accepted', async () => {
  const { ProductForm } = await import('../src/components/ProductForm.js');
  const save = vi.fn().mockResolvedValue(undefined);
  render(
    <ProductForm online suggestion={{ productName: 'Falsch', brandText: 'Imprint' }} save={save} />
  );
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/Vorschlag bearbeiten/));
  fireEvent.change(screen.getByLabelText(/Produktart/), { target: { value: 'book' } });
  fireEvent.change(screen.getByLabelText('Titel'), { target: { value: 'Korrigiert' } });
  fireEvent.click(screen.getByText('Produkt speichern'));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      name: 'Korrigiert',
      brandText: 'Imprint',
      productType: 'book',
    })
  );
});
