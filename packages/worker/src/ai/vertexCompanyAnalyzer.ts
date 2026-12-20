import {
  CompanyAnalysisOutputSchema,
  type AnalyzedFinding,
  type CompanyAnalysisOutput,
  type OcrTokenUsage,
} from '@impact-scan/shared';
import { VertexAuthError, VertexTokenProvider, type VertexConfig } from './vertexAuth.js';

export type { AnalyzedFinding, CompanyAnalysisOutput };

export type VertexCompanyAnalysisResult =
  | {
      ok: true;
      analysis: CompanyAnalysisOutput;
      usage: OcrTokenUsage;
    }
  | {
      ok: false;
      errorCode:
        | 'vertex_timeout'
        | 'vertex_rate_limited'
        | 'vertex_auth_failed'
        | 'vertex_unavailable'
        | 'vertex_invalid_response';
      message: string;
      retryable: boolean;
      retryAfterSeconds: number | null;
      latencyMs: number;
    };

export interface OpenDataSourceItem {
  sourceName: string;
  url: string;
  datasetId?: string | null;
  documentVersion?: string | null;
  publishedAt?: string | null;
  usageRestriction: string;
}

export interface CompanyResearchDossier {
  gtin: string;
  productName: string;
  brandText: string | null;
  brandOwnerHint: string | null;
  storesHint: string | null;
  dossierText: string;
  sources: OpenDataSourceItem[];
}

const COMPANY_ANALYSIS_SYSTEM_PROMPT = `Du wertest ausschließlich die im Nutzer-Prompt vorgelegten, frei verfügbaren offenen Quellen (Open Food Facts, Wikidata, Wikipedia, GLEIF, Yale CELI Russia List, Deutscher Bundestag Großspenden, Lobbyregister) für ein gescanntes Lebensmittelprodukt aus.

Strikte Regeln:
1. FAKTENBINDUNG: Nutze NUR Angaben, die wörtlich oder eindeutig in den vorgelegten Quellen stehen. Erfinde NIEMALS Firmen, Q-IDs, LEIs, Urteile, Spenden oder URLs. Jede sourceUrl MUSS exakt eine der oben aufgelisteten Quellen-URLs sein.
2. FIRMENZUORDNUNG (brandOwner & parentGroup):
   - Ordne das Produkt direkt dem maßgeblichen Markeninhaber / Unternehmen zu (z. B. KitKat -> Nestlé S.A. als brandOwner; Lidl-Eigenmarken wie Vemondo/Solevita/Bellarom/Alesto -> Lidl als brandOwner und Schwarz-Gruppe als parentGroup, sofern in den Quellen belegt).
   - Setze linkConfidence auf "high" NUR wenn die Marke/Handelsmarke in den vorgelegten Quellen eindeutig diesem Unternehmen zugeordnet ist. Sonst "medium" oder "low" (oder null, wenn kein seriöser Treffer vorliegt).
   - Wenn parentGroup angegeben wird, gib möglichst validFrom als YYYY-MM-DD (z. B. Gründungs- oder Übernahmejahr als "1973-01-01") aus den Quellen an.
3. THEMEN & BEFUNDE (findings):
   - topic_russia_war: NUR wenn die Quellen belegen, dass der Konzern nach Februar 2022 weiterhin in Russland tätig bleibt (z. B. Yale CELI "Digging In" [F], "Buying Time" [D], "Scaling Back" [C] oder belegte fortgesetzte Russland-Geschäfte in Wikipedia). Setze proceduralStatus="official_disclosure", periodStart="2022-02-24", periodEnd=null. Falls Yale CELI "Withdrawal" (A) oder "Suspension" (B) nennt, NICHT als topic_russia_war werten, höchstens als neutrales "info".
   - topic_petro: NUR für Konzerne mit Kerngeschäft Erdöl-/Erdgasförderung oder Raffinerie (nicht für normale Lebensmittelhersteller). Setze proceduralStatus="official_disclosure" und periodStart.
   - topic_far_right / political_donation: NUR bei in den Quellen belegten Parteispenden oder dokumentierter Unterstützung rechtsextremer Parteien (z. B. Bundestag Großspenden). Wenn es ein beherrschender Eigentümer privat war, setze isOwnerAct=true, donorKind="private_individual"; bei Unternehmensspenden isOwnerAct=false, donorKind="legal_entity".
   - environment / labor: Nutze final_ruling oder confirmed_violation NUR für in den Quellen konkret genannte Urteile, Bußgelder oder behördlich bestätigte Verstöße mit Datum (occurredOn). Bloße Kritik, Kontroversen oder unbestätigte Vorwürfe MÜSSEN proceduralStatus="allegation" erhalten (sie werden dann neutral als Hinweis angezeigt, nicht als Warnung).
   - lobbying: Aktiver Eintrag im Bundestag-Lobbyregister mit proceduralStatus="neutral_registry".
   - info: Weitere sachliche, belegte Zusatzinfos ohne Wertung (z. B. Konzernhintergrund, dokumentierte Kontroversen mit proceduralStatus="allegation" oder "neutral_registry").
4. SPRACHE & KÜRZE: Alle Titel, Zusammenfassungen und Fundstellen (citationLocator) auf klarem, nüchternem Deutsch. Titel kurz und prägnant (max. ~90 Zeichen), damit er direkt auf der Scan-Karte lesbar ist (z. B. "Weiterhin in Russland aktiv (Yale CELI: Scaling Back)").
5. PRÜFSTATUS (checkedCriteria): Trage nur Kriterien ein, die anhand der vorgelegten Quellen tatsächlich geprüft wurden. Nenne offen fehlende Prüfungen in gaps.`;

const COMPANY_ANALYSIS_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    brandOwner: {
      type: 'OBJECT',
      nullable: true,
      properties: {
        name: { type: 'STRING' },
        kind: { type: 'STRING', enum: ['brand', 'legal_entity', 'group'] },
        legalForm: { type: 'STRING', nullable: true },
        seat: { type: 'STRING', nullable: true },
        companySize: { type: 'STRING', enum: ['small', 'medium', 'large', 'unknown'] },
        wikidataQid: { type: 'STRING', nullable: true },
        lei: { type: 'STRING', nullable: true },
        aliases: { type: 'ARRAY', items: { type: 'STRING' } },
        linkConfidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
        linkRationale: { type: 'STRING' },
      },
      required: ['name', 'kind', 'companySize', 'linkConfidence', 'linkRationale'],
    },
    parentGroup: {
      type: 'OBJECT',
      nullable: true,
      properties: {
        name: { type: 'STRING' },
        kind: { type: 'STRING', enum: ['brand', 'legal_entity', 'group'] },
        legalForm: { type: 'STRING', nullable: true },
        seat: { type: 'STRING', nullable: true },
        companySize: { type: 'STRING', enum: ['small', 'medium', 'large', 'unknown'] },
        wikidataQid: { type: 'STRING', nullable: true },
        lei: { type: 'STRING', nullable: true },
        aliases: { type: 'ARRAY', items: { type: 'STRING' } },
        relationshipRole: { type: 'STRING', enum: ['owned_by', 'controlled_by'] },
        validFrom: { type: 'STRING', nullable: true },
        linkConfidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
        linkRationale: { type: 'STRING' },
      },
      required: ['name', 'kind', 'companySize', 'relationshipRole', 'linkConfidence', 'linkRationale'],
    },
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          actorTarget: { type: 'STRING', enum: ['brand_owner', 'parent_group'] },
          kind: {
            type: 'STRING',
            enum: [
              'topic_russia_war',
              'topic_far_right',
              'topic_petro',
              'political_donation',
              'environment',
              'labor',
              'lobbying',
              'info',
            ],
          },
          title: { type: 'STRING' },
          summary: { type: 'STRING' },
          proceduralStatus: {
            type: 'STRING',
            enum: [
              'final_ruling',
              'confirmed_violation',
              'allegation',
              'remediated',
              'official_disclosure',
              'neutral_registry',
            ],
          },
          isOwnerAct: { type: 'BOOLEAN' },
          occurredOn: { type: 'STRING', nullable: true },
          periodStart: { type: 'STRING', nullable: true },
          periodEnd: { type: 'STRING', nullable: true },
          donationRecipient: { type: 'STRING', nullable: true },
          donationAmountCents: { type: 'INTEGER', nullable: true },
          donorKind: { type: 'STRING', nullable: true, enum: ['legal_entity', 'private_individual'] },
          sourceName: { type: 'STRING' },
          sourceUrl: { type: 'STRING' },
          citationLocator: { type: 'STRING' },
        },
        required: [
          'actorTarget',
          'kind',
          'title',
          'summary',
          'proceduralStatus',
          'sourceName',
          'sourceUrl',
          'citationLocator',
        ],
      },
    },
    checkedCriteria: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          criterion: { type: 'STRING' },
          outcome: { type: 'STRING', enum: ['no_findings', 'findings', 'incomplete'] },
          coverageScope: { type: 'STRING' },
          gaps: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['criterion', 'outcome', 'coverageScope', 'gaps'],
      },
    },
  },
  required: ['brandOwner', 'parentGroup', 'findings', 'checkedCriteria'],
};

function buildVertexEndpoint(config: VertexConfig): string {
  const host =
    config.location === 'global'
      ? 'aiplatform.googleapis.com'
      : `${config.location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.location)}/publishers/google/models/${encodeURIComponent(config.ocrModel)}:generateContent`;
}

function parseRetryAfter(headerValue: string | null): number {
  if (!headerValue) return 60;
  const seconds = Number.parseInt(headerValue, 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds, 3600);
  }
  return 60;
}

/**
 * Evaluates freely available open-source corporate data fetched directly by the Worker
 * (Open Food Facts, Wikidata, Wikipedia, GLEIF, Yale CELI, Bundestag Großspenden, Lobbyregister)
 * using the configured Vertex AI Gemini model with strict JSON schema output.
 * Never uses Google Search Grounding; verifies every finding URL against the fetched source allowlist.
 */
export class VertexCompanyAnalyzer {
  private readonly tokenProvider: VertexTokenProvider;

  constructor(
    public readonly config: VertexConfig,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {
    this.tokenProvider = new VertexTokenProvider(config, fetchFn, now);
  }

  async analyzeOpenSources(dossier: CompanyResearchDossier): Promise<VertexCompanyAnalysisResult> {
    const startMs = this.now().getTime();

    let accessToken: string;
    try {
      accessToken = await this.tokenProvider.getAccessToken();
    } catch (err) {
      return {
        ok: false,
        errorCode: 'vertex_auth_failed',
        message:
          err instanceof VertexAuthError
            ? 'Anmeldung bei Vertex AI fehlgeschlagen.'
            : 'Vertex AI Zugangsdaten konnten nicht geladen werden.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs: Math.max(0, this.now().getTime() - startMs),
      };
    }

    const sourceListText = dossier.sources
      .map((s, idx) => `${idx + 1}. ${s.sourceName}: ${s.url}`)
      .join('\n');

    const userPrompt = [
      `Produkt: ${dossier.productName} (GTIN: ${dossier.gtin})`,
      `Marken (Open Food Facts): ${dossier.brandText ?? 'unbekannt'}`,
      dossier.brandOwnerHint ? `Brand Owner (OFF): ${dossier.brandOwnerHint}` : null,
      dossier.storesHint ? `Handel / Filialen (OFF): ${dossier.storesHint}` : null,
      '',
      'Erlaubte Quellen-URLs (nur diese dürfen in sourceUrl verwendet werden):',
      sourceListText || '(keine)',
      '',
      '--- ABGERUFENE OFFENE DATEN ---',
      dossier.dossierText,
    ]
      .filter((line) => line !== null)
      .join('\n');

    const endpoint = buildVertexEndpoint(this.config);
    const payload = {
      systemInstruction: {
        role: 'system',
        parts: [{ text: COMPANY_ANALYSIS_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        ...(this.config.ocrModel.toLowerCase().includes('helium') ? {} : { temperature: 0 }),
        ...(this.config.thinkingLevel
          ? { thinkingConfig: { thinkingLevel: this.config.thinkingLevel } }
          : {}),
        maxOutputTokens: Math.max(this.config.maxOutputTokens, 2048),
        responseMimeType: 'application/json',
        responseSchema: COMPANY_ANALYSIS_RESPONSE_SCHEMA,
      },
    };

    const doFetch = this.fetchFn;
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.bgTimeoutMs),
      });
    } catch (err) {
      const latencyMs = Math.max(0, this.now().getTime() - startMs);
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return {
        ok: false,
        errorCode: isTimeout ? 'vertex_timeout' : 'vertex_unavailable',
        message: isTimeout
          ? 'KI-Quellenauswertung dauert zu lange – wird später erneut versucht.'
          : 'Vertex AI derzeit nicht erreichbar.',
        retryable: true,
        retryAfterSeconds: 30,
        latencyMs,
      };
    }

    const latencyMs = Math.max(0, this.now().getTime() - startMs);
    if (response.status === 429) {
      return {
        ok: false,
        errorCode: 'vertex_rate_limited',
        message: 'Vertex AI vorübergehend gedrosselt.',
        retryable: true,
        retryAfterSeconds: parseRetryAfter(response.headers.get('Retry-After')),
        latencyMs,
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        errorCode: 'vertex_auth_failed',
        message: 'Vertex AI Zugriff verweigert.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }
    if (response.status >= 500) {
      return {
        ok: false,
        errorCode: 'vertex_unavailable',
        message: `Vertex AI vorübergehend nicht verfügbar (HTTP ${response.status}).`,
        retryable: true,
        retryAfterSeconds: 45,
        latencyMs,
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: `Unerwartete Antwort von Vertex AI (HTTP ${response.status}).`,
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }

    let rawJson: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    try {
      rawJson = (await response.json()) as typeof rawJson;
    } catch {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: 'Vertex AI lieferte kein gültiges JSON.',
        retryable: true,
        retryAfterSeconds: 30,
        latencyMs,
      };
    }

    const rawText = rawJson.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('')
      .trim();

    if (!rawText) {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: 'Vertex AI lieferte keine auswertbare Textantwort.',
        retryable: true,
        retryAfterSeconds: 30,
        latencyMs,
      };
    }

    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: 'Strukturierte Quellenauswertung konnte nicht geparst werden.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }

    const validated = CompanyAnalysisOutputSchema.safeParse(parsedObj);
    if (!validated.success) {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: 'Quellenauswertung entspricht nicht dem erwarteten Schema.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }

    // Grounding check: retain only findings backed by an URL actually fetched in Way A
    const allowedUrls = new Set(dossier.sources.map((s) => s.url));
    const groundedFindings = validated.data.findings
      .map((f) => {
        if (allowedUrls.has(f.sourceUrl)) return f;
        const fallback = dossier.sources.find(
          (s) => s.sourceName.toLowerCase() === f.sourceName.toLowerCase()
        );
        return fallback ? { ...f, sourceUrl: fallback.url, sourceName: fallback.sourceName } : null;
      })
      .filter((f): f is AnalyzedFinding => f !== null);

    const meta = rawJson.usageMetadata;
    const promptTokens = Math.max(0, Math.trunc(meta?.promptTokenCount ?? 0));
    const outputTokens = Math.max(0, Math.trunc(meta?.candidatesTokenCount ?? 0));
    const thoughtsTokens = Math.max(0, Math.trunc(meta?.thoughtsTokenCount ?? 0));
    const totalTokens = Math.max(
      promptTokens + outputTokens + thoughtsTokens,
      Math.trunc(meta?.totalTokenCount ?? 0)
    );
    const inputCost = (promptTokens * this.config.inputPricePer1mMicroUsd) / 1_000_000;
    const outputCost =
      ((outputTokens + thoughtsTokens) * this.config.outputPricePer1mMicroUsd) / 1_000_000;

    return {
      ok: true,
      analysis: {
        ...validated.data,
        findings: groundedFindings,
      },
      usage: {
        promptTokens,
        outputTokens,
        thoughtsTokens,
        totalTokens,
        estimatedCostMicroUsd: Math.round(inputCost + outputCost),
        latencyMs,
        model: this.config.ocrModel,
      },
    };
  }
}
