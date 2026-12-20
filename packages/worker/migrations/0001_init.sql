-- impact-scan D1 schema (Phase 1)
-- Preserves GTIN as TEXT (leading zeros intact), separates source data from personal decisions,
-- links individual evidence records to individual statements, and supports idempotent scan jobs.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  gtin TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  brand_text TEXT,
  source TEXT NOT NULL,
  source_updated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_products_gtin ON products(gtin);

CREATE TABLE IF NOT EXISTS actors (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('brand', 'facility', 'legal_entity', 'group')),
  name TEXT NOT NULL,
  legal_form TEXT,
  seat TEXT,
  company_size TEXT NOT NULL DEFAULT 'unknown' CHECK (company_size IN ('small', 'medium', 'large', 'unknown')),
  external_ids_json TEXT NOT NULL DEFAULT '{}',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pack_observations (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  gtin TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  raw_mark TEXT,
  normalized_mark TEXT,
  country_code TEXT,
  establishment_code TEXT,
  read_method TEXT NOT NULL CHECK (read_method IN ('barcode_only', 'manual_mark', 'off_candidate', 'ocr')),
  confirmation_status TEXT NOT NULL CHECK (confirmation_status IN ('unconfirmed', 'confirmed', 'disputed', 'rejected')),
  resolved_actor_id TEXT REFERENCES actors(id) ON DELETE SET NULL,
  ambiguous_candidate_actor_ids_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pack_observations_product ON pack_observations(product_id);
CREATE INDEX IF NOT EXISTS idx_pack_observations_gtin ON pack_observations(gtin);

CREATE TABLE IF NOT EXISTS product_actor_links (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  observation_id TEXT REFERENCES pack_observations(id) ON DELETE SET NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN (
    'brand_owned_by', 'manufactured_by', 'packaged_by', 'last_handled_by',
    'distributed_by', 'operated_by', 'owned_by', 'controlled_by', 'consolidated_by'
  )),
  valid_from TEXT,
  valid_to TEXT,
  checked_at TEXT NOT NULL,
  recheck_by TEXT,
  evidence_status TEXT NOT NULL CHECK (evidence_status IN ('confirmed', 'candidate', 'disputed', 'revoked')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_product_actor_links_product ON product_actor_links(product_id);

CREATE TABLE IF NOT EXISTS actor_relationships (
  id TEXT PRIMARY KEY,
  source_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN (
    'brand_owned_by', 'manufactured_by', 'packaged_by', 'last_handled_by',
    'distributed_by', 'operated_by', 'owned_by', 'controlled_by', 'consolidated_by'
  )),
  target_actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  valid_from TEXT,
  valid_to TEXT,
  checked_at TEXT NOT NULL,
  recheck_by TEXT,
  evidence_status TEXT NOT NULL CHECK (evidence_status IN ('confirmed', 'candidate', 'disputed', 'revoked')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_actor_relationships_source ON actor_relationships(source_actor_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('environment', 'labor', 'political_donation', 'lobbying', 'other')),
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  location TEXT,
  occurred_on TEXT,
  period_start TEXT,
  period_end TEXT,
  procedural_status TEXT NOT NULL CHECK (procedural_status IN (
    'final_ruling', 'confirmed_violation', 'allegation', 'remediated',
    'overturned', 'official_disclosure', 'neutral_registry'
  )),
  remediation_note TEXT,
  donation_json TEXT,
  retracted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor_id);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  dataset_id TEXT,
  url TEXT,
  document_version TEXT,
  citation_locator TEXT NOT NULL,
  published_at TEXT,
  retrieved_at TEXT NOT NULL,
  usage_restriction TEXT,
  retracted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS statement_evidence (
  statement_type TEXT NOT NULL CHECK (statement_type IN (
    'product_actor_link', 'actor_relationship', 'event', 'check_record', 'pack_observation'
  )),
  statement_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
  stance TEXT NOT NULL CHECK (stance IN ('supports', 'disputes')),
  PRIMARY KEY (statement_type, statement_id, evidence_id, stance)
);

CREATE INDEX IF NOT EXISTS idx_statement_evidence_stmt ON statement_evidence(statement_type, statement_id);

CREATE TABLE IF NOT EXISTS check_records (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  criterion TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  source_version TEXT,
  coverage_scope TEXT NOT NULL,
  gaps_json TEXT NOT NULL DEFAULT '[]',
  outcome TEXT NOT NULL CHECK (outcome IN ('no_findings', 'findings', 'incomplete', 'failed')),
  checked_at TEXT NOT NULL,
  recheck_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_check_records_actor ON check_records(actor_id);

-- Personal decisions stored separately from source data so updates never overwrite them
CREATE TABLE IF NOT EXISTS personal_decisions (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('product', 'actor', 'rule')),
  target_id TEXT NOT NULL,
  decision_kind TEXT NOT NULL CHECK (decision_kind IN (
    'override_status', 'exclusion_actor', 'exclusion_donation', 'note'
  )),
  override_status TEXT CHECK (override_status IS NULL OR override_status IN ('avoid', 'concern', 'stale', 'unknown', 'clear')),
  donation_rule_json TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_personal_decisions_target ON personal_decisions(target_type, target_id);

-- Idempotent scan jobs keyed by client-generated scan UUID
CREATE TABLE IF NOT EXISTS scan_jobs (
  id TEXT PRIMARY KEY,
  gtin TEXT NOT NULL,
  raw_mark TEXT,
  read_method TEXT NOT NULL DEFAULT 'barcode_only',
  scanned_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  catalog_lookup_status TEXT NOT NULL DEFAULT 'skipped' CHECK (
    catalog_lookup_status IN ('local_hit', 'off_hit', 'off_not_found', 'off_deferred', 'skipped')
  ),
  result_json TEXT,
  error_code TEXT,
  retry_after_seconds INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  lock_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scan_jobs_gtin ON scan_jobs(gtin);

-- Tracks current published snapshot version
CREATE TABLE IF NOT EXISTS snapshot_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version TEXT NOT NULL,
  published_at TEXT NOT NULL,
  rule_version TEXT NOT NULL
);

-- Audit log for source imports
CREATE TABLE IF NOT EXISTS import_runs (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_version TEXT,
  checked_period TEXT,
  fetched_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'partial', 'failed')),
  import_version TEXT NOT NULL,
  usage_restriction TEXT,
  notes TEXT
);
