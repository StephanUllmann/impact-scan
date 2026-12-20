-- impact-scan D1 schema (Phase 2: Label OCR jobs, atomic daily AI quotas, token/cost telemetry)
-- Stores NO image bytes or photo archives; only SHA-256 hash for idempotency payload checks.

CREATE TABLE IF NOT EXISTS ocr_jobs (
  request_id TEXT PRIMARY KEY,
  scan_id TEXT NOT NULL,
  gtin TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  result_json TEXT,
  error_code TEXT,
  retry_after_seconds INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  lock_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ocr_jobs_scan ON ocr_jobs(scan_id);

CREATE TABLE IF NOT EXISTS ai_daily_quota (
  usage_date TEXT NOT NULL,
  feature TEXT NOT NULL CHECK (feature IN ('ocr', 'document_extraction')),
  reserved_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thoughts_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_microusd INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (usage_date, feature)
);

CREATE TABLE IF NOT EXISTS ai_usage_log (
  id TEXT PRIMARY KEY,
  usage_date TEXT NOT NULL,
  feature TEXT NOT NULL CHECK (feature IN ('ocr', 'document_extraction')),
  request_id TEXT,
  scan_id TEXT,
  model TEXT NOT NULL,
  location TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'succeeded', 'failed', 'timeout', 'quota_exceeded')),
  attempt INTEGER NOT NULL DEFAULT 1,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thoughts_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_microusd INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  matched_actor INTEGER NOT NULL DEFAULT 0 CHECK (matched_actor IN (0, 1)),
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_log_date_feature ON ai_usage_log(usage_date, feature);
CREATE INDEX IF NOT EXISTS idx_ai_usage_log_request ON ai_usage_log(request_id);
