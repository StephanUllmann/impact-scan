import { describe, expect, it } from 'vitest';
import {
  computeProductCategoryCoverage,
  computeSnapshotCategoryCoverage,
  deduplicateDipDonations,
  evaluateProduct,
  evaluateWikidataClaims,
  isPrimaryLinkEvidence,
  validateImportBatch,
  type SnapshotData,
} from '../src/index.js';

describe('Phase 3 deterministic DIP donation deduplication (A15/A16)', () => {
  it('excludes private donors, preserves same-day donations to distinct recipients, separates annual summaries, and replaces preliminary versions', () => {
    const result = deduplicateDipDonations([
      // Private donor must NEVER be imported into corporate records (A15)
      {
        sourceKey: 'dip-21-8910-priv',
        documentNumber: '21/8910',
        documentVersion: 'final',
        pageNumber: 1,
        actorId: null,
        donorName: 'Max Mustermann',
        donorKind: 'private_individual',
        recipient: 'Partei A',
        amountCents: 40_000_00,
        currency: 'EUR',
        reportType: 'single_major_donation',
        donationDate: '2026-07-27',
        noticeReceivedDate: '2026-07-28',
        publishedAt: '2026-07-29',
        periodStart: null,
        periodEnd: null,
        url: 'https://dserver.bundestag.de/btd/21/089/2108910.pdf#page=1',
        supersedesSourceKey: null,
        retracted: false,
      },
      // Preliminary version of donation 1 (vorab)
      {
        sourceKey: 'dip-21-8910-p2-a-vorab',
        documentNumber: '21/8910',
        documentVersion: 'vorab',
        pageNumber: 2,
        actorId: 'actor-goodforces',
        donorName: 'The Goodforces GmbH',
        donorKind: 'legal_entity',
        recipient: 'Partei A',
        amountCents: 38_150_00,
        currency: 'EUR',
        reportType: 'single_major_donation',
        donationDate: '2026-07-27',
        noticeReceivedDate: '2026-07-27',
        publishedAt: '2026-07-28',
        periodStart: null,
        periodEnd: null,
        url: 'https://dserver.bundestag.de/btd/21/089/2108910.pdf#page=2',
        supersedesSourceKey: null,
        retracted: false,
      },
      // Final version of donation 1 -> must supersede vorab!
      {
        sourceKey: 'dip-21-8910-p2-a-final',
        documentNumber: '21/8910',
        documentVersion: 'final',
        pageNumber: 2,
        actorId: 'actor-goodforces',
        donorName: 'The Goodforces GmbH',
        donorKind: 'legal_entity',
        recipient: 'Partei A',
        amountCents: 38_150_00,
        currency: 'EUR',
        reportType: 'single_major_donation',
        donationDate: '2026-07-27',
        noticeReceivedDate: '2026-07-27',
        publishedAt: '2026-08-01',
        periodStart: null,
        periodEnd: null,
        url: 'https://dserver.bundestag.de/btd/21/089/2108910.pdf#page=2',
        supersedesSourceKey: null,
        retracted: false,
      },
      // Same donor, same date, same amount (38.150 EUR), DIFFERENT recipient -> MUST stay separate!
      {
        sourceKey: 'dip-21-8910-p2-b-final',
        documentNumber: '21/8910',
        documentVersion: 'final',
        pageNumber: 2,
        actorId: 'actor-goodforces',
        donorName: 'The Goodforces GmbH',
        donorKind: 'legal_entity',
        recipient: 'Partei B',
        amountCents: 38_150_00,
        currency: 'EUR',
        reportType: 'single_major_donation',
        donationDate: '2026-07-27',
        noticeReceivedDate: '2026-07-27',
        publishedAt: '2026-08-01',
        periodStart: null,
        periodEnd: null,
        url: 'https://dserver.bundestag.de/btd/21/089/2108910.pdf#page=2',
        supersedesSourceKey: null,
        retracted: false,
      },
      // Annual summary (> 10.000 EUR) for same donor & recipient -> kept separate from single donation!
      {
        sourceKey: 'dip-annual-2026-a',
        documentNumber: '21/9900',
        documentVersion: 'final',
        pageNumber: 42,
        actorId: 'actor-goodforces',
        donorName: 'The Goodforces GmbH',
        donorKind: 'legal_entity',
        recipient: 'Partei A',
        amountCents: 38_150_00,
        currency: 'EUR',
        reportType: 'annual_summary',
        donationDate: null,
        noticeReceivedDate: null,
        publishedAt: '2027-03-01',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        url: 'https://dserver.bundestag.de/btd/21/099/2109900.pdf#page=42',
        supersedesSourceKey: null,
        retracted: false,
      },
    ]);

    expect(result.skippedPrivateCount).toBe(1);
    expect(result.duplicateCount).toBe(1);
    expect(result.supersededKeys).toEqual(['dip-21-8910-p2-a-vorab']);
    expect(result.accepted.map((r) => r.sourceKey)).toEqual([
      'dip-21-8910-p2-a-final',
      'dip-21-8910-p2-b-final',
      'dip-annual-2026-a',
    ]);
  });
});

describe('Phase 3 Wikidata candidate evaluation & import batch validation', () => {
  it('keeps Wikidata claims as unconfirmed hints, deduplicates references, and marks deprecated/historical entries', () => {
    const evaluated = evaluateWikidataClaims(
      [
        {
          property: 'P127',
          targetQid: 'Q269792',
          targetLabel: 'Ferrero',
          rank: 'normal',
          validFrom: null,
          validTo: null,
          referenceUrls: [],
        },
        {
          property: 'P176',
          targetQid: 'Q269792',
          targetLabel: 'Ferrero',
          rank: 'preferred',
          validFrom: '1964-01-01',
          validTo: null,
          referenceUrls: ['https://example.org/ref1', 'https://example.org/ref1'],
        },
        {
          property: 'P749',
          targetQid: 'Q999999',
          targetLabel: 'Alte Mutter AG',
          rank: 'deprecated',
          validFrom: '2000-01-01',
          validTo: '2020-12-31',
          referenceUrls: ['https://example.org/old'],
        },
      ],
      '2026-12-20T10:00:00Z'
    );

    expect(evaluated).toHaveLength(3);
    expect(evaluated[0]!.needsPrimaryVerification).toBe(true);
    expect(evaluated[0]!.referenceCount).toBe(0);
    expect(evaluated[1]!.referenceCount).toBe(1); // Duplicate reference counted once!
    expect(evaluated[1]!.role).toBe('manufactured_by');
    expect(evaluated[2]!.isHistorical).toBe(true);
  });

  it('rejects empty import batches by default to prevent overwriting valid datasets', () => {
    expect(
      validateImportBatch({ sourceName: 'DIP', importVersion: 'v1', recordCount: 0 }).valid
    ).toBe(false);
    expect(
      validateImportBatch({
        sourceName: 'DIP',
        importVersion: 'v1',
        recordCount: 0,
        allowEmptyConfirmedZero: true,
      }).valid
    ).toBe(true);
  });
});

describe('Phase 3 per-category coverage visibility', () => {
  it('computes covered, expired, partial, and uncovered statuses per category', () => {
    const data: SnapshotData = {
      products: [
        {
          id: 'p1',
          gtin: '4008452027589',
          name: 'Testmilch',
          brandText: 'Testmarke',
          source: 'seed',
          sourceUpdatedAt: '2026-12-01T00:00:00Z',
        },
      ],
      observations: [],
      actors: [
        {
          id: 'a1',
          kind: 'legal_entity',
          name: 'Test GmbH',
          legalForm: 'GmbH',
          seat: 'München',
          companySize: 'medium',
          externalIds: {},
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
          id: 'ev-lobby-1',
          actorId: 'a1',
          category: 'lobbying',
          eventType: 'lobbyregister_entry',
          title: 'Lobbyregister R002156',
          summary: 'Registriert im Lobbyregister (Version 29).',
          location: 'Berlin',
          occurredOn: '2026-10-02',
          periodStart: null,
          periodEnd: null,
          proceduralStatus: 'neutral_registry',
          remediationNote: null,
          donation: null,
          retractedAt: null,
        },
      ],
      evidence: [
        {
          id: 'ev1',
          sourceName: 'Register',
          datasetId: 'd1',
          url: 'https://example.org',
          documentVersion: 'v1',
          citationLocator: 'Eintrag 1',
          publishedAt: '2026-12-01',
          retrievedAt: '2026-12-01T00:00:00Z',
          usageRestriction: null,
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
        {
          statementType: 'event',
          statementId: 'ev-lobby-1',
          evidenceId: 'ev1',
          stance: 'supports',
        },
        {
          statementType: 'check_record',
          statementId: 'chk-env',
          evidenceId: 'ev1',
          stance: 'supports',
        },
        {
          statementType: 'check_record',
          statementId: 'chk-lab',
          evidenceId: 'ev1',
          stance: 'supports',
        },
      ],
      checkRecords: [
        {
          id: 'chk-env',
          actorId: 'a1',
          criterion: 'environment',
          periodStart: '2023-12-01T00:00:00Z',
          periodEnd: '2026-12-01T00:00:00Z',
          sourceVersion: 'PRTR-2026',
          coverageScope: 'Umweltregister',
          gaps: [],
          outcome: 'no_findings',
          checkedAt: '2026-12-01T00:00:00Z',
          recheckBy: '2027-01-01T00:00:00Z',
        },
        {
          id: 'chk-lab',
          actorId: 'a1',
          criterion: 'labor',
          periodStart: '2023-01-01T00:00:00Z',
          periodEnd: '2026-01-01T00:00:00Z',
          sourceVersion: 'Arbeit-2026',
          coverageScope: 'Behördenbescheide',
          gaps: [],
          outcome: 'no_findings',
          checkedAt: '2026-01-01T00:00:00Z',
          recheckBy: '2026-06-01T00:00:00Z', // expired!
        },
      ],
    };

    const evaluation = evaluateProduct({
      gtin: '4008452027589',
      data,
      evaluationDate: '2026-12-20T10:00:00Z',
    });

    const coverage = computeProductCategoryCoverage(evaluation, data, '2026-12-20T10:00:00Z');
    const byCat = new Map(coverage.map((c) => [c.category, c]));
    expect(byCat.get('environment')?.status).toBe('covered');
    expect(byCat.get('labor')?.status).toBe('expired');
    expect(byCat.get('political_donation')?.status).toBe('uncovered');
    expect(byCat.get('lobbying')?.infoCount).toBe(1);

    const snapCoverage = computeSnapshotCategoryCoverage(data, '2026-12-20T10:00:00Z');
    // Three default topics plus the four fixed categories
    expect(snapCoverage).toHaveLength(7);
  });

  it('rejects AI synthesis, automated brand-reuse, and research lists as primary link evidence', () => {
    expect(
      isPrimaryLinkEvidence({
        sourceName: 'KI-gestützte Quellenauswertung (Gemini)',
        citationLocator: 'Markenzuordnung für Produkt (Konfidenz: high)',
        url: 'https://api.gleif.org/api/v1/lei-records/KY37LUS27QQX7BB93L28',
      })
    ).toBe(false);

    expect(
      isPrimaryLinkEvidence({
        sourceName: 'Automatisierte Marken-Zuordnung',
        citationLocator: 'Marke dem bereits geprüften Unternehmen zugeordnet.',
        url: null,
      })
    ).toBe(false);

    expect(
      isPrimaryLinkEvidence({
        sourceName: 'Yale CELI Russia List',
        citationLocator: 'Scaling Back: Nestle',
        url: 'https://som.yale.edu/story/2022/over-1000-companies-have-curtailed-operations-russia-some-remain',
      })
    ).toBe(false);

    expect(
      isPrimaryLinkEvidence({
        sourceName: 'GLEIF LEI-Register',
        citationLocator: 'LEI KY37LUS27QQX7BB93L28 — Nestlé S.A.',
        url: 'https://api.gleif.org/api/v1/lei-records/KY37LUS27QQX7BB93L28',
      })
    ).toBe(false);

    expect(
      isPrimaryLinkEvidence({
        sourceName: 'Handelsregister',
        citationLocator: 'HRB 12345',
        url: null,
      })
    ).toBe(true);
  });
});
