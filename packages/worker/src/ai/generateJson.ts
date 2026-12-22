import type { OcrTokenUsage } from '@impact-scan/shared';
import { VertexAuthError, type VertexConfig, type VertexTokenProvider } from './vertexAuth.js';

export interface VertexFailure<Code extends string = never> {
  ok: false;
  errorCode:
    | Code
    | 'vertex_timeout'
    | 'vertex_rate_limited'
    | 'vertex_auth_failed'
    | 'vertex_unavailable'
    | 'vertex_invalid_response';
  message: string;
  retryable: boolean;
  retryAfterSeconds: number | null;
  latencyMs: number;
  /** Set when Vertex answered: unusable answers are billed too. */
  usage?: OcrTokenUsage;
}

interface VertexResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

function buildEndpoint(config: VertexConfig): string {
  const host =
    config.location === 'global'
      ? 'aiplatform.googleapis.com'
      : `${config.location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.location)}/publishers/google/models/${encodeURIComponent(config.ocrModel)}:generateContent`;
}

function parseRetryAfter(headerValue: string | null): number {
  const seconds = Number.parseInt(headerValue ?? '', 10);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 60;
}

function readUsage(
  meta: VertexResponse['usageMetadata'],
  config: VertexConfig,
  latencyMs: number
): OcrTokenUsage {
  const promptTokens = Math.max(0, Math.trunc(meta?.promptTokenCount ?? 0));
  const outputTokens = Math.max(0, Math.trunc(meta?.candidatesTokenCount ?? 0));
  const thoughtsTokens = Math.max(0, Math.trunc(meta?.thoughtsTokenCount ?? 0));
  // Reasoning (thoughts) tokens are billed at the output token rate on Vertex AI
  const microUsd =
    promptTokens * config.inputPricePer1mMicroUsd +
    (outputTokens + thoughtsTokens) * config.outputPricePer1mMicroUsd;
  return {
    promptTokens,
    outputTokens,
    thoughtsTokens,
    totalTokens: Math.max(
      promptTokens + outputTokens + thoughtsTokens,
      Math.trunc(meta?.totalTokenCount ?? 0)
    ),
    estimatedCostMicroUsd: Math.round(microUsd / 1_000_000),
    latencyMs,
    model: config.ocrModel,
  };
}

/**
 * Sends one structured-output request to Gemini on Vertex AI and validates the answer.
 * Never logs inputs or credentials.
 */
export async function generateJson<T>(params: {
  config: VertexConfig;
  tokenProvider: VertexTokenProvider;
  fetchFn: typeof fetch;
  now: () => Date;
  /** Names the task in user-facing messages, e.g. "Etiketten-Auswertung". */
  task: string;
  systemPrompt: string;
  parts: unknown[];
  responseSchema: unknown;
  outputSchema: { safeParse(value: unknown): { success: true; data: T } | { success: false } };
  maxOutputTokens: number;
  timeoutMs: number;
}): Promise<{ ok: true; data: T; usage: OcrTokenUsage } | VertexFailure> {
  const { config, now, task } = params;
  const startMs = now().getTime();
  const fail = (
    errorCode: VertexFailure['errorCode'],
    message: string,
    retryAfterSeconds: number | null = null,
    usage?: OcrTokenUsage
  ): VertexFailure => ({
    ok: false,
    errorCode,
    message,
    retryable: retryAfterSeconds !== null,
    retryAfterSeconds,
    latencyMs: Math.max(0, now().getTime() - startMs),
    ...(usage ? { usage } : {}),
  });

  let accessToken: string;
  try {
    accessToken = await params.tokenProvider.getAccessToken();
  } catch (err) {
    return fail(
      'vertex_auth_failed',
      err instanceof VertexAuthError
        ? 'Anmeldung bei Vertex AI fehlgeschlagen.'
        : 'Vertex AI Zugangsdaten konnten nicht geladen werden.'
    );
  }

  // workerd rejects fetch when it is called as a method of another object.
  const { fetchFn } = params;
  let response: Response;
  try {
    response = await fetchFn(buildEndpoint(config), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        systemInstruction: { role: 'system', parts: [{ text: params.systemPrompt }] },
        contents: [{ role: 'user', parts: params.parts }],
        generationConfig: {
          ...(config.ocrModel.toLowerCase().includes('helium') ? {} : { temperature: 0 }),
          ...(config.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: config.thinkingLevel } }
            : {}),
          maxOutputTokens: params.maxOutputTokens,
          responseMimeType: 'application/json',
          responseSchema: params.responseSchema,
        },
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (err) {
    return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      ? fail('vertex_timeout', `${task} dauert zu lange – wird später erneut versucht.`, 30)
      : fail('vertex_unavailable', 'Vertex AI derzeit nicht erreichbar.', 30);
  }

  if (response.status === 429) {
    return fail(
      'vertex_rate_limited',
      'Vertex AI vorübergehend gedrosselt – wird später fortgesetzt.',
      parseRetryAfter(response.headers.get('Retry-After'))
    );
  }
  if (response.status === 401 || response.status === 403) {
    return fail(
      'vertex_auth_failed',
      'Vertex AI Zugriff verweigert – Projektkonfiguration prüfen.'
    );
  }
  if (response.status >= 500) {
    return fail(
      'vertex_unavailable',
      `Vertex AI vorübergehend nicht verfügbar (HTTP ${response.status}).`,
      45
    );
  }
  if (!response.ok) {
    return fail(
      'vertex_invalid_response',
      `Unerwartete Antwort von Vertex AI (HTTP ${response.status}).`
    );
  }

  let body: VertexResponse;
  try {
    body = (await response.json()) as VertexResponse;
  } catch {
    return fail('vertex_invalid_response', 'Vertex AI lieferte kein gültiges JSON.', 30);
  }

  const usage = readUsage(body.usageMetadata, config, Math.max(0, now().getTime() - startMs));
  const text = body.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? '')
    .join('')
    .trim();
  if (!text) {
    return fail(
      'vertex_invalid_response',
      'Vertex AI lieferte keine auswertbare Textantwort.',
      30,
      usage
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(
      'vertex_invalid_response',
      `${task}: Antwort konnte nicht gelesen werden.`,
      null,
      usage
    );
  }
  const validated = params.outputSchema.safeParse(parsed);
  if (!validated.success) {
    return fail(
      'vertex_invalid_response',
      `${task}: Antwort entspricht nicht dem erwarteten Schema.`,
      null,
      usage
    );
  }
  return { ok: true, data: validated.data, usage };
}
