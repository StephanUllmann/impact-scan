-- Phase 1 initial verified dataset + clearly-labeled synthetic test fixtures (GS1 200...)
-- Real Phase 0 samples follow docs/phase-0-prueffaelle.md strictly without unverified claims.

INSERT OR REPLACE INTO snapshot_meta (id, version, published_at, rule_version)
VALUES (1, 'phase1-seed-2026-12-20-v1', '2026-12-20T09:00:00Z', '2026-12-phase1-v2');

INSERT OR REPLACE INTO import_runs (id, source_name, source_version, checked_period, fetched_at, outcome, import_version, usage_restriction, notes)
VALUES (
  'imp-phase1-seed',
  'Phase 0 Stichproben & synthetischer Testbestand',
  '2026-12-20',
  '2026-12-20',
  '2026-12-20T09:00:00Z',
  'success',
  'phase1-seed-2026-12-20-v1',
  'Open Food Facts: ODbL 1.0 / DbCL 1.0; synthetische 200er-GTINs nur für lokale Abnahmetests',
  'Enthält reale Phase-0-Katalogstichproben ohne unbestätigte Bewertungen sowie synthetische Testfälle A06–A13.'
);

-- =============================================================================
-- 1. REAL PHASE 0 SAMPLES (Open Food Facts v3, 20.12.2026 — ODbL attribution)
-- =============================================================================

INSERT OR REPLACE INTO evidence (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at) VALUES
('ev-off-nutella', 'Open Food Facts API v3', '3017620422003', 'https://world.openfoodfacts.org/api/v3/product/3017620422003.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'Felder: code, product_name, brands, emb_codes (leer)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-milbona', 'Open Food Facts API v3', '4335619081925', 'https://world.openfoodfacts.org/api/v3/product/4335619081925.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE SN-008 EG (nur Kandidat; BVL BLtU am 20.12.2026 HTTP 503)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-weihenstephan-hmilch', 'Open Food Facts API v3', '4008452027589', 'https://world.openfoodfacts.org/api/v3/product/4008452027589.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE BY-103 EG (Kandidat); FSC-C014047 als Nicht-Betriebskennzeichen ignoriert', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-off-weihenstephan-quark', 'Open Food Facts API v3', '4008452044241', 'https://world.openfoodfacts.org/api/v3/product/4008452044241.json?fields=code,product_name,brands,emb_codes', '2026-12-20', 'emb_codes: DE BY-718 EG (Kandidat; getrennt von GTIN 4008452027589)', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'ODbL 1.0 (Open Food Facts Contributors); Nutzerbeitrag, kein amtlicher Nachweis', NULL, '2026-12-20T09:00:00Z'),
('ev-wd-nutella', 'Wikidata', 'Q212193', 'https://www.wikidata.org/w/index.php?title=Q212193&oldid=2576789538', 'rev-2576789538', 'P127 (0 Referenzen) und P176 (1 Referenz) nennen Q269792 – Primärprüfung noch offen', '2026-12-20T00:00:00Z', '2026-12-20T08:00:00Z', 'CC0 1.0 (Wikidata); Hinweis, ersetzt keine Primärquelle', NULL, '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO products (id, gtin, name, brand_text, source, source_updated_at, created_at, updated_at) VALUES
('prod-3017620422003', '3017620422003', 'Nutella', 'Ferrero, Nutella', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4335619081925', '4335619081925', 'Milbona Haltbare Vollmilch', 'Milbona', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4008452027589', '4008452027589', 'Weihenstephan H-Milch 1,5 %', 'Weihenstephan', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-4008452044241', '4008452044241', 'Weihenstephan Cremig & Quarkig', 'Weihenstephan', 'open_food_facts', '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at) VALUES
('actor-wd-q269792', 'group', 'Ferrero (Wikidata-Kandidat Q269792)', NULL, NULL, 'large', '{"wikidata":"Q269792"}', '["Ferrero"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO product_actor_links (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('pal-nutella-wd-cand', 'prod-3017620422003', NULL, 'actor-wd-q269792', 'brand_owned_by', NULL, NULL, '2026-12-20T08:00:00Z', '2027-01-19T08:00:00Z', 'candidate', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('product_actor_link', 'pal-nutella-wd-cand', 'ev-wd-nutella', 'supports');

INSERT OR REPLACE INTO pack_observations (id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes, created_at) VALUES
('obs-off-milbona-1', 'prod-4335619081925', '4335619081925', '2026-12-20T08:00:00Z', 'DE SN-008 EG', 'DE SN-008 EG', 'DE', 'SN-008', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen; kein amtlich bestätigter BLtU-Treffer.', '2026-12-20T09:00:00Z'),
('obs-off-weihenstephan-1', 'prod-4008452027589', '4008452027589', '2026-12-20T08:00:00Z', 'DE BY-103 EG', 'DE BY-103 EG', 'DE', 'BY-103', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen (FSC-C014047 ignoriert); kein amtlicher BLtU-Treffer.', '2026-12-20T09:00:00Z'),
('obs-off-weihenstephan-2', 'prod-4008452044241', '4008452044241', '2026-12-20T08:00:00Z', 'DE BY-718 EG', 'DE BY-718 EG', 'DE', 'BY-718', 'off_candidate', 'unconfirmed', NULL, '[]', 'Aus Open Food Facts übernommen; anderes Kennzeichen als GTIN 4008452027589.', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('pack_observation', 'obs-off-milbona-1', 'ev-off-milbona', 'supports'),
('pack_observation', 'obs-off-weihenstephan-1', 'ev-off-weihenstephan-hmilch', 'supports'),
('pack_observation', 'obs-off-weihenstephan-2', 'ev-off-weihenstephan-quark', 'supports');

-- =============================================================================
-- 2. SYNTHETIC PHASE 1 TEST FIXTURES (GS1 200... — A06, A07, A10, A11, A12, A13)
-- =============================================================================

INSERT OR REPLACE INTO evidence (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at) VALUES
('ev-test-a06', 'Testbestand · Etikettenbeobachtung', 'A06', NULL, 'v1', 'Synthetischer Abnahmefall A06 (kleiner Betrieb)', '2026-12-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a07', 'Testbestand · Packungsbeobachtungen', 'A07', NULL, 'v1', 'Synthetischer Abnahmefall A07 (wechselnde Ovale DE BY-901 EG / DE SN-902 EG)', '2026-12-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a10-brand', 'Testbestand · Markenregister', 'A10-brand', NULL, 'v1', 'Synthetischer Abnahmefall A10 · Markeninhaber Nordkorn Lebensmittel GmbH', '2026-01-15T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a10-ruling', 'Testbestand · Behördenbescheid', 'A10-env', NULL, 'v1', 'Synthetischer Bescheid Az. TEST-UMW-2025/42 (rechtskräftig)', '2025-12-15T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a11-chain', 'Testbestand · Beteiligungsregister', 'A11-chain', NULL, 'v1', 'Synthetischer Abnahmefall A11 · Süßmarke GmbH kontrolliert durch GlobalFood Holding AG', '2026-06-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a11-labor', 'Testbestand · Arbeitsgericht', 'A11-labor', NULL, 'v1', 'Synthetisches Urteil Az. TEST-ARB-2026/11 (rechtskräftig)', '2026-04-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a12-check', 'Testbestand · Vollprüfung', 'A12-check', NULL, 'v1', 'Synthetischer Abnahmefall A12 · Umwelt und Arbeit aktuell ohne Treffer geprüft', '2026-12-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-a13-stale', 'Testbestand · Abgelaufene Prüfung', 'A13-stale', NULL, 'v1', 'Synthetischer Abnahmefall A13 · Prüfung vom Mai 2026 abgelaufen', '2026-05-10T00:00:00Z', '2026-05-10T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO products (id, gtin, name, brand_text, source, source_updated_at, created_at, updated_at) VALUES
('prod-test-a06', '2000000000060', '[Test] Regionaler Blütenhonig', 'Imkerei Musterbach', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a07', '2000000000077', '[Test] Wechsel-Milch (2 Ovale)', 'Testmolkerei', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a10', '2000000000107', '[Test] Beispiel-Müsli', 'Nordkorn', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a11', '2000000000114', '[Test] Konzern-Schokoriegel', 'Süßmarke', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a12', '2000000000121', '[Test] Geprüfter Apfelsaft', 'Obstgut Klar', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a13', '2000000000138', '[Test] Veraltetes Prüfprodukt', 'Altmarke', 'phase1_test_fixture', '2026-05-10T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at) VALUES
('actor-test-imkerei', 'facility', 'Imkerei Musterbach', NULL, 'Musterbach', 'small', '{}', '["Imkerei Musterbach"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-sued', 'facility', 'Molkerei Beispiel Süd GmbH', 'GmbH', 'Bayern', 'large', '{"health_mark":"DE BY-901 EG"}', '["Beispiel Süd"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-ost', 'facility', 'Molkerei Beispiel Ost GmbH', 'GmbH', 'Sachsen', 'large', '{"health_mark":"DE SN-902 EG"}', '["Beispiel Ost"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-nordkorn', 'legal_entity', 'Nordkorn Lebensmittel GmbH', 'GmbH', 'Bremen', 'large', '{"register":"HRB 00010 Bremen (Test)"}', '["Nordkorn"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-suessmarke', 'legal_entity', 'Süßmarke Deutschland GmbH', 'GmbH', 'Frankfurt am Main', 'large', '{"register":"HRB 00011 Frankfurt (Test)"}', '["Süßmarke"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-globalfood', 'group', 'GlobalFood Holding AG (Testkonzern)', 'AG', 'Zürich', 'large', '{"lei":"00000000000000000011"}', '["GlobalFood"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-obstgut', 'legal_entity', 'Obstgut Klar GmbH', 'GmbH', 'Konstanz', 'medium', '{"register":"HRB 00012 Konstanz (Test)"}', '["Obstgut Klar"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-altmarke', 'legal_entity', 'Altmarke GmbH', 'GmbH', 'Köln', 'medium', '{"register":"HRB 00013 Köln (Test)"}', '["Altmarke"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO pack_observations (id, product_id, gtin, observed_at, raw_mark, normalized_mark, country_code, establishment_code, read_method, confirmation_status, resolved_actor_id, ambiguous_candidate_actor_ids_json, notes, created_at) VALUES
('obs-test-a07-1', 'prod-test-a07', '2000000000077', '2026-10-01T09:00:00Z', 'DE BY-901 EG', 'DE BY-901 EG', 'DE', 'BY-901', 'manual_mark', 'confirmed', 'actor-test-fac-sued', '[]', 'Erste beobachtete Packung im Testbestand.', '2026-12-20T09:00:00Z'),
('obs-test-a07-2', 'prod-test-a07', '2000000000077', '2026-11-15T09:00:00Z', 'DE SN-902 EG', 'DE SN-902 EG', 'DE', 'SN-902', 'manual_mark', 'confirmed', 'actor-test-fac-ost', '[]', 'Zweite beobachtete Packung mit anderem Betrieb.', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO product_actor_links (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('pal-test-a06', 'prod-test-a06', NULL, 'actor-test-imkerei', 'manufactured_by', '2024-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a10', 'prod-test-a10', NULL, 'actor-test-nordkorn', 'brand_owned_by', '2020-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a11', 'prod-test-a11', NULL, 'actor-test-suessmarke', 'brand_owned_by', '2020-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a12-b', 'prod-test-a12', NULL, 'actor-test-obstgut', 'brand_owned_by', '2020-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a12-f', 'prod-test-a12', NULL, 'actor-test-obstgut', 'manufactured_by', '2020-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a13-b', 'prod-test-a13', NULL, 'actor-test-altmarke', 'brand_owned_by', '2020-01-01T00:00:00Z', NULL, '2026-05-10T00:00:00Z', '2027-05-10T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-a13-f', 'prod-test-a13', NULL, 'actor-test-altmarke', 'manufactured_by', '2020-01-01T00:00:00Z', NULL, '2026-05-10T00:00:00Z', '2027-05-10T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actor_relationships (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('rel-test-a11', 'actor-test-suessmarke', 'controlled_by', 'actor-test-globalfood', '2018-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO events (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at) VALUES
('evt-test-a10', 'actor-test-nordkorn', 'environment', 'administrative_fine', 'Abwasserverstoß (Testfall A10)', 'Bestandskräftiges Bußgeld wegen Abwasserverstoßes.', 'Bremen', '2025-12-15T00:00:00Z', NULL, NULL, 'final_ruling', 'Filteranlage im Juni 2026 nachgerüstet.', NULL, NULL, '2026-12-20T09:00:00Z'),
('evt-test-a11', 'actor-test-suessmarke', 'labor', 'labor_ruling', 'Arbeitsrechtsverstoß (Testfall A11)', 'Rechtskräftiger Verstoß gegen Arbeitszeitvorschriften.', 'Frankfurt am Main', '2026-04-01T00:00:00Z', NULL, NULL, 'final_ruling', NULL, NULL, NULL, '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO check_records (id, actor_id, criterion, period_start, period_end, source_version, coverage_scope, gaps_json, outcome, checked_at, recheck_by) VALUES
('chk-test-a12-env', 'actor-test-obstgut', 'environment', '2023-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12', 'Umweltregister & Behördenbescheide DE (Test)', '[]', 'no_findings', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'),
('chk-test-a12-lab', 'actor-test-obstgut', 'labor', '2023-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12', 'Arbeitsrechtliche Einzelnachweise DE (Test)', '[]', 'no_findings', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'),
('chk-test-a13-env', 'actor-test-altmarke', 'environment', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Umweltregister DE (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z'),
('chk-test-a13-lab', 'actor-test-altmarke', 'labor', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Arbeitsrecht DE (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z');

INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('product_actor_link', 'pal-test-a06', 'ev-test-a06', 'supports'),
('pack_observation', 'obs-test-a07-1', 'ev-test-a07', 'supports'),
('pack_observation', 'obs-test-a07-2', 'ev-test-a07', 'supports'),
('product_actor_link', 'pal-test-a10', 'ev-test-a10-brand', 'supports'),
('event', 'evt-test-a10', 'ev-test-a10-ruling', 'supports'),
('product_actor_link', 'pal-test-a11', 'ev-test-a11-chain', 'supports'),
('actor_relationship', 'rel-test-a11', 'ev-test-a11-chain', 'supports'),
('event', 'evt-test-a11', 'ev-test-a11-labor', 'supports'),
('product_actor_link', 'pal-test-a12-b', 'ev-test-a12-check', 'supports'),
('product_actor_link', 'pal-test-a12-f', 'ev-test-a12-check', 'supports'),
('check_record', 'chk-test-a12-env', 'ev-test-a12-check', 'supports'),
('check_record', 'chk-test-a12-lab', 'ev-test-a12-check', 'supports'),
('product_actor_link', 'pal-test-a13-b', 'ev-test-a13-stale', 'supports'),
('product_actor_link', 'pal-test-a13-f', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-env', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-lab', 'ev-test-a13-stale', 'supports');

INSERT OR IGNORE INTO catalog_checks (gtin, found, next_check_at)
SELECT gtin, 1, '2027-01-20T08:00:00.000Z' FROM products
WHERE gtin IN ('3017620422003','4335619081925','4008452027589','4008452044241');
