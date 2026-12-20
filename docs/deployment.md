# Impact Scan auf Cloudflare veröffentlichen

Ein Merge nach `main` löst in diesem Repository kein Deployment aus. Alle Befehle laufen im Projektverzeichnis. Die Anleitung gilt für einen einzelnen privaten Nutzer und den Host `impact-scan.<deine-subdomain>.workers.dev`. Für Phase 1 brauchst du weder einen eigenen Domainnamen noch einen KI-Schlüssel.

## 1. Cloudflare-Konto und Datenbank vorbereiten

Verwende Node.js 26 und pnpm 12 wie im geprüften Aufbau. Wrangler wird aus dem Workspace gestartet. Du brauchst im Zielkonto Zugriff auf Workers, D1 und die Einrichtung von Zero Trust.

```bash
git switch main
git pull --ff-only
pnpm install --frozen-lockfile
pnpm --filter @impact-scan/worker exec wrangler whoami
```

Falls du noch nicht angemeldet bist, führe `pnpm --filter @impact-scan/worker exec wrangler login` aus und bestätige im Browser. Bei mehreren Konten wählst du vor dem Setup mit `export CLOUDFLARE_ACCOUNT_ID=<Konto-ID>` das richtige Konto aus. Ersetze den Platzhalter einschließlich der spitzen Klammern.

```bash
pnpm setup:production
```

Das Setup sucht die D1-Datenbank `impact-scan-db` im ausgewählten Konto. Wenn sie fehlt, legt es sie mit [EU-Jurisdiktion](https://developers.cloudflare.com/d1/cli-commands/) an. Eine vorhandene Datenbank dieses Namens wird mit ihrer bisherigen Jurisdiktion weiterverwendet. Prüfe bei einem bestehenden Konto vorab, dass diese Datenbank für Impact Scan vorgesehen ist.

Das Skript schreibt Konto-ID und D1-ID in `packages/worker/production.local.json`. Git ignoriert die Datei. Ein erneuter Aufruf prüft die Zuordnung und erhält deine Einträge. Das Setup veröffentlicht noch keinen Anwendungscode.

## 2. Den ersten Login einrichten

1. Erstelle im [Cloudflare-Dashboard](https://dash.cloudflare.com/) unter **Workers & Pages** einen einfachen Hello-World-Worker namens **impact-scan**. Registriere bei Bedarf die Subdomain für `workers.dev`. Wenn der Worker bereits zu dieser Installation gehört, verwende ihn weiter.
2. Richte **Zero Trust** ein und notiere die [Team-Domain](https://developers.cloudflare.com/cloudflare-one/faq/getting-started-faq/) im Format `dein-team.cloudflareaccess.com`. Aktiviere unter **Integrations → Identity providers** die Anmeldung per [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/).
3. Öffne **Workers & Pages → impact-scan → Access → Protect this Worker behind Access**. Wähle [All traffic](https://developers.cloudflare.com/workers/configuration/cloudflare-access/). Erstelle eine **Allow**-Richtlinie mit **Include → Emails** und ausschließlich deiner E-Mail-Adresse. Entferne weiter gefasste Freigaben und Bypass-Regeln. Alle zugelassenen Nutzer teilen denselben Datenbestand einschließlich persönlicher Entscheidungen.
4. Öffne unter **Zero Trust → Access controls → Applications** die zugehörige Anwendung. Prüfe, dass One-time PIN als Anmeldemethode zugelassen ist. Kopiere unter **Additional settings** den [Application Audience (AUD) Tag](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
5. Ergänze in `packages/worker/production.local.json` die beiden leeren Felder. Trage bei `CF_ACCESS_TEAM_DOMAIN` die Team-Domain ohne `https://` oder Pfad ein. In `CF_ACCESS_AUD` gehört der 64-stellige hexadezimale AUD-Tag der Anwendung. Konto-ID und D1-ID bleiben stehen. Zugangstoken und PIN gehören niemals in diese Datei.
6. Öffne die Worker-URL in einem privaten Browserfenster. Du solltest den Cloudflare-Login sehen. Falls direkt „Hello World“ erscheint, kontrolliere **All traffic** und die Richtlinien, bevor du fortfährst.

Die Anmeldung bei Wrangler berechtigt dich zur Verwaltung des Kontos. Die Anmeldung an der PWA erfolgt separat über Cloudflare Access.

## 3. Veröffentlichen und prüfen

```bash
pnpm run deploy --dry-run
pnpm run deploy
pnpm deploy:check
```

**Verwende das Wort `run` beim Deployment.** `pnpm deploy` ist ein eingebauter pnpm-Befehl zum Kopieren eines Workspace-Pakets.

- Der Probelauf prüft die lokale Konfiguration, führt Tests, Typprüfung und Build aus und bündelt den Worker mit den Produktionswerten. Er überspringt Cloudflare-Abfragen, Remote-Migrationen und Veröffentlichung.
- Das Deployment wiederholt die lokalen Prüfungen, gleicht die D1-ID ab und ermittelt die [workers.dev-Subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get/) mit der bestehenden Wrangler-Anmeldung. Es erwartet auf `/`, `/api/health` und `/api/snapshot/meta` eine Weiterleitung zum Login deines Teams. Erst dann spielt es offene D1-Migrationen ein und veröffentlicht Worker und PWA. Die Produktionskonfiguration setzt `ALLOW_DEV_AUTH` fest auf `false` und deaktiviert Vorschau-URLs. Die lokale `.dev.vars` bleibt für die Entwicklung reserviert.
- `pnpm deploy:check` wiederholt die anonymen Zugriffsprüfungen, liest die Anzahl der Produkte und Katalogprüfungen direkt aus D1 und zeigt die URL an. Die Gültigkeit des AUD-Tags für diese App und den angemeldeten Zugriff prüfst du beim ersten Login.

**Optional** kannst du vor dem ersten Scan vier reale Produktstichproben vom 20.12.2026 importieren.

```bash
pnpm db:seed:remote
pnpm deploy:check
```

Der Import setzt die Migrationen und einen leeren Katalog voraus. Er behält das ursprüngliche Recherchedatum bei. Die sechs synthetischen Testfälle kommen ausschließlich über `pnpm db:seed:local` in die lokale Datenbank. Du kannst direkt mit einem leeren Katalog starten.

## 4. Zum ersten Mal anmelden

1. Öffne die ausgegebene HTTPS-Adresse auf deinem eigenen Gerät. Gib die freigegebene E-Mail-Adresse ein und bestätige die PIN aus der E-Mail. Ein eigenes App-Passwort entfällt.
2. Wähle in der PWA **Daten → Aktualisieren**. Prüfe den Datenstand. Vor dem ersten Scan sind ohne Import null, mit Import vier Produkte zu erwarten.
3. Öffne bei Bedarf im selben angemeldeten Browser `/api/health` und `/api/snapshot/meta` auf der Worker-URL. Die erste Antwort sollte `"ok": true` enthalten, die zweite die Snapshot-Version und `counts.products`. Bei `invalid_audience` prüfe den AUD-Tag, korrigiere die lokale Konfiguration und führe `pnpm run deploy` erneut aus.
4. Installiere die PWA bei Bedarf auf dem Startbildschirm. Der Offline-Datenbestand bleibt lokal auch nach Ablauf der Access-Sitzung verfügbar. Verwende daher ein vertrauenswürdiges Gerät.

## 5. Optional: Vertex AI für Etiketten-OCR (Phase 2) einrichten

Die App bleibt ohne Vertex AI vollständig nutzbar (Barcode-Scan, Offline-Bestand und manuelle Eingabe von Identitätskennzeichen). Wenn du zusätzlich zugeschnittene Etikettenfotos automatisch auslesen möchtest:

1. Verwende ein separates Google-Cloud-Projekt mit aktivierter **Vertex AI API** und richte im Google-Cloud-Billing einen **Budget- & Billing-Alarm** ein. Prüfe die aktuellen Token-Preise des gewählten Modells gegen die [Vertex AI Model Garden Preisliste](https://cloud.google.com/model-garden/pricing).
2. Lege ein dediziertes Service-Konto mit minimaler Rolle (`roles/aiplatform.user`) an und lade den JSON-Schlüssel herunter.
3. Hinterlege den JSON-Schlüssel ausschließlich als Worker-Secret (niemals im Repository oder in `production.local.json`):

```bash
pnpm --filter @impact-scan/worker exec wrangler secret put VERTEX_SERVICE_ACCOUNT_JSON
```

4. `VERTEX_LOCATION` (Standard: `global` für `gemini-helium`), `VERTEX_OCR_MODEL`, `AI_OCR_THINKING_LEVEL` (Standard: `LOW`) und die atomaren Tageskontingente (`AI_OCR_DAILY_LIMIT`, `AI_DOC_DAILY_LIMIT`) stehen konfigurierbar in `packages/worker/wrangler.json`. Im Tab **Daten** der PWA siehst du täglich Verbrauch, Tokens einschließlich Reasoning und geschätzte Kosten je bestätigter Zuordnung.
5. **Optional (Phase 3):** Für automatisierte Abfragen bei Bundestag DIP und Lobbyregister API v2 können `DIP_API_KEY` und `LOBBYREGISTER_API_KEY` als Worker-Secrets hinterlegt werden (`wrangler secret put DIP_API_KEY` / `LOBBYREGISTER_API_KEY`). Wikidata, Wikipedia, GLEIF sowie alle strukturierten Importe funktionieren ohne zusätzliche Schlüssel.

## Spätere Releases

```bash
git switch main
git pull --ff-only
pnpm install --frozen-lockfile
pnpm run deploy
pnpm deploy:check
```

Auf einem neuen Rechner erzeugt `pnpm setup:production` die lokale Konfiguration erneut. Ergänze anschließend die beiden Access-Werte. Bei einer abweichenden D1-ID prüfe zuerst das Konto und die Datenbank im Dashboard. Falls die Veröffentlichung nach den Migrationen scheitert, bleiben erfolgreich angewandte Migrationen bestehen. Behebe den gemeldeten Fehler und wiederhole das Deployment ohne erneuten Datenimport.
