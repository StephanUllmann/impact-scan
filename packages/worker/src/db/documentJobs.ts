import type { DocumentExtractionResponse } from '@impact-scan/shared';

export interface DocExtractionJobRow {
  request_id: string;
  document_type: string;
  content_sha256: string;
  actor_id: string | null;
  status: DocumentExtractionResponse['status'];
  result_json: string | null;
  error_code: string | null;
  retry_after_seconds: number | null;
  attempts: number;
  lock_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export class DocumentJobs {
  constructor(private readonly db: D1Database) {}

  async getDocExtractionJob(requestId: string): Promise<DocExtractionJobRow | null> {
    return await this.db
      .prepare('SELECT * FROM document_extraction_jobs WHERE request_id = ?')
      .bind(requestId)
      .first<DocExtractionJobRow>();
  }

  async createOrLockDocExtractionJob(params: {
    requestId: string;
    documentType: string;
    contentSha256: string;
    actorId: string | null;
    nowIso: string;
    lockExpiresAt: string;
  }): Promise<{ action: 'acquired' | 'existing'; row: DocExtractionJobRow }> {
    const acquired = await this.db
      .prepare(
        `INSERT INTO document_extraction_jobs
         (request_id, document_type, content_sha256, actor_id, status, attempts, lock_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'processing', 1, ?, ?, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           status = 'processing',
           attempts = attempts + 1,
           lock_expires_at = excluded.lock_expires_at,
           updated_at = excluded.updated_at,
           result_json = NULL,
           retry_after_seconds = NULL,
           error_code = NULL
         WHERE document_extraction_jobs.document_type = excluded.document_type
           AND document_extraction_jobs.content_sha256 = excluded.content_sha256
           AND document_extraction_jobs.status <> 'completed'
           AND (document_extraction_jobs.lock_expires_at IS NULL OR document_extraction_jobs.lock_expires_at <= excluded.updated_at)
         RETURNING *`
      )
      .bind(
        params.requestId,
        params.documentType,
        params.contentSha256,
        params.actorId,
        params.lockExpiresAt,
        params.nowIso,
        params.nowIso
      )
      .first<DocExtractionJobRow>();

    if (acquired) return { action: 'acquired', row: acquired };
    const existing = await this.getDocExtractionJob(params.requestId);
    if (!existing) throw new Error('Extraktionsauftrag fehlt.');
    return { action: 'existing', row: existing };
  }

  async finishDocExtractionJob(params: {
    requestId: string;
    attempt: number;
    status: DocExtractionJobRow['status'];
    result: DocumentExtractionResponse;
    errorCode: string | null;
    retryAfterSeconds: number | null;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE document_extraction_jobs
         SET status = ?,
             result_json = ?,
             error_code = ?,
             retry_after_seconds = ?,
             lock_expires_at = ?,
             updated_at = ?
         WHERE request_id = ? AND attempts = ? AND status = 'processing'`
      )
      .bind(
        params.status,
        JSON.stringify(params.result),
        params.errorCode,
        params.retryAfterSeconds,
        params.retryAfterSeconds
          ? new Date(Date.parse(params.nowIso) + params.retryAfterSeconds * 1000).toISOString()
          : null,
        params.nowIso,
        params.requestId,
        params.attempt
      )
      .run();
  }
}
