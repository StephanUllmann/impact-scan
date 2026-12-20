-- Keep source versions for audit, but allow only one active event per donation.
ALTER TABLE events ADD COLUMN dip_identity TEXT;
CREATE UNIQUE INDEX idx_active_dip_identity ON events(dip_identity)
  WHERE dip_identity IS NOT NULL AND retracted_at IS NULL;
CREATE INDEX idx_dip_source ON events(json_extract(donation_json, '$.sourceKey'))
  WHERE category = 'political_donation';

UPDATE snapshot_meta SET cached_json = NULL, version = 'phase3-' || version,
  rule_version = '2026-12-phase3-v1';
