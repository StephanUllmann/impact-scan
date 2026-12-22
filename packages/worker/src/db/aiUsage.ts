import type { AiUsageFeatureSummary, AiUsageSummary, OcrTokenUsage } from '@impact-scan/shared';
import type { Env } from '../types.js';

export type AiFeature = 'ocr' | 'document_extraction';

export type ReserveSlotResult =
  | { allowed: true; usageDate: string; reservedCount: number }
  | { allowed: false; usageDate: string; retryAfterSeconds: number };

/** Daily limit per feature. Every caller and the usage view must read it here. */
export function dailyAiLimit(env: Env, feature: AiFeature): number {
  const [raw, fallback] =
    feature === 'ocr' ? [env.AI_OCR_DAILY_LIMIT, 50] : [env.AI_DOC_DAILY_LIMIT, 100];
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Token and cost columns for a failed call. Zero when Vertex never answered. */
export function failedUsage(usage: OcrTokenUsage | undefined) {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    thoughtsTokens: usage?.thoughtsTokens ?? 0,
    estimatedCostMicroUsd: usage?.estimatedCostMicroUsd ?? 0,
  };
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function secondsUntilNextUtcMidnight(now: Date): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0
  );
  return Math.max(60, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

/**
 * Atomic daily AI quota reservation and usage/cost telemetry in D1.
 * Separate quotas for 'ocr' and 'document_extraction' (Phase 2 & 3).
 * Reserves a slot BEFORE dispatching any paid Vertex AI call.
 */
export class AiUsageRepository {
  constructor(private readonly db: D1Database) {}

  async reserveDailySlot(
    feature: AiFeature,
    dailyLimit: number,
    now: Date = new Date()
  ): Promise<ReserveSlotResult> {
    const usageDate = utcDateKey(now);
    const nowIso = now.toISOString();

    if (dailyLimit <= 0) {
      return {
        allowed: false,
        usageDate,
        retryAfterSeconds: secondsUntilNextUtcMidnight(now),
      };
    }

    const row = await this.db
      .prepare(
        `INSERT INTO ai_daily_quota
         (usage_date, feature, reserved_count, completed_count, failed_count, prompt_tokens, output_tokens, thoughts_tokens, estimated_cost_microusd, updated_at)
         VALUES (?, ?, 1, 0, 0, 0, 0, 0, 0, ?)
         ON CONFLICT(usage_date, feature) DO UPDATE SET
           reserved_count = ai_daily_quota.reserved_count + 1,
           updated_at = excluded.updated_at
         WHERE ai_daily_quota.reserved_count < ?
         RETURNING reserved_count`
      )
      .bind(usageDate, feature, nowIso, dailyLimit)
      .first<{ reserved_count: number }>();

    if (!row) {
      return {
        allowed: false,
        usageDate,
        retryAfterSeconds: secondsUntilNextUtcMidnight(now),
      };
    }

    return {
      allowed: true,
      usageDate,
      reservedCount: row.reserved_count,
    };
  }

  async recordAttempt(params: {
    id: string;
    usageDate: string;
    feature: AiFeature;
    requestId: string | null;
    scanId: string | null;
    model: string;
    location: string;
    status: 'succeeded' | 'failed' | 'timeout' | 'quota_exceeded';
    attempt: number;
    promptTokens: number;
    outputTokens: number;
    thoughtsTokens: number;
    estimatedCostMicroUsd: number;
    latencyMs: number;
    errorCode: string | null;
    nowIso: string;
  }): Promise<void> {
    const isSuccess = params.status === 'succeeded';
    const totalTokens = params.promptTokens + params.outputTokens + params.thoughtsTokens;

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO ai_usage_log
           (id, usage_date, feature, request_id, scan_id, model, location, status, attempt, prompt_tokens, output_tokens, thoughts_tokens, total_tokens, estimated_cost_microusd, latency_ms, matched_actor, error_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .bind(
          params.id,
          params.usageDate,
          params.feature,
          params.requestId,
          params.scanId,
          params.model,
          params.location,
          params.status,
          params.attempt,
          params.promptTokens,
          params.outputTokens,
          params.thoughtsTokens,
          totalTokens,
          params.estimatedCostMicroUsd,
          params.latencyMs,
          params.errorCode,
          params.nowIso
        ),
    ];

    if (params.status !== 'quota_exceeded') {
      statements.push(
        this.db
          .prepare(
            `UPDATE ai_daily_quota
             SET completed_count = completed_count + ?,
                 failed_count = failed_count + ?,
                 prompt_tokens = prompt_tokens + ?,
                 output_tokens = output_tokens + ?,
                 thoughts_tokens = thoughts_tokens + ?,
                 estimated_cost_microusd = estimated_cost_microusd + ?,
                 updated_at = ?
             WHERE usage_date = ? AND feature = ?`
          )
          .bind(
            isSuccess ? 1 : 0,
            isSuccess ? 0 : 1,
            params.promptTokens,
            params.outputTokens,
            params.thoughtsTokens,
            params.estimatedCostMicroUsd,
            params.nowIso,
            params.usageDate,
            params.feature
          )
      );
    }

    await this.db.batch(statements);
  }

  async markAssignmentConfirmed(requestId: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE ai_usage_log
         SET matched_actor = 1
         WHERE request_id = ? AND status = 'succeeded'`
      )
      .bind(requestId)
      .run();
  }

  async getUsageSummary(params: {
    today: string;
    ocrDailyLimit: number;
    docDailyLimit: number;
    configured: boolean;
    model: string | null;
    location: string | null;
  }): Promise<AiUsageSummary> {
    const [quotaRows, matchRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT feature, reserved_count, completed_count, failed_count, prompt_tokens, output_tokens, thoughts_tokens, estimated_cost_microusd
           FROM ai_daily_quota WHERE usage_date = ?`
        )
        .bind(params.today)
        .all<{
          feature: AiFeature;
          reserved_count: number;
          completed_count: number;
          failed_count: number;
          prompt_tokens: number;
          output_tokens: number;
          thoughts_tokens: number;
          estimated_cost_microusd: number;
        }>(),
      this.db
        .prepare(
          `SELECT feature, COUNT(*) AS matched
           FROM ai_usage_log
           WHERE usage_date = ? AND matched_actor = 1
           GROUP BY feature`
        )
        .bind(params.today)
        .all<{ feature: AiFeature; matched: number }>(),
    ]);

    const quotaMap = new Map((quotaRows.results ?? []).map((r) => [r.feature, r]));
    const matchMap = new Map((matchRows.results ?? []).map((r) => [r.feature, r.matched]));

    const features: AiUsageFeatureSummary[] = [
      { feature: 'ocr' as const, limit: params.ocrDailyLimit },
      { feature: 'document_extraction' as const, limit: params.docDailyLimit },
    ].map(({ feature, limit }) => {
      const q = quotaMap.get(feature);
      const successfulAssignments = matchMap.get(feature) ?? 0;
      const estimatedCostMicroUsd = q?.estimated_cost_microusd ?? 0;
      return {
        feature,
        usageDate: params.today,
        reservedCount: q?.reserved_count ?? 0,
        dailyLimit: limit,
        completedCount: q?.completed_count ?? 0,
        failedCount: q?.failed_count ?? 0,
        promptTokens: q?.prompt_tokens ?? 0,
        outputTokens: q?.output_tokens ?? 0,
        thoughtsTokens: q?.thoughts_tokens ?? 0,
        estimatedCostMicroUsd,
        successfulAssignments,
        costPerAssignmentMicroUsd:
          successfulAssignments > 0
            ? Math.round(estimatedCostMicroUsd / successfulAssignments)
            : null,
      };
    });

    return {
      configured: params.configured,
      model: params.model,
      location: params.location,
      today: params.today,
      features,
    };
  }
}
