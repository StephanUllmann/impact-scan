# impact-scan

Private, offline-fähige PWA für den Supermarkt. Ein Scan zeigt eine kurze Einschätzung mit Begründung oder merkt das Produkt für später vor. Die Grundlage bilden überprüfbare Angaben zu Produkten, Betrieben, Eigentumsverhältnissen und konkreten Ereignissen.

**Stand 20.12.2026** · Phase 0 abgeschlossen · Phase 1 implementiert (bereit für Zieltelefon-Prüfung, ohne Vertex AI).

## Struktur

- `packages/shared` – GTIN-Prüfung, EU-Identitätskennzeichen-Parser, Zod-Verträge, SHA-256-Snapshot-Prüfung und deterministische Regel-Engine (identisch für Worker und PWA)
- `packages/worker` – Cloudflare Worker (Hono + Zod + D1 + Cloudflare Access JWT-Prüfung + Open-Food-Facts-API-v3-Client)
- `packages/pwa` – Installierbare Offline-PWA (React + Vite + Service Worker + IndexedDB + lokaler Barcode-Scanner mit nativem `BarcodeDetector` und lokal gebündeltem `zxing-wasm`)

## Lokal starten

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

## Dokumentation

- [Aktueller Projektplan](docs/plan-revised.md) – Bedienung, Architektur und Umsetzung
- [Phase 0 · Datenquellen und Nutzungsgrenzen](docs/phase-0-quellen.md)
- [Phase 0 · Zuordnung und Ampelregeln](docs/phase-0-regeln.md)
- [Phase 0 · Stichproben und Abnahmefälle](docs/phase-0-prueffaelle.md)
- [Ursprünglicher Entwurf](docs/plan-initial.md) – historisch, durch den aktuellen Plan abgelöst
