# Impact Scan auf Cloudflare veröffentlichen

Ein Merge nach `main` löst in diesem Repository kein Deployment aus. Alle Befehle laufen im Projektverzeichnis. Die Anleitung gilt für eine private Installation für dich und wenige Freunde und den Host `impact-scan.<deine-subdomain>.workers.dev`. Für Phase 1 brauchst du weder einen eigenen Domainnamen noch einen KI-Schlüssel.

## 1. Cloudflare-Konto und Datenbank vorbereiten

Verwende Node.js 26 und pnpm 12 wie im geprüften Aufbau. Wrangler wird aus dem Workspace gestartet. Du brauchst im Zielkonto Zugriff auf Workers und D1 und eine registrierte Subdomain für `workers.dev`.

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

## 2. Veröffentlichen und prüfen

```bash
pnpm run deploy --dry-run
pnpm run deploy
pnpm deploy:check
```

**Verwende das Wort `run` beim Deployment.** `pnpm deploy` ist ein eingebauter pnpm-Befehl zum Kopieren eines Workspace-Pakets.

- Der Probelauf prüft die lokale Konfiguration, führt Tests, Typprüfung und Build aus und bündelt den Worker mit den Produktionswerten. Er überspringt Cloudflare-Abfragen, Remote-Migrationen und Veröffentlichung.
- Das Deployment wiederholt die lokalen Prüfungen, gleicht die D1-ID ab, spielt offene D1-Migrationen ein und veröffentlicht Worker und PWA. Danach ermittelt es die [workers.dev-Subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get/) mit der bestehenden Wrangler-Anmeldung und prüft, dass anonyme Anfragen an `/api/snapshot/meta` und `/api/decisions` abgewiesen werden. Beim allerersten Deployment kann die Adresse einige Sekunden lang noch nicht antworten. Wiederhole dann `pnpm deploy:check`. Die Produktionskonfiguration setzt `ALLOW_DEV_AUTH` fest auf `false` und deaktiviert Vorschau-URLs. Die lokale `.dev.vars` bleibt für die Entwicklung reserviert.
- `pnpm deploy:check` wiederholt die anonymen Zugriffsprüfungen, liest die Anzahl der Produkte und Katalogprüfungen direkt aus D1 und zeigt die URL an. Die Ausgabe nennt, ob der Login der App oder ein vorgeschaltetes Cloudflare Access die Anfragen abweist.

Öffentlich erreichbar sind nur `/api/health`, der Login und die Dateien der PWA. Alle anderen Anfragen lehnt der Worker ohne gültigen Zugangscode ab.

**Optional** kannst du vor dem ersten Scan vier reale Produktstichproben vom 20.12.2026 importieren.

```bash
pnpm db:seed:remote
pnpm deploy:check
```

Der Import setzt die Migrationen und einen leeren Katalog voraus. Er behält das ursprüngliche Recherchedatum bei. Die sechs synthetischen Testfälle kommen ausschließlich über `pnpm db:seed:local` in die lokale Datenbank. Du kannst direkt mit einem leeren Katalog starten.

## 3. Zum ersten Mal anmelden

1. Erzeuge deinen eigenen Zugangscode. Die Person `Admin` legt die Migration an.

```bash
pnpm codes create Admin --remote
```

2. Öffne die von `pnpm deploy:check` ausgegebene HTTPS-Adresse auf deinem eigenen Gerät und gib den Code im Formular ein. Speichere ihn am besten im Passwortmanager, denn er wird nur einmal angezeigt.
3. Wähle in der PWA **Daten → Aktualisieren**. Prüfe den Datenstand. Vor dem ersten Scan sind ohne Import null, mit Import vier Produkte zu erwarten.
4. Installiere die PWA bei Bedarf auf dem Startbildschirm. Eine installierte App teilt ihre Anmeldung nicht auf jedem Gerät mit dem Browser. Gib den Code dort bei Bedarf noch einmal ein.

Der Offline-Datenbestand bleibt lokal auch nach Ablauf des Codes verfügbar. Verwende daher ein vertrauenswürdiges Gerät.

## 4. Zugangscodes verwalten

Die Befehle nutzen die Wrangler-Anmeldung aus Schritt 1. Mit `--local` statt `--remote` arbeiten sie auf der lokalen Entwicklungsdatenbank.

| Befehl                                 | Wirkung                                                       |
| -------------------------------------- | ------------------------------------------------------------- |
| `pnpm codes create "<Name>" --remote`  | Neuen Code für ein Jahr erzeugen und einmal anzeigen          |
| `pnpm codes list --remote`             | Personen, Kennungen, Ablaufdatum und Status anzeigen          |
| `pnpm codes revoke <Kennung> --remote` | Einen Code sperren, ab der nächsten Anfrage auf allen Geräten |

- Einen unbekannten Namen legt `create` als neue Person mit der Rolle `friend` an. Bei einem vorhandenen Namen bekommt dieselbe Person einen weiteren Code, und ihre Entscheidungen bleiben erhalten. Achte auf dieselbe Schreibweise. Die Ausgabe nennt, ob die Person neu ist. Prüfe vor dem Weitergeben Name und Rolle. Verwende für verschiedene Personen eindeutige Namen. Leite die Ausgabe von `create` nicht in Dateien oder Protokolle um.
- Ein neuer Code sperrt frühere Codes nicht. Sperre sie einzeln, zum Beispiel nach dem Verlust eines Geräts.
- Verschicke den Code selbst über einen vertraulichen Kanal, aber nie als Teil einer URL. Die Datenbank speichert nur seinen SHA-256-Hash. Einen verlorenen Code ersetzt du durch einen neuen.
- Ausschlüsse, eigene Bewertungen und Notizen sieht nur die jeweilige Person. Produkte, Firmen, Belege, Recherchen und die KI-Tageslimits teilen sich alle. Importe, Belegprüfung, Dokumentextraktion und Firmenrecherche sind Admins vorbehalten.
- Meldet sich auf einem Gerät eine andere Person an, fragt die App nach und löscht nach der Bestätigung alle lokalen Daten der vorherigen Person, auch offene Scans und Etikettenfotos. Schließe vor einem Wechsel alle anderen Tabs und App-Fenster.

## Umstellung von Cloudflare Access

Dieser Abschnitt gilt nur für Installationen, die bisher durch Cloudflare Access geschützt sind. Lass Access eingeschaltet, bis Schritt 4 erledigt ist.

> **Kein Zurück zum alten Worker nach der Migration.** Stelle nach `0008_users.sql` keine frühere Worker-Version wieder her, auch nicht über das Cloudflare-Dashboard. Der alte Worker kann dann keine Entscheidungen mehr speichern. Außerdem zeigt und löscht er Entscheidungen ohne Rücksicht darauf, welcher Person sie gehören. Behebe Fehler stattdessen mit einer neuen Version.

1. Schließe alle geöffneten Instanzen der alten App. Führe `pnpm run deploy` aus. Die Ausgabe muss das vorgeschaltete Cloudflare Access bestätigen. Schlägt die Prüfung nach der Veröffentlichung fehl, bleibt der neue Worker aktiv. Lass Access eingeschaltet, behebe die Ursache und wiederhole `pnpm deploy:check`. Die Migration ordnet alle vorhandenen Entscheidungen der Person `Admin` zu. Zwischen Migration und Veröffentlichung kann der bisherige Worker kurz keine Entscheidungen speichern. Die App behält sie und überträgt sie später.
2. Erzeuge deinen Code mit `pnpm codes create Admin --remote`.
3. Öffne die App auf deinen Geräten und gib den Code ein. Ist die Access-Sitzung abgelaufen, öffne vorher `/api/login` auf der Worker-URL im Browser und melde dich noch einmal per PIN an. Lokale Daten bleiben beim ersten Login erhalten und gehören danach der Person, die sich anmeldet. Melde dich deshalb auf jedem Gerät mit bisherigen Daten zuerst selbst an.
4. Öffne im selben angemeldeten Browser auf der Worker-URL `/api/me`. Die Antwort muss für `id` und `role` jeweils `admin` zeigen. Prüfe zusätzlich unter **Themen**, dass deine Ausschlüsse vorhanden sind. Die App kann diese auch offline anzeigen, deshalb belegen sie allein keine erfolgreiche Anmeldung.
5. Schalte Access im Cloudflare-Dashboard unter **Workers & Pages → impact-scan → Access** ab und lösche die zugehörige Anwendung unter **Zero Trust → Access controls → Applications**.
6. Führe `pnpm deploy:check` aus. Die Ausgabe muss jetzt den Login der App nennen. Ein neues privates Browserfenster muss das Code-Formular zeigen. Vergib erst danach Codes an Freunde.

`CF_ACCESS_TEAM_DOMAIN` und `CF_ACCESS_AUD` in `packages/worker/production.local.json` haben keine Wirkung mehr und können entfallen.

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

Auf einem neuen Rechner erzeugt `pnpm setup:production` die lokale Konfiguration erneut. Bei einer abweichenden D1-ID prüfe zuerst das Konto und die Datenbank im Dashboard. Falls die Veröffentlichung nach den Migrationen scheitert, bleiben erfolgreich angewandte Migrationen bestehen. Behebe den gemeldeten Fehler und wiederhole das Deployment ohne erneuten Datenimport. Eine Rückkehr zu einer Worker-Version ohne persönliche Zugangscodes ist nicht möglich, siehe [Umstellung von Cloudflare Access](#umstellung-von-cloudflare-access).
