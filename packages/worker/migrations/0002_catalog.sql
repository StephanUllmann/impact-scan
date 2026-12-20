-- Publish positive and negative lookups together with the catalog. In-flight
-- reservations and transient errors never count as completed research.
CREATE TABLE catalog_checks (
  gtin TEXT PRIMARY KEY,
  found INTEGER CHECK (found IN (0,1)),
  next_check_at TEXT,
  busy_until TEXT
);
CREATE TABLE off_requests (
  id INTEGER PRIMARY KEY,
  requested_at INTEGER NOT NULL,
  blocked_until INTEGER
);
ALTER TABLE snapshot_meta ADD COLUMN cached_json TEXT;

-- Migrate existing OFF hits using the retrieval time, not the upstream edit date.
INSERT INTO catalog_checks (gtin, found, next_check_at)
SELECT gtin, 1, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+1 month', 'floor')
FROM products WHERE source = 'open_food_facts';
UPDATE snapshot_meta SET version = 'catalog-v2-' || version, rule_version = '2026-12-phase1-v2';

INSERT OR IGNORE INTO catalog_checks (gtin, found, next_check_at)
SELECT gtin, 0, strftime('%Y-%m-%dT%H:%M:%fZ', MAX(updated_at), '+1 month', 'floor')
FROM scan_jobs WHERE status = 'completed' AND catalog_lookup_status = 'off_not_found'
GROUP BY gtin;

-- Only the synthetic A12 fixture needs its original 35-month window corrected.
UPDATE check_records SET period_start = '2023-12-01T00:00:00Z'
WHERE id IN ('chk-test-a12-env', 'chk-test-a12-lab')
  AND actor_id = 'actor-test-obstgut' AND period_start = '2024-01-01T00:00:00Z';
