import type { Product } from '@impact-scan/shared';
import { parseVertexConfig } from '../ai/vertexAuth.js';
import { VertexCompanyAnalyzer } from '../ai/vertexCompanyAnalyzer.js';
import { AiUsageRepository } from '../db/aiUsage.js';
import type { Env, WorkerDeps } from '../types.js';
import { buildDeterministicLocalFindings } from './research/findingMapper.js';
import { collectOpenDataDossier, splitBrandTerms } from './research/openDataCollector.js';
import {
  findCachedActorForBrand,
  linkProductToExistingActor,
  persistResearchAnalysis,
} from './research/researchPersistence.js';

export { splitBrandTerms };

export interface ProductResearchOutcome {
  ran: boolean;
  reusedCachedActor: boolean;
  actorId: string | null;
  findingsCount: number;
  sourcesChecked: number;
  status: 'completed' | 'reused' | 'skipped' | 'quota_exceeded' | 'failed';
  message: string;
  errorCode: string | null;
}

function parseLimit(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * End-to-end automated research pipeline (Way A + Way B):
 * 1. Fetches freely available open data directly (Wikidata CC0, GLEIF CC0, Bundestag Großspenden,
 *    plus local-only Yale CELI and Lobbyregister).
 * 2. Sends ONLY explicitly AI-approved sources (Wikidata CC0, GLEIF CC0, Bundestag Großspenden)
 *    to VertexCompanyAnalyzer with strict exact-URL grounding.
 * 3. Deterministically matches local-only open signals (Yale CELI / Lobbyregister) without AI,
 *    and atomically persists reviewable candidates and grounded findings into D1.
 */
export class ProductResearchService {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(
    private readonly env: Env,
    private readonly deps: WorkerDeps = {}
  ) {
    this.fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    this.now = deps.now ?? (() => new Date());
  }

  resolveAnalyzer(): VertexCompanyAnalyzer | null {
    if (this.deps.vertexCompanyAnalyzer) return this.deps.vertexCompanyAnalyzer;
    const config = parseVertexConfig(this.env);
    if (!config) return null;
    return new VertexCompanyAnalyzer(config, this.fetchFn, this.now);
  }

  async researchProduct(params: {
    product: Product;
    brandOwnerHint?: string | null;
    storesHint?: string | null;
    scanId?: string | null;
    forceRefresh?: boolean;
  }): Promise<ProductResearchOutcome> {
    const analyzer = this.resolveAnalyzer();
    if (!analyzer) {
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'skipped',
        message: 'Vertex AI ist nicht konfiguriert.',
        errorCode: 'vertex_not_configured',
      };
    }

    const brandTerms = splitBrandTerms(params.product.brandText, params.brandOwnerHint);
    if (brandTerms.length === 0) {
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: 0,
        status: 'skipped',
        message: 'Keine Marken- oder Firmenangabe am Produkt vorhanden.',
        errorCode: 'missing_brand_text',
      };
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    // Reuse an already-confirmed, unambiguous brand-owner actor (never matching on storesHint)
    if (params.product.productType === 'book' && params.product.brandText) {
      brandTerms.unshift(params.product.brandText + ' Verlag');
    }
    if (!params.forceRefresh && params.product.productType !== 'book') {
      const cachedActor = await findCachedActorForBrand(
        this.env.DB,
        {
          brandText: params.product.brandText,
          brandOwnerHint: params.brandOwnerHint ?? null,
        },
        nowDate.getTime()
      );
      if (cachedActor) {
        await linkProductToExistingActor(this.env.DB, params.product, cachedActor, nowIso);
        return {
          ran: true,
          reusedCachedActor: true,
          actorId: cachedActor.id,
          findingsCount: 0,
          sourcesChecked: 0,
          status: 'reused',
          message: `Bereits recherchierte Firma „${cachedActor.name}“ als Kandidat verknüpft.`,
          errorCode: null,
        };
      }
    }

    // STEP 1 (Way A): Fetch open data sources (AI-approved vs local-only separated)
    const collected = await collectOpenDataDossier({
      env: this.env,
      fetchFn: this.fetchFn,
      now: this.now,
      product: params.product,
      brandTerms,
      brandOwnerHint: params.brandOwnerHint ?? null,
      storesHint: params.storesHint ?? null,
    });

    if (collected.approvedSources.length === 0) {
      return {
        ran: true,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: collected.allSources.length,
        status: 'completed',
        message:
          'Keine für die KI-Auswertung freigegebenen offenen Quellen (Wikidata/GLEIF/Bundestag) gefunden.',
        errorCode: null,
      };
    }

    // Reserve daily AI quota atomically BEFORE calling Vertex AI
    const aiUsage = new AiUsageRepository(this.env.DB);
    const dailyLimit = parseLimit(this.env.AI_DOC_DAILY_LIMIT, 100);
    const slot = await aiUsage.reserveDailySlot('document_extraction', dailyLimit, nowDate);
    const requestId = `auto-research-${params.product.gtin}-${crypto.randomUUID().slice(0, 8)}`;

    if (!slot.allowed) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId,
        scanId: params.scanId ?? null,
        model: analyzer.config.ocrModel,
        location: analyzer.config.location,
        status: 'quota_exceeded',
        attempt: 1,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: 0,
        errorCode: 'doc_quota_exceeded',
        nowIso,
      });
      return {
        ran: false,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: collected.allSources.length,
        status: 'quota_exceeded',
        message: 'Tageskontingent für automatische KI-Quellenauswertung ausgeschöpft.',
        errorCode: 'doc_quota_exceeded',
      };
    }

    // STEP 2 (Way B): Pass ONLY explicitly AI-approved sources to Gemini
    const aiRes = await analyzer.analyzeOpenSources(collected.dossier);
    const doneIso = this.now().toISOString();

    if (!aiRes.ok) {
      await aiUsage.recordAttempt({
        id: crypto.randomUUID(),
        usageDate: slot.usageDate,
        feature: 'document_extraction',
        requestId,
        scanId: params.scanId ?? null,
        model: analyzer.config.ocrModel,
        location: analyzer.config.location,
        status: aiRes.errorCode === 'vertex_timeout' ? 'timeout' : 'failed',
        attempt: 1,
        promptTokens: 0,
        outputTokens: 0,
        thoughtsTokens: 0,
        estimatedCostMicroUsd: 0,
        latencyMs: aiRes.latencyMs,
        errorCode: aiRes.errorCode,
        nowIso: doneIso,
      });
      return {
        ran: true,
        reusedCachedActor: false,
        actorId: null,
        findingsCount: 0,
        sourcesChecked: collected.allSources.length,
        status: 'failed',
        message: aiRes.message,
        errorCode: aiRes.errorCode,
      };
    }

    await aiUsage.recordAttempt({
      id: crypto.randomUUID(),
      usageDate: slot.usageDate,
      feature: 'document_extraction',
      requestId,
      scanId: params.scanId ?? null,
      model: aiRes.usage.model,
      location: analyzer.config.location,
      status: 'succeeded',
      attempt: 1,
      promptTokens: aiRes.usage.promptTokens,
      outputTokens: aiRes.usage.outputTokens,
      thoughtsTokens: aiRes.usage.thoughtsTokens,
      estimatedCostMicroUsd: aiRes.usage.estimatedCostMicroUsd,
      latencyMs: aiRes.usage.latencyMs,
      errorCode: null,
      nowIso: doneIso,
    });

    // Deterministically match local-only sources (Yale CELI / Lobbyregister) to identified actors
    const localFindings = aiRes.analysis.brandOwner
      ? buildDeterministicLocalFindings({
          brandOwner: aiRes.analysis.brandOwner,
          parentGroup: aiRes.analysis.parentGroup,
          yaleMatches: collected.localSignals.yaleMatches,
          lobbyMatches: collected.localSignals.lobbyMatches,
        })
      : [];

    // STEP 3: Atomically persist candidates, grounded events, and retract obsolete auto-statements
    const persisted = await persistResearchAnalysis(this.env.DB, {
      product: params.product,
      entities: collected.entities,
      allSources: collected.allSources,
      analysis: aiRes.analysis,
      localFindings,
      nowIso: doneIso,
    });

    return {
      ran: true,
      reusedCachedActor: false,
      actorId: persisted.brandActorId,
      findingsCount: persisted.findingsCount,
      sourcesChecked: collected.allSources.length,
      status: 'completed',
      message: persisted.brandActorName
        ? `${persisted.brandActorName}: ${persisted.findingsCount} Hinweis(e)/Befund(e) aus ${collected.allSources.length} offenen Quellen ausgewertet (Zuordnung als Kandidat).`
        : `Aus ${collected.allSources.length} offenen Quellen konnte noch keine Firma eindeutig zugeordnet werden.`,
      errorCode: null,
    };
  }
}
