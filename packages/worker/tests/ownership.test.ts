import { it, expect } from 'vitest';
import {
  evaluateProduct,
  SnapshotPayloadSchema,
  computeSnapshotDataHash,
  DEFAULT_RULE_PROFILE,
  type LookupResponse,
} from '@impact-scan/shared';
import { MIGRATIONS, makeEnv, FIXED_NOW } from './helpers/research.js';
import { createTestD1 } from './helpers/sqliteD1.js';
import { createApp } from '../src/app.js';

const gtin = '2000000000206';
const proof = (id: string) => ({
  id,
  sourceName: 'Testregister',
  citationLocator: 'Seite ' + id,
  url: 'https://example.org/' + id,
});
const node = (id: string) => ({
  id,
  name: 'Test ' + id,
  validFrom: '2020-01-01',
  evidence: proof(id),
});
const report = {
  gtin,
  publisher: node('publisher'),
  group: node('group'),
  person: { ...node('person'), control: 'voting_majority' },
  action: {
    id: 'test-payment',
    classificationTopic: 'far_right',
    proceduralStatus: 'official_disclosure',
    country: 'US',
    recipient: 'Fiktiver Verein',
    occurredOn: '2026-03-01',
    kind: 'donation',
    evidence: proof('payment'),
    classification: proof('classification'),
  },
};
async function setup() {
  const db = createTestD1(MIGRATIONS);
  const env = makeEnv(db);
  const app = createApp({ now: () => FIXED_NOW });
  const send = (path: string, data: unknown, method = 'POST') =>
    app.request(
      path,
      { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) },
      env
    );
  await send(
    '/api/products/' + gtin,
    { name: 'Fiktives Buch', brandText: 'Imprint', productType: 'book' },
    'PUT'
  );
  const submit = (data: unknown) => send('/api/imports/ownership', data);
  const lookup = async () =>
    (await (await app.request('/api/lookup?gtin=' + gtin, {}, env)).json()) as LookupResponse;
  return { submit, db, lookup, app, env };
}
it('requires separate evidence for every step and evaluates the person online and offline', async () => {
  const { submit, db, lookup, app, env } = await setup();
  expect((await submit(report)).status).toBe(200);
  expect((await submit(report)).status).toBe(200);
  const result = await lookup();
  expect(result.evaluation.hits).toHaveLength(1);
  expect(result.evaluation.hits[0]).toMatchObject({
    directRole: 'published_by',
    actorName: 'Test person',
    path: [{ actorName: 'Test group' }, { actorName: 'Test person' }],
  });
  expect(result.evaluation.hits[0]?.evidenceIds).toHaveLength(5);
  const snap = SnapshotPayloadSchema.parse(
    await (await app.request('/api/snapshot', {}, env)).json()
  );
  expect(await computeSnapshotDataHash(snap.data)).toBe(snap.meta.sha256);
  const run = () =>
    evaluateProduct({ data: snap.data, gtin, evaluationDate: FIXED_NOW.toISOString() });
  expect(run().hits).toEqual(result.evaluation.hits);
  expect(
    evaluateProduct({
      data: snap.data,
      gtin,
      evaluationDate: FIXED_NOW.toISOString(),
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['labor'] },
    }).hits
  ).toHaveLength(0);
  for (const id of ['publisher', 'group', 'person', 'payment', 'classification']) {
    await db
      .prepare('UPDATE evidence SET retracted_at=? WHERE id=?')
      .bind(FIXED_NOW.toISOString(), id)
      .run();
    expect((await lookup()).evaluation.hits).toHaveLength(0);
    await db.prepare('UPDATE evidence SET retracted_at=NULL WHERE id=?').bind(id).run();
  }
  const owner = snap.data.actorRelationships.find((r) => r.targetActorId === 'person')!;
  owner.validTo = '2026-05-01';
  expect(run().hits).toHaveLength(0);
  owner.validTo = null;
  owner.validFrom = null;
  expect(run().hits).toHaveLength(0);
  owner.validFrom = '2020-01-01';
  owner.role = 'owned_by';
  expect(run().hits).toHaveLength(0);
  owner.role = 'controlled_by';
  snap.data.events[0]!.occurredOn = '2022-01-01';
  expect(run().hits).toHaveLength(0);
});
it('rejects unsupported ownership, duplicate proof and name collisions', async () => {
  const { submit, lookup } = await setup();
  expect(
    (await submit({ ...report, person: { ...report.person, control: 'minority' } })).status
  ).toBe(400);
  expect(
    (
      await submit({
        ...report,
        action: { ...report.action, classification: report.action.evidence },
      })
    ).status
  ).toBe(400);
  expect(
    (
      await submit({
        ...report,
        person: { ...report.person, evidence: { ...proof('person'), sourceName: 'Wikidata' } },
      })
    ).status
  ).toBe(400);
  expect((await lookup()).evaluation.hits).toHaveLength(0);
  expect((await submit(report)).status).toBe(200);
  expect(
    (await submit({ ...report, person: { ...report.person, name: 'Andere Person' } })).status
  ).toBe(409);
});
it('recognizes a human P127 target as a candidate, never as evidence of control', async () => {
  const { WikidataClient } = await import('../src/services/wikidataClient.js');
  const wd = new WikidataClient(undefined, undefined, undefined, async (url) =>
    Response.json({
      entities: String(url).includes('ids=Q11&')
        ? {
            Q11: {
              labels: { de: { value: 'Testgruppe' } },
              claims: { P127: [{ mainsnak: { datavalue: { value: { id: 'Q21' } } } }] },
            },
          }
        : {
            Q21: {
              labels: { de: { value: 'Testperson' } },
              claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q5' } } } }] },
            },
          },
    })
  );
  const rich = await wd.fetchRichEntity('Q11');
  expect(rich?.entity.claims[0]).toMatchObject({
    targetIsPerson: true,
    needsPrimaryVerification: true,
  });
});
it('does not attribute personal actions via a minority holding or two conflicting sole owners', async () => {
  const { submit, db, lookup } = await setup();
  await submit({ ...report, person: { ...report.person, control: 'sole_owner' } });
  await db
    .prepare("UPDATE actor_relationships SET role='owned_by' WHERE target_actor_id='group'")
    .run();
  expect((await lookup()).evaluation.hits).toHaveLength(0);
  await db
    .prepare("UPDATE actor_relationships SET role='controlled_by' WHERE target_actor_id='group'")
    .run();
  await submit({
    ...report,
    person: { ...node('other'), control: 'sole_owner' },
    action: undefined,
  });
  expect((await lookup()).evaluation.hits).toHaveLength(0);
});
it('supports separate editions and does not inherit from a former controlling group', async () => {
  const { submit, db, lookup, app, env } = await setup();
  await submit(report);
  const other = '2000000000213';
  await app.request(
    '/api/products/' + other,
    {
      method: 'PUT',
      body: JSON.stringify({ name: 'Zweites Buch', brandText: 'Imprint', productType: 'book' }),
    },
    env
  );
  expect(
    (
      await submit({
        ...report,
        gtin: other,
        publisher: { ...report.publisher, evidence: proof('edition2') },
      })
    ).status
  ).toBe(200);
  expect(await db.prepare('SELECT COUNT(*) n FROM actors WHERE is_person=1').first('n')).toBe(1);
  await db
    .prepare("UPDATE actor_relationships SET valid_to='2026-07-01' WHERE target_actor_id='group'")
    .run();
  const result = await lookup();
  expect(result.evaluation.hits).toHaveLength(0);
  expect(result.evaluation.involvedActors.some((a) => a.isHistoricalOnly)).toBe(true);
});
it('accepts the documented synthetic example and withdraws its warning on revocation', async () => {
  const { readFileSync } = await import('node:fs');
  const content = readFileSync(new URL('../../../docs/phase-4.md', import.meta.url), 'utf8');
  const data = JSON.parse(content.split('```json')[1]!.split('```')[0]!);
  const { app, env, submit, lookup } = await setup();
  expect((await submit(data)).status).toBe(200);
  expect((await lookup()).evaluation.hits[0]?.actorName).toBe('Fiktive Person');
  const revoked = await app.request(
    '/api/review/statements',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statementType: 'evidence',
        statementId: 'test-einordnung',
        action: 'revoke',
      }),
    },
    env
  );
  expect(revoked.status).toBe(200);
  expect((await lookup()).evaluation.hits).toHaveLength(0);
  expect((await submit(data)).status).toBe(409);
});
it('rejects re-import with 409 after revoking a control relationship or personal event', async () => {
  const { app, env, submit, lookup } = await setup();
  expect((await submit(report)).status).toBe(200);
  const revokeRel = await app.request(
    '/api/review/statements',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statementType: 'actor_relationship',
        statementId: 'verified-person',
        action: 'revoke',
      }),
    },
    env
  );
  expect(revokeRel.status).toBe(200);
  expect((await lookup()).evaluation.hits).toHaveLength(0);
  expect((await submit(report)).status).toBe(409);

  const second = await setup();
  expect((await second.submit(report)).status).toBe(200);
  const revokeEvent = await second.app.request(
    '/api/review/statements',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statementType: 'event',
        statementId: 'verified-test-payment',
        action: 'revoke',
      }),
    },
    second.env
  );
  expect(revokeEvent.status).toBe(200);
  expect((await second.lookup()).evaluation.hits).toHaveLength(0);
  expect((await second.submit(report)).status).toBe(409);
});
it('rejects identical action and classification proof IDs during offline evaluation', async () => {
  const { app, env, submit } = await setup();
  expect((await submit(report)).status).toBe(200);
  const snap = SnapshotPayloadSchema.parse(
    await (await app.request('/api/snapshot', {}, env)).json()
  );
  snap.data.events[0]!.supportProof = {
    action: 'payment',
    classification: 'payment',
    recipient: 'Fiktiver Verein',
  };
  const evaluated = evaluateProduct({
    data: snap.data,
    gtin,
    evaluationDate: FIXED_NOW.toISOString(),
  });
  expect(evaluated.hits).toHaveLength(0);
  expect(evaluated.gaps).toContain(
    'Getrennte Belege für Handlung und Einordnung der Organisation fehlen.'
  );
});
it('sends legacy owner records to review without making a company accusation', async () => {
  const { submit, db, lookup, app, env } = await setup();
  await submit({ ...report, action: undefined });
  await db.exec(`INSERT INTO events(id,actor_id,category,event_type,title,summary,occurred_on,procedural_status,created_at)
 VALUES('old','publisher','other','owner_support:far_right','Old record','Legacy','2026-03-01','official_disclosure','2026-04-01');
 INSERT INTO statement_evidence VALUES('event','old','group','supports');`);
  expect((await lookup()).evaluation.hits).toHaveLength(0);
  const res = await app.request('/api/review/pending', {}, env);
  expect(await res.json()).toMatchObject({
    items: [{ statementId: 'old', status: 'candidate', roleOrCategory: 'legacy_owner' }],
  });
});
