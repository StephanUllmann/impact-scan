-- People and their personal access codes. Only the SHA-256 hash of a code is stored.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'friend'))
);
CREATE TABLE access_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
INSERT INTO users (id, name, role) VALUES ('admin', 'Admin', 'admin');

-- Decision ids are derived from their target, so two people can use the same id.
CREATE TABLE personal_decisions_v8 (
  user_id TEXT NOT NULL REFERENCES users(id),
  id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('product', 'actor', 'rule')),
  target_id TEXT NOT NULL,
  decision_kind TEXT NOT NULL CHECK (decision_kind IN (
    'override_status', 'exclusion_actor', 'exclusion_donation', 'note'
  )),
  override_status TEXT CHECK (override_status IS NULL OR override_status IN ('avoid', 'concern', 'stale', 'unknown', 'clear')),
  donation_rule_json TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);
INSERT INTO personal_decisions_v8
  SELECT 'admin', id, target_type, target_id, decision_kind, override_status, donation_rule_json,
    note, created_at, updated_at FROM personal_decisions;
DROP TABLE personal_decisions;
ALTER TABLE personal_decisions_v8 RENAME TO personal_decisions;
CREATE INDEX idx_personal_decisions_target ON personal_decisions(target_type, target_id);
