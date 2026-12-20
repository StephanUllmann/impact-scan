import { describe, expect, it, vi } from 'vitest';
import {
  computeProductCategoryCoverage,
  computeSnapshotCategoryCoverage,
  DEFAULT_RULE_PROFILE,
  evaluateProduct,
  type LookupResponse,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import { createTestD1 } from './helpers/sqliteD1.js';
import { FIXED_NOW, LOCAL_SEEDS, MIGRATIONS, makeEnv } from './helpers/research.js';

const actorId = 'actor-test-obstgut';
const gtin = '2000000000121';
const evaluationDate = FIXED_NOW.toISOString();
const donation = {
  sourceKey: 'a-vorab',
  documentNumber: '21/8910',
  documentVersion: 'vorab',
  actorId,
  donorName: 'Obstgut Klar GmbH',
  donorKind: 'legal_entity',
  recipient: 'Partei A',
  donationDate: '2026-07-27',
  amountCents: 3_815_000,
  reportType: 'single_major_donation',
};
const final = { ...donation, sourceKey: 'a-final', documentVersion: 'final' };
const primary = { sourceName: 'Register', citationLocator: 'HRB 123' };

function setup(fetchFn?: typeof fetch) {
  const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
  const env = makeEnv(db);
  let time = FIXED_NOW.getTime();
  const app = createApp({ now: () => new Date(time), fetchFn });
  async function request(path: string, body?: unknown, status = 200, method = 'POST') {
    const response = await app.request(
      '/api/' + path,
      body === undefined
        ? {}
        : {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
      env
    );
    expect(response.status, path).toBe(status);
    return response.json();
  }
  const snapshot = async () => ((await request('snapshot')) as SnapshotPayload).data;
  const lookup = async (code = gtin) =>
    ((await request('lookup?gtin=' + code)) as LookupResponse).evaluation;
  const review = (body: object, status = 200) => request('review/statements', body, status);
  const dip = (records: object[], options = {}, status = 200) =>
    request(
      'imports/dip-donations',
      {
        records,
        importVersion: crypto.randomUUID(),
        checkedPeriod: '2026',
        ...options,
      },
      status
    );
  return {
    db,
    request,
    lookup,
    review,
    snapshot,
    dip,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('Primary evidence and conflict resolution', () => {
  const link = { statementType: 'product_actor_link', statementId: 'pal-nutella-wd-cand' };
  it.each(['Wikidata', 'Wikipedia (de)', 'Open Food Facts API v3'])(
    'rejects newly submitted %s hints as primary evidence',
    async (sourceName) => {
      const { review } = setup();
      await review({ ...link, action: 'confirm', evidence: { ...primary, sourceName } }, 422);
    }
  );

  it('rejects attempts to confirm another link with a revoked document', async () => {
    const { review, snapshot } = setup();
    const evidence = { ...primary, id: 'revoked' };
    await review({ ...link, action: 'confirm', evidence });
    await review({ statementType: 'evidence', statementId: evidence.id, action: 'revoke' });
    await review({ ...link, statementId: 'pal-test-a11', action: 'confirm', evidence }, 422);
    expect((await snapshot()).evidence.find((e) => e.id === evidence.id)?.retractedAt).toBe(
      evaluationDate
    );
  });

  it('reopens the candidate only when the last primary source is revoked', async () => {
    const { request, review, lookup } = setup();
    await request(
      'decisions/exclude-ferrero',
      {
        targetType: 'actor',
        targetId: 'actor-wd-q269792',
        decisionKind: 'exclusion_actor',
      },
      200,
      'PUT'
    );
    const status = async () => (await lookup('3017620422003')).effectiveStatus;
    expect(await status()).toBe('unknown');
    for (const id of ['one', 'two']) {
      await review({ ...link, action: 'confirm', evidence: { ...primary, id } });
    }
    await review({ statementType: 'evidence', statementId: 'one', action: 'revoke' });
    expect(await status()).toBe('avoid');
    await review({ statementType: 'evidence', statementId: 'two', action: 'revoke' });
    expect(await status()).toBe('unknown');
    expect(await request('review/pending')).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ ...link, status: 'candidate' })]),
    });
  });

  it.each([
    ['product_actor_link', 'pal-test-a11'],
    ['actor_relationship', 'rel-test-a11'],
  ])('resolves %s disputes in both queue and evaluation', async (statementType, statementId) => {
    const { review, request, lookup } = setup();
    const target = { statementType, statementId };
    await review({ ...target, action: 'dispute', evidence: primary });
    expect((await lookup('2000000000114')).gaps.join()).toContain('Widersprüchliche');
    await review({ ...target, action: 'confirm', evidence: primary });
    expect((await lookup('2000000000114')).gaps.join()).not.toContain('Widersprüchliche');
    expect(JSON.stringify(await request('review/pending'))).not.toContain(statementId);
  });
});

describe('DIP publication and selection', () => {
  it.each([null, 'missing-actor'])(
    'rejects a correction for %s before retracting any events',
    async (id) => {
      const { dip, request, snapshot } = setup();
      await dip([donation]);
      const before = await request('snapshot/meta');
      await dip(
        [{ ...final, actorId: id, supersedesSourceKey: donation.sourceKey }],
        { checkedActorIds: [actorId] },
        422
      );
      expect(await request('snapshot/meta')).toEqual(before);
      const data = await snapshot();
      expect(data.events.find((e) => e.donation)?.retractedAt).toBeNull();
      expect(data.checkRecords.some((c) => c.criterion.startsWith('political_donation'))).toBe(
        false
      );
    }
  );

  it('replaces preliminary records across imports and ignores stale replay', async () => {
    const { dip, snapshot } = setup();
    await dip([donation, { ...donation, recipient: 'Partei B', sourceKey: 'b' }]);
    expect(await dip([final])).toMatchObject({ supersededCount: 1 });
    await dip([donation]);
    const active = (await snapshot()).events.filter((e) => e.donation && !e.retractedAt);
    expect(active.map((e) => e.donation!.sourceKey).sort()).toEqual(['a-final', 'b']);
  });

  it('accepts a correction that changes the amount without reviving the original on replay', async () => {
    const { dip, snapshot } = setup();
    await dip([donation]);
    await dip([{ ...final, amountCents: 4_000_000, supersedesSourceKey: donation.sourceKey }]);
    await dip([donation]);
    const active = (await snapshot()).events.filter((e) => e.donation && !e.retractedAt);
    expect(active.map((e) => e.donation!.amountCents)).toEqual([4_000_000]);
  });

  it('requires a check matching the donation threshold, role and lookback', async () => {
    const { request, lookup, dip, snapshot } = setup();
    const rule = {
      id: 'my-rule',
      recipient: 'Partei A',
      minAmountCents: 3_500_001,
      lookbackMonths: 60,
    };
    await request(
      'decisions/my-rule',
      {
        targetType: 'rule',
        targetId: rule.id,
        decisionKind: 'exclusion_donation',
        donationRule: rule,
      },
      200,
      'PUT'
    );
    expect((await lookup()).effectiveStatus).toBe('unknown');
    const check = (periodStart: string) =>
      dip([], {
        allowEmptyConfirmedZero: true,
        checkedActorIds: [actorId],
        periodStart,
      });
    await check('2023-12-01');
    expect((await lookup()).effectiveStatus).toBe('unknown');
    await check('2021-12-01');
    expect((await lookup()).effectiveStatus).toBe('clear');
    const data = await snapshot();
    const evaluate = (minAmountCents: number, roles?: ['controlled_by']) =>
      evaluateProduct({
        data,
        gtin,
        evaluationDate,
        ruleProfile: {
          ...DEFAULT_RULE_PROFILE,
          donationExclusions: [{ ...rule, minAmountCents, roles }],
        },
      });
    expect(evaluate(3_500_000).effectiveStatus).toBe('unknown');
    expect(evaluate(1, ['controlled_by']).effectiveStatus).toBe('clear');
  });

  it('uses the role of the actual donor on a control path', async () => {
    const { dip, snapshot } = setup();
    await dip([{ ...final, actorId: 'actor-test-globalfood', donorName: 'GlobalFood Holding AG' }]);
    const data = await snapshot();
    const evaluate = (role: 'controlled_by' | 'brand_owned_by') =>
      evaluateProduct({
        data,
        gtin: '2000000000114',
        evaluationDate,
        ruleProfile: {
          ...DEFAULT_RULE_PROFILE,
          donationExclusions: [
            {
              id: 'r',
              recipient: 'Partei A',
              minAmountCents: 1,
              lookbackMonths: 36,
              roles: [role],
            },
          ],
        },
      });
    expect(evaluate('controlled_by').effectiveStatus).toBe('avoid');
    expect(evaluate('brand_owned_by').effectiveStatus).toBe('concern');
  });
});

it('applies the same proof, period and one-month expiry to category coverage and evaluation', async () => {
  const { snapshot } = setup();
  const data = await snapshot();
  const evaluate = (at = evaluationDate) => evaluateProduct({ gtin, data, evaluationDate: at });
  const coverage = (at = evaluationDate) =>
    computeProductCategoryCoverage(evaluate(at), data, at).find(
      (c) => c.category === 'environment'
    )!;
  expect(coverage().status).toBe('covered');
  expect(coverage('2027-01-01T00:00:00Z').status).toBe('expired');
  const check = data.checkRecords.find((c) => c.id === 'chk-test-a12-env')!;
  check.periodStart = '2026-01-01';
  expect(coverage().status).toBe('partial');
  check.periodStart = '2023-01-01';
  const proof = data.statementEvidence.find((s) => s.statementId === check.id)!;
  data.statementEvidence.push({ ...proof, stance: 'disputes' });
  expect(coverage().status).toBe('partial');
  data.statementEvidence.pop();
  data.statementEvidence = data.statementEvidence.filter((s) => s !== proof);
  expect(coverage().status).toBe('partial');
  data.statementEvidence.push({ ...proof, evidenceId: 'revoked' });
  data.evidence.push({ ...data.evidence[0]!, id: 'revoked', retractedAt: evaluationDate });
  expect(evaluate().effectiveStatus).toBe('unknown');
  expect(coverage().status).toBe('partial');
  data.actors = data.actors.filter((a) => a.id === actorId);
  expect(
    computeSnapshotCategoryCoverage(data, evaluationDate).find((c) => c.category === 'environment')
      ?.status
  ).toBe('partial');
});

it.each(['direct-parent-relationship', 'direct-parent', 'direct-parent-reporting-exception'])(
  'retries GLEIF after a 429 on %s and respects Retry-After',
  async (endpoint) => {
    let limited = true;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (limited && url.endsWith('/' + endpoint)) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '75' } });
      }
      if (
        url.includes('ultimate-parent') ||
        (endpoint.endsWith('exception') && url.endsWith('relationship'))
      ) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        data: {
          id: 'KY37LUS27QQX7BB93L28',
          attributes: {
            entity: { legalName: { name: 'Test' } },
            relationship: { relationshipStatus: 'ACTIVE' },
          },
        },
      });
    });
    const { request, advance } = setup(fetchFn as typeof fetch);
    const run = () =>
      request('research/actors/' + actorId, { scopes: ['gleif'], lei: '254900RVLKQM46QQVA12' });
    expect(await run()).toMatchObject({
      jobs: [{ job: { status: 'queued', retryAfterSeconds: 75 } }],
    });
    limited = false;
    advance(74000);
    expect(await run()).toMatchObject({ jobs: [{ job: { status: 'queued' } }] });
    advance(1000);
    expect(await run()).toMatchObject({ jobs: [{ job: { status: 'completed', attempts: 2 } }] });
  }
);

describe('Import integrity', () => {
  it.each(['periodStart', 'periodEnd'])(
    'distinguishes and counts donations dated only by %s',
    async (field) => {
      const { dip, snapshot } = setup();
      const records = ['2026-03-01', '2026-04-01'].map((date) => ({
        ...final,
        sourceKey: date,
        donationDate: null,
        [field]: date,
      }));
      const check = {
        checkedActorIds: [actorId],
        periodStart: '2026-04-01',
        periodEnd: '2026-04-30',
      };
      await dip(records, check);
      const data = await snapshot();
      expect(data.events.filter((e) => e.donation && !e.retractedAt)).toHaveLength(2);
      expect(
        data.checkRecords.find((c) => c.criterion.startsWith('political_donation'))?.outcome
      ).toBe('findings');
      await dip(records, { ...check, periodStart: '2026-04-02' });
      expect(
        (await snapshot()).checkRecords.find((c) => c.criterion.startsWith('political_donation'))
          ?.outcome
      ).toBe('no_findings');
    }
  );

  it('matches old period-only DIP identities on replay and replacement', async () => {
    const { db, dip, snapshot } = setup();
    const record = { ...donation, donationDate: null, periodEnd: '2026-07-27' };
    await dip([record]);
    await db
      .prepare(`UPDATE events SET dip_identity = json_set(dip_identity, '$[3]', '')
      WHERE category = 'political_donation'`)
      .run();
    await dip([record]);
    await dip([{ ...record, sourceKey: 'replacement', documentVersion: 'final' }]);
    expect(
      (await snapshot()).events
        .filter((e) => e.donation && !e.retractedAt)
        .map((e) => e.donation!.sourceKey)
    ).toEqual(['replacement']);
  });

  it('handles a preliminary donation stored before the identity migration', async () => {
    const { db, dip, snapshot } = setup();
    await dip([donation]);
    await db
      .prepare("UPDATE events SET dip_identity = NULL WHERE category = 'political_donation'")
      .run();
    await dip([final]);
    const active = (await snapshot()).events.filter((e) => e.donation && !e.retractedAt);
    expect(active.map((e) => e.donation!.sourceKey)).toEqual([final.sourceKey]);
  });

  it('repairs duplicate legacy versions when the final record is replayed', async () => {
    const { db, dip, snapshot } = setup();
    await dip([donation]);
    await dip([final]);
    await db
      .prepare(`UPDATE events SET dip_identity = NULL, retracted_at = NULL
      WHERE category = 'political_donation'`)
      .run();
    await dip([final]);
    const current = (await snapshot()).events.filter((e) => e.donation && !e.retractedAt);
    expect(current.map((e) => e.donation!.sourceKey)).toEqual([final.sourceKey]);
  });

  it('keeps actors, annual reports, and similar source keys distinct', async () => {
    const { dip, snapshot } = setup();
    await dip([final, { ...final, sourceKey: 'a_final', actorId: 'actor-test-globalfood' }]);
    await dip([
      {
        ...final,
        sourceKey: 'a/final',
        reportType: 'annual_summary',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
      },
    ]);
    expect((await snapshot()).events.filter((e) => e.donation && !e.retractedAt)).toHaveLength(3);
  });

  it('rejects source-key reassignment and cyclic corrections without retracting current versions', async () => {
    const { dip, snapshot } = setup();
    await dip([final]);
    await dip([{ ...final, actorId: 'actor-test-globalfood' }], {}, 422);
    await dip(
      [
        { ...donation, supersedesSourceKey: final.sourceKey },
        { ...final, supersedesSourceKey: donation.sourceKey },
      ],
      {},
      422
    );
    const active = (await snapshot()).events.filter((e) => e.donation && !e.retractedAt);
    expect(active.map((e) => e.actorId)).toEqual([actorId]);
  });

  const incident = {
    actorId,
    category: 'labor',
    eventType: 'ruling',
    title: 'Fall',
    summary: 'Test',
    occurredOn: '2026-05-12',
    caseNumber: '1',
    authorityOrCourt: 'Gericht',
    proceduralStatus: 'final_ruling',
    evidence: primary,
  };
  const importIncidents = (records: object[]) => ({
    importVersion: crypto.randomUUID(),
    checkedPeriod: '2026',
    records,
  });

  it.each([
    ['occurredOn', '15.12.2025'],
    ['occurredOn', '2026-02-30'],
    ['occurredOn', null],
    ['periodStart', '2026'],
  ])(
    'rejects incidents with %s = %s instead of hiding them from the evaluation',
    async (field, value) => {
      const { request, lookup } = setup();
      await request('imports/incidents', importIncidents([{ ...incident, [field]: value }]), 400);
      await request(
        'imports/incidents',
        importIncidents([{ ...incident, occurredOn: null, periodEnd: '2026-05-12' }])
      );
      expect((await lookup()).effectiveStatus).toBe('concern');
    }
  );

  it.each(['27.07.2026', null])(
    'rejects a donation dated %s before recording a clean check',
    async (donationDate) => {
      const { dip, snapshot } = setup();
      await dip([{ ...final, donationDate }], { checkedActorIds: [actorId] }, 400);
      await dip(
        [],
        { allowEmptyConfirmedZero: true, checkedActorIds: [actorId], periodStart: '01.12.2021' },
        400
      );
      expect(
        (await snapshot()).checkRecords.some((c) => c.criterion.startsWith('political_donation'))
      ).toBe(false);
    }
  );

  it('keeps every incident that shares an evidence document supported', async () => {
    const { request, lookup } = setup();
    const evidence = { ...primary, id: 'ruling' };
    const hits = async () => [...new Set((await lookup()).hits.map((h) => h.eventId))].sort();
    await request(
      'imports/incidents',
      importIncidents([
        { ...incident, id: 'a', evidence },
        { ...incident, id: 'b', occurredOn: '2026-04-03', evidence },
      ])
    );
    expect(await hits()).toEqual(['a', 'b']);
    await request(
      'imports/incidents',
      importIncidents([{ ...incident, id: 'a', evidence, retracted: true }])
    );
    expect(await hits()).toEqual(['b']);
  });

  it('keeps a document revoked when another incident cites it, even on retraction', async () => {
    const { request, review, snapshot, lookup, advance } = setup();
    const evidence = { ...primary, id: 'ruling' };
    await request('imports/incidents', importIncidents([{ ...incident, id: 'a', evidence }]));
    await review({ statementType: 'evidence', statementId: evidence.id, action: 'revoke' });
    advance(1000);
    for (const retracted of [true, false]) {
      await request(
        'imports/incidents',
        importIncidents([{ ...incident, id: 'b', evidence, retracted }])
      );
      expect((await lookup()).hits).toHaveLength(0);
      expect((await snapshot()).evidence.find((e) => e.id === evidence.id)?.retractedAt).toBe(
        evaluationDate
      );
    }
  });

  it('rejects conflicting citations atomically within a batch, across imports and in reviews', async () => {
    const { request, snapshot, review } = setup();
    const a = {
      ...incident,
      id: 'a',
      evidence: { ...primary, id: 'ruling', citationLocator: 'S. 1' },
    };
    const b = { ...a, id: 'b', evidence: { ...a.evidence, citationLocator: 'S. 2' } };
    const before = await request('snapshot/meta');
    await request('imports/incidents', importIncidents([a, b]), 422);
    expect(await request('snapshot/meta')).toEqual(before);
    expect((await snapshot()).events.some((e) => e.id === 'a')).toBe(false);
    await request('imports/incidents', importIncidents([a]));
    const after = await request('snapshot/meta');
    await request('imports/incidents', importIncidents([b]), 422);
    await request('imports/incidents', importIncidents([{ ...a, id: 'b', caseNumber: '2' }]), 422);
    await review(
      { statementType: 'event', statementId: 'a', action: 'dispute', evidence: b.evidence },
      422
    );
    expect(await request('snapshot/meta')).toEqual(after);
    expect((await snapshot()).evidence.find((e) => e.id === 'ruling')?.citationLocator).toBe(
      'Gericht, Az. 1: S. 1'
    );
  });

  it('checks all actor IDs in one query per batch and rejects partial PRTR and incident imports', async () => {
    const { db, request, snapshot } = setup();
    const prepare = vi.spyOn(db, 'prepare');
    const prtr = {
      actorId,
      facilityId: 'F1',
      facilityName: 'Test',
      location: 'Ort',
      reportingYear: 2025,
      pollutant: 'CO2',
      quantity: 20,
      unit: 'kg',
      medium: 'air',
      sourceUrl: 'https://example.org',
    };
    for (const [type, record] of [
      ['prtr', prtr],
      ['incidents', incident],
      ['dip-donations', final],
    ] as const) {
      prepare.mockClear();
      await request(
        'imports/' + type,
        {
          importVersion: 'invalid',
          checkedPeriod: '2026',
          records: [record, { ...record, actorId: 'missing', sourceKey: 'second' }],
        },
        422
      );
      expect(prepare.mock.calls.filter(([sql]) => /FROM actors\b/i.test(sql))).toHaveLength(1);
    }
    expect((await snapshot()).events.filter((e) => e.actorId === actorId)).toHaveLength(0);
  });
});

it('keeps a failed GLEIF parent lookup retryable and publishes no partial result', async () => {
  const { request } = setup(async (input) => {
    const url = String(input);
    if (url.endsWith('ultimate-parent-relationship')) return new Response(null, { status: 503 });
    return Response.json({
      data: {
        id: 'KY37LUS27QQX7BB93L28',
        attributes: {
          entity: { legalName: { name: 'Test' } },
          relationship: { relationshipStatus: 'ACTIVE' },
        },
      },
    });
  });
  const before = await request('snapshot/meta');
  expect(
    await request('research/actors/' + actorId, {
      scopes: ['gleif'],
      lei: '254900RVLKQM46QQVA12',
    })
  ).toMatchObject({ jobs: [{ job: { status: 'queued', errorCode: 'gleif_http_503' } }] });
  expect(await request('snapshot/meta')).toEqual(before);
});

it('stops supporting the former GLEIF parent when the parent changes', async () => {
  let parent = 'KY37LUS27QQX7BB93L28';
  const { request, snapshot, lookup } = setup(async (input) => {
    const url = String(input);
    if (url.includes('ultimate-parent') || (!parent && url.includes('direct-parent'))) {
      return new Response(null, { status: 404 });
    }
    return Response.json({
      data: {
        id: parent,
        attributes: {
          entity: { legalName: { name: 'Test' } },
          relationship: { relationshipStatus: 'ACTIVE' },
        },
      },
    });
  });
  const supported = async () => {
    await request('research/actors/' + actorId, {
      scopes: ['gleif'],
      lei: '254900RVLKQM46QQVA12',
      forceRefresh: true,
    });
    return (await snapshot()).statementEvidence
      .filter((s) => s.evidenceId.startsWith('ev-gleif-'))
      .map((s) => s.statementId);
  };
  const [former] = await supported();
  expect(former).toContain('ky37lus27qqx7bb93l28');
  const legacy = await snapshot();
  legacy.statementEvidence = legacy.statementEvidence.filter((s) => s.statementId !== former);
  expect(
    evaluateProduct({ data: legacy, gtin, evaluationDate }).involvedActors.some(
      (a) => a.role === 'consolidated_by' && a.evidenceStatus === 'confirmed'
    )
  ).toBe(false);
  parent = '529900T8BM49AURSDO55';
  expect(await supported()).toEqual([expect.stringContaining('529900t8bm49aursdo55')]);
  expect((await snapshot()).actorRelationships.find((r) => r.id === former)?.evidenceStatus).toBe(
    'revoked'
  );
  const activeParents = async () => [
    ...new Set(
      (await lookup()).involvedActors
        .filter(
          (a) =>
            a.role === 'consolidated_by' && !a.isHistoricalOnly && a.evidenceStatus === 'confirmed'
        )
        .map((a) => a.actorId)
    ),
  ];
  expect(await activeParents()).toEqual(['actor-lei-529900t8bm49aursdo55']);
  parent = '';
  expect(await supported()).toEqual([]);
  expect(await activeParents()).toEqual([]);
});
