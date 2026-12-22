import {
  DocumentExtractionModelOutputSchema,
  type ApprovedDocumentType,
  type DocumentExtractionModelOutput,
  type OcrTokenUsage,
} from '@impact-scan/shared';
import { generateJson, type VertexFailure } from './generateJson.js';
import { VertexTokenProvider, type VertexConfig } from './vertexAuth.js';

export type VertexDocumentExtractionResult =
  | {
      ok: true;
      output: DocumentExtractionModelOutput;
      usage: OcrTokenUsage;
    }
  | VertexFailure;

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
    const result = await generateJson({
      config: this.config,
      tokenProvider: this.tokenProvider,
      fetchFn: this.fetchFn,
      now: this.now,
      task: 'Dokumentextraktion',
      systemPrompt: DOC_EXTRACTION_SYSTEM_PROMPT,
      parts: [
        {
          text: `Dokumenttyp: ${params.documentType}\nQuelle: ${params.sourceName}\nDokumentreferenz: ${params.documentReference}\n\n--- TEXTAUSZUG ---\n${params.textExcerpt}`,
        },
      ],
      responseSchema: DOC_RESPONSE_SCHEMA,
      outputSchema: DocumentExtractionModelOutputSchema,
      maxOutputTokens: Math.max(this.config.maxOutputTokens, 1024),
      timeoutMs: this.config.bgTimeoutMs,
    });
    return result.ok ? { ok: true, output: result.data, usage: result.usage } : result;
  }
}
