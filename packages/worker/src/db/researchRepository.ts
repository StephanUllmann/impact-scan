import type { Actor, ResearchJob, ResearchScope } from '@impact-scan/shared';
import { slugId } from './researchUtils.js';

export interface ResearchJobRow {
  id: string;
  actor_id: string;
  scope: ResearchScope;
  status: ResearchJob['status'];
  attempts: number;
  lock_expires_at: string | null;
  source_version: string | null;
  result_summary: string | null;
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  created_at: string;
  updated_at: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toResearchJob(row: ResearchJobRow): ResearchJob {
  return {
    id: row.id,
    actorId: row.actor_id,
    scope: row.scope,
    status: row.status,
    attempts: row.attempts,
    sourceVersion: row.source_version,
    resultSummary: row.result_summary,
    errorCode: row.error_code,
    retryAfterSeconds: row.retry_after_seconds,
    updatedAt: row.updated_at,
  };
}

export class ResearchRepository {
  constructor(private readonly db: D1Database) {}

  async getActor(actorId: string): Promise<Actor | null> {
    const r = await this.db
      .prepare(
        'SELECT id,is_person, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json FROM actors WHERE id = ?'
      )
      .bind(actorId)
      .first<Record<string, unknown>>();
    if (!r) return null;
    return {
      id: String(r.id),
      kind: r.is_person ? 'person' : (r.kind as Actor['kind']),
      name: String(r.name),
      legalForm: (r.legal_form as string | null) ?? null,
      seat: (r.seat as string | null) ?? null,
      companySize: (r.company_size as Actor['companySize']) ?? 'unknown',
      externalIds: parseJsonSafe<Record<string, string>>(r.external_ids_json as string | null, {}),
      aliases: parseJsonSafe<string[]>(r.aliases_json as string | null, []),
    };
  }

  async createOrLockResearchJob(params: {
    actorId: string;
    scope: ResearchScope;
    nowIso: string;
    lockExpiresAt: string;
    forceRefresh?: boolean;
  }): Promise<{ action: 'acquired' | 'existing'; row: ResearchJobRow }> {
    const id = `rjob-${slugId(params.actorId)}-${params.scope}`;
    const allowCompletedRefresh = params.forceRefresh ? 1 : 0;

    const acquired = await this.db
      .prepare(
        `INSERT INTO research_jobs
         (id, actor_id, scope, status, attempts, lock_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'processing', 1, ?, ?, ?)
         ON CONFLICT(actor_id, scope) DO UPDATE SET
           status = 'processing',
           attempts = attempts + 1,
           lock_expires_at = excluded.lock_expires_at,
           updated_at = excluded.updated_at,
           error_code = NULL,
           retry_after_seconds = NULL
         WHERE (research_jobs.status <> 'completed' OR ? = 1)
           AND (research_jobs.lock_expires_at IS NULL OR research_jobs.lock_expires_at <= excluded.updated_at)
         RETURNING *`
      )
      .bind(
        id,
        params.actorId,
        params.scope,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso,
        allowCompletedRefresh
      )
      .first<ResearchJobRow>();

    if (acquired) return { action: 'acquired', row: acquired };

    const existing = await this.db
      .prepare('SELECT * FROM research_jobs WHERE actor_id = ? AND scope = ?')
      .bind(params.actorId, params.scope)
      .first<ResearchJobRow>();
    if (!existing) throw new Error('Recherche-Auftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishResearchJob(params: {
    id: string;
    attempt: number;
    status: ResearchJobRow['status'];
    sourceVersion: string | null;
    resultSummary: string | null;
    resultPayload: unknown;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    const lockUntil = params.retryAfterSeconds
      ? new Date(Date.parse(params.nowIso) + params.retryAfterSeconds * 1000).toISOString()
      : null;
    await this.db
      .prepare(
        `UPDATE research_jobs
         SET status = ?,
             source_version = ?,
             result_summary = ?,
             result_json = ?,
             error_code = ?,
             retry_after_seconds = ?,
             lock_expires_at = ?,
             updated_at = ?
         WHERE id = ? AND attempts = ? AND status = 'processing'`
      )
      .bind(
        params.status,
        params.sourceVersion,
        params.resultSummary,
        params.resultPayload ? JSON.stringify(params.resultPayload) : null,
        params.errorCode,
        params.retryAfterSeconds,
        lockUntil,
        params.nowIso,
        params.id,
        params.attempt
      )
      .run();
  }

  async getResearchJob(id: string): Promise<ResearchJob | null> {
    const row = await this.db
      .prepare('SELECT * FROM research_jobs WHERE id = ?')
      .bind(id)
      .first<ResearchJobRow>();
    return row ? toResearchJob(row) : null;
  }

  async listResearchJobs(actorId?: string): Promise<ResearchJob[]> {
    const res = actorId
      ? await this.db
          .prepare(
            'SELECT * FROM research_jobs WHERE actor_id = ? ORDER BY updated_at DESC LIMIT 100'
          )
          .bind(actorId)
          .all<ResearchJobRow>()
      : await this.db
          .prepare('SELECT * FROM research_jobs ORDER BY updated_at DESC LIMIT 100')
          .all<ResearchJobRow>();
    return (res.results ?? []).map(toResearchJob);
  }
}
