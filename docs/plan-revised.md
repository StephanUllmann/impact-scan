# Projektplan (Überarbeitet): `impact-scan`

Eine schlanke, private, offline-fähige Web-App (PWA), um im Supermarkt per Barcode-Scan oder Etikettenfoto (inkl. ovalem EG-Identitätskennzeichen) Konzernverflechtungen, politische Kritikpunkte (z. B. Parteispenden) sowie ökologische/soziale Auswirkungen nachvollziehbar und quellenbasiert aufzudecken.

> Dieser Plan überarbeitet [plan-initial.md](./plan-initial.md) auf Basis einer kritischen Architektur-, Datenmodell-, UX- und Kostenprüfung.

---

## 1. Kernprinzip: Mehrstufiger Read-Through-Cache (Deterministic First)

Vor jedem KI-Aufruf werden kostenlose, deterministische Datenquellen und ein lokaler Offline-Cache ausgeschöpft. Ein einzelner Scan läuft entlang einer klaren Kaskade:

1. **Stufe 0a – Lokaler PWA-Offline-Cache (IndexedDB, < 5 ms):**
   Die PWA synchronisiert periodisch die kompakte D1-Datenbank (Entities, Aliase, bekannte Produkte sowie optional BVL-Kennzeichen) via Delta-Sync lokal aufs Smartphone. Bekannte Produkte funktionieren damit auch in Supermärkten ohne Mobilfunkempfang.
2. **Stufe 0b – Server-Cache-Check (D1, < 50 ms):**
   Lookup über normalisiertes `id_mark` (hat bei Eigenmarken immer Vorrang), `ean` oder normalisierten Namen/Alias. Die gesamte Konzernkette (`parent_id`) wird rekursiv aufgelöst.
3. **Stufe 0c – Deterministische Datenquellen (kostenlos, ohne KI):**
   * **BVL-ZLMB-Tabelle (in D1 importiert):** Amtliche Liste aller zugelassenen deutschen Lebensmittelbetriebe löst jedes `DE XX YYY`-Kennzeichen exakt auf den realen Betrieb auf.
   * **Open Food Facts API:** Liefert bei einem EAN-Cache-Miss oft bereits `product_name`, `brands`, `manufacturing_places` und teilweise `emb_codes` (EG-Kennzeichen) – häufig ohne dass überhaupt ein Foto nötig ist.
4. **Stufe 1 – Vision-Extraktion (nur bei Bedarf, ca. 1–2 s):**
   Wenn kein Foto/Barcode ausreicht oder es sich um eine Eigenmarke mit regional wechselndem Abfüller handelt, extrahiert ein günstiges Vision-Modell aus einem gezielten Etiketten-/Oval-Foto `brand`, `product_name`, `manufacturer_text`, `id_mark` und `is_private_label`.
   * **Zwischenschritt im UI (Human-in-the-loop):** Das erkannte Kennzeichen / der erkannte Hersteller wird sofort angezeigt (mit 1-Tap-Korrektur für OCR-Verleser wie `016` vs. `018`), *bevor* eine Web-Recherche ausgelöst wird.
5. **Stufe 2 – Zweiter D1-Check (inkl. Alias- & BVL-Auflösung):**
   Steckt das normalisierte Kennzeichen oder ein Alias des Betriebs/Herstellers bereits in D1, wird die EAN (sofern keine variable Eigenmarke) direkt verknüpft – keine Web-Recherche nötig.
6. **Stufe 3 – Grounded Search (nur für wirklich unbekannte/abgelaufene Hersteller):**
   KI-Web-Recherche extrahiert ausschließlich **strukturierte Fakten mit Quellen und Konfidenz**. Die eigentliche Ampel-Bewertung berechnet anschließend die eigene deterministische Regel-Engine im Worker.

---

## 2. Tech-Stack & Architektur-Entscheidungen

* **Frontend (PWA):**
  * Schlanke PWA mit Service Worker + **IndexedDB-Offline-Cache** (Delta-Sync über `GET /api/sync?since=...`).
  * **Barcode-Scan:** Feature-Detection auf native `BarcodeDetector`-API (Android/Chrome) mit **WASM-Fallback** (`barcode-detector` Polyfill / `zxing-wasm`) für iOS Safari.
  * **Kamera-UX:** Dedizierter Crop-/Sucher-Rahmen für Etikett/Oval-Kennzeichen; Bildkomprimierung auf **1600px** (oder 1024px *nach* gezieltem Zuschnitt auf den Textbereich), damit kleine EG-Kennzeichen auf glänzenden Deckeln nicht unlesbar werden.
* **Backend:** Cloudflare Worker mit **Hono** (Routing) und **Zod** (strenge Schema-Validierung).
* **Datenbank:** Cloudflare D1 (SQLite) mit WAL/Batch-Upserts (`ON CONFLICT DO UPDATE`).
* **Absicherung & Kostenbremse:**
  * **Cloudflare Access** (Zero Trust, kostenlos bis 50 Nutzer) vor PWA und Worker – kein statisches Secret im Frontend-Bundle.
  * **Hard Rate-Limit / Tagesbudget im Worker** (z. B. max. 30 Grounded-Search-Calls/Tag) + Billing Alert beim KI-Anbieter.
* **KI-Anbindung:**
  * **Bevorzugt für Privatbetrieb:** **Gemini Developer API (Paid Tier)** per einfachem API-Key-Secret im Worker (kein manueller GCP-Service-Account-JWT-Flow nötig).
  * **Optional Vertex AI:** Falls zwingend GCP-Billing/EU-Residency benötigt wird, Anbindung über **Cloudflare AI Gateway** oder Web-Crypto-JWT mit gecachtem OAuth2-Access-Token.
  * **Modelle:**
    * Stufe 1 (Vision/OCR): `Gemini 3.5 Flash-Lite`
    * Stufe 2 (Faktenrecherche + Google Search Grounding + Structured Output): `Gemini Helium` (optional `Gemini 4 Neon` für tief verschachtelte Beteiligungsstrukturen)

---

## 3. Überarbeitetes D1-Datenbankschema (SQLite)

Wichtige Änderungen gegenüber dem Entwurf:
* **1:n-Trennung** für Identitätskennzeichen (`entity_id_marks`) und Schreibvarianten (`entity_aliases`).
* **Separate BVL-Referenztabelle (`bvl_establishments`)** als deterministische Quelle für deutsche EG-Kennzeichen.
* **Eigenmarken-Schutz:** `products.is_private_label` verhindert falsche Zuordnungen bei regional wechselnden Abfüllern; Verknüpfung erfolgt über `product_id_marks` oder expliziten Hinweis.
* **Trennung von KI-Fakten und Nutzer-Overrides** (`ai_*` vs. `user_*`) + `expires_at` für gezieltes Re-Research.

```sql
-- Amtliche BVL-ZLMB-Referenzliste (einmalig importiert, periodisch aktualisierbar)
CREATE TABLE bvl_establishments (
  id_mark_norm TEXT PRIMARY KEY,        -- z. B. "DESN016" (normalisiert ohne Leerzeichen/EG/EU)
  id_mark_raw TEXT NOT NULL,            -- z. B. "DE SN 016 EG"
  company_name TEXT NOT NULL,           -- z. B. "Sachsenmilch Leppersdorf GmbH"
  street TEXT,
  postal_code TEXT,
  city TEXT,
  state_code TEXT,                      -- z. B. "SN", "BY"
  categories TEXT,                      -- Betriebskategorien laut BVL
  imported_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Konzerne, Markeninhaber, Molkereien & Werke (hierarchisch über parent_id)
CREATE TABLE entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_name TEXT NOT NULL UNIQUE,  -- z. B. "Unternehmensgruppe Theo Müller"
  normalized_name TEXT NOT NULL UNIQUE, -- kleingeschrieben, ohne Rechtsform/Sonderzeichen
  entity_type TEXT NOT NULL DEFAULT 'company', -- 'group' | 'company' | 'brand' | 'plant'
  parent_id INTEGER REFERENCES entities(id),

  -- KI-extrahierte Rohdaten (werden bei Re-Research aktualisiert)
  ai_summary TEXT,                      -- Kurze sachliche Einordnung (2-3 Sätze)
  facts_json TEXT,                      -- Strukturierte Fakten: [{ category, claim, severity, year, source_url }]
  grounding_sources_json TEXT,          -- Serverseitig aus groundingMetadata validierte Quellen
  confidence TEXT NOT NULL DEFAULT 'low', -- 'high' | 'medium' | 'low'
  computed_status TEXT NOT NULL DEFAULT 'unknown', -- 'unflagged' | 'caution' | 'avoid' | 'unknown'
  researched_at TEXT,
  expires_at TEXT,                      -- z. B. +180 Tage für automatischen Re-Check-Hinweis

  -- Nutzer-Overrides (bleiben bei Re-Research unangetastet)
  user_status TEXT,                     -- NULL | 'unflagged' | 'caution' | 'avoid'
  user_note TEXT,

  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_entities_parent ON entities(parent_id);

-- 1:n Zuordnung von normalisierten EG-Identitätskennzeichen zu Entities
CREATE TABLE entity_id_marks (
  id_mark_norm TEXT PRIMARY KEY,        -- z. B. "DESN016"
  id_mark_display TEXT NOT NULL,        -- z. B. "DE SN 016 EG"
  entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_entity_id_marks_entity ON entity_id_marks(entity_id);

-- Aliase & Schreibvarianten (verhindert Duplikate beim 2. Cache-Check)
CREATE TABLE entity_aliases (
  normalized_alias TEXT PRIMARY KEY,    -- z. B. "sachsenmilch leppersdorf"
  raw_alias TEXT NOT NULL,
  entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE
);

CREATE INDEX idx_entity_aliases_entity ON entity_aliases(entity_id);

-- Produkte / Barcodes
CREATE TABLE products (
  ean TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  brand TEXT,
  is_private_label INTEGER NOT NULL DEFAULT 0, -- 1 = Eigenmarke (Abfüller kann regional variieren!)
  entity_id INTEGER REFERENCES entities(id),   -- Primärer Markeninhaber / bekannter Hersteller
  source TEXT NOT NULL DEFAULT 'vision',       -- 'manual' | 'openfoodfacts' | 'vision'
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Optionale Verknüpfung bekannter Abfüller-Kennzeichen pro EAN (v. a. für Eigenmarken)
CREATE TABLE product_id_marks (
  ean TEXT NOT NULL REFERENCES products(ean) ON DELETE CASCADE,
  id_mark_norm TEXT NOT NULL,
  last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (ean, id_mark_norm)
);

-- Einfaches Tages-Rate-Limit für Grounded-Search-Aufrufe
CREATE TABLE usage_daily (
  day TEXT PRIMARY KEY,                 -- 'YYYY-MM-DD'
  vision_calls INTEGER NOT NULL DEFAULT 0,
  search_calls INTEGER NOT NULL DEFAULT 0
);
```

### Rekursive Konzernketten-Auflösung (Beispiel-Query)

Beim Lookup eines Werks (z. B. `Sachsenmilch`) löst eine SQLite-CTE die gesamte Kette bis zur Konzernmutter auf, sodass Status und Fakten aller übergeordneten Einheiten automatisch einfließen:

```sql
WITH RECURSIVE chain(id, canonical_name, parent_id, computed_status, user_status, facts_json, depth) AS (
  SELECT id, canonical_name, parent_id, computed_status, user_status, facts_json, 0
  FROM entities
  WHERE id = ?
  UNION ALL
  SELECT e.id, e.canonical_name, e.parent_id, e.computed_status, e.user_status, e.facts_json, c.depth + 1
  FROM entities e
  JOIN chain c ON e.id = c.parent_id
  WHERE c.depth < 6
)
SELECT * FROM chain ORDER BY depth ASC;
```

---

## 4. Überarbeitete API-Endpunkte (Zweistufig & Concurrency-sicher)

Durch die Trennung von **Extraktion** und **Recherche** wartet der Nutzer nicht 15 Sekunden blind im Gang, und OCR-Fehler können vor dem teuren Search-Call korrigiert werden:

* **`GET /api/lookup?ean=...&id_mark=...&name=...`**
  1. Prüft D1 (`entity_id_marks` → `products` → `entity_aliases`) inkl. rekursiver `parent_id`-Auflösung.
  2. Falls `id_mark` unbekannt in `entities`, aber in `bvl_establishments`: liefert sofort den amtlichen Betriebsnamen zurück (`bvl_match`).
  3. Falls `ean` unbekannt: optional schneller Server-Side-Check gegen **Open Food Facts** (mit kurzem Timeout, z. B. 1,5 s).
* **`POST /api/extract`** (`multipart/form-data`: `image`, optional `ean`)
  * Führt **nur** Stufe 1 (Vision/OCR via Flash-Lite) + Normalisierung + BVL-Abgleich + zweiten D1-Check aus (< 2 s).
  * **Bei Cache-Hit:** Verknüpft ggf. die mitgesendete `ean` per Upsert und gibt direkt das fertige Ergebnis zurück.
  * **Bei Cache-Miss:** Gibt die erkannten Felder (`brand`, `product_name`, `manufacturer_text`, `id_mark`, `bvl_match`, `is_private_label`) an die UI zurück, damit der Nutzer sie bestätigen oder kurz korrigieren kann.
* **`POST /api/research`** (`application/json`: `{ ean?, brand?, product_name?, manufacturer_text?, id_mark?, force_refresh? }`)
  * Prüft Tageslimit (`usage_daily`), startet Stufe 2 (Gemini + Google Search Grounding + JSON Schema), validiert per Zod + `groundingMetadata`, berechnet `computed_status` über die lokale Regel-Engine und persistiert atomar per `INSERT ... ON CONFLICT DO UPDATE`.
* **`PATCH /api/entities/:id`**
  * Schreibt ausschließlich in `user_status`, `user_note` sowie ggf. `parent_id` oder neue Aliase – überschreibt keine KI-Rohdaten.
* **`GET /api/sync?since=<ISO-Timestamp>`**
  * Liefert geänderte `entities`, `entity_id_marks`, `entity_aliases` und `products` für den lokalen IndexedDB-Offline-Cache der PWA.

---

## 5. KI-Richtlinien, Grounding-Validierung & Regel-Engine

1. **KI liefert Fakten, kein Urteil:**
   Die KI füllt ein striktes JSON-Schema mit:
   * `canonical_name`, `parent_company_name` (aktuelle Eigentumsverhältnisse inkl. Verkäufen/Übernahmen)
   * `facts[]`: `{ category: "political" | "ecology" | "labor" | "ownership" | "other", severity: "low" | "medium" | "high", claim, year, source_title, source_url }`
   * `confidence`: `"high" | "medium" | "low"`
   * `summary`: sachliche 2–3-Sätze-Einordnung
2. **Serverseitige Grounding-Verifikation (gegen Halluzinationen):**
   * Der Worker prüft `response.candidates[0].groundingMetadata.groundingChunks`.
   * Liefert Grounding **keine** Quellen zurück, wird jedes Kritik-Faktum verworfen und `computed_status = "unknown"` gesetzt – unabhängig davon, was die KI im JSON behauptet.
   * Die tatsächlich abgerufenen Quellen aus `groundingChunks` werden getrennt in `grounding_sources_json` gespeichert.
3. **Deterministische Regel-Engine im Worker:**
   * Der finale Status (`avoid` | `caution` | `unflagged` | `unknown`) wird aus `facts_json` (über die gesamte Konzernkette) + dem eigenen Regelset berechnet.
   * `user_status` übersteuert `computed_status` immer in der Anzeige.
   * Kein Ergebnis heißt explizit `unflagged` („keine Treffer nach deinen Kriterien“), nicht pauschal `ok`.
4. **Quellen-Qualität im Prompt:**
   Priorisierung von amtlichen Registern/BVL, Unternehmensimpressum, Wikipedia, seriösen Nachrichtenmedien, LobbyRegister/Bundestag-Parteispendenberichten; Abwertung veralteter Foreneinträge.

---

## 6. Realistische Kostenschätzung (Stand 2026)

### Token-Preise (Global Endpoint)

* **Gemini 3.5 Flash-Lite:** $0,30 Input / $2,50 Output pro 1M Tokens
* **Gemini Helium:** $1,50 Input / $7,50 Output pro 1M Tokens
* **Gemini 4 Neon:** $3,00 Input / $15,00 Output pro 1M Tokens
* **Google Search Grounding:** 5.000 Grounding-Queries/Monat frei (danach $14 / 1.000 Queries)

### Realistische Kosten pro unbekanntem Hersteller

Bei Thinking-/Reasoning-Modellen zählen **Reasoning-Tokens als Output-Tokens**, und Search-Grounding-Kontext bläht die Input-Tokens auf. Realistische Annahme pro Recherche: **~8.000 Input / ~2.500 Output Tokens** (inkl. Reasoning) und 1–3 Grounding-Queries:

| Modell | Token-Kosten / Recherche | Hinweis |
| --- | --- | --- |
| **Gemini 3.5 Flash-Lite** (Vision/OCR) | < $0,001 (~0,1 Cent) | Nur wenn EAN/OFF/BVL nicht ausreichen |
| **Gemini Helium** (Recherche + Grounding) | **~$0,031 (~3,1 Cent)** | Standard für Stufe 2 |
| **Gemini 4 Neon** (komplexe Konzerngeflechte) | **~$0,062 (~6,2 Cent)** | Optionales Fallback |

* **Privatbetrieb (z. B. 100 neue Hersteller/Monat):** ca. **$3–4 / Monat** mit Gemini Helium; Grounding bleibt auch bei 3 Queries pro Recherche (~300/Monat) weit innerhalb der 5.000 kostenlosen Queries.
* **Einsparpotenzial durch Stufe 0:** Durch BVL-Import, Open Food Facts und Alias-Matching sinkt die Zahl der nötigen Vision- und Search-Calls erheblich.

---

## 7. Überarbeiteter Umsetzungsplan (Schritte)

### Phase 1: Fundament & Datenbasis
- [ ] Cloudflare-Worker-Projekt initialisieren (`wrangler`, Hono, Zod, TypeScript).
- [ ] D1-Datenbank anlegen und SQL-Migration für das überarbeitete Schema ausführen.
- [ ] Import-Skript für die amtliche **BVL-ZLMB-CSV** schreiben und in `bvl_establishments` laden.
- [ ] Initiale Seed-Daten für bekannte Konzernketten & Werke (z. B. Müller / Sachsenmilch / Weihenstephan) inkl. Aliasen anlegen.
- [ ] Normalisierungs-Utilities (`normalizeIdMark`, `normalizeCompanyName`) + Unit-Tests schreiben.

### Phase 2: Backend-Pipeline & KI-Integration
- [ ] `GET /api/lookup` inkl. rekursiver CTE-Konzernauflösung, BVL-Match und Open-Food-Facts-Fallback implementieren.
- [ ] `POST /api/extract` mit Flash-Lite Vision/OCR + zweitem D1-Check anbinden.
- [ ] `POST /api/research` mit Gemini + Google Search Grounding + Zod-Schema + `groundingMetadata`-Validierung + deterministischer Regel-Engine + Tages-Rate-Limit implementieren.
- [ ] `PATCH /api/entities/:id` (Nutzer-Overrides) und `GET /api/sync` umsetzen.
- [ ] **Cloudflare Access** vor Worker & PWA konfigurieren.

### Phase 3: Offline-fähige Supermarkt-PWA
- [ ] Minimalistisches PWA-Frontend (Manifest, Service Worker, IndexedDB-Sync).
- [ ] Barcode-Scanner mit `BarcodeDetector` + WASM-Fallback (`zxing-wasm`) für iOS.
- [ ] Kamera-Capture mit Etiketten-/Oval-Sucherrahmen und angepasster Komprimierung (1600px / Cropping).
- [ ] Zweistufiges UI: Sofortige Anzeige von OCR-/BVL-Ergebnis mit 1-Tap-Korrektur vor Start der Web-Recherche; transparente Darstellung von Konzernkette, Fakten, Quellen-Links und Override-Buttons.
