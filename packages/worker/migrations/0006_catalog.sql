ALTER TABLE products ADD COLUMN product_type TEXT NOT NULL DEFAULT 'food';
ALTER TABLE products ADD COLUMN source_url TEXT;
CREATE TABLE catalog_scopes (
  gtin TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'facts',
  found INTEGER CHECK (found IN (0,1)),
  next_check_at TEXT,
  busy_until TEXT,
  PRIMARY KEY(gtin, scope)
);
-- Carry over hits. Old food-only misses are work for the expanded catalogue.
INSERT INTO catalog_scopes
 SELECT gtin, CASE WHEN found=0 THEN 'food' ELSE 'facts' END, found, next_check_at, busy_until FROM catalog_checks;
DROP TABLE catalog_checks;
ALTER TABLE catalog_scopes RENAME TO catalog_checks;
UPDATE snapshot_meta SET version='catalog-v4-'||version, cached_json=NULL;
CREATE TABLE catalog_limits (scope TEXT PRIMARY KEY, available_at INTEGER NOT NULL);
