# Projektplan (Ursprünglicher Entwurf): Private Produkt-Impact-Scanner-App

Eine schlanke, private Web-App (PWA), um im Supermarkt per Barcode-Scan oder Foto (inkl. ovalem EG-Identitätskennzeichen) Konzernverflechtungen, politische Kritikpunkte (z. B. Parteispenden) sowie ökologische/soziale Auswirkungen aufzudecken.

## 1. Kernprinzip: Read-Through-Cache

Um API-Kosten und Latenzen im Supermarkt minimal zu halten, wird jedes Unternehmen/Produkt nur einmal recherchiert und dauerhaft gespeichert:

1. **Cache-Check (D1):** Zuerst wird geprüft, ob EAN, Marke oder Identitätskennzeichen bereits in der eigenen Datenbank liegen (< 50 ms).
2. **Vision-Extraktion:** Bei einem Cache-Miss liest ein günstiges Vision-Modell vom Foto `brand`, `product_name`, `manufacturer_text` und `id_mark` (z. B. `DE SN 016 EG`) aus.
3. **Zweiter D1-Check:** Steckt das ausgelesene Werk/die Marke bereits in `entities`, wird die neue EAN einfach verknüpft – keine Web-Recherche nötig.
4. **Grounded Search:** Nur bei wirklich unbekannten Herstellern wird eine KI-Web-Recherche (mit Quellenpflicht) angestoßen und das strukturierte Ergebnis dauerhaft in D1 abgelegt.

## 2. Tech-Stack

- **Frontend:** Schlanke PWA (Kamera-Zugriff, clientseitige Bildkomprimierung auf ca. 1024px Breite, native `BarcodeDetector`-API unter Android/Chrome).
- **Backend:** Cloudflare Worker mit Hono (Routing) und Zod (Validierung der KI-JSON-Antworten).
- **Datenbank:** Cloudflare D1 (SQLite).
- **Absicherung:** `Authorization: Bearer <SECRET>` (Cloudflare Secret) oder Cloudflare Access, damit keine fremden Aufrufe API-Tokens verbrauchen.
- **KI / Vertex AI:**
  - **Stufe 1 (Vision/OCR):** Gemini 3.5 Flash-Lite
  - **Stufe 2 (Recherche + Grounding):** Gemini Helium (optional Gemini 4 Neon für sehr komplexe Firmengeflechte)

## 3. D1-Datenbankschema (SQLite)

Durch die Trennung von Unternehmen/Werken (`entities`) und einzelnen Produkten (`products`) müssen Eigenmarken aus demselben Werk (z. B. Theo Müller / Sachsenmilch) nicht mehrfach recherchiert werden.

```sql
-- Konzerne, Molkereien, Markeninhaber & Werke
CREATE TABLE entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,           -- z. B. "Unternehmensgruppe Theo Müller"
  parent_id INTEGER REFERENCES entities(id),
  id_mark TEXT UNIQUE,                 -- z. B. "DE SN 016 EG"
  status TEXT NOT NULL,                -- 'ok' | 'caution' | 'avoid' | 'unknown'
  summary TEXT,                        -- Kurze Einordnung (2-3 Sätze)
  flags_json TEXT,                     -- JSON-Array: ["political", "ecology", "ownership"]
  sources_json TEXT,                   -- JSON-Array: [{ title, url }]
  researched_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Einzelne Produkte / Barcodes als Verknüpfung
CREATE TABLE products (
  ean TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  brand TEXT,
  entity_id INTEGER REFERENCES entities(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
```

## 4. API-Endpunkte (Cloudflare Worker)

- **`GET /api/lookup?ean=...&id_mark=...`**
  Schneller Read-Only-Check gegen D1.
- **`POST /api/analyze`**
  Nimmt `multipart/form-data` (komprimiertes Produktfoto) entgegen, führt Vision-Extraktion → zweiten D1-Check → ggf. Grounded Search aus, validiert per Zod und schreibt `entities` + `products` atomar via `env.DB.batch([...])`.
- **`PATCH /api/entities/:id`**
  Manuelles Override für eigene Notizen oder Status-Anpassungen (`avoid` / `ok`).

## 5. Prompt-Richtlinien für die Recherche

- **Strenge Quellenpflicht:** Jedes Kritik-Flag (z. B. Parteispenden, Umweltkritik) erfordert eine konkrete URL aus dem Search Grounding. Ohne belastbare Quelle wird `unknown` gesetzt, nicht `avoid`.
- **Aktueller Eigentümer-Stand:** Explizit nach den aktuellen Eigentumsverhältnissen fragen, damit bereits verkaufte Marken (wie ehemals Backwerk) nicht fälschlich markiert werden.
- **Identitätskennzeichen nutzen:** Bei tierischen Eigenmarken das ovale EG-Kennzeichen (z. B. `DE BY 718 EG`, `DE SN 016 EG`, `DE BY 103 EG`) vorrangig zur Zuordnung verwenden.

## 6. Kostenschätzung (Vertex / Gemini API, Stand 2026)

### Token-Preise (Global Endpoint)

- **Gemini 3.5 Flash-Lite:** $0,30 Input / $2,50 Output pro 1M Tokens
- **Gemini Helium:** $1,50 Input / $7,50 Output pro 1M Tokens
- **Gemini 4 Neon:** $3,00 Input / $15,00 Output pro 1M Tokens
- **Google Search Grounding:** 5.000 Anfragen/Monat frei (danach $14 / 1.000 Anfragen)

### Kosten pro unbekanntem Produkt (ca. 2.500 Input / 1.200 Output Tokens)

| Modell        | Token-Kosten / Recherche | Mit Search Grounding (nach Freikontingent) |
| ------------- | ------------------------ | ------------------------------------------ |
| Gemini Helium | ~$0,013 (~1,3 Cent)      | ~$0,027 (~2,7 Cent)                        |
| Gemini 4 Neon | ~$0,026 (~2,6 Cent)      | ~$0,040 (~4,0 Cent)                        |

- **Privatbetrieb (z. B. 100 neue Produkte/Monat):** ca. $1,30 (~1,20 €) / Monat mit Gemini Helium (Grounding bleibt im Freikontingent).
- **Optimierung:** Vision-Vorabprüfung über Flash-Lite kostet < $0,001 pro Foto.

## 7. Nächste Schritte (Umsetzung)

- [ ] Cloudflare-Worker-Projekt initialisieren (`wrangler init`, Hono, Zod).
- [ ] D1-Datenbank anlegen und SQL-Migration ausführen.
- [ ] Seed-Daten für bekannte Konzernwerke (z. B. Müller/Sachsenmilch/Weihenstephan) hinterlegen.
- [ ] `POST /api/analyze` mit Vertex/Gemini Vision & Search Grounding anbinden.
- [ ] Minimalistisches PWA-Frontend für Smartphone-Kamera und Anzeige bauen.
