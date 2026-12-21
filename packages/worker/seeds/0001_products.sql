-- Real Phase 0 samples follow docs/phase-0-prueffaelle.md strictly without unverified claims.

INSERT INTO snapshot_meta (id, version, published_at, rule_version)
VALUES (1, 'phase1-seed-2026-12-20-v1', '2026-12-20T09:00:00Z', '2026-12-ownership-v4');

INSERT INTO import_runs (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
VALUES (
  'imp-phase1-seed',
  'Phase 0 Stichproben',
  '2026-12-20',
  '2026-12-20',
  '2026-12-20T09:00:00Z',
  'success',
  'phase1-seed-2026-12-20-v1',
  'Open Food Facts: ODbL 1.0 / DbCL 1.0',
  'Enthält reale Phase-0-Katalogstichproben ohne unbestätigte Bewertungen.'
);

-- =============================================================================
-- 1. REAL PHASE 0 SAMPLES (Open Food Facts v3, 20.12.2026 — ODbL attribution)
-- =============================================================================

INSERT INTO evidence (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at) VALUES
('ev-off-nutella', 'Open Food Facts API v3', '3017620422003', 'https://world.openfoodfacts.org/api/v3/product/3017620422003.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'Felder: code, product_name, brands, emb_codes (leer)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-milbona', 'Open Food Facts API v3', '4335619081925', 'https://world.openfoodfacts.org/api/v3/product/4335619081925.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE SN-008 EG (nur Kandidat; BVL BLtU am 20.12.2026 HTTP 503)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-weihenstephan-hmilch', 'Open Food Facts API v3', '4008452027589', 'https://world.openfoodfacts.org/api/v3/product/4008452027589.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE BY-103 EG (Kandidat); FSC-C014047 als Nicht-Betriebskennzeichen ignoriert', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-weihenstephan-quark', 'Open Food Facts API v3', '4008452044241', 'https://world.openfoodfacts.org/api/v3/product/4008452044241.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE BY-718 EG (Kandidat; getrennt von GTIN 4008452027589)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-wd-nutella', 'Wikidata', 'Q212193', 'https://www.wikidata.org/w/index.php?title=Q212193&oldid=2576789538', 'rev-2576789538', 'P127 (0 Referenzen) und P176 (1 Referenz) nennen Q269792 – Primärprüfung noch offen', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'CC0 1.0 (Wikidata); Hinweis, ersetzt keine Primärquelle', NULL, '2026-12-20T09:00:00Z');

INSERT INTO products (id, gtin, name, brand_text, source, source_updated_at, created_at, updated_at) VALUES
('prod-3017620422003', '3017620422003', 'Nutella', 'Ferrero, Nutella', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4335619081925', '4335619081925', 'Milbona Haltbare Vollmilch', 'Milbona', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4008452027589', '4008452027589', 'Weihenstephan H-Milch 1,5 %', 'Weihenstephan', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4008452044241', '4008452044241', 'Weihenstephan Cremig & Quarkig', 'Weihenstephan', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at) VALUES
('actor-wd-q269792', 'group', 'Ferrero (Wikidata-Kandidat Q269792)', NULL, NULL, 'large', '{"wikidata":"Q269792"}', '["Ferrero"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT INTO product_actor_links (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('pal-nutella-wd-cand', 'prod-3017620422003', NULL, 'actor-wd-q269792', 'brand_owned_by', NULL, NULL, '2026-12-20T08:00:00Z', '2027-01-19T08:00:00Z', 'candidate', '2026-12-20T09:00:00Z');

INSERT INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('product_actor_link', 'pal-nutella-wd-cand', 'ev-wd-nutella', 'supports');

INSERT INTO pack_observations (id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes, created_at) VALUES
('obs-off-milbona-1', 'prod-4335619081925', '4335619081925', '2026-12-20T08:00:00Z', 'DE SN-008 EG', 'DE SN-008 EG', 'DE', 'SN-008', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen; kein amtlich bestätigter BLtU-Treffer.', '2026-12-20T09:00:00Z'),
('obs-off-weihenstephan-1', 'prod-4008452027589', '4008452027589', '2026-12-20T08:00:00Z', 'DE BY-103 EG', 'DE BY-103 EG', 'DE', 'BY-103', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen (FSC-C014047 ignoriert); kein amtlicher BLtU-Treffer.', '2026-12-20T09:00:00Z'),
('obs-off-weihenstephan-2', 'prod-4008452044241', '4008452044241', '2026-12-20T08:00:00Z', 'DE BY-718 EG', 'DE BY-718 EG', 'DE', 'BY-718', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen; anderes Kennzeichen als GTIN 4008452027589.', '2026-12-20T09:00:00Z');

INSERT INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('pack_observation', 'obs-off-milbona-1', 'ev-off-milbona', 'supports'),
('pack_observation', 'obs-off-weihenstephan-1', 'ev-off-weihenstephan-hmilch', 'supports'),
('pack_observation', 'obs-off-weihenstephan-2', 'ev-off-weihenstephan-quark', 'supports');

INSERT INTO catalog_checks (gtin, found, next_check_at)
SELECT gtin, 1, '2027-01-20T08:00:00.000Z' FROM products
WHERE gtin IN ('3017620422003','4335619081925','4008452027589','4008452044241');
