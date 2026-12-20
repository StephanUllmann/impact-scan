import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanJobResponse } from '@impact-scan/shared';
import { createApp } from '../src/app.js';
import {
  VertexCompanyAnalyzer,
  type CompanyAnalysisOutput,
  type CompanyResearchDossier,
} from '../src/ai/vertexCompanyAnalyzer.js';
import {
  clearBundestagDonationsCacheForTests,
  parseBundestagDonationsHtml,
} from '../src/services/bundestagDonationsClient.js';
import { selectRelevantWikipediaExcerpt } from '../src/services/wikidataClient.js';
import {
  clearYaleCeliCacheForTests,
  parseYaleCeliHtml,
} from '../src/services/yaleCeliClient.js';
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
  handler: (dossier: CompanyResearchDossier) => Promise<CompanyAnalysisOutput> | CompanyAnalysisOutput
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

      if (url.includes('gleif.example.test/lei-records/KY37LUS27QQX7BB93L28')) {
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
        return new Response(SAMPLE_YALE_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }

      if (url.startsWith(btBase)) {
        return new Response(SAMPLE_BUNDESTAG_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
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
            actorTarget: 'brand_owner',
            kind: 'topic_russia_war',
            title: 'Weiterhin in Russland aktiv (Yale CELI: Scaling Back)',
            summary:
              'Nestlé hat nicht-essenzielle Importe/Exporte und Werbung gestoppt, bleibt laut Yale CELI aber weiter in Russland tätig.',
            proceduralStatus: 'official_disclosure',
            isOwnerAct: false,
            occurredOn: null,
            periodStart: '2022-02-24',
            periodEnd: null,
            donationRecipient: null,
            donationAmountCents: null,
            donorKind: null,
            sourceName: 'Yale CELI Russia List',
            sourceUrl: yaleUrl,
            citationLocator: 'Yale CELI Scaling Back (Grade C): Nestle',
          },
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
            coverageScope: 'Yale CELI Russia List & Wikipedia',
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

    // 1. Scan KitKat -> automatically runs Way A + Way B and immediately flags Russia war hit!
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
    expect(receivedDossiers[0]!.dossierText).toContain('Yale CELI Russia Corporate List');
    expect(receivedDossiers[0]!.dossierText).toContain('KY37LUS27QQX7BB93L28');
    expect(receivedDossiers[0]!.dossierText).toContain('Aktivitäten in Russland');

    expect(scan1.evaluation?.effectiveStatus).toBe('avoid');
    expect(scan1.evaluation?.hits).toHaveLength(1);
    expect(scan1.evaluation?.hits[0]).toMatchObject({
      ruleId: 'topic:russia_war',
      actorName: 'Nestlé S.A.',
      summary: 'Weiterhin in Russland aktiv (Yale CELI: Scaling Back)',
    });
    // Hallucinated finding was stripped!
    expect(scan1.evaluation?.hits.some((h) => h.summary.includes('Erfunden'))).toBe(false);
    // Evidence includes Yale CELI URL
    expect(scan1.evidence.some((e) => e.url === yaleUrl)).toBe(true);

    // AI usage telemetry recorded under document_extraction
    const usageRow = await db
      .prepare("SELECT completed_count, prompt_tokens FROM ai_daily_quota WHERE feature = 'document_extraction'")
      .first<{ completed_count: number; prompt_tokens: number }>();
    expect(usageRow).toMatchObject({ completed_count: 1, prompt_tokens: 800 });

    // 2. Scan a second Nestlé product -> reuses cached Nestlé S.A. actor without calling Gemini again!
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
    expect(scan2.evaluation?.effectiveStatus).toBe('avoid');
    expect(scan2.evaluation?.hits[0]?.actorName).toBe('Nestlé S.A.');
  });

  it('supports on-demand POST /api/research/products/:gtin for already-stored products', async () => {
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
        return new Response(SAMPLE_YALE_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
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
        lei: null,
        aliases: ['Nestlé'],
        linkConfidence: 'high',
        linkRationale: 'Yale CELI und Marke Nestlé.',
      },
      parentGroup: null,
      findings: [
        {
          actorTarget: 'brand_owner',
          kind: 'topic_russia_war',
          title: 'In Russland weiterhin aktiv (Yale CELI: Scaling Back)',
          summary: 'Weiterhin im russischen Markt aktiv.',
          proceduralStatus: 'official_disclosure',
          isOwnerAct: false,
          occurredOn: null,
          periodStart: '2022-02-24',
          periodEnd: null,
          donationRecipient: null,
          donationAmountCents: null,
          donorKind: null,
          sourceName: 'Yale CELI Russia List',
          sourceUrl: yaleUrl,
          citationLocator: 'Yale CELI Scaling Back: Nestle',
        },
      ],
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
    expect(body.evaluation.effectiveStatus).toBe('avoid');
    expect(body.evaluation.hits[0]?.ruleId).toBe('topic:russia_war');
  });
});
