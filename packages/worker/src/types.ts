import type { User } from '@impact-scan/shared';
import type { VertexCompanyAnalyzer } from './ai/vertexCompanyAnalyzer.js';
import type { VertexDocumentExtractor } from './ai/vertexDocumentExtractor.js';
import type { VertexOcrClient } from './ai/vertexClient.js';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  ALLOW_DEV_AUTH?: string;
  OFF_USER_AGENT?: string;
  OFF_API_BASE_URL?: string;
  // Optional Phase 2 Vertex AI OCR configuration (separate project/credentials; app works without Vertex)
  VERTEX_PROJECT_ID?: string;
  VERTEX_LOCATION?: string;
  VERTEX_OCR_MODEL?: string;
  AI_OCR_THINKING_LEVEL?: string;
  VERTEX_SERVICE_ACCOUNT_JSON?: string;
  VERTEX_CLIENT_EMAIL?: string;
  VERTEX_PRIVATE_KEY?: string;
  AI_OCR_DAILY_LIMIT?: string;
  AI_DOC_DAILY_LIMIT?: string;
  AI_OCR_UI_TIMEOUT_MS?: string;
  AI_OCR_BG_TIMEOUT_MS?: string;
  AI_OCR_MAX_OUTPUT_TOKENS?: string;
  AI_OCR_INPUT_PRICE_PER_1M_MICROUSD?: string;
  AI_OCR_OUTPUT_PRICE_PER_1M_MICROUSD?: string;
  // Optional Phase 3 verified research source configuration (all sources work gracefully without keys)
  DIP_API_KEY?: string;
  DIP_API_BASE_URL?: string;
  LOBBYREGISTER_API_KEY?: string;
  LOBBYREGISTER_BASE_URL?: string;
  WIKIDATA_API_BASE_URL?: string;
  DEWIKI_API_BASE_URL?: string;
  GLEIF_API_BASE_URL?: string;
  YALE_CELI_URL?: string;
  BUNDESTAG_DONATIONS_BASE_URL?: string;
}

export type AppEnv = { Bindings: Env; Variables: { user: User } };

export interface WorkerDeps {
  fetchFn?: typeof fetch;
  now?: () => Date;
  vertexOcrClient?: VertexOcrClient;
  vertexDocExtractor?: VertexDocumentExtractor;
  vertexCompanyAnalyzer?: VertexCompanyAnalyzer;
}
