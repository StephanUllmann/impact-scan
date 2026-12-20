# impact-scan

Private, offline-fähige PWA für den Supermarkt. Ein Scan zeigt eine kurze Einschätzung mit Begründung oder merkt das Produkt für später vor. Die Grundlage bilden überprüfbare Angaben zu Produkten, Betrieben, Eigentumsverhältnissen und konkreten Ereignissen.

**Stand 20.12.2026** · Phase 0 abgeschlossen · Phase 1 & Phase 2 implementiert (Etikettenfoto-Zuschnitt, optionale Vertex-AI-OCR mit Tageskontingent & Korrekturfluss; physischer Gerätetest auf Zieltelefon steht noch aus).

## Struktur

- `packages/shared` – GTIN-Prüfung, EU-Identitätskennzeichen-Parser (alte/neue Formate & `EG`/`EU`), deterministische OCR-Kandidaten- & Verwechslungsprüfung, Zod-Verträge, SHA-256-Snapshot-Prüfung und Regel-Engine (identisch für Worker und PWA)
- `packages/worker` – Cloudflare Worker (Hono + Zod + D1 + Cloudflare Access JWT-Prüfung + Open-Food-Facts-API-v3-Client + optionaler Vertex-AI-OCR-Client mit OAuth-Token-Cache, atomaren Tageskontingenten und Token-/Kostenmessung)
- `packages/pwa` – Installierbare Offline-PWA (React + Vite + Service Worker + IndexedDB + lokaler Barcode-Scanner + optionaler Etikettenfoto-Zuschnitt mit sofortiger Bildlöschung und nicht blockierender Vorschlagskorrektur)

## Wie oft wird recherchiert?

Ein Treffer bei Open Food Facts oder ein bestätigter HTTP 404 gilt pro GTIN für einen Monat. Nach einer Abfrage am 31. Januar ist die nächste Abfrage am letzten Februartag zur gleichen UTC-Uhrzeit möglich. Sie erfolgt erst beim nächsten Scan oder beim Nachholen eines offenen Auftrags. Netzfehler und Drosselung starten keine Monatsfrist.

Eigene Regeln, Änderungen an Belegen und neue Packungskennzeichen wirken unabhängig davon. Die Prüfung auf Umwelt- und Arbeitsrechtsverstöße berücksichtigt weiterhin die letzten 36 Monate. Ein vollständiger Prüfnachweis gilt höchstens einen Monat, bei früherem Ablauf entsprechend kürzer.

## Lokal starten

Für die Tests mit `node:sqlite` wird Node.js 22.13 oder neuer benötigt. Geprüft mit Node.js 26 und pnpm 12. Bei bestehenden Installationen genügt `pnpm db:migrate:local`. Das Seed-Skript ist für die Ersteinrichtung gedacht.

```bash
pnpm install
cp packages/worker/.dev.vars.example packages/worker/.dev.vars
pnpm db:migrate:local
pnpm db:seed:local

# Terminal 1: Worker API (http://127.0.0.1:8787)
pnpm dev:worker

# Terminal 2: PWA (http://127.0.0.1:5173, Proxy auf /api)
pnpm dev:pwa
```

## Prüfen & Bauen

```bash
pnpm test
pnpm typecheck
pnpm build
```

## Auf Cloudflare veröffentlichen

Nach dem Merge erfolgt das Deployment manuell. Die [Anleitung für Deployment und ersten Login](docs/deployment.md) führt durch die Anmeldung bei Wrangler, die D1-Einrichtung und den Schutz des gesamten Workers mit Cloudflare Access.

| Befehl | Wirkung |
| --- | --- |
| `pnpm setup:production` | D1 anlegen oder wiederverwenden und lokale Produktionskonfiguration vorbereiten |
| `pnpm run deploy --dry-run` | Tests, Typprüfung und Build mit Produktionskonfiguration ohne Veröffentlichung |
| `pnpm run deploy` | Prüfen, Remote-Migrationen anwenden und Worker mit PWA veröffentlichen |
| `pnpm db:seed:remote` | Optional vier echte Produkte in den leeren Katalog importieren |
| `pnpm deploy:check` | Access-Weiterleitungen und D1 prüfen, URL für den ersten Login anzeigen |

## Dokumentation

- [Aktueller Projektplan](docs/plan-revised.md) – Bedienung, Architektur und Umsetzung
- [Phase 0 · Datenquellen und Nutzungsgrenzen](docs/phase-0-quellen.md)
- [Phase 0 · Zuordnung und Ampelregeln](docs/phase-0-regeln.md)
- [Phase 0 · Stichproben und Abnahmefälle](docs/phase-0-prueffaelle.md)
- [Ursprünglicher Entwurf](docs/plan-initial.md) – historisch, durch den aktuellen Plan abgelöst
