# impact-scan · Projektplan

Stand 21.12.2026 · Phasen 1–4 implementiert · Gerätetests und Praxisauswertung offen

**Einmal scannen, eine kurze Antwort bekommen, weiter einkaufen.** Die private PWA zeigt, welche Unternehmen mit der Packung verbunden sind und welche belegten Ereignisse für die eigenen Kaufkriterien zählen. Fehlende Daten bleiben sichtbar. Die App trifft keine pauschale Aussage über die Nachhaltigkeit eines Produkts.

## 1. Was im Supermarkt passiert

Die App öffnet den Scanner. Nach dem Scan erscheinen Produktname, ein Status mit Text und Symbol und höchstens eine kurze Begründung. Direkt weiterzuscannen ist jederzeit möglich. Ein Tipp auf das Ergebnis öffnet bei Bedarf Akteur, Rolle, Belege, Datenstand, Prüfumfang und eigene Notizen. Kein Anmelde- oder Bewertungsdialog pro Produkt.

| Situation                         | Sichtbare Antwort                                          | Was die App erledigt                                                                             |
| --------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Bekannt, auch ohne Netz           | „🟠 Bedenken · Bestätigter Verstoß beim Markeninhaber.“    | Aus lokalem Bestand antworten. Status auch ohne Farbe lesbar machen.                             |
| Online, noch unbekannt            | „Wird geprüft“                                             | Sofort nachschlagen. Dauert es länger, im Verlauf fortsetzen und Scanner freigeben.              |
| Offline oder Anfrage unterbrochen | „Für später gespeichert“                                   | Lokal sichern und beim nächsten erreichbaren Abgleich nachholen.                                 |
| Prüfung beendet, wenig Material   | „⚪ Unbekannt · Zu wenige verlässliche Angaben zur Firma.“ | Lücke im Detail benennen. Keine Endlosschleife bei ergebnisloser Recherche.                      |
| Werk unklar                       | „⚪ Unbekannt · Betrieb dieser Packung unklar.“            | Optional „Oval scannen“ oder Nummer eingeben. Ein fehlendes Foto blockiert keinen weiteren Scan. |
| Daten überholt                    | „🕓 Veraltet · Zuletzt im Mai geprüft.“                    | Frühere Einschätzung mit Datum im Detail zeigen und Aktualisierung vormerken.                    |

**„Gespeichert“ beschreibt den Auftrag. „Unbekannt“ beschreibt die Datenlage.** Ein bereits verfügbares Ergebnis bleibt bei Netzverlust sichtbar. Wenn eine kleine Firma nachweislich wenig dokumentiert ist, lautet der Hinweis etwa „Zu diesem kleinen Betrieb gibt es zu wenige verlässliche Angaben.“ Aus wenigen Treffern lässt sich die Firmengröße nicht ableiten.

Der Verlauf enthält offene und abgeschlossene Scans. Ein späteres Ergebnis ersetzt den offenen Eintrag. Keine Push-Pflicht, keine Bestätigungsrunde. Fehlt der Kamera-Zugriff, bleibt die manuelle Eingabe möglich.

## 2. Phase 0 · Ergebnisse und Beschlüsse

- [x] [Recherche- und Speicherstrategie festgelegt](phase-0-quellen.md). Offene Register und belegte Einzelangaben bilden den Bestand. Google Search Grounding entfällt für die Datenbank. Einschränkungen einzelner Quellen haben jeweils einen Ausweichweg.
- [x] [Unternehmensrollen, Belege und zeitliche Gültigkeit definiert](phase-0-regeln.md). Eine Packung kann mit mehreren Unternehmen in verschiedenen Rollen verbunden sein.
- [x] [Fünf Zustände und ein konservatives Startprofil festgelegt](phase-0-regeln.md#bewertung). Persönliche Ausschlüsse bleiben frei wählbar. Das Startprofil unterstellt keine Parteipräferenz.
- [x] [Reale Datenstichproben geprüft und Abnahmefälle ausgewählt](phase-0-prueffaelle.md). Die Ergebnisse sind Sollvorgaben für die spätere App. Hardware-, Offline- und Laufzeittests folgen ab Phase 1.

Die frühere Planung in diesem Dokument ist ersetzt. Der [erste Entwurf](plan-initial.md) dient der Historie. Diese Entscheidungen gelten für eine private Nutzung in Deutschland, zunächst mit Lebensmitteln und deutschsprachigen Quellen.

## 3. Architektur und Datenfluss

**Cloudflare Workers, D1 und Vertex AI** bilden die Basis. Persönliche Zugangscodes schützen die API. Ein Worker mit TypeScript, Hono und Zod liest und validiert die Daten. D1 genügt für Beziehungen und Ereignisse. Eine PWA mit Service Worker und IndexedDB hält den relevanten Datenbestand und die persönliche Warteschlange auf dem Gerät.

### Der schnelle Weg beim Scan

1. Barcode lokal lesen, Prüfziffer kontrollieren, führende Nullen erhalten. Native Erkennung bei Verfügbarkeit, sonst lokal gebündelter WASM-Scanner. Kein Netzwerkbedarf zum Start nach erfolgreicher Ersteinrichtung.
2. Zuerst lokal nachschlagen. Nur fehlende oder veraltete Informationen online anfordern. Bei einem neuen Scan vor dem Senden eine lokale Auftrags-ID sichern. Doppelte Kameratreffer unterdrücken.
3. Der Worker prüft zuerst den eigenen Bestand. Bei unbekannter GTIN oder nach Ablauf eines Monats seit dem letzten Treffer oder HTTP 404 die passenden Produktkataloge einzeln abfragen. Die Frist läuft bis zum gleichen UTC-Zeitpunkt im Folgemonat, bei kürzeren Monaten bis zu deren letztem Tag. Vorübergehende Fehler werden mit Abstand erneut versucht. Die Angaben zur konkreten Packung haben für deren Betrieb Vorrang vor früheren Beobachtungen. Andere Rollen bleiben erhalten.
4. Eine eindeutige Antwort sofort zeigen. Bei langen Abfragen asynchron fortfahren. Ohne sichere Zuordnung sind Teilinformationen und eine ehrliche Lücke ein gültiges Ergebnis.
5. Optionales Etikettenfoto gezielt zuschneiden, vor Ort lesbar anzeigen und komprimieren. OCR nur bei Bedarf. Unsichere Treffer als Vorschlag zeigen, auch bei vermeintlichem Datenbanktreffer. Nur übernommene Korrekturen und bestätigte Zuordnungen dauerhaft verwenden.

### Was außerhalb des Scans geschieht

- Register und Referenzdaten getrennt nach Quelle aktualisieren. Die [Quellenmatrix](phase-0-quellen.md) bestimmt Zugang, erlaubte Speicherung und Grenzen. Keine parallele Websuche über alle Anbieter an der Kasse.
- Eingänge nach Schema, Herkunft, Gültigkeit und Änderungen prüfen. Fehlerhafte Importe nie als leeren Bestand veröffentlichen. Letzten gültigen Stand samt Warnung behalten. Korrekturen und Löschungen bis zum Gerät weitergeben.
- Ereignisse und Beziehungen gezielt den Akteuren zuordnen. Berechnete Bewertungen beim Wechsel von Belegen, Beziehungen, Ablaufdaten oder Regeln für alle betroffenen Produkte neu bestimmen.
- Vertex AI übernimmt bei Bedarf OCR und später die Extraktion aus dafür freigegebenen Dokumenten. Das Modell liefert Kandidaten mit Fundstelle. Die Bewertungsregeln bleiben lokal nachvollziehbar. Kein automatischer Wechsel zu Google Search oder einer anderen Such-API.

### Offline und Wiederaufnahme

Für den privaten Datenumfang genügt zunächst ein versionierter, komprimierter Gesamtexport der benötigten Einträge mit Belegverweisen, Rollen, Zuordnungen, Prüfumfang, Regelversion und Ablaufdaten. Große Referenzbestände nur bei geklärter Nutzung separat versionieren. Keine Roharchive aufs Smartphone kopieren. Erst nach vollständiger Prüfung atomar umschalten. Dadurch verschwinden gelöschte Verknüpfungen. Verlauf, Korrekturen und offene Aufträge überleben einen Austausch. Das Gerät synchronisiert Änderungen und Löschungen persönlicher Regeln unabhängig von der Katalogversion. Der Worker speichert Prüfsumme und Anzahl der Einträge beim ersten Abruf je veröffentlichter Version. Jede Veröffentlichung ersetzt die Metadaten zusammen mit den Quelldaten in einem D1-Batch.

Die App versucht die Übertragung beim Öffnen, bei Rückkehr in den Vordergrund und nach Wiederverbindung. Hintergrundbetrieb bei geschlossener PWA wird nicht vorausgesetzt. Ein fehlender Serverkontakt, eine abgelaufene Anmeldung oder ein vorübergehender Fehler behalten den Auftrag lokal. Bei ausgeschöpftem Budget auf den nächsten Zeitraum verschieben. Mit Abstand erneut versuchen. Gleiche Auftrags-ID erzeugt serverseitig maximal einen Auftrag. Nach verlorener Antwort den Status abrufen. Erst nach bestätigter Übernahme lokale Nutzdaten löschen.

Pro offenem Scan nur ID, Zeit, GTIN und optional eingegebene Kennzeichen oder ein bewusst aufgenommenes Etikett speichern. Bilder nach abgeschlossener Extraktion oder Verwerfen löschen. Kein Fotoarchiv, kein Standort, keine Bildinhalte in Logs. Bei fehlendem Speicher „Speichern fehlgeschlagen“ anzeigen. Lokale Daten sind gerätegebunden und können beim Löschen der Browserdaten verloren gehen. Offline-Zugriff auf bereits synchronisierte Daten setzt ein vertrauenswürdiges Privatgerät voraus. „Gerät leeren“ entfernt auch lokale Daten nach Bestätigung.

## 4. Technische Leitplanken

| Aufgabe           | Geplanter Vertrag                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schnelle Auskunft | `GET /api/lookup` liefert vorhandene Treffer, Quellenstand und Lücken. Keine kostenauslösenden Schreibvorgänge.                                      |
| Scan übernehmen   | `POST /api/scans` akzeptiert dieselbe Auftrags-ID mehrfach und liefert Ergebnis oder offenen Auftrag. `GET /api/scans/:id` liefert den Stand.        |
| Korrekturen       | Änderungen an Beobachtungen und persönlichen Regeln getrennt von Quellendaten speichern. Nutzerentscheidungen bleiben bei Aktualisierungen erhalten. |
| Geräteabgleich    | Versionsabfrage und vollständiger Snapshot bei Änderung. Delta-Sync erst prüfen, wenn Messwerte einen Bedarf zeigen.                                 |
| Recherche         | Deduplizierte Aufträge pro Akteur und Prüfumfang. Abgelaufene Sperren wieder freigeben. Zusammengehörige Änderungen in D1 atomar veröffentlichen.    |

**Wiederverwendung aus Tilsyn-Log.** Die Muster aus `packages/worker/src/ai/vertexAuth.ts`, `vertexClient.ts` und `db/aiUsage.ts` für OAuth-Token-Cache, multimodales JSON, Fehlerbehandlung und atomare Tageskontingente übernehmen. Separate Projektkonfiguration und Zugangsdaten verwenden. Eigene kurze Wartezeit für die Oberfläche, getrennt von der Laufzeit des Hintergrundauftrags. Modell und Region konfigurierbar halten.

**Kosten und Messung.** Zuerst direkte Datenquellen nutzen. OCR und Dokumentauswertung getrennt begrenzen, je Versuch vor dem Versand einen Platz atomar reservieren. Ausgabegröße begrenzen, Tokens einschließlich Reasoning, Wiederholungen und Kosten je erfolgreicher Zuordnung messen. Billing-Alarm ergänzen. Die frühere Monatsprognose setzte eine andere Recherchepipeline voraus. Preise zur Inbetriebnahme gegen die [Preisliste](https://cloud.google.com/model-garden/pricing) prüfen. Vor einer belastbaren Schätzung reale Scan-Serien auswerten. Dabei auch Zeit bis zur ersten Anzeige, Anteil eindeutiger Treffer, Fehlzuordnungen und verlorene Aufträge erfassen.

## 5. Umsetzungsreihenfolge

### Phase 1 · Vom Scan bis zur Antwort

- [x] Worker, D1, Access und die installierbare PWA gemeinsam aufsetzen. Scanner und lokalen Verlauf zuerst mit dem Testbestand verbinden.
- [x] Kleine belegte Datenbasis, Open-Food-Facts-Abfrage, manuelle Kennzeicheneingabe, Quellenansicht und erste Regelberechnung integrieren. BLtU-Import nur im geklärten Umfang.
- [ ] Versionierten Offline-Stand, Wiederaufnahme und Schutz vor Doppelverarbeitung auf dem Zieltelefon prüfen (implementiert und automatisiert getestet; physischer Gerätetest A01–A05, A07, A19 steht noch aus). Die App ist ohne Vertex nutzbar.

### Phase 2 · Packung genauer erkennen

- [ ] Etikettenfoto und Vertex-OCR ergänzen. Alte und neue Kennzeichen, Reflexionen, Verwechslungen und wechselnde Betriebe testen (Etikettenzuschnitt, Vertex-OCR mit Token-Cache/Tageskontingent, alte/neue Kennzeichen inkl. EU-Endkürzel & Altformate, Reflexions-/Verwechslungserkennung A08 und per-Packung-Isolierung implementiert und automatisiert getestet; physischer Praxistest mit echten Packungen steht noch aus).
- [x] Unsichere Treffer korrigierbar machen, ohne den Scanablauf mit Pflichtfragen zu unterbrechen.

### Phase 3 · Belegte Recherche ausbauen

- [x] Wikidata und Wikipedia für Kandidaten, GLEIF für Konsolidierungsbeziehungen und DIP für Unternehmensspenden integrieren. Lobbyregister gemäß Quellenmatrix einbinden.
- [x] Versionierte Importe, Belegprüfung, Konfliktbehandlung und persönliche Auswahlregeln vervollständigen. Quellenabdeckung je Kategorie sichtbar machen.
- [x] Umwelt- und Arbeitsereignisse über geprüfte Einzelnachweise ergänzen. KI-Extraktion nur dort ergänzen, wo deterministische Verarbeitung Lücken lässt.

### Phase 4 · Universeller Produktscan und Recherche zu Eigentümern

[Bedienung und Nachweise](phase-4.md) · Die App zeigt vom Barcode bis zur konkreten Handlung, wer mit dem Kauf verbunden ist. Beim Buch führt der Weg über die Ausgabe, den Verlag und die Verlagsgruppe bis zur Person, die sie kontrolliert. Jeder Schritt braucht einen eigenen Nachweis. [Umsetzungsplan](../tasks/plan.md) · [Aufgaben und Abnahmetests](../tasks/todo.md)

- [x] Bücher, Elektronik, Kosmetik, Tiernahrung und weitere Alltagsprodukte erkennen. Kostenlose Kataloge kombinieren, bisherige Fehlversuche erneut prüfen und bei Lücken ein freiwilliges Produktfoto anbieten.
- [x] Verlage und natürliche Personen als Beteiligte abbilden. Aktuelle und frühere Kontrolle unterscheiden und persönliche Handlungen getrennt von Firmenhandlungen ausweisen.
- [x] Das Thema „Rechtsextremismus und dessen Unterstützung“ auf internationale Organisationen, Vereine und Stiftungen ausweiten. Belegte Spenden und andere konkrete Unterstützung mit Datum, Beziehungspfad und Quellen anzeigen.
- [ ] Fehlzuordnungen, offene Produkte, Zeitbedarf und laufende Kosten auswerten. Quellen und Abdeckung gezielt erweitern.
- [x] Historische Wechsel, Widerrufe und geänderte Bewertungen im Verlauf mit Datum nachvollziehbar machen. Synchronisierung erst bei gemessenem Bedarf aufteilen.
