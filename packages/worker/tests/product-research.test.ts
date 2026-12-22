import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanJobResponse } from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import {
  VertexCompanyAnalyzer,
  type AnalyzedFinding,
  type CompanyAnalysisOutput,
  type CompanyResearchDossier,
} from '../src/ai/vertexCompanyAnalyzer.js';
import {
  clearBundestagDonationsCacheForTests,
  parseBundestagDonationsHtml,
} from '../src/services/bundestagDonationsClient.js';
import {
  mapFindingToEventColumns,
  prepareFindingsForPersistence,
} from '../src/services/research/findingMapper.js';
import { collectOpenDataDossier } from '../src/services/research/openDataCollector.js';
import { selectRelevantWikipediaExcerpt } from '../src/services/wikidataClient.js';
import { clearYaleCeliCacheForTests, parseYaleCeliHtml } from '../src/services/yaleCeliClient.js';
import { createTestD1 } from './helpers/sqliteD1.js';
import { FIXED_NOW, MIGRATIONS, makeEnv } from './helpers/research.js';

const SAMPLE_YALE_HTML = `
  <h2>Digging In</h2>
  <table><tbody>
    <tr class="table__row"><td class="table__cell">Ritter Sport</td><td class="table__cell">continues full operations in Russia</td><td class="table__cell">Consumer Staples</td><td class="table__cell">Germany</td></tr>
  </tbody></table>
  <h2>Scaling Back</h2>
  <table><tbody>
    <tr class="table__row"><td class="table__cell">Nestle</td><td class="table__cell">halted non-essential imports/exports to Russia, stopped all advertising, and suspended all capital investment</td><td class="table__cell">Consumer Staples</td><td class="table__cell">Switzerland</td></tr>
  </tbody></table>
  <h2>Withdrawal</h2>
  <table><tbody>
    <tr class="table__row"><td class="table__cell">Example Exit Corp</td><td class="table__cell">sold all Russian operations</td><td class="table__cell">Industrials</td><td class="table__cell">Germany</td></tr>
  </tbody></table>
`;

const SAMPLE_BUNDESTAG_HTML = `
  <table><tbody>
    <tr><th colspan="5"><p><strong>Dezember 2025</strong></p></th></tr>
    <tr>
      <td><p>AfD</p></td>
      <td><p>50.000 Euro</p></td>
      <td><p><span>Musterfirma GmbH</span><br /><span>Geheimstraße 12</span><br /><span>10115 Berlin</span></p></td>
      <td><p>09.12.2025</p></td>
      <td><p>29.12.2025<br />Drs. <a href="https://dserver.bundestag.de/btd/21/040/2104050.pdf">21/4050</a></p></td>
    </tr>
  </tbody></table>
`;

function createMockAnalyzer(
  handler: (
    dossier: CompanyResearchDossier
  ) => Promise<CompanyAnalysisOutput> | CompanyAnalysisOutput
): VertexCompanyAnalyzer {
  const fake = {
    config: {
      projectId: 'test-proj',
      location: 'global',
      ocrModel: 'gemini-helium',
      clientEmail: 'test@example.com',
      privateKey: '',
      maxOutputTokens: 2048,
      uiTimeoutMs: 10_000,
      bgTimeoutMs: 25_000,
      inputPricePer1mMicroUsd: 1_500_000,
      outputPricePer1mMicroUsd: 7_500_000,
    },
    analyzeOpenSources: vi.fn(async (dossier: CompanyResearchDossier) => {
      const analysis = await handler(dossier);
      const allowedUrls = new Set(dossier.sources.map((s) => s.url));
      const grounded = analysis.findings.filter((f) => allowedUrls.has(f.sourceUrl));
      return {
        ok: true as const,
        analysis: { ...analysis, findings: grounded },
        usage: {
          promptTokens: 800,
          outputTokens: 250,
          thoughtsTokens: 120,
          totalTokens: 1170,
          estimatedCostMicroUsd: 3975,
          latencyMs: 950,
          model: 'gemini-helium',
        },
      };
    }),
  };
  return fake as unknown as VertexCompanyAnalyzer;
}

describe('Automated open-data + Gemini product research (Way A + Way B)', () => {
  beforeEach(() => {
    clearYaleCeliCacheForTests();
    clearBundestagDonationsCacheForTests();
  });

  it('parses Yale CELI grades, Bundestag donations (stripping addresses), and relevant Wikipedia sections', () => {
    const yale = parseYaleCeliHtml(SAMPLE_YALE_HTML);
    expect(yale).toHaveLength(3);
    expect(yale[0]).toMatchObject({ companyName: 'Ritter Sport', grade: 'F' });
    expect(yale[1]).toMatchObject({ companyName: 'Nestle', grade: 'C', country: 'Switzerland' });
    expect(yale[2]).toMatchObject({ companyName: 'Example Exit Corp', grade: 'A' });

    const donations = parseBundestagDonationsHtml(
      SAMPLE_BUNDESTAG_HTML,
      2025,
      'https://bt.example.test/fundstellen50000/2025',
      FIXED_NOW.toISOString()
    );
    expect(donations).toHaveLength(1);
    expect(donations[0]).toMatchObject({
      party: 'AfD',
      amountCents: 5_000_000,
      donorName: 'Musterfirma GmbH',
      donatedOn: '2025-12-09',
      drucksache: 'Drs. 21/4050',
      sourceUrl: 'https://dserver.bundestag.de/btd/21/040/2104050.pdf',
    });
    expect(donations[0]!.donorName).not.toContain('Geheimstraße');

    const longWiki = [
      'Nestlé ist ein Schweizer Lebensmittelkonzern.',
      '== Geschichte ==\n' + 'A'.repeat(4000),
      '== Sport-Sponsoring ==\n' + 'B'.repeat(4000),
      '== Aktivitäten in Russland und der Ukraine nach 2022 ==\nNestlé blieb nach 2022 in Russland aktiv.',
    ].join('\n\n');
    const excerpt = selectRelevantWikipediaExcerpt(longWiki, 4500);
    expect(excerpt).toContain('Nestlé ist ein Schweizer Lebensmittelkonzern.');
    expect(excerpt).toContain('Aktivitäten in Russland und der Ukraine nach 2022');
    expect(excerpt).not.toContain('Sport-Sponsoring');
  });

  it('automatically fetches free open data and evaluates KitKat/Nestlé via Gemini on POST /api/scans, then reuses cached actor for sibling Nestlé scans', async () => {
    const db = createTestD1([...MIGRATIONS]);
    const yaleUrl = 'https://yale.example.test/russia';
    const btBase = 'https://bt.example.test/fundstellen50000';

    const fetchFn: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.includes('/api/v3/product/3800020411957')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            product: {
              code: '3800020411957',
              product_name: 'KitKat Chunky 4-pack',
              brands: 'Nestlé, KitKat',
              emb_codes: '',
              last_modified_t: 1793174235,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/v3/product/7613035000001')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            product: {
              code: '7613035000001',
              product_name: 'Nestlé Nesquik',
              brands: 'Nestlé',
              emb_codes: '',
              last_modified_t: 1793174235,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('action=wbsearchentities')) {
        if (url.includes('Nestl')) {
          return new Response(
            JSON.stringify({
              search: [
                {
                  id: 'Q160746',
                  label: 'Nestlé',
                  description: 'Schweizer Unternehmen mit Hauptsitz in Vevey',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ search: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('action=wbgetentities') && url.includes('Q160746')) {
        return new Response(
          JSON.stringify({
            entities: {
              Q160746: {
                id: 'Q160746',
                lastrevid: 999111,
                labels: { de: { value: 'Nestlé' } },
                descriptions: { de: { value: 'Schweizer Lebensmittelkonzern' } },
                aliases: { de: [{ value: 'Nestlé S.A.' }] },
                claims: {
                  P1278: [{ mainsnak: { datavalue: { value: 'KY37LUS27QQX7BB93L28' } } }],
                },
                sitelinks: { dewiki: { title: 'Nestlé' } },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('dewiki.example.test') && url.includes('prop=extracts')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: [
                {
                  pageid: 12345,
                  title: 'Nestlé',
                  revisions: [{ revid: 272661480 }],
                  extract:
                    'Nestlé S.A. ist der größte Lebensmittelkonzern der Welt.\n\n=== Aktivitäten in Russland und der Ukraine nach 2022 ===\nNach dem russischen Überfall auf die Ukraine 2022 zog sich Nestlé nicht aus Russland zurück.',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/lei-records/KY37LUS27QQX7BB93L28')) {
        if (url.endsWith('KY37LUS27QQX7BB93L28')) {
          return new Response(
            JSON.stringify({
              data: {
                id: 'KY37LUS27QQX7BB93L28',
                attributes: {
                  lei: 'KY37LUS27QQX7BB93L28',
                  entity: {
                    legalName: { name: 'Nestlé S.A.' },
                    legalAddress: { city: 'Vevey', country: 'CH' },
                    status: 'ACTIVE',
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('', { status: 404 });
      }

      if (url === yaleUrl) {
        return new Response(SAMPLE_YALE_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      if (url.startsWith(btBase)) {
        return new Response(SAMPLE_BUNDESTAG_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      if (url.includes('sucheDetailJson')) {
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('', { status: 404 });
    });

    const receivedDossiers: CompanyResearchDossier[] = [];
    const analyzer = createMockAnalyzer((dossier) => {
      receivedDossiers.push(dossier);
      return {
        brandOwner: {
          name: 'Nestlé S.A.',
          kind: 'group',
          legalForm: 'S.A.',
          seat: 'Vevey, CH',
          companySize: 'large',
          wikidataQid: 'Q160746',
          lei: 'KY37LUS27QQX7BB93L28',
          aliases: ['Nestlé', 'KitKat'],
          linkConfidence: 'high',
          linkRationale: 'KitKat gehört zur Nestlé S.A.',
        },
        parentGroup: null,
        findings: [
          {
            // Hallucinated URL must be dropped by grounding check!
            actorTarget: 'brand_owner',
            kind: 'environment',
            title: 'Erfundenes Urteil',
            summary: 'Nicht belegt.',
            proceduralStatus: 'final_ruling',
            isOwnerAct: false,
            occurredOn: '2026-01-01',
            periodStart: null,
            periodEnd: null,
            donationRecipient: null,
            donationAmountCents: null,
            donorKind: null,
            sourceName: 'Erfundene Quelle',
            sourceUrl: 'https://hallucinated.invalid/fake',
            citationLocator: 'Fake',
          },
        ],
        checkedCriteria: [
          {
            criterion: 'topic:russia_war',
            outcome: 'findings',
            coverageScope: 'Wikidata/GLEIF & lokaler Yale-CELI-Abgleich',
            gaps: [],
          },
        ],
      };
    });

    const env = makeEnv(db, {
      YALE_CELI_URL: yaleUrl,
      BUNDESTAG_DONATIONS_BASE_URL: btBase,
    });
    const app = createApp({ fetchFn, now: () => FIXED_NOW, vertexCompanyAnalyzer: analyzer });

    // 1. Scan KitKat -> automatically runs Way A + Way B (AI receives ONLY approved CC0/official sources;
    //    Yale CELI is matched deterministically locally; link stays 'candidate' until confirmed)
    const scan1Res = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          gtin: '3800020411957',
          scannedAt: FIXED_NOW.toISOString(),
          readMethod: 'barcode_only',
        }),
      },
      env
    );
    expect(scan1Res.status).toBe(200);
    const scan1 = (await scan1Res.json()) as ScanJobResponse;

    expect(receivedDossiers).toHaveLength(1);
    expect(receivedDossiers[0]!.dossierText).toContain('KY37LUS27QQX7BB93L28');
    // Wikipedia excerpts are passed on as hints, Yale CELI must NOT be sent to Vertex AI
    expect(receivedDossiers[0]!.dossierText).toContain('Aktivitäten in Russland');
    expect(receivedDossiers[0]!.dossierText).not.toContain('Yale CELI');

    // Before primary confirmation, AI link is a candidate and triggers zero warnings
    expect(scan1.evaluation?.effectiveStatus).toBe('unknown');
    expect(scan1.evaluation?.hits).toHaveLength(0);
    expect(
      scan1.evaluation?.involvedActors.some(
        (a) => a.actorName === 'Nestlé S.A.' && a.evidenceStatus === 'candidate'
      )
    ).toBe(true);

    // AI usage telemetry recorded under document_extraction
    const usageRow = await db
      .prepare(
        "SELECT completed_count, prompt_tokens FROM ai_daily_quota WHERE feature = 'document_extraction'"
      )
      .first<{ completed_count: number; prompt_tokens: number }>();
    expect(usageRow).toMatchObject({ completed_count: 1, prompt_tokens: 800 });

    // The attached GLEIF record proves the company, not the brand link, so confirming needs a document
    const linkRow = await db
      .prepare(
        "SELECT id FROM product_actor_links WHERE product_id = 'prod-3800020411957' AND evidence_status = 'candidate'"
      )
      .first<{ id: string }>();
    expect(linkRow?.id).toBeTruthy();

    const unproven = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'product_actor_link',
          statementId: linkRow!.id,
          action: 'confirm',
        }),
      },
      env
    );
    expect(unproven.status).toBe(422);
    const confirmRes = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'product_actor_link',
          statementId: linkRow!.id,
          action: 'confirm',
          evidence: {
            sourceName: 'Geschäftsbericht',
            citationLocator: 'S. 12',
            retrievedAt: FIXED_NOW.toISOString(),
          },
        }),
      },
      env
    );
    expect(confirmRes.status).toBe(200);

    // Now lookup activates the deterministic Yale CELI Russia finding!
    const lookupRes = await app.request('/api/lookup?gtin=3800020411957', {}, env);
    expect(lookupRes.status).toBe(200);
    const lookup = (await lookupRes.json()) as {
      evaluation: {
        effectiveStatus: string;
        hits: Array<{ ruleId: string; actorName: string; summary: string }>;
      };
      evidence: Array<{ url: string | null }>;
    };
    expect(lookup.evaluation.effectiveStatus).toBe('avoid');
    expect(lookup.evaluation.hits).toHaveLength(1);
    expect(lookup.evaluation.hits[0]).toMatchObject({
      ruleId: 'topic:russia_war',
      actorName: 'Nestlé S.A.',
    });
    // Hallucinated finding was stripped!
    expect(lookup.evaluation.hits.some((h) => h.summary.includes('Erfunden'))).toBe(false);
    // Evidence includes Yale CELI URL
    expect(lookup.evidence.some((e) => e.url === yaleUrl)).toBe(true);

    // 2. Scan a second Nestlé product -> reuses confirmed cached Nestlé S.A. actor without calling Gemini again,
    //    linking the new product as a candidate pending review!
    const scan2Res = await app.request(
      '/api/scans',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '22222222-2222-4222-8222-222222222222',
          gtin: '7613035000001',
          scannedAt: FIXED_NOW.toISOString(),
          readMethod: 'barcode_only',
        }),
      },
      env
    );
    expect(scan2Res.status).toBe(200);
    const scan2 = (await scan2Res.json()) as ScanJobResponse;
    expect(receivedDossiers).toHaveLength(1); // Still only 1 Gemini call!
    expect(scan2.evaluation?.effectiveStatus).toBe('unknown');
    expect(scan2.evaluation?.hits).toHaveLength(0);
    expect(
      scan2.evaluation?.involvedActors.some(
        (a) => a.actorName === 'Nestlé S.A.' && a.evidenceStatus === 'candidate'
      )
    ).toBe(true);
  });

  it('supports on-demand POST /api/research/products/:gtin for already-stored products with approved open sources', async () => {
    const db = createTestD1([...MIGRATIONS]);
    const nowIso = FIXED_NOW.toISOString();
    await db
      .prepare(
        `INSERT INTO products (id, gtin, name, brand_text, source, source_updated_at, created_at, updated_at)
         VALUES ('prod-3800020411957', '3800020411957', 'KitKat Chunky 4-pack', 'Nestlé, KitKat', 'open_food_facts', ?, ?, ?)`
      )
      .bind(nowIso, nowIso, nowIso)
      .run();

    const yaleUrl = 'https://yale.example.test/russia';
    const fetchFn: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === yaleUrl) {
        return new Response(SAMPLE_YALE_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.includes('gleif.example.test/api/v1/lei-records?filter')) {
        return Response.json({
          data: [
            {
              id: 'KY37LUS27QQX7BB93L28',
              attributes: {
                lei: 'KY37LUS27QQX7BB93L28',
                entity: {
                  legalName: { name: 'Nestlé S.A.' },
                  legalAddress: { city: 'Vevey', country: 'CH' },
                  status: 'ACTIVE',
                },
              },
            },
          ],
        });
      }
      return new Response(JSON.stringify({ search: [], results: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const analyzer = createMockAnalyzer(() => ({
      brandOwner: {
        name: 'Nestlé S.A.',
        kind: 'group',
        legalForm: 'S.A.',
        seat: 'Vevey',
        companySize: 'large',
        wikidataQid: null,
        lei: 'KY37LUS27QQX7BB93L28',
        aliases: ['Nestlé'],
        linkConfidence: 'high',
        linkRationale: 'GLEIF LEI-Register und Marke Nestlé.',
      },
      parentGroup: null,
      findings: [],
      checkedCriteria: [],
    }));

    const env = makeEnv(db, {
      YALE_CELI_URL: yaleUrl,
      BUNDESTAG_DONATIONS_BASE_URL: 'https://bt.example.test/empty',
    });
    const app = createApp({ fetchFn, now: () => FIXED_NOW, vertexCompanyAnalyzer: analyzer });

    const res = await app.request(
      '/api/research/products/3800020411957',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      evaluation: { effectiveStatus: string; hits: Array<{ ruleId: string }> };
      research: { status: string; findingsCount: number };
    };
    expect(body.research.status).toBe('completed');
    expect(body.research.findingsCount).toBe(1);
    // Link stays candidate until confirmed
    expect(body.evaluation.effectiveStatus).toBe('unknown');
    expect(body.evaluation.hits).toHaveLength(0);

    const linkRow = await db
      .prepare("SELECT id FROM product_actor_links WHERE product_id = 'prod-3800020411957'")
      .first<{ id: string }>();
    const unproven = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'product_actor_link',
          statementId: linkRow!.id,
          action: 'confirm',
        }),
      },
      env
    );
    expect(unproven.status).toBe(422);
    const confirmRes = await app.request(
      '/api/review/statements',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statementType: 'product_actor_link',
          statementId: linkRow!.id,
          action: 'confirm',
          evidence: {
            sourceName: 'Geschäftsbericht',
            citationLocator: 'S. 12',
            retrievedAt: FIXED_NOW.toISOString(),
          },
        }),
      },
      env
    );
    expect(confirmRes.status).toBe(200);

    const lookupRes = await app.request('/api/lookup?gtin=3800020411957', {}, env);
    const lookup = (await lookupRes.json()) as {
      evaluation: { effectiveStatus: string; hits: Array<{ ruleId: string }> };
    };
    expect(lookup.evaluation.effectiveStatus).toBe('avoid');
    expect(lookup.evaluation.hits[0]?.ruleId).toBe('topic:russia_war');
  });
});

describe('PR #6 review regressions — grounding, evidence integrity, caching, dates, and OFF limits', () => {
  beforeEach(() => {
    clearYaleCeliCacheForTests();
    clearBundestagDonationsCacheForTests();
  });

  const wikidataUrl = 'https://www.wikidata.org/w/index.php?title=Q160746&oldid=123';
  const gleifUrl = 'https://api.gleif.org/api/v1/lei-records/KY37LUS27QQX7BB93L28';
  const wikiUrl = 'https://de.wikipedia.org/w/index.php?curid=12345&oldid=272661480';
  const yaleUrl = 'https://yale.example.test/russia';
  const gtin = '3800020411957';
  const ARTICLE = 'Lidl ist weiterhin in Russland tätig.';

  const baseOwner = {
    name: 'Lidl',
    kind: 'group' as const,
    legalForm: null,
    seat: null,
    companySize: 'large' as const,
    wikidataQid: 'Q160746',
    lei: null,
    aliases: ['Lidl'],
    linkConfidence: 'high' as const,
    linkRationale: 'Wikidata Eintrag',
  };

  const baseFinding = {
    actorTarget: 'brand_owner' as const,
    kind: 'topic_russia_war' as const,
    title: 'Russia activity',
    summary: 'Example summary',
    proceduralStatus: 'official_disclosure' as const,
    isOwnerAct: false,
    occurredOn: null,
    periodStart: '2022-02-24',
    periodEnd: null,
    donationRecipient: null,
    donationAmountCents: null,
    donorKind: null,
    sourceName: 'Wikidata',
    sourceUrl: wikidataUrl,
    citationLocator: 'first citation',
  };

  function makeRealAnalyzer(responsePayload: unknown, spyFetch?: ReturnType<typeof vi.fn>) {
    const fetchMock =
      spyFetch ??
      vi.fn(async () =>
        Response.json({
          candidates: [{ content: { parts: [{ text: JSON.stringify(responsePayload) }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
        })
      );
    const analyzer = new VertexCompanyAnalyzer(
      {
        projectId: 'test-proj',
        location: 'global',
        ocrModel: 'gemini-helium',
        clientEmail: 'test@example.com',
        privateKey: '',
        maxOutputTokens: 2048,
        uiTimeoutMs: 10_000,
        bgTimeoutMs: 5_000,
        inputPricePer1mMicroUsd: 1,
        outputPricePer1mMicroUsd: 1,
      },
      fetchMock as unknown as typeof fetch,
      () => FIXED_NOW
    );
    vi.spyOn(
      (analyzer as unknown as { tokenProvider: { getAccessToken: () => Promise<string> } })
        .tokenProvider,
      'getAccessToken'
    ).mockResolvedValue('test-token');
    return { analyzer, fetchMock };
  }

  it('real VertexCompanyAnalyzer drops findings with fabricated URL even when sourceName matches, while keeping exact allowed URLs', async () => {
    const { analyzer } = makeRealAnalyzer({
      brandOwner: baseOwner,
      parentGroup: null,
      findings: [
        {
          ...baseFinding,
          title: 'Fabricated URL with matching sourceName',
          sourceName: 'Wikidata',
          sourceUrl: 'https://invalid.example/fake',
        },
        {
          ...baseFinding,
          title: 'Exact allowed URL',
          sourceName: 'Wikidata',
          sourceUrl: wikidataUrl,
        },
      ],
      checkedCriteria: [],
    });

    const result = await analyzer.analyzeOpenSources({
      gtin,
      productName: 'Lidl Test',
      brandText: 'Lidl',
      brandOwnerHint: null,
      storesHint: null,
      dossierText: 'Wikidata Q160746',
      sources: [
        {
          sourceName: 'Wikidata',
          url: wikidataUrl,
          datasetId: 'Q160746',
          documentVersion: 'rev-123',
          usageRestriction: 'CC0 1.0 (Wikidata strukturierte Daten)',
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.analysis.findings).toHaveLength(1);
      expect(result.analysis.findings[0]?.title).toBe('Exact allowed URL');
      expect(result.analysis.findings[0]?.sourceUrl).toBe(wikidataUrl);
    }
  });

  it('real VertexCompanyAnalyzer strips unapproved third-party texts (Wikipedia/Yale/Lobbyregister) from prompt and refuses when no AI-approved source exists', async () => {
    const fetchSpy = vi.fn(async () =>
      Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    brandOwner: null,
                    parentGroup: null,
                    findings: [],
                    checkedCriteria: [],
                  }),
                },
              ],
            },
          },
        ],
      })
    );
    const { analyzer } = makeRealAnalyzer({}, fetchSpy);

    const unapprovedOnly = await analyzer.analyzeOpenSources({
      gtin,
      productName: 'Test',
      brandText: 'Test',
      brandOwnerHint: null,
      storesHint: null,
      dossierText: 'SECRET_WIKIPEDIA_ARTICLE_TEXT and YALE_SCRAPED_TEXT',
      sources: [
        {
          sourceName: 'Wikipedia (de)',
          url: wikiUrl,
          datasetId: '12345',
          documentVersion: 'rev-272661480',
          usageRestriction: 'CC BY-SA 4.0',
        },
        {
          sourceName: 'Yale CELI Russia List',
          url: yaleUrl,
          datasetId: 'Test',
          documentVersion: 'C',
          usageRestriction: 'Öffentliche Forschungsliste',
        },
      ],
    });

    expect(unapprovedOnly.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const mixed = await analyzer.analyzeOpenSources({
      gtin,
      productName: 'Test',
      brandText: 'Test',
      brandOwnerHint: null,
      storesHint: null,
      dossierText: 'LEGACY_UNFILTERED_TEXT',
      sources: [
        {
          sourceName: 'Wikidata',
          url: wikidataUrl,
          datasetId: 'Q160746',
          documentVersion: 'rev-123',
          usageRestriction: 'CC0 1.0 (Wikidata strukturierte Daten)',
        },
        {
          sourceName: 'Wikipedia (de)',
          url: wikiUrl,
          datasetId: '12345',
          documentVersion: 'rev-272661480',
          usageRestriction: 'CC BY-SA 4.0',
        },
      ],
    });

    expect(mixed.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentBody = String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    expect(sentBody).toContain(wikidataUrl);
    expect(sentBody).not.toContain(wikiUrl);
    expect(sentBody).not.toContain('LEGACY_UNFILTERED_TEXT');
  });

  async function buildFixture(
    analysisRef: { current: CompanyAnalysisOutput },
    clock = { now: FIXED_NOW },
    analyzer = createMockAnalyzer(() => analysisRef.current)
  ) {
    const db = createTestD1([...MIGRATIONS]);
    const env = makeEnv(db, {
      AI_DOC_DAILY_LIMIT: '10',
      YALE_CELI_URL: 'https://yale.example.test/empty',
      BUNDESTAG_DONATIONS_BASE_URL: 'https://bt.example.test/empty',
    });
    const fetchFn: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      if (u.includes(`/api/v3/product/${gtin}`)) {
        return Response.json({
          status: 'success',
          product: { code: gtin, product_name: 'Lidl Produkt', brands: 'Lidl' },
        });
      }
      if (u.includes('/api/v3/product/7613035000001')) {
        return Response.json({
          status: 'success',
          product: {
            code: '7613035000001',
            product_name: 'Other Produkt',
            brands: 'Other',
            brand_owner: 'Other AG',
            stores: 'Lidl',
          },
        });
      }
      if (u.includes('wbsearchentities')) {
        if (u.includes('Lidl')) {
          return Response.json({
            search: [{ id: 'Q160746', label: 'Lidl', description: 'Einzelhandelsunternehmen' }],
          });
        }
        return Response.json({ search: [] });
      }
      if (u.includes('wbgetentities') && u.includes('Q160746')) {
        return Response.json({
          entities: {
            Q160746: {
              id: 'Q160746',
              labels: { de: { value: 'Lidl' } },
              lastrevid: 123,
              sitelinks: { dewiki: { title: 'Lidl' } },
            },
          },
        });
      }
      if (u.includes('prop=extracts')) {
        return Response.json({
          query: {
            pages: [{ pageid: 5, title: 'Lidl', revisions: [{ revid: 77 }], extract: ARTICLE }],
          },
        });
      }
      return new Response(null, { status: 404 });
    });

    const app = createApp({ fetchFn, now: () => clock.now, vertexCompanyAnalyzer: analyzer });

    async function postJson(path: string, body: unknown) {
      const res = await app.request(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        env
      );
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    }

    return { app, db, env, analyzer, fetchFn, postJson };
  }

  it('keeps Wikidata-only AI assignments as candidates and never triggers warnings without primary confirmation', async () => {
    const { postJson } = await buildFixture({
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [baseFinding],
        checkedCriteria: [],
      },
    });

    const res = await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    expect(res.status).toBe(200);
    const evaluation = res.json.evaluation as {
      effectiveStatus: string;
      hits: unknown[];
      involvedActors: Array<{ actorName: string; evidenceStatus: string }>;
    };
    expect(evaluation.hits).toHaveLength(0);
    expect(evaluation.effectiveStatus).toBe('unknown');
    expect(
      evaluation.involvedActors.some(
        (a) => a.actorName === 'Lidl' && a.evidenceStatus === 'candidate'
      )
    ).toBe(true);
  });

  it('does not reuse cached actor across different brands sold at the same store or from unconfirmed actors', async () => {
    const { postJson, db } = await buildFixture({
      current: {
        brandOwner: { ...baseOwner, linkConfidence: 'low' },
        parentGroup: null,
        findings: [baseFinding],
        checkedCriteria: [],
      },
    });

    const first = await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    expect(first.status).toBe(200);

    // Even if Lidl were manually confirmed with primary proof, a different brand sold at Lidl must NOT inherit Lidl!
    const linkRow = await db
      .prepare('SELECT id FROM product_actor_links LIMIT 1')
      .first<{ id: string }>();
    const confirm = await postJson('/api/review/statements', {
      statementType: 'product_actor_link',
      statementId: linkRow!.id,
      action: 'confirm',
      evidence: {
        sourceName: 'Handelsregister',
        citationLocator: 'HRB 12345',
        url: gleifUrl,
        retrievedAt: FIXED_NOW.toISOString(),
      },
    });
    expect(confirm.status).toBe(200);

    const second = await postJson('/api/scans', {
      id: '33333333-3333-4333-8333-333333333333',
      gtin: '7613035000001',
      scannedAt: FIXED_NOW.toISOString(),
      readMethod: 'barcode_only',
    });
    expect(second.status).toBe(200);
    const eval2 = second.json.evaluation as {
      hits: unknown[];
      involvedActors: Array<{ actorName: string }>;
    };
    expect(eval2.hits).toHaveLength(0);
    expect(eval2.involvedActors.some((a) => a.actorName === 'Lidl')).toBe(false);
  });

  it('preserves distinct evidence citation locators for multiple findings of the same kind on one actor', async () => {
    const { postJson, db } = await buildFixture({
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [
          baseFinding,
          { ...baseFinding, title: 'Different Russia finding', citationLocator: 'second citation' },
        ],
        checkedCriteria: [],
      },
    });

    const res = await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    expect(res.status).toBe(200);

    const rows = (
      await db
        .prepare(
          `SELECT e.title, ev.citation_locator
           FROM events e
           JOIN statement_evidence se ON se.statement_type = 'event' AND se.statement_id = e.id
           JOIN evidence ev ON ev.id = se.evidence_id`
        )
        .all<{ title: string; citation_locator: string }>()
    ).results;

    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.citation_locator === 'first citation')).toBe(true);
    expect(rows.some((r) => r.citation_locator === 'second citation')).toBe(true);
  });

  it('keeps unknown parent validFrom as NULL so historical parent events are not inherited', async () => {
    const { postJson, db } = await buildFixture({
      current: {
        brandOwner: baseOwner,
        parentGroup: {
          ...baseOwner,
          name: 'Parent Holding',
          wikidataQid: 'Q999999',
          relationshipRole: 'owned_by',
          validFrom: null,
        },
        findings: [
          {
            ...baseFinding,
            actorTarget: 'parent_group',
            kind: 'environment',
            proceduralStatus: 'final_ruling',
            occurredOn: '2025-01-01',
            periodStart: null,
          },
        ],
        checkedCriteria: [],
      },
    });

    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const rel = await db
      .prepare('SELECT id, valid_from FROM actor_relationships LIMIT 1')
      .first<{ id: string; valid_from: string | null }>();
    expect(rel?.valid_from).toBeNull();

    // Even after confirming both product link and parent relationship, unknown validFrom blocks inheritance (Rule A14)
    const pal = await db
      .prepare('SELECT id FROM product_actor_links LIMIT 1')
      .first<{ id: string }>();
    for (const [statementType, statementId] of [
      ['product_actor_link', pal!.id],
      ['actor_relationship', rel!.id],
    ] as const) {
      const reviewRes = await postJson('/api/review/statements', {
        statementType,
        statementId,
        action: 'confirm',
        evidence: {
          sourceName: 'Handelsregister',
          citationLocator: 'HRB 999',
          retrievedAt: FIXED_NOW.toISOString(),
        },
      });
      expect(reviewRes.status).toBe(200);
    }

    const lookupRes = await postJson(`/api/research/products/${gtin}`, { forceRefresh: false });
    const evaluation = lookupRes.json.evaluation as { hits: unknown[] };
    expect(evaluation.hits).toHaveLength(0);
  });

  it('does not invent today as occurredOn for undated political donations and drops parent_group findings when parentGroup is absent', async () => {
    const { postJson, db } = await buildFixture({
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [
          {
            ...baseFinding,
            kind: 'political_donation',
            title: 'Undated donation',
            occurredOn: null,
            periodStart: null,
            donationRecipient: 'AfD',
            donationAmountCents: 100_000,
            donorKind: 'legal_entity',
          },
          {
            ...baseFinding,
            actorTarget: 'parent_group',
            title: 'Orphan parent finding',
          },
        ],
        checkedCriteria: [],
      },
    });

    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const events = (
      await db
        .prepare('SELECT title, occurred_on, period_start FROM events WHERE retracted_at IS NULL')
        .all<{ title: string; occurred_on: string | null; period_start: string | null }>()
    ).results;

    expect(events).toHaveLength(1);
    expect(events[0]?.title).toBe('Undated donation');
    expect(events[0]?.occurred_on).toBeNull();
    expect(events.some((e) => e.title === 'Orphan parent finding')).toBe(false);
  });

  it('removes obsolete auto-generated events and replaces stale candidate owner links on refresh', async () => {
    const analysisRef: { current: CompanyAnalysisOutput } = {
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [baseFinding],
        checkedCriteria: [],
      },
    };
    const { postJson, db } = await buildFixture(analysisRef);

    // Run 1: Lidl with Russia finding
    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const pal = await db
      .prepare('SELECT id FROM product_actor_links LIMIT 1')
      .first<{ id: string }>();
    const confirmPal = await postJson('/api/review/statements', {
      statementType: 'product_actor_link',
      statementId: pal!.id,
      action: 'confirm',
      evidence: {
        sourceName: 'Handelsregister',
        citationLocator: 'HRB 123',
        retrievedAt: FIXED_NOW.toISOString(),
      },
    });
    expect(confirmPal.status).toBe(200);

    // Run 2 (withdrawal): Russia finding replaced by neutral withdrawal info
    analysisRef.current = {
      brandOwner: baseOwner,
      parentGroup: null,
      findings: [
        {
          ...baseFinding,
          kind: 'info',
          title: 'Withdrawal',
          proceduralStatus: 'neutral_registry',
        },
      ],
      checkedCriteria: [],
    };
    const afterWithdrawal = await postJson(`/api/research/products/${gtin}`, {
      forceRefresh: true,
    });
    const evalWithdrawal = afterWithdrawal.json.evaluation as {
      hits: unknown[];
      effectiveStatus: string;
    };
    expect(evalWithdrawal.hits).toHaveLength(0);

    // Separate fixture: unconfirmed candidate owner replaced by a different owner on refresh
    const replaceRef: { current: CompanyAnalysisOutput } = {
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [baseFinding],
        checkedCriteria: [],
      },
    };
    const f2 = await buildFixture(replaceRef);
    await f2.postJson(`/api/research/products/${gtin}`, { forceRefresh: true });

    replaceRef.current = {
      brandOwner: { ...baseOwner, name: 'Other Corp', wikidataQid: 'Q56789' },
      parentGroup: null,
      findings: [],
      checkedCriteria: [],
    };
    const afterReplace = await f2.postJson(`/api/research/products/${gtin}`, {
      forceRefresh: true,
    });
    const evalReplace = afterReplace.json.evaluation as {
      involvedActors: Array<{ actorName: string }>;
    };
    expect(evalReplace.involvedActors.map((a) => a.actorName)).toEqual(['Other Corp']);
  });

  it('enforces global Open Food Facts rate-limit / block in POST /api/research/products/:gtin', async () => {
    const { postJson, db, fetchFn } = await buildFixture({
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [],
        checkedCriteria: [],
      },
    });

    await db
      .prepare('INSERT INTO off_requests (requested_at, blocked_until) VALUES (?, ?)')
      .bind(FIXED_NOW.getTime(), FIXED_NOW.getTime() + 60_000)
      .run();

    const res = await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    expect(res.status).toBe(429);
    expect(res.json.product).toBeUndefined();
    expect(res.json.error).toBe('off_rate_limited');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('preserves manually confirmed links and manually reviewed events across automated refreshes', async () => {
    const analysisRef: { current: CompanyAnalysisOutput } = {
      current: {
        brandOwner: baseOwner,
        parentGroup: null,
        findings: [baseFinding],
        checkedCriteria: [],
      },
    };
    const { postJson, db } = await buildFixture(analysisRef);

    // Run 1: creates candidate link + auto event
    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const pal = await db
      .prepare('SELECT id FROM product_actor_links LIMIT 1')
      .first<{ id: string }>();
    const evt = await db.prepare('SELECT id FROM events LIMIT 1').first<{ id: string }>();

    // Manually confirm the link AND attach manual confirmation evidence to the event
    const confirmPal = await postJson('/api/review/statements', {
      statementType: 'product_actor_link',
      statementId: pal!.id,
      action: 'confirm',
      evidence: {
        sourceName: 'Handelsregister',
        citationLocator: 'HRB 123',
        retrievedAt: FIXED_NOW.toISOString(),
      },
    });
    expect(confirmPal.status).toBe(200);
    await postJson('/api/review/statements', {
      statementType: 'event',
      statementId: evt!.id,
      action: 'confirm',
      evidence: {
        sourceName: 'Geschäftsbericht',
        citationLocator: 'S. 42',
        retrievedAt: FIXED_NOW.toISOString(),
      },
    });

    // Run 2: refresh returns a different owner and empty findings
    analysisRef.current = {
      brandOwner: { ...baseOwner, name: 'Other Corp', wikidataQid: 'Q56789' },
      parentGroup: null,
      findings: [],
      checkedCriteria: [],
    };
    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });

    // Manually confirmed link on Lidl must remain confirmed, and manually reviewed event must NOT be retracted
    const confirmedPal = await db
      .prepare('SELECT evidence_status FROM product_actor_links WHERE id = ?')
      .bind(pal!.id)
      .first<{ evidence_status: string }>();
    expect(confirmedPal?.evidence_status).toBe('confirmed');

    const reviewedEvt = await db
      .prepare('SELECT retracted_at FROM events WHERE id = ?')
      .bind(evt!.id)
      .first<{ retracted_at: string | null }>();
    expect(reviewedEvt?.retracted_at).toBeNull();
  });

  const analysis = (overrides: Partial<CompanyAnalysisOutput> = {}): CompanyAnalysisOutput => ({
    brandOwner: baseOwner,
    parentGroup: null,
    findings: [baseFinding],
    checkedCriteria: [],
    ...overrides,
  });

  const wikipediaFindings: Array<[string, Partial<AnalyzedFinding>]> = [
    ['a proven topic', {}],
    [
      'a remediated violation',
      { kind: 'environment', proceduralStatus: 'remediated', occurredOn: '2026-01-01' },
    ],
    [
      'a neutral donation entry',
      {
        kind: 'political_donation',
        proceduralStatus: 'neutral_registry',
        occurredOn: '2026-01-01',
        donationRecipient: 'AfD',
        donationAmountCents: 5_000_000,
      },
    ],
  ];

  it.each(wikipediaFindings)('uses Wikipedia as a hint only: %s', async (_label, overrides) => {
    const { postJson, db } = await buildFixture({
      current: analysis({
        findings: [
          {
            ...baseFinding,
            ...overrides,
            sourceUrl: 'https://de.wikipedia.org/w/index.php?title=Lidl&oldid=77',
          },
        ],
      }),
    });
    await postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const link = await db.prepare('SELECT id FROM product_actor_links').first<{ id: string }>();
    const confirm = await postJson('/api/review/statements', {
      statementType: 'product_actor_link',
      statementId: link!.id,
      action: 'confirm',
      evidence: {
        sourceName: 'Handelsregister',
        citationLocator: 'HRB 123',
        retrievedAt: FIXED_NOW.toISOString(),
      },
    });
    expect(confirm.status).toBe(200);

    const event = await db
      .prepare('SELECT procedural_status FROM events')
      .first<{ procedural_status: string }>();
    expect(event?.procedural_status).toBe('allegation');
    const res = await postJson(`/api/research/products/${gtin}`, {});
    expect(res.json.evaluation).toMatchObject({ effectiveStatus: 'unknown', hits: [] });

    const evidence = await db
      .prepare("SELECT * FROM evidence WHERE source_name = 'Wikipedia'")
      .all<Record<string, unknown>>();
    expect(evidence.results.length).toBeGreaterThan(0);
    expect(JSON.stringify(evidence.results)).not.toContain(ARTICLE);
  });

  it('brings automatic links and events back when a later run finds them again, but respects a manual revoke', async () => {
    const ref = { current: analysis() };
    const { postJson, db } = await buildFixture(ref);
    const refresh = () => postJson(`/api/research/products/${gtin}`, { forceRefresh: true });
    const state = async () => ({
      links: (
        await db
          .prepare('SELECT evidence_status FROM product_actor_links')
          .all<{ evidence_status: string }>()
      ).results.map((r) => r.evidence_status),
      events: (
        await db.prepare('SELECT retracted_at FROM events').all<{ retracted_at: string | null }>()
      ).results.map((r) => r.retracted_at),
    });

    await refresh();
    ref.current = analysis({ findings: [] });
    await refresh();
    expect(await state()).toEqual({ links: ['candidate'], events: [] });
    ref.current = analysis({ brandOwner: null, findings: [] });
    await refresh();
    expect(await state()).toEqual({ links: [], events: [] });
    const orphans = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM statement_evidence WHERE statement_type IN ('product_actor_link', 'event')"
      )
      .first<{ n: number }>();
    expect(orphans?.n).toBe(0);

    ref.current = analysis();
    await refresh();
    expect(await state()).toEqual({ links: ['candidate'], events: [null] });

    const link = await db.prepare('SELECT id FROM product_actor_links').first<{ id: string }>();
    await postJson('/api/review/statements', {
      statementType: 'product_actor_link',
      statementId: link!.id,
      action: 'revoke',
    });
    await refresh();
    expect((await state()).links).toEqual(['revoked']);
  });

  const scanBody = {
    id: '44444444-4444-4444-8444-444444444444',
    gtin,
    scannedAt: FIXED_NOW.toISOString(),
    readMethod: 'barcode_only',
  };

  it('records billed tokens of an unusable answer and allows new research the next day', async () => {
    const truncated = vi.fn(async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: '{"brandOwner": {"name": "Li' }] } }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 4096 },
      })
    );
    const { analyzer } = makeRealAnalyzer({}, truncated);
    const { postJson, db } = await buildFixture({ current: analysis() }, undefined, analyzer);
    expect((await postJson('/api/scans', scanBody)).status).toBe(200);

    const usage = await db
      .prepare('SELECT status, prompt_tokens, output_tokens FROM ai_usage_log')
      .first();
    expect(usage).toMatchObject({ status: 'failed', prompt_tokens: 900, output_tokens: 4096 });
    const check = await db
      .prepare('SELECT next_check_at FROM catalog_checks WHERE found = 1')
      .first<{ next_check_at: string }>();
    expect(check?.next_check_at).toBe('2026-12-21T12:00:00.000Z');
  });

  it('does not start a second paid research while the first one still runs', async () => {
    const clock = { now: FIXED_NOW };
    let calls = 0;
    let repeated: { status: number } | null = null;
    const analyzer = createMockAnalyzer(async () => {
      if (++calls === 1) {
        clock.now = new Date(FIXED_NOW.getTime() + 60_000);
        repeated = await fixture.postJson('/api/scans', scanBody);
      }
      return analysis();
    });
    const fixture = await buildFixture({ current: analysis() }, clock, analyzer);
    expect((await fixture.postJson('/api/scans', scanBody)).status).toBe(200);
    expect(repeated).toMatchObject({ status: 202 });
    // Retrying a completed scan after the lock expires only recomputes the evaluation.
    clock.now = new Date(FIXED_NOW.getTime() + 180_000);
    expect((await fixture.postJson('/api/scans', scanBody)).status).toBe(200);
    expect(calls).toBe(1);
  });

  it('keeps every donation of one printed paper and ignores private donors who share the brand name', async () => {
    const row = (party: string, donor: string) =>
      `<tr><td>${party}</td><td>50.000 Euro</td><td>${donor}</td><td>09.12.2026</td><td>10.12.2026 <a href="https://dserver.bundestag.de/x.pdf">21/4050</a></td></tr>`;
    const html = `<table><tbody>${row('CDU', 'Müller Holding GmbH')}${row('FDP', 'Müller Holding GmbH')}${row('SPD', 'Dr. Erika Müller')}</tbody></table>`;
    const { dossier } = await collectOpenDataDossier({
      env: makeEnv(createTestD1(), { BUNDESTAG_DONATIONS_BASE_URL: 'https://bt.example.test' }),
      fetchFn: async (input) =>
        String(input) === 'https://bt.example.test/2026'
          ? new Response(html)
          : new Response(null, { status: 404 }),
      now: () => FIXED_NOW,
      product: {
        id: 'p',
        gtin,
        name: 'Joghurt',
        brandText: 'Müller',
        source: 'manual',
        sourceUpdatedAt: null,
      },
      brandTerms: ['Müller'],
      brandOwnerHint: null,
      storesHint: null,
    });
    expect(dossier.sources).toHaveLength(1);
    expect(dossier.dossierText).toContain('Partei: CDU');
    expect(dossier.dossierText).toContain('Partei: FDP');
    expect(dossier.dossierText).not.toContain('Erika');
  });

  it('caps every status by what the source can prove', async () => {
    const url = 'https://source.example.test/';
    const status = async (sourceName: string, overrides: Partial<AnalyzedFinding>) => {
      const [prepared] = await prepareFindingsForPersistence({
        findings: [{ ...baseFinding, ...overrides, sourceUrl: url }],
        brandActorId: 'actor',
        parentActorId: null,
        sourcesByUrl: new Map([[url, { sourceName, url, usageRestriction: 'test' }]]),
      });
      return prepared!.mapped.proceduralStatus;
    };
    const donation = {
      kind: 'political_donation',
      donationRecipient: 'AfD',
      donationAmountCents: 5_000_000,
    } as const;
    const bundestag = 'Deutscher Bundestag – Großspenden';

    for (const proceduralStatus of [
      'final_ruling',
      'confirmed_violation',
      'official_disclosure',
      'remediated',
      'neutral_registry',
    ] as const) {
      for (const source of ['Wikipedia', 'Wikidata', 'GLEIF LEI-Register', bundestag]) {
        expect(await status(source, { kind: 'environment', proceduralStatus })).toBe('allegation');
      }
      for (const source of ['Wikipedia', 'Wikidata', 'GLEIF LEI-Register']) {
        expect(await status(source, { ...donation, proceduralStatus })).toBe('allegation');
      }
    }
    const proceduralStatus = 'official_disclosure';
    expect(await status('Wikidata', { kind: 'topic_petro', proceduralStatus })).toBe(
      'official_disclosure'
    );
    expect(await status(bundestag, { ...donation, proceduralStatus })).toBe('official_disclosure');
  });

  it('never upgrades remediated or neutral topic findings to proof', () => {
    const status = (finding: Partial<AnalyzedFinding>) =>
      mapFindingToEventColumns({ ...baseFinding, ...finding }, 'key').proceduralStatus;
    for (const kind of ['topic_russia_war', 'topic_petro', 'topic_far_right'] as const) {
      expect(status({ kind, proceduralStatus: 'remediated' })).toBe('remediated');
      expect(status({ kind, proceduralStatus: 'neutral_registry' })).toBe('neutral_registry');
      expect(status({ kind, proceduralStatus: 'final_ruling' })).toBe('official_disclosure');
    }
  });
});
