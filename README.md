# impact-scan

Private, offline-fähige PWA für den Supermarkt. Ein Scan beantwortet die Frage, ob der Kauf etwas unterstützt, das du nicht unterstützen willst: Ja, Nein, Nichts bekannt oder Unklar, mit ein bis zwei Gründen. Die Themen wählst und ergänzt du selbst. Die Grundlage bilden überprüfbare Angaben zu Produkten, Betrieben, Eigentumsverhältnissen und konkreten Ereignissen.

**Stand 21.12.2026** · Phase 0 abgeschlossen · Phase 1, Phase 2 & Phase 3 implementiert (belegte Quellen-Clients für Wikidata/Wikipedia, GLEIF Level 2, Bundestag DIP & Lobbyregister, versionierte Importe, Konfliktprüfung, PRTR/Einzelnachweise, optionale Dokumentextraktion & erweiterte persönliche Regeln).

**[Phase 4](docs/phase-4.md)** · Der Scanner erkennt auch Bücher, Kosmetik, Tiernahrung und weitere Produkte. Bei Elektronik sucht er über Open Facts. Fehlende Geräte oder Modellnamen lassen sich von Hand oder per Foto ergänzen. Nachweise zu kontrollierenden Personen und ihrer Unterstützung rechtsextremistischer Organisationen können einzeln importiert werden. Der Praxistest auf dem Zielgerät steht aus. [Aufgaben und Abnahmetests](tasks/todo.md)

## Struktur

- `packages/shared` – GTIN-Prüfung, EU-Identitätskennzeichen-Parser (alte/neue Formate & `EG`/`EU`), deterministische OCR-Kandidaten- & Verwechslungsprüfung, Phase-3-Quellenverträge (DIP-Deduplizierung A15/A16, Wikidata-Kandidatenprüfung, Import-Validierung & Quellenabdeckung je Kategorie), Zod-Verträge, SHA-256-Snapshot-Prüfung und Regel-Engine (identisch für Worker und PWA)
- `packages/worker` – Cloudflare Worker (Hono + Zod + D1 + Login mit persönlichen Zugangscodes + Open-Food-Facts-API-v3-Client + Phase-3-Clients für Wikidata/Wikipedia, GLEIF Level 2, Bundestag DIP & Lobbyregister + versionierte Import-/Prüf-APIs für DIP, PRTR & Einzelnachweise + optionaler Vertex-AI-OCR- & Dokumentextraktions-Client mit `gemini-helium`, OAuth-Token-Cache und getrennten atomaren Tageskontingenten)
- `packages/pwa` – Installierbare Offline-PWA (React + Vite + Service Worker + IndexedDB + lokaler Barcode-Scanner + optionaler Etikettenfoto-Zuschnitt mit sofortiger Bildlöschung, nicht blockierender Vorschlagskorrektur, Spenden-Ausschlussregeln, Quellenabdeckung je Kategorie & Kandidaten-/Konfliktprüfung)

## Wie oft wird recherchiert?

Treffer und bestätigte Fehltreffer gelten pro GTIN und Suchumfang einen Monat. Die App fragt je nach Produkt die Deutsche Nationalbibliothek, Open Library und die vier Open-Facts-Kataloge ab. Nach einer Abfrage am 31. Januar ist die nächste Abfrage am letzten Februartag zur gleichen UTC-Uhrzeit möglich. Sie erfolgt erst beim nächsten Scan oder beim Nachholen eines offenen Auftrags. Netzfehler und Drosselung starten keine Monatsfrist.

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

`ALLOW_DEV_AUTH=true` in `.dev.vars` meldet lokal ohne Code als Admin an. Um den Login selbst zu testen, setze den Wert auf `false` und erzeuge mit `pnpm codes create <Name> --local` einen Code für die lokale Datenbank.

## Prüfen & Bauen

```bash
pnpm test
pnpm typecheck
pnpm build
```

## Auf Cloudflare veröffentlichen

Nach dem Merge erfolgt das Deployment manuell. Die [Anleitung für Deployment und ersten Login](docs/deployment.md) führt durch die Anmeldung bei Wrangler, die D1-Einrichtung, den ersten Zugangscode und die Umstellung von Cloudflare Access.

Jede Person meldet sich mit einem eigenen Zugangscode an, der ein Jahr gilt. Ausschlüsse, eigene Bewertungen und Notizen sieht nur sie selbst. Die [Codeverwaltung](docs/deployment.md#4-zugangscodes-verwalten) läuft über die Kommandozeile.

| Befehl                      | Wirkung                                                                         |
| --------------------------- | ------------------------------------------------------------------------------- |
| `pnpm setup:production`     | D1 anlegen oder wiederverwenden und lokale Produktionskonfiguration vorbereiten |
| `pnpm run deploy --dry-run` | Tests, Typprüfung und Build mit Produktionskonfiguration ohne Veröffentlichung  |
| `pnpm run deploy`           | Prüfen, Remote-Migrationen anwenden und Worker mit PWA veröffentlichen          |
| `pnpm db:seed:remote`       | Optional vier echte Produkte in den leeren Katalog importieren                  |
| `pnpm deploy:check`         | Zugriffsschutz und D1 prüfen, URL für den ersten Login anzeigen                 |
| `pnpm codes`                | Zugangscodes erzeugen, auflisten und sperren                                    |

## Dokumentation

- [Aktueller Projektplan](docs/plan-revised.md) – Bedienung, Architektur und Umsetzung
- [Phase 0 · Datenquellen und Nutzungsgrenzen](docs/phase-0-quellen.md)
- [Phase 0 · Zuordnung und Ampelregeln](docs/phase-0-regeln.md)
- [Phase 0 · Stichproben und Abnahmefälle](docs/phase-0-prueffaelle.md)
- [Ursprünglicher Entwurf](docs/plan-initial.md) – historisch, durch den aktuellen Plan abgelöst
