import { describe, expect, it } from 'vitest';
import {
  computeSnapshotCategoryCoverage,
  DEFAULT_RULE_PROFILE,
  DEFAULT_TOPICS,
  evaluateProduct,
  type EventRecord,
  type RuleProfile,
  type SnapshotData,
} from '../src/index.js';

const now = '2026-12-20T10:00:00Z';
const gtin = '2000000000206';

function makeData(...events: Array<Partial<EventRecord>>): SnapshotData {
  const actor = (id: string, name: string) => ({
    id,
    name,
    kind: 'legal_entity' as const,
    legalForm: null,
    seat: null,
    companySize: 'large' as const,
    externalIds: {},
    aliases: [],
  });
  const span = {
    validFrom: '2015-01-01',
    validTo: null,
    checkedAt: '2026-12-01',
    recheckBy: null,
    evidenceStatus: 'confirmed' as const,
  };
  return {
    products: [
      { id: 'p', gtin, name: 'Keks', brandText: null, source: 'test', sourceUpdatedAt: null },
    ],
    observations: [],
    actors: [actor('firm', 'Firma'), actor('group', 'Konzern')],
    productActorLinks: [
      {
        id: 'pal',
        productId: 'p',
        observationId: null,
        actorId: 'firm',
        role: 'brand_owned_by',
        ...span,
      },
    ],
    actorRelationships: [
      { id: 'rel', sourceActorId: 'firm', role: 'controlled_by', targetActorId: 'group', ...span },
    ],
    events: events.map((e, i) => ({
      id: `e${i}`,
      actorId: 'firm',
      category: 'other',
      eventType: 'support:petro',
      title: 'Fördert Erdöl',
      summary: 'Fördert Erdöl.',
      location: null,
      occurredOn: null,
      periodStart: '2015-01-01',
      periodEnd: null,
      proceduralStatus: 'official_disclosure',
      remediationNote: null,
      donation: null,
      retractedAt: null,
      ...e,
    })),
    evidence: [
      {
        id: 'ev',
        sourceName: 'Register',
        datasetId: null,
        url: null,
        documentVersion: null,
        citationLocator: 'S. 1',
        publishedAt: null,
        retrievedAt: '2026-12-01',
        usageRestriction: null,
        retractedAt: null,
      },
    ],
    statementEvidence: [
      ['product_actor_link', 'pal'] as const,
      ['actor_relationship', 'rel'] as const,
      ...events.map((_, i) => ['event', `e${i}`] as const),
    ].map(([statementType, statementId]) => ({
      statementType,
      statementId,
      evidenceId: 'ev',
      stance: 'supports' as const,
    })),
    checkRecords: [],
  };
}

const run = (data: SnapshotData, profile: Partial<RuleProfile> = {}) =>
  evaluateProduct({
    gtin,
    data,
    evaluationDate: now,
    ruleProfile: { ...DEFAULT_RULE_PROFILE, ...profile },
  });

const donation = (
  donorKind: 'legal_entity' | 'private_individual',
  eventType: string,
  recipient = 'afd'
): Partial<EventRecord> => ({
  category: 'political_donation',
  eventType,
  occurredOn: '2025-09-01',
  donation: {
    amountCents: 100,
    currency: 'EUR',
    recipient,
    reportType: 'single_major_donation',
    sourceKey: 'k',
    donorKind,
  },
});

describe('topics', () => {
  it('counts an ongoing fact at the parent group, even when it began before the lookback window', () => {
    const result = run(makeData({ actorId: 'group' }));
    expect(result.automaticStatus).toBe('avoid');
    expect(result.hits[0]).toMatchObject({
      ruleId: 'topic:petro',
      summary: 'Fördert Erdöl',
      actorName: 'Konzern',
    });
  });

  it('ignores the fact when the topic is off, it is only alleged, or it ended long ago', () => {
    expect(run(makeData({}), { activeCriteria: ['environment'] }).hits).toEqual([]);
    expect(run(makeData({ proceduralStatus: 'allegation' })).hits).toEqual([]);
    expect(run(makeData({ periodEnd: '2018-01-01' })).hits).toEqual([]);
  });

  it('counts company and documented owner donations, but never an unlinked private donor', () => {
    expect(run(makeData(donation('legal_entity', 'donation'))).primaryReason).toBe('Spende an afd');
    expect(run(makeData(donation('private_individual', 'owner_donation'))).primaryReason).toBe(
      'Eigentümer: Spende an afd'
    );
    expect(run(makeData(donation('private_individual', 'donation'))).hits).toEqual([]);
    expect(run(makeData(donation('legal_entity', 'donation', 'Andere Partei'))).hits).toEqual([]);
  });

  it("supports a custom topic with the user's own companies", () => {
    const result = run(makeData(), {
      topics: [{ id: 'mine', label: 'Eigenes', donationRecipients: [], actorIds: ['group'] }],
      activeCriteria: ['topic:mine'],
    });
    expect(result.hits.map((h) => h.ruleId)).toEqual(['topic:mine']);
  });

  it('requires a donation check when custom recipients are added to a topic, and reports missing custom topic checks as gaps', () => {
    const data = makeData();
    data.productActorLinks.push({
      id: 'pal-fac',
      productId: 'p',
      observationId: null,
      actorId: 'firm',
      role: 'manufactured_by',
      validFrom: '2015-01-01',
      validTo: null,
      checkedAt: '2026-12-01',
      recheckBy: null,
      evidenceStatus: 'confirmed',
    });
    data.statementEvidence.push({
      statementType: 'product_actor_link',
      statementId: 'pal-fac',
      evidenceId: 'ev',
      stance: 'supports',
    });
    for (const actorId of ['firm', 'group']) {
      const id = `chk-petro-${actorId}`;
      data.checkRecords.push({
        id,
        actorId,
        criterion: 'topic:petro',
        periodStart: '2023-12-01T00:00:00Z',
        periodEnd: '2026-12-01T00:00:00Z',
        sourceVersion: '2026-12',
        coverageScope: 'Petro-Prüfung',
        gaps: [],
        outcome: 'no_findings',
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
      });
      data.statementEvidence.push({
        statementType: 'check_record',
        statementId: id,
        evidenceId: 'ev',
        stance: 'supports',
      });
    }

    // Without custom recipients, topic:petro check suffices for clear.
    expect(run(data, { activeCriteria: ['topic:petro'] }).automaticStatus).toBe('clear');

    // Adding a custom donation recipient to topic:petro requires a political_donation check.
    const petroWithDonation = DEFAULT_TOPICS.map((t) =>
      t.id === 'petro' ? { ...t, donationRecipients: ['Partei X'] } : t
    );
    const withCustomRecipient = run(data, {
      topics: petroWithDonation,
      activeCriteria: ['topic:petro'],
    });
    expect(withCustomRecipient.automaticStatus).toBe('unknown');
    expect(withCustomRecipient.gaps.some((g) => g.includes('Spendenprüfung'))).toBe(true);

    // An active custom topic without a server check cannot be clear and reports a gap explicitly.
    const withCustomTopic = run(data, {
      topics: [
        ...DEFAULT_TOPICS,
        { id: 'eigenes-1', label: 'Massentierhaltung', donationRecipients: [], actorIds: [] },
      ],
      activeCriteria: ['topic:petro', 'topic:eigenes-1'],
    });
    expect(withCustomTopic.automaticStatus).toBe('unknown');
    expect(withCustomTopic.gaps.some((g) => g.includes('Massentierhaltung'))).toBe(true);
  });

  it('counts proven topic facts as coverage findings and remediated or alleged facts as info only', () => {
    const data = makeData(
      { eventType: 'support:petro', proceduralStatus: 'official_disclosure' },
      { eventType: 'support:petro', proceduralStatus: 'remediated' },
      { eventType: 'support:petro', proceduralStatus: 'allegation' },
      donation('legal_entity', 'donation', 'AfD')
    );
    const coverage = computeSnapshotCategoryCoverage(data, now);
    const petro = coverage.find((c) => c.category === 'topic:petro');
    const farRight = coverage.find((c) => c.category === 'topic:far_right');

    expect(petro).toMatchObject({ findingsCount: 1, infoCount: 2 });
    expect(farRight).toMatchObject({ findingsCount: 1, infoCount: 0 });
  });
});
