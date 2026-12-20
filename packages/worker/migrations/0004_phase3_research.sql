-- impact-scan D1 schema (Phase 3: Deduplicated research jobs, versioned imports & optional document extraction)
-- Keeps personal_decisions strictly separate from source data. Never mirrors Lobbyregister person lists.

CREATE TABLE IF NOT EXISTS research_jobs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('wikidata', 'gleif', 'lobbyregister', 'dip_donations')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 1,
  lock_expires_at TEXT,
  source_version TEXT,
  result_summary TEXT,
  result_json TEXT,
  error_code TEXT,
  retry_after_seconds INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (actor_id, scope)
);

CREATE INDEX IF NOT EXISTS idx_research_jobs_actor ON research_jobs(actor_id);
CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status, lock_expires_at);

CREATE TABLE IF NOT EXISTS document_extraction_jobs (
  request_id TEXT PRIMARY KEY,
  document_type TEXT NOT NULL CHECK (document_type IN (
    'dip_bundestag_pdf_excerpt',
    'official_authority_ruling',
    'court_decision_excerpt',
    'corporate_register_filing'
  )),
  content_sha256 TEXT NOT NULL,
  actor_id TEXT REFERENCES actors(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  result_json TEXT,
  error_code TEXT,
  retry_after_seconds INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  lock_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_extraction_actor ON document_extraction_jobs(actor_id);
CREATE INDEX IF NOT EXISTS idx_import_runs_fetched ON import_runs(fetched_at DESC);
