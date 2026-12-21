-- Keep foreign keys to actors intact. The original kind column has a fixed CHECK.
ALTER TABLE actors ADD COLUMN is_person INTEGER NOT NULL DEFAULT 0 CHECK(is_person IN (0,1));
ALTER TABLE events ADD COLUMN support_proof_json TEXT;
ALTER TABLE actor_relationships ADD COLUMN control_basis TEXT;

-- This leaf table has no incoming foreign keys. Preserve statement IDs and evidence.
CREATE TABLE product_actor_links_v4 (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  observation_id TEXT REFERENCES pack_observations(id) ON DELETE SET NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN (
    'brand_owned_by','published_by','manufactured_by','packaged_by','last_handled_by',
    'distributed_by','operated_by','owned_by','controlled_by','consolidated_by'
  )),
  valid_from TEXT, valid_to TEXT, checked_at TEXT NOT NULL, recheck_by TEXT,
  evidence_status TEXT NOT NULL CHECK (evidence_status IN ('confirmed','candidate','disputed','revoked')),
  created_at TEXT NOT NULL
);
INSERT INTO product_actor_links_v4 SELECT * FROM product_actor_links;
DROP TABLE product_actor_links;
ALTER TABLE product_actor_links_v4 RENAME TO product_actor_links;
CREATE INDEX idx_product_actor_links_product ON product_actor_links(product_id);
UPDATE snapshot_meta SET version='ownership-v4-'||version,rule_version='2026-12-ownership-v4',cached_json=NULL;
