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
('prod-test-a08', '2000000000084', '[Test] Schnittkäse (A08 016/018)', 'Hofkäse Beispiel', 'phase2_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a10', '2000000000107', '[Test] Beispiel-Müsli', 'Nordkorn', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a11', '2000000000114', '[Test] Konzern-Schokoriegel', 'Süßmarke', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a12', '2000000000121', '[Test] Geprüfter Apfelsaft', 'Obstgut Klar', 'phase1_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-a13', '2000000000138', '[Test] Veraltetes Prüfprodukt', 'Altmarke', 'phase1_test_fixture', '2026-05-10T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at) VALUES
('actor-test-imkerei', 'facility', 'Imkerei Musterbach', NULL, 'Musterbach', 'small', '{}', '["Imkerei Musterbach"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-sued', 'facility', 'Molkerei Beispiel Süd GmbH', 'GmbH', 'Bayern', 'large', '{"health_mark":"DE BY-901 EG"}', '["Beispiel Süd"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-ost', 'facility', 'Molkerei Beispiel Ost GmbH', 'GmbH', 'Sachsen', 'large', '{"health_mark":"DE SN-902 EG"}', '["Beispiel Ost"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-016', 'facility', 'Käserei Almblick 016 GmbH', 'GmbH', 'Bayern', 'medium', '{"health_mark":"DE BY-016 EG"}', '["Almblick 016"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-fac-018', 'facility', 'Käserei Talhof 018 GmbH', 'GmbH', 'Bayern', 'medium', '{"health_mark":"DE BY-018 EG","health_mark_legacy":"DE EFP-18 EG"}', '["Talhof 018"]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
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
('chk-test-a12-far_right', 'actor-test-obstgut', 'topic:far_right', '2023-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'),
('chk-test-a12-russia_war', 'actor-test-obstgut', 'topic:russia_war', '2023-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'),
('chk-test-a12-petro', 'actor-test-obstgut', 'topic:petro', '2023-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'),
('chk-test-a13-env', 'actor-test-altmarke', 'environment', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Umweltregister DE (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z'),
('chk-test-a13-far_right', 'actor-test-altmarke', 'topic:far_right', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z'),
('chk-test-a13-russia_war', 'actor-test-altmarke', 'topic:russia_war', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z'),
('chk-test-a13-petro', 'actor-test-altmarke', 'topic:petro', '2023-05-01T00:00:00Z', '2026-05-01T00:00:00Z', '2026-05', 'Themenprüfung (Test)', '[]', 'no_findings', '2026-05-10T00:00:00Z', '2026-08-10T00:00:00Z'),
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
('check_record', 'chk-test-a12-far_right', 'ev-test-a12-check', 'supports'),
('check_record', 'chk-test-a12-russia_war', 'ev-test-a12-check', 'supports'),
('check_record', 'chk-test-a12-petro', 'ev-test-a12-check', 'supports'),
('product_actor_link', 'pal-test-a13-b', 'ev-test-a13-stale', 'supports'),
('product_actor_link', 'pal-test-a13-f', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-env', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-far_right', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-russia_war', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-petro', 'ev-test-a13-stale', 'supports'),
('check_record', 'chk-test-a13-lab', 'ev-test-a13-stale', 'supports');

UPDATE snapshot_meta SET version = 'local-fixtures-v1', cached_json = NULL WHERE id = 1;
