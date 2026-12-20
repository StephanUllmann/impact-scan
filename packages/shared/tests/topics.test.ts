import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RULE_PROFILE, evaluateProduct, type EventRecord, type RuleProfile, type SnapshotData,
} from '../src/index.js';

const now = '2026-12-20T10:00:00Z';
const gtin = '2000000000206';

function makeData(...events: Array<Partial<EventRecord>>): SnapshotData {
  const actor = (id: string, name: string) => ({
    id, name, kind: 'legal_entity' as const, legalForm: null, seat: null,
    companySize: 'large' as const, externalIds: {}, aliases: [],
  });
  const span = {
    validFrom: '2015-01-01', validTo: null, checkedAt: '2026-12-01', recheckBy: null,
    evidenceStatus: 'confirmed' as const,
  };
  return {
    products: [{ id: 'p', gtin, name: 'Keks', brandText: null, source: 'test', sourceUpdatedAt: null }],
    observations: [],
    actors: [actor('firm', 'Firma'), actor('group', 'Konzern')],
    productActorLinks: [{ id: 'pal', productId: 'p', observationId: null, actorId: 'firm', role: 'brand_owned_by', ...span }],
    actorRelationships: [{ id: 'rel', sourceActorId: 'firm', role: 'controlled_by', targetActorId: 'group', ...span }],
    events: events.map((e, i) => ({
      id: `e${i}`, actorId: 'firm', category: 'other', eventType: 'support:petro', title: 'Fördert Erdöl',
      summary: 'Fördert Erdöl.', location: null, occurredOn: null, periodStart: '2015-01-01', periodEnd: null,
      proceduralStatus: 'official_disclosure', remediationNote: null, donation: null, retractedAt: null, ...e,
    })),
    evidence: [{
      id: 'ev', sourceName: 'Register', datasetId: null, url: null, documentVersion: null,
      citationLocator: 'S. 1', publishedAt: null, retrievedAt: '2026-12-01', usageRestriction: null, retractedAt: null,
    }],
    statementEvidence: [
      ['product_actor_link', 'pal'] as const, ['actor_relationship', 'rel'] as const,
      ...events.map((_, i) => ['event', `e${i}`] as const),
    ].map(([statementType, statementId]) => ({ statementType, statementId, evidenceId: 'ev', stance: 'supports' as const })),
    checkRecords: [],
  };
}

const run = (data: SnapshotData, profile: Partial<RuleProfile> = {}) =>
  evaluateProduct({ gtin, data, evaluationDate: now, ruleProfile: { ...DEFAULT_RULE_PROFILE, ...profile } });

const donation = (donorKind: 'legal_entity' | 'private_individual', eventType: string, recipient = 'afd'): Partial<EventRecord> => ({
  category: 'political_donation', eventType, occurredOn: '2025-09-01',
  donation: { amountCents: 100, currency: 'EUR', recipient, reportType: 'single_major_donation', sourceKey: 'k', donorKind },
});

describe('topics', () => {
  it('counts an ongoing fact at the parent group, even when it began before the lookback window', () => {
    const result = run(makeData({ actorId: 'group' }));
    expect(result.automaticStatus).toBe('avoid');
    expect(result.hits[0]).toMatchObject({ ruleId: 'topic:petro', summary: 'Fördert Erdöl', actorName: 'Konzern' });
  });

  it('ignores the fact when the topic is off, it is only alleged, or it ended long ago', () => {
    expect(run(makeData({}), { activeCriteria: ['environment'] }).hits).toEqual([]);
    expect(run(makeData({ proceduralStatus: 'allegation' })).hits).toEqual([]);
    expect(run(makeData({ periodEnd: '2018-01-01' })).hits).toEqual([]);
  });

  it('counts company and documented owner donations, but never an unlinked private donor', () => {
    expect(run(makeData(donation('legal_entity', 'donation'))).primaryReason).toBe('Spende an afd');
    expect(run(makeData(donation('private_individual', 'owner_donation'))).primaryReason).toBe('Eigentümer: Spende an afd');
    expect(run(makeData(donation('private_individual', 'donation'))).hits).toEqual([]);
    expect(run(makeData(donation('legal_entity', 'donation', 'Andere Partei'))).hits).toEqual([]);
  });

  it('supports a custom topic with the user\'s own companies', () => {
    const result = run(makeData(), {
      topics: [{ id: 'mine', label: 'Eigenes', donationRecipients: [], actorIds: ['group'] }],
      activeCriteria: ['topic:mine'],
    });
    expect(result.hits.map(h => h.ruleId)).toEqual(['topic:mine']);
  });
});
