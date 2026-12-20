import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DocumentExtractionResponseSchema,
  type LookupResponse,
  type PendingReviewItem,
} from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import type {
  VertexDocumentExtractionResult,
  VertexDocumentExtractor,
} from '../src/ai/vertexDocumentExtractor.js';
import type { Env } from '../src/types.js';
import { createTestD1 } from './helpers/sqliteD1.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  path.resolve(__dirname, '../migrations/0001_init.sql'),
  path.resolve(__dirname, '../migrations/0002_catalog.sql'),
  path.resolve(__dirname, '../migrations/0003_phase2_ocr.sql'),
  path.resolve(__dirname, '../migrations/0004_phase3_research.sql'),
];
const LOCAL_SEEDS = [
  path.resolve(__dirname, '../seeds/0001_products.sql'),
  path.resolve(__dirname, '../seeds/0002_local_fixtures.sql'),
];
const FIXED_NOW = new Date('2026-12-20T12:00:00Z');

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ALLOW_DEV_AUTH: 'true',
    CF_ACCESS_TEAM_DOMAIN: '',
    CF_ACCESS_AUD: '',
    OFF_USER_AGENT: 'impact-scan-test/0.3',
    OFF_API_BASE_URL: 'https://off.example.test',
    WIKIDATA_API_BASE_URL: 'https://wikidata.example.test/w/api.php',
    DEWIKI_API_BASE_URL: 'https://dewiki.example.test/w/api.php',
    GLEIF_API_BASE_URL: 'https://gleif.example.test/api/v1',
    LOBBYREGISTER_BASE_URL: 'https://lobby.example.test',
    DIP_API_BASE_URL: 'https://dip.example.test/api/v1',
    AI_OCR_DAILY_LIMIT: '5',
    AI_DOC_DAILY_LIMIT: '1',
    ...overrides,
  };
}

function makeFakeDocExtractor(
  handler: () => Promise<VertexDocumentExtractionResult>
): { extractor: VertexDocumentExtractor; calls: () => number } {
  let count = 0;
  const extractor = {
    config: {
      projectId: 'test-proj',
      location: 'global',
      ocrModel: 'gemini-helium',
      thinkingLevel: 'LOW',
      clientEmail: 'doc@test-proj.iam.gserviceaccount.com',
      privateKey: '',
      maxOutputTokens: 1024,
      uiTimeoutMs: 10_000,
      bgTimeoutMs: 25_000,
      inputPricePer1mMicroUsd: 1_500_000,
      outputPricePer1mMicroUsd: 7_500_000,
    },
    async extractFromApprovedDocument() {
      count++;
      return handler();
    },
  } as unknown as VertexDocumentExtractor;
  return { extractor, calls: () => count };
}

describe('Phase 3 verified research sources, deduplicated jobs & compliance', () => {
  it('fetches Wikidata/Wikipedia candidates, GLEIF consolidation (without inheritance), and Lobbyregister (neutral, no person lists) with workerd-safe fetch', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    let wikidataCalls = 0;
    let lobbyActive = true;

    const strictFetch = (async function (this: unknown, input: RequestInfo | URL) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation: fetch bound to class instance');
      }
      const url = typeof input === 'string' ? input : input.toString();

      if (url.includes('wikidata.example.test') && url.includes('ids=Q212193')) {
        wikidataCalls++;
        return Response.json({
          entities: {
            Q212193: {
              id: 'Q212193',
              lastrevid: 2576789538,
              labels: { de: { value: 'Nutella' } },
              aliases: { de: [{ value: 'Nutella Nuss-Nugat-Creme' }] },
              sitelinks: { dewiki: { title: 'Nutella' } },
              claims: {
                P127: [
                  {
                    rank: 'normal',
                    mainsnak: { datavalue: { value: { id: 'Q269792' } } },
                    references: [],
                  },
                ],
                P176: [
                  {
                    rank: 'preferred',
                    mainsnak: { datavalue: { value: { id: 'Q269792' } } },
                    references: [
                      {
                        snaks: {
                          P854: [{ datavalue: { value: 'https://www.ferrero.de/' } }],
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        });
      }
      if (url.includes('wikidata.example.test') && url.includes('ids=Q269792')) {
        return Response.json({
          entities: { Q269792: { id: 'Q269792', labels: { de: { value: 'Ferrero' } } } },
        });
      }
      if (url.includes('dewiki.example.test')) {
        return Response.json({
          query: {
            pages: [
              {
                pageid: 112323,
                title: 'Nutella',
                revisions: [{ revid: 271924510 }],
              },
            ],
          },
        });
      }
      if (url.endsWith('/lei-records/254900RVLKQM46QQVA12')) {
        return Response.json({
          data: {
            id: '254900RVLKQM46QQVA12',
            attributes: {
              lei: '254900RVLKQM46QQVA12',
              entity: {
                legalName: { name: 'Beispiel Marke GmbH' },
                legalAddress: { city: 'Frankfurt', country: 'DE' },
                status: 'ACTIVE',
              },
            },
          },
        });
      }
      if (url.endsWith('/direct-parent-relationship')) {
        return Response.json({
          data: {
            attributes: {
              relationship: {
                relationshipType: 'IS_DIRECTLY_CONSOLIDATED_BY',
                relationshipStatus: 'ACTIVE',
                relationshipPeriods: [
                  { startDate: '2020-01-01T00:00:00Z', periodType: 'RELATIONSHIP_PERIOD' },
                ],
              },
              registration: { corroborationLevel: 'ENTITY_SUPPLIED_ONLY' },
            },
          },
        });
      }
      if (url.endsWith('/direct-parent')) {
        return Response.json({
          data: {
            id: 'KY37LUS27QQX7BB93L28',
            attributes: {
              lei: 'KY37LUS27QQX7BB93L28',
              entity: {
                legalName: { name: 'HOLDING KONZERN AG' },
                legalAddress: { city: 'Zürich', country: 'CH' },
              },
            },
          },
        });
      }
      if (url.includes('ultimate-parent')) {
        return new Response('not found', { status: 404 });
      }
      if (url.includes('lobby.example.test/sucheJson/R002156/86959')) {
        return Response.json({
          registerNumber: 'R002156',
          registerEntryDetails: {
            registerEntryId: 86959,
            version: lobbyActive ? 29 : 30,
            validFromDate: '2024-01-01',
            lastUpdateDate: '2026-10-02T10:00:00Z',
            activeLobbyist: lobbyActive,
            registerEntryActive: lobbyActive,
          },
          lobbyistIdentity: {
            name: 'Beispiel Marke GmbH',
            // Must NEVER be stored:
            entrustedPersons: [{ firstName: 'Secret', lastName: 'Lobbyist' }],
            contactDetails: { email: 'private@example.test' },
          },
          activitiesAndInterests: {
            activityOperationType: 'SELF_REPRESENTATION',
            legislativeProjects: [
              { name: 'Lebensmittelkennzeichnungsgesetz', printedMattersNumber: 'BT-Drs. 21/1234' },
            ],
          },
        });
      }
      return new Response('unexpected url: ' + url, { status: 404 });
    }) as typeof fetch;

    const app = createApp({ fetchFn: strictFetch, now: () => FIXED_NOW });
    const env = makeEnv(db);

    // Run research across wikidata, gleif, lobbyregister for actor-test-a12-brand / actor-test-obstgut
    const res1 = await app.request(
      '/api/research/actors/actor-test-obstgut',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopes: ['wikidata', 'gleif', 'lobbyregister'],
          wikidataQid: 'Q212193',
          lei: '254900RVLKQM46QQVA12',
          lobbyregisterNumber: 'R002156',
          lobbyregisterEntryId: '86959',
        }),
      },
      env
    );
    expect(res1.status).toBe(200);
    expect(wikidataCalls).toBe(1);

    // Deduplicated job: repeating without forceRefresh does NOT re-fetch Wikidata!
    const res2 = await app.request(
      '/api/research/actors/actor-test-obstgut',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes: ['wikidata'], wikidataQid: 'Q212193' }),
      },
      env
    );
    expect(res2.status).toBe(200);
    expect(wikidataCalls).toBe(1);

    // Verify Wikidata claims stayed `candidate` (never auto-confirmed!)
    const pendingRes = await app.request('/api/review/pending', {}, env);
    expect(pendingRes.status).toBe(200);
    const { items } = (await pendingRes.json()) as { items: PendingReviewItem[] };
    const wdCandidates = items.filter(
      (i) => i.statementType === 'actor_relationship' && i.statementId.startsWith('rel-wd-')
    );
    expect(wdCandidates.length).toBeGreaterThanOrEqual(2);
    expect(wdCandidates.every((c) => c.status === 'candidate')).toBe(true);

    // Attempting to confirm a Wikidata candidate WITHOUT primary evidence must be rejected (422)
    const confirmNoPrimary = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'actor_relationship',
          statementId: wdCandidates[0]!.statementId,
          action: 'confirm',
        }),
      },
      env
    );
    expect(confirmNoPrimary.status).toBe(422);

    // Confirming with primary register evidence succeeds!
    const confirmWithPrimary = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'actor_relationship',
          statementId: wdCandidates[0]!.statementId,
          action: 'confirm',
          evidence: {
            sourceName: 'Unternehmensregister',
            citationLocator: 'Amtsgericht Frankfurt HRB 12345, Gesellschafterliste 2026',
            url: 'https://www.unternehmensregister.de/',
          },
        }),
      },
      env
    );
    expect(confirmWithPrimary.status).toBe(200);

    // Verify GLEIF consolidation stored as consolidated_by with Selbstauskunft, and Lobbyregister is neutral without person names
    const snapRes = await app.request('/api/snapshot', {}, env);
    const snapText = await snapRes.text();
    expect(snapText).toContain('ENTITY_SUPPLIED_ONLY');
    expect(snapText).toContain('consolidated_by');
    expect(snapText).toContain('Lebensmittelkennzeichnungsgesetz');
    expect(snapText).not.toContain('Secret');
    expect(snapText).not.toContain('private@example.test');

    // Update Lobbyregister to inactive -> must mark event retracted so old entry is not shown as active
    lobbyActive = false;
    const resInactive = await app.request(
      '/api/research/actors/actor-test-obstgut',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopes: ['lobbyregister'],
          lobbyregisterNumber: 'R002156',
          lobbyregisterEntryId: '86959',
          forceRefresh: true,
        }),
      },
      env
    );
    expect(resInactive.status).toBe(200);
    const lobbyRow = await db
      .prepare("SELECT retracted_at FROM events WHERE event_type = 'lobbyregister_entry'")
      .first<{ retracted_at: string | null }>();
    expect(lobbyRow?.retracted_at).not.toBeNull();
  });

  it('imports DIP corporate donations (A15/A16), rejects empty batches, imports neutral PRTR releases & verified incidents, and enforces review/conflict rules', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const app = createApp({ now: () => FIXED_NOW });
    const env = makeEnv(db);

    // 1. Empty DIP import rejected (422) without touching snapshot version
    const metaBefore = (await (await app.request('/api/snapshot/meta', {}, env)).json()) as {
      version: string;
    };
    const emptyDip = await app.request(
      '/api/imports/dip-donations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          importVersion: 'dip-empty-1',
          checkedPeriod: '2026-Q4',
          records: [],
        }),
      },
      env
    );
    expect(emptyDip.status).toBe(422);
    const metaAfterEmpty = (await (await app.request('/api/snapshot/meta', {}, env)).json()) as {
      version: string;
    };
    expect(metaAfterEmpty.version).toBe(metaBefore.version);

    // 2. Valid DIP import with private donor (skipped), vorab + final (deduped), and second party on same day (kept!)
    const dipRes = await app.request(
      '/api/imports/dip-donations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          importVersion: 'dip-2026-08-v1',
          checkedPeriod: '2026-01-01 bis 2026-12-20',
          checkedActorIds: ['actor-test-obstgut'],
          periodStart: '2023-12-01T00:00:00Z',
          periodEnd: '2026-12-20T00:00:00Z',
          records: [
            {
              sourceKey: 'dip-priv-1',
              documentNumber: '21/8910',
              documentVersion: 'final',
              pageNumber: 1,
              actorId: 'actor-test-obstgut',
              donorName: 'Privatperson',
              donorKind: 'private_individual',
              recipient: 'Partei X',
              amountCents: 40_000_00,
              reportType: 'single_major_donation',
              donationDate: '2026-07-27',
            },
            {
              sourceKey: 'dip-21-8910-a-vorab',
              documentNumber: '21/8910',
              documentVersion: 'vorab',
              pageNumber: 2,
              actorId: 'actor-test-obstgut',
              donorName: 'Obstgut Beispiel GmbH',
              donorKind: 'legal_entity',
              recipient: 'Partei A',
              amountCents: 38_150_00,
              reportType: 'single_major_donation',
              donationDate: '2026-07-27',
            },
            {
              sourceKey: 'dip-21-8910-a-final',
              documentNumber: '21/8910',
              documentVersion: 'final',
              pageNumber: 2,
              actorId: 'actor-test-obstgut',
              donorName: 'Obstgut Beispiel GmbH',
              donorKind: 'legal_entity',
              recipient: 'Partei A',
              amountCents: 38_150_00,
              reportType: 'single_major_donation',
              donationDate: '2026-07-27',
            },
            {
              sourceKey: 'dip-21-8910-b-final',
              documentNumber: '21/8910',
              documentVersion: 'final',
              pageNumber: 2,
              actorId: 'actor-test-obstgut',
              donorName: 'Obstgut Beispiel GmbH',
              donorKind: 'legal_entity',
              recipient: 'Partei B',
              amountCents: 38_150_00,
              reportType: 'single_major_donation',
              donationDate: '2026-07-27',
            },
          ],
        }),
      },
      env
    );
    expect(dipRes.status).toBe(200);
    const dipBody = (await dipRes.json()) as {
      importedCount: number;
      skippedPrivateCount: number;
      supersededCount: number;
    };
    expect(dipBody.importedCount).toBe(2);
    expect(dipBody.skippedPrivateCount).toBe(1);
    expect(dipBody.supersededCount).toBe(1);

    // 3. Import neutral PRTR site release -> must NOT trigger orange/red on A12 product!
    const prtrRes = await app.request(
      '/api/imports/prtr',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          importVersion: 'prtr-2025-v1',
          checkedPeriod: 'Berichtsjahr 2025',
          records: [
            {
              actorId: 'actor-test-obstgut',
              facilityId: 'PRTR-DE-1001',
              facilityName: 'Obstgut Kelterei',
              location: 'Bodensee',
              reportingYear: 2025,
              pollutant: 'Kohlendioxid (CO2)',
              quantity: 120000,
              unit: 'kg/Jahr',
              medium: 'air',
              sourceUrl: 'https://thru.de/betrieb/PRTR-DE-1001',
            },
          ],
        }),
      },
      env
    );
    expect(prtrRes.status).toBe(200);

    // A12 product must STILL be 'clear' (green) because donations & PRTR are neutral without a personal rule!
    const lookupBeforeRule = (await (
      await app.request('/api/lookup?gtin=2000000000121', {}, env)
    ).json()) as LookupResponse;
    expect(lookupBeforeRule.evaluation.effectiveStatus).toBe('clear');
    expect(lookupBeforeRule.evaluation.infoNotes.length).toBeGreaterThanOrEqual(3); // 2 donations + 1 PRTR

    // 4. Add personal donation exclusion rule for Partei B -> product immediately turns 'avoid' (🔴)!
    const putRule = await app.request(
      '/api/decisions/don-rule-partei-b',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'rule',
          targetId: 'don-rule-partei-b',
          decisionKind: 'exclusion_donation',
          donationRule: {
            id: 'don-rule-partei-b',
            recipient: 'Partei B',
            minAmountCents: 35_000_00,
            lookbackMonths: 36,
          },
        }),
      },
      env
    );
    expect(putRule.status).toBe(200);

    const lookupAfterRule = (await (
      await app.request('/api/lookup?gtin=2000000000121', {}, env)
    ).json()) as LookupResponse;
    expect(lookupAfterRule.evaluation.effectiveStatus).toBe('avoid');
    expect(lookupAfterRule.evaluation.primaryReason).toContain('Partei B');

    // Remove donation rule, then test verified environmental incident + conflict dispute + retraction!
    await app.request('/api/decisions/don-rule-partei-b', { method: 'DELETE' }, env);

    const incRes = await app.request(
      '/api/imports/incidents',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          importVersion: 'inc-2026-12-v1',
          checkedPeriod: '2026-12',
          records: [
            {
              id: 'ev-inc-obstgut-1',
              actorId: 'actor-test-obstgut',
              category: 'environment',
              eventType: 'water_pollution_ruling',
              title: 'Rechtskräftiger Bußgeldbescheid Abwasser',
              summary: 'Überschreitung von Einleitgrenzwerten festgestellt.',
              location: 'Bodensee',
              caseNumber: '42 OWi 123/26',
              authorityOrCourt: 'Regierungspräsidium Tübingen',
              occurredOn: '2026-06-15',
              proceduralStatus: 'final_ruling',
              remediationNote: 'Filteranlage im September 2026 nachgerüstet.',
              evidence: {
                sourceName: 'Regierungspräsidium Tübingen',
                citationLocator: 'Bescheid vom 15.06.2026, S. 3',
                url: 'https://example.org/bescheid-123-26',
              },
            },
          ],
        }),
      },
      env
    );
    expect(incRes.status).toBe(200);

    const lookupConcern = (await (
      await app.request('/api/lookup?gtin=2000000000121', {}, env)
    ).json()) as LookupResponse;
    expect(lookupConcern.evaluation.effectiveStatus).toBe('concern');
    expect(lookupConcern.evaluation.hits[0]?.remediationNote).toContain('Filteranlage');

    // Dispute the incident -> warning disappears and gap appears!
    const disputeRes = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'event',
          statementId: 'ev-inc-obstgut-1',
          action: 'dispute',
          reason: 'Einspruch anhängig, Rechtskraft widersprüchlich belegt.',
        }),
      },
      env
    );
    expect(disputeRes.status).toBe(200);

    const lookupDisputed = (await (
      await app.request('/api/lookup?gtin=2000000000121', {}, env)
    ).json()) as LookupResponse;
    expect(lookupDisputed.evaluation.effectiveStatus).toBe('unknown');
    expect(lookupDisputed.evaluation.gaps.some((g) => g.includes('strittig'))).toBe(true);

    // Revoke the incident completely -> back to 'clear'!
    const revokeRes = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'event',
          statementId: 'ev-inc-obstgut-1',
          action: 'revoke',
        }),
      },
      env
    );
    expect(revokeRes.status).toBe(200);
    const lookupRevoked = (await (
      await app.request('/api/lookup?gtin=2000000000121', {}, env)
    ).json()) as LookupResponse;
    expect(lookupRevoked.evaluation.effectiveStatus).toBe('clear');
  });

  it('runs optional Vertex document extraction under separate document_extraction daily quota, idempotently, without auto-publishing', async () => {
    const db = createTestD1([...MIGRATIONS, ...LOCAL_SEEDS]);
    const fake = makeFakeDocExtractor(async () => ({
      ok: true,
      output: {
        candidates: [
          {
            factKind: 'corporate_donation',
            actorName: 'The Goodforces GmbH',
            summary: 'Unternehmensspende über 38.150 EUR an Partei A.',
            citationLocator: 'Drucksache 21/8910, S. 2',
            verbatimQuote: 'The Goodforces GmbH · 38.150,00 EUR · 27.07.2026',
            occurredOn: '2026-07-27',
            amountCents: 38_150_00,
            recipient: 'Partei A',
            caseNumber: null,
            proceduralStatus: 'official_disclosure',
            confidence: 'high',
            warnings: [],
          },
        ],
        documentWarnings: [],
      },
      usage: {
        promptTokens: 800,
        outputTokens: 160,
        thoughtsTokens: 90,
        totalTokens: 1050,
        estimatedCostMicroUsd: 3075,
        latencyMs: 510,
        model: 'gemini-helium',
      },
    }));

    const app = createApp({ now: () => FIXED_NOW, vertexDocExtractor: fake.extractor });
    const env = makeEnv(db, { AI_DOC_DAILY_LIMIT: '1' });

    const reqBody = {
      requestId: 'doc-req-dip-21-8910',
      documentType: 'dip_bundestag_pdf_excerpt',
      sourceName: 'Deutscher Bundestag/Bundesrat – DIP',
      documentReference: 'Drucksache 21/8910, S. 2',
      textExcerpt: 'Unterrichtung durch die Präsidentin des Deutschen Bundestages: The Goodforces GmbH spendete am 27.07.2026 einen Betrag von 38.150 EUR an Partei A.',
    };

    const res1 = await app.request(
      '/api/research/extract-document',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqBody) },
      env
    );
    expect(res1.status).toBe(200);
    const parsed1 = DocumentExtractionResponseSchema.parse(await res1.json());
    expect(parsed1.requiresManualConfirmation).toBe(true);
    expect(parsed1.candidates).toHaveLength(1);
    expect(fake.calls()).toBe(1);

    // Same requestId + same payload -> idempotent cached response, zero extra Vertex call!
    const resRetry = await app.request(
      '/api/research/extract-document',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqBody) },
      env
    );
    expect(resRetry.status).toBe(200);
    expect(fake.calls()).toBe(1);

    // Second distinct document -> separate daily limit (1) exceeded -> 202 queued!
    const resQuota = await app.request(
      '/api/research/extract-document',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...reqBody, requestId: 'doc-req-dip-second' }),
      },
      env
    );
    expect(resQuota.status).toBe(202);
    const parsedQuota = DocumentExtractionResponseSchema.parse(await resQuota.json());
    expect(parsedQuota.errorCode).toBe('doc_quota_exceeded');
    expect(fake.calls()).toBe(1);
  });
});
