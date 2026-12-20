-- =============================================================================
-- SYNTHETIC TOPIC FIXTURES (T1, T2). All companies, owners and acts are invented.
-- =============================================================================

INSERT OR REPLACE INTO evidence (id, source_name, dataset_id, url, document_version, citation_locator, published_at, retrieved_at, usage_restriction, retracted_at, created_at) VALUES
('ev-test-t1-chain', 'Testbestand · Beteiligungsregister', 'ev-test-t1-chain', 'https://example.org/ev-test-t1-chain', 'v1', 'Synthetisch: Musterkeks GmbH gehört zur Musteröl Holding AG', '2026-11-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-t1-donation', 'Testbestand · Rechenschaftsbericht', 'ev-test-t1-donation', 'https://example.org/ev-test-t1-donation', 'v1', 'Synthetisch: Spende des erfundenen Eigentümers, S. 12', '2026-11-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-t1-petro', 'Testbestand · Geschäftsbericht', 'ev-test-t1-petro', 'https://example.org/ev-test-t1-petro', 'v1', 'Synthetisch: Segment Förderung, S. 4', '2026-11-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z'),
('ev-test-t2', 'Testbestand · Geschäftsbericht', 'ev-test-t2', 'https://example.org/ev-test-t2', 'v1', 'Synthetisch: Werk in Russland weiter in Betrieb, S. 31', '2026-11-01T00:00:00Z', '2026-12-20T09:00:00Z', 'Synthetischer Testdatensatz', NULL, '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO products (id, gtin, name, brand_text, source, source_updated_at, created_at, updated_at) VALUES
('prod-test-t1', '2000000000206', '[Test] Musterkeks Doppelrahm', 'Musterkeks', 'topic_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('prod-test-t2', '2000000000213', '[Test] Beispiel-Waschmittel', 'Beispielrein', 'topic_test_fixture', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actors (id, kind, name, legal_form, seat, company_size, external_ids_json, aliases_json, created_at, updated_at) VALUES
('actor-test-musterkeks', 'legal_entity', 'Musterkeks GmbH (Test)', NULL, 'Musterstadt', 'large', '{}', '[]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-musteroel', 'group', 'Musteröl Holding AG (Test)', NULL, 'Musterstadt', 'large', '{}', '[]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z'),
('actor-test-beispielrein', 'legal_entity', 'Beispielrein GmbH (Test)', NULL, 'Musterstadt', 'large', '{}', '[]', '2026-12-20T09:00:00Z', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO product_actor_links (id, product_id, observation_id, actor_id, role, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('pal-test-t1', 'prod-test-t1', NULL, 'actor-test-musterkeks', 'brand_owned_by', '2015-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z'),
('pal-test-t2', 'prod-test-t2', NULL, 'actor-test-beispielrein', 'brand_owned_by', '2015-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO actor_relationships (id, source_actor_id, role, target_actor_id, valid_from, valid_to, checked_at, recheck_by, evidence_status, created_at) VALUES
('rel-test-t1', 'actor-test-musterkeks', 'controlled_by', 'actor-test-musteroel', '2015-01-01T00:00:00Z', NULL, '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', 'confirmed', '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO events (id, actor_id, category, event_type, title, summary, location, occurred_on, period_start, period_end, procedural_status, remediation_note, donation_json, retracted_at, created_at) VALUES
('evt-test-t1-donation', 'actor-test-musterkeks', 'political_donation', 'owner_donation', 'Spende des Eigentümers (Test)', 'Erfundene Spende des Eigentümers.', NULL, '2025-09-01T00:00:00Z', NULL, NULL, 'official_disclosure', NULL, '{"amountCents":5000000,"currency":"EUR","recipient":"AfD","reportType":"single_major_donation","sourceKey":"test-t1","donorKind":"private_individual"}', NULL, '2026-12-20T09:00:00Z'),
('evt-test-t1-petro', 'actor-test-musteroel', 'other', 'support:petro', 'Konzern fördert Erdöl', 'Erfundenes Geschäftsfeld Erdölförderung.', NULL, NULL, '2015-01-01T00:00:00Z', NULL, 'official_disclosure', NULL, NULL, NULL, '2026-12-20T09:00:00Z'),
('evt-test-t2', 'actor-test-beispielrein', 'other', 'support:russia_war', 'Betreibt weiter ein Werk in Russland', 'Erfundenes Werk in Russland.', NULL, NULL, '2016-01-01T00:00:00Z', NULL, 'official_disclosure', NULL, NULL, NULL, '2026-12-20T09:00:00Z');

INSERT OR REPLACE INTO statement_evidence (statement_type, statement_id, evidence_id, stance) VALUES
('product_actor_link', 'pal-test-t1', 'ev-test-t1-chain', 'supports'),
('actor_relationship', 'rel-test-t1', 'ev-test-t1-chain', 'supports'),
('event', 'evt-test-t1-donation', 'ev-test-t1-donation', 'supports'),
('event', 'evt-test-t1-petro', 'ev-test-t1-petro', 'supports'),
('product_actor_link', 'pal-test-t2', 'ev-test-t2', 'supports'),
('event', 'evt-test-t2', 'ev-test-t2', 'supports');

UPDATE snapshot_meta SET version = 'local-fixtures-v2', cached_json = NULL WHERE id = 1;
