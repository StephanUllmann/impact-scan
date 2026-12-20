import {
  deduplicateDipDonations,
  dipIdentity,
  replacesDipVersion,
  type DipDonationInput,
} from '@impact-scan/shared';

interface StoredVersion {
  id: string;
  sourceKey: string;
  identity: string | null;
  documentVersion: string;
  publishedAt: string | null;
  retractedAt: string | null;
  actorId: string;
  recipient: string;
  reportType: DipDonationInput['reportType'];
  periodStart: string | null;
  periodEnd: string | null;
  donationDate: string | null;
  amountCents: number;
  documentNumber: string;
  currency: string;
}

function storedIdentity(row: StoredVersion) {
  // Older imports used an empty day for all period-only single donations.
  if (row.identity && (row.donationDate || row.reportType === 'annual_summary'))
    return row.identity;
  return dipIdentity({ ...row, noticeReceivedDate: null });
}

function validateKeys(records: DipDonationInput[], stored: Map<string, StoredVersion>): string[] {
  const sources = new Map(records.map((rec) => [rec.sourceKey, rec]));
  if (sources.size !== records.length) return ['Doppelte DIP-Quellenschlüssel.'];
  const visited = new Set<string>();
  for (const rec of records) {
    const existing = stored.get(rec.sourceKey);
    if (existing && storedIdentity(existing) !== dipIdentity(rec)) {
      return [
        'Geänderte Meldungen benötigen einen eigenen Quellenschlüssel und supersedesSourceKey.',
      ];
    }
    const path = new Set<string>();
    let key: string | null = rec.sourceKey;
    while (key && !visited.has(key)) {
      if (path.has(key)) return ['Zyklische DIP-Korrekturen sind nicht zulässig.'];
      path.add(key);
      key = sources.get(key)?.supersedesSourceKey ?? null;
    }
    for (const checked of path) visited.add(checked);
  }
  return [];
}

// Load only relevant versions, including pre-migration records for these actors.
export async function planDipImport(db: D1Database, records: DipDonationInput[]) {
  const batch = deduplicateDipDonations(records);
  const keys = [...batch.supersededKeys, ...batch.accepted.map((r) => r.sourceKey)];
  const rows = await db
    .prepare(`
    SELECT e.id, e.dip_identity AS identity, e.retracted_at AS retractedAt,
      json_extract(e.donation_json, '$.sourceKey') AS sourceKey,
      json_extract(e.donation_json, '$.recipient') AS recipient,
      json_extract(e.donation_json, '$.currency') AS currency,
      json_extract(e.donation_json, '$.amountCents') AS amountCents,
      e.actor_id AS actorId, e.event_type AS reportType, e.occurred_on AS donationDate,
      e.period_start AS periodStart, e.period_end AS periodEnd,
      proof.dataset_id AS documentNumber, proof.document_version AS documentVersion,
      proof.published_at AS publishedAt
    FROM events e
    JOIN statement_evidence se ON se.statement_type = 'event' AND se.statement_id = e.id
    JOIN evidence proof ON proof.id = se.evidence_id AND proof.id LIKE 'evid-dip-%'
    WHERE e.category = 'political_donation' AND (
      json_extract(e.donation_json, '$.sourceKey') IN (SELECT value FROM json_each(?))
      OR (e.retracted_at IS NULL AND (e.dip_identity IN (SELECT value FROM json_each(?))
        OR ((e.dip_identity IS NULL OR (e.occurred_on IS NULL AND e.event_type = 'single_major_donation'))
          AND e.actor_id IN (SELECT value FROM json_each(?)))))
    )
  `)
    .bind(
      JSON.stringify(keys),
      JSON.stringify(batch.accepted.map(dipIdentity)),
      JSON.stringify([...new Set(batch.accepted.map((r) => r.actorId))])
    )
    .all<StoredVersion>();

  const bySource = new Map(rows.results.map((row) => [row.sourceKey, row]));
  const corporate = records.filter((r) => r.donorKind === 'legal_entity');
  const errors = validateKeys(corporate, bySource);
  const current = new Map<string, StoredVersion>();
  const superseded = new Set<string>();
  const identities = new Set(batch.accepted.map(dipIdentity));
  for (const row of rows.results) {
    if (row.retractedAt) continue;
    const key = storedIdentity(row);
    if (!identities.has(key)) continue;
    // Before migration 0005 multiple versions could already be active.
    const previous = current.get(key);
    if (
      previous &&
      !replacesDipVersion({ ...row, retracted: false }, { ...previous, retracted: false })
    ) {
      superseded.add(row.sourceKey);
      continue;
    }
    if (previous) superseded.add(previous.sourceKey);
    current.set(key, row);
  }

  // Only a published replacement may retire another source. In particular,
  // replaying an obsolete correction must not retract a newer version.
  const incoming = new Map(corporate.map((rec) => [rec.sourceKey, rec]));
  const accepted: DipDonationInput[] = [];
  for (const rec of batch.accepted) {
    if (bySource.get(rec.sourceKey)?.retractedAt) continue;
    const old = current.get(dipIdentity(rec));
    if (old && old.sourceKey !== rec.supersedesSourceKey) {
      if (!replacesDipVersion(rec, { ...old, retracted: false })) continue;
      if (old.sourceKey !== rec.sourceKey) superseded.add(old.sourceKey);
    }
    accepted.push(rec);
    let previous = rec.supersedesSourceKey;
    while (previous && !superseded.has(previous)) {
      superseded.add(previous);
      previous = incoming.get(previous)?.supersedesSourceKey ?? null;
    }
  }
  const published = new Set(accepted.map(dipIdentity));
  for (const key of batch.supersededKeys) {
    const record = incoming.get(key);
    if (record && published.has(dipIdentity(record))) superseded.add(key);
  }
  return { accepted, bySource, superseded, errors, skippedPrivateCount: batch.skippedPrivateCount };
}
