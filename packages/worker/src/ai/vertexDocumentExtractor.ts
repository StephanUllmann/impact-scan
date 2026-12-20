import {
  DocumentExtractionModelOutputSchema,
  type ApprovedDocumentType,
  type DocumentExtractionModelOutput,
  type OcrTokenUsage,
} from '@impact-scan/shared';
import { VertexAuthError, VertexTokenProvider, type VertexConfig } from './vertexAuth.js';

export type VertexDocumentExtractionResult =
  | {
      ok: true;
      output: DocumentExtractionModelOutput;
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

const DOC_EXTRACTION_SYSTEM_PROMPT = `Du extrahierst ausschließlich wörtlich belegte Einzelangaben aus einem ausdrücklich freigegebenen deutschsprachigen Primärdokument (z. B. Bundestag-DIP-Drucksache, Behördenbescheid, Gerichtsurteil oder Registerauszug).

Strikte Regeln:
1. Extrahiere NUR Fakten, die im vorgelegten Textauszug wörtlich stehen. Erfinde niemals Daten, Aktenzeichen, Beträge oder Firmennamen.
2. Zu JEDEM Kandidaten müssen citationLocator (z. B. Drucksache + Seite oder Abschnitt) und verbatimQuote (wörtliches Kurzzitat) aus dem Text stammen.
3. Privatspender (natürliche Personen) NIEMALS als Unternehmensspende (corporate_donation) ausgeben.
4. Unterscheide Verfahrensstände strikt: final_ruling, confirmed_violation, allegation, remediated, overturned, official_disclosure, neutral_registry.
5. Wenn der Text keine einschlägigen, eindeutig belegten Angaben enthält, gib candidates: [] zurück. Alle Ausgaben bleiben Kandidaten bis zur manuellen Prüfung.`;

const DOC_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    candidates: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          factKind: {
            type: 'STRING',
            enum: [
              'corporate_donation',
              'ownership_change',
              'environment_incident',
              'labor_incident',
            ],
          },
          actorName: { type: 'STRING' },
          summary: { type: 'STRING' },
          citationLocator: { type: 'STRING' },
          verbatimQuote: { type: 'STRING' },
          occurredOn: { type: 'STRING', nullable: true },
          amountCents: { type: 'INTEGER', nullable: true },
          recipient: { type: 'STRING', nullable: true },
          caseNumber: { type: 'STRING', nullable: true },
          proceduralStatus: {
            type: 'STRING',
            nullable: true,
            enum: [
              'final_ruling',
              'confirmed_violation',
              'allegation',
              'remediated',
              'overturned',
              'official_disclosure',
              'neutral_registry',
            ],
          },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          warnings: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: [
          'factKind',
          'actorName',
          'summary',
          'citationLocator',
          'verbatimQuote',
          'confidence',
          'warnings',
        ],
      },
    },
    documentWarnings: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['candidates', 'documentWarnings'],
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
 * Optional Vertex AI candidate extractor for explicitly approved primary documents ONLY.
 * - Never uses Google Search Grounding.
 * - Uses the separate `document_extraction` daily quota (`AI_DOC_DAILY_LIMIT`).
 * - Always produces reviewable candidates with citationLocator & verbatimQuote; never auto-publishes.
 */
export class VertexDocumentExtractor {
  private readonly tokenProvider: VertexTokenProvider;

  constructor(
    public readonly config: VertexConfig,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => Date = () => new Date()
  ) {
    this.tokenProvider = new VertexTokenProvider(config, fetchFn, now);
  }

  async extractFromApprovedDocument(params: {
    documentType: ApprovedDocumentType;
    sourceName: string;
    documentReference: string;
    textExcerpt: string;
  }): Promise<VertexDocumentExtractionResult> {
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

    const endpoint = buildVertexEndpoint(this.config);
    const payload = {
      systemInstruction: {
        role: 'system',
        parts: [{ text: DOC_EXTRACTION_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Dokumenttyp: ${params.documentType}\nQuelle: ${params.sourceName}\nDokumentreferenz: ${params.documentReference}\n\n--- TEXTAUSZUG ---\n${params.textExcerpt}`,
            },
          ],
        },
      ],
      generationConfig: {
        ...(this.config.ocrModel.toLowerCase().includes('helium') ? {} : { temperature: 0 }),
        ...(this.config.thinkingLevel
          ? { thinkingConfig: { thinkingLevel: this.config.thinkingLevel } }
          : {}),
        maxOutputTokens: Math.max(this.config.maxOutputTokens, 1024),
        responseMimeType: 'application/json',
        responseSchema: DOC_RESPONSE_SCHEMA,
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
          ? 'Dokumentextraktion dauert zu lange – wird später erneut versucht.'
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
        message: 'Dokumentextraktion konnte nicht geparst werden.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }

    const validated = DocumentExtractionModelOutputSchema.safeParse(parsedObj);
    if (!validated.success) {
      return {
        ok: false,
        errorCode: 'vertex_invalid_response',
        message: 'Dokumentextraktion entspricht nicht dem erwarteten Schema.',
        retryable: false,
        retryAfterSeconds: null,
        latencyMs,
      };
    }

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
      output: validated.data,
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
