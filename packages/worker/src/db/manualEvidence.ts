import type { EvidenceInput } from '@impact-scan/shared';

export const EVIDENCE_CONFLICT =
  'Die Beleg-ID verweist auf abweichende Angaben oder einen widerrufenen Beleg. Unterschiedliche Fundstellen benötigen eigene IDs.';

// Check and insert in the same statement. An identical citation reuses its row,
// while a different one hits the primary key and rolls back the entire D1 batch.
export function insertManualEvidence(
  db: D1Database,
  evidence: EvidenceInput & { id: string },
  nowIso: string,
  context: 'incident' | 'review'
) {
  return db
    .prepare(`
    WITH incoming(id, source_name, dataset_id, url, document_version, citation_locator, published_at,
                  retrieved_at, usage_restriction, created_at) AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?))
    INSERT INTO evidence (id, source_name, dataset_id, url, document_version, citation_locator, published_at,
                          retrieved_at, usage_restriction, created_at)
    SELECT * FROM incoming i WHERE NOT EXISTS (
      SELECT 1 FROM evidence e WHERE e.id = i.id AND e.source_name = i.source_name
        AND e.citation_locator = i.citation_locator AND e.dataset_id IS i.dataset_id
        AND e.url IS i.url AND e.document_version IS i.document_version
        AND (i.published_at IS NULL OR e.published_at = i.published_at)
        AND e.usage_restriction IS i.usage_restriction
        AND (? = 'incident' OR e.retracted_at IS NULL)
    )
  `)
    .bind(
      evidence.id,
      evidence.sourceName,
      evidence.datasetId ?? null,
      evidence.url ?? null,
      evidence.documentVersion ?? null,
      evidence.citationLocator,
      evidence.publishedAt ?? null,
      evidence.retrievedAt ?? nowIso,
      evidence.usageRestriction ?? null,
      nowIso,
      context
    );
}

export async function publishEvidenceBatch(db: D1Database, statements: D1PreparedStatement[]) {
  try {
    await db.batch(statements);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed: evidence.id'))
      return false;
    throw error;
  }
}
