# Phase 0 · Stichproben und Abnahmefälle

[Projektplan](plan-revised.md) · [Quellen](phase-0-quellen.md) · [Regeln](phase-0-regeln.md)

## Was am 20.12.2026 geprüft wurde

Öffentliche Datensätze wurden lesend abgerufen und anhand der vorgesehenen Zuordnungsregeln ausgewertet. Das sind Momentaufnahmen. Die genannten Unternehmen erhalten hier keine Produktbewertung. Es gab weder einen physischen Packungsscan noch einen Test einer implementierten App.

### Reale Produkte für den ersten Einkaufstest

Quelle der Produktangaben ist [Open Food Facts](https://openfoodfacts.github.io/openfoodfacts-server/api/) (ODbL). Die Links rufen genau die geprüften Felder ab. Spätere Änderungen am Datensatz sind möglich.

| GTIN und Produkt | Beobachtung beim Abruf | Schlussfolgerung für den Test |
| --- | --- | --- |
| [3017620422003 · Nutella](https://world.openfoodfacts.org/api/v3/product/3017620422003.json?fields=code,product_name,brands,emb_codes) | Die Markenzeile enthält Ferrero und Nutella. Das Feld für Kennzeichen ist leer. | Produkt benennen, Eigentum separat prüfen. Kein unnötiger Pflichtdialog für ein Oval. |
| [4335619081925 · Milbona Haltbare Vollmilch](https://world.openfoodfacts.org/api/v3/product/4335619081925.json?fields=code,product_name,brands,emb_codes) | Der Eintrag nennt DE SN-008 EG. | Als Kandidaten behandeln. Bei einem abweichenden Oval am Regal beide Beobachtungen auseinanderhalten. |
| [4008452027589 · Weihenstephan H-Milch 1,5 %](https://world.openfoodfacts.org/api/v3/product/4008452027589.json?fields=code,product_name,brands,emb_codes) | Im Kennzeichenfeld stehen DE BY-103 EG und FSC-C014047. | Nur die erste Angabe als mögliches Oval verarbeiten. Das zweite Kürzel ist kein Betriebsschlüssel. |
| [4008452044241 · Weihenstephan Cremig & Quarkig](https://world.openfoodfacts.org/api/v3/product/4008452044241.json?fields=code,product_name,brands,emb_codes) | Andere GTIN derselben Marke mit DE BY-718 EG. | Keinen gemeinsamen Betrieb allein aus der Marke ableiten. |
| [4008452027596 · zusätzliche GTIN laut Edeka](https://edeka-foodservice.de/eigenmarken/produkte/1273361001/weihenstephan-h-milch-1-5-1l) | Die [Produktabfrage](https://world.openfoodfacts.org/api/v3/product/4008452027596.json?fields=code,product_name,brands,emb_codes) lieferte HTTP 404. | Fehlenden Katalogtreffer von ungültigem Barcode und Netzausfall unterscheiden. Zuordnung zum selben Artikel nur mit separatem Beleg. |

Die BVL-Abfrage blieb [technisch offen](phase-0-quellen.md). Keines der im Katalog gelesenen Kennzeichen wurde hier als amtlich bestätigter Betrieb übernommen.

### Register und Belege

| Geprüfter Datensatz | Ergebnis und fachliche Konsequenz |
| --- | --- |
| [Wikidata Q212193, Revision 2576789538](https://www.wikidata.org/w/index.php?title=Q212193&oldid=2576789538) und [Wikipedia, Revision 271924510](https://de.wikipedia.org/w/index.php?title=Nutella&oldid=271924510) | Der deutsche Sitelink führte zur Seite 112323. Eigentümerangabe P127 und Herstellerangabe P176 nannten beide Q269792. P127 hatte null Referenzen, P176 eine. Die Referenz muss inhaltlich geprüft werden und bestätigt nicht automatisch beide Rollen. |
| [GLEIF-Beziehung](https://api.gleif.org/api/v1/lei-records/254900RVLKQM46QQVA12/direct-parent-relationship) und [konsolidierende Gesellschaft](https://api.gleif.org/api/v1/lei-records/254900RVLKQM46QQVA12/direct-parent) | Nestle Australia Ltd → NESTLÉ S.A., direkte Konsolidierung, Status ACTIVE, Belegart ENTITY_SUPPLIED_ONLY. Als gemeldete Konsolidierung kennzeichnen. Daraus folgt keine Verbindung zur deutschen Gesellschaft. |
| [Lobbyregister R002156](https://www.lobbyregister.bundestag.de/suche/R002156/86959) und [JSON](https://www.lobbyregister.bundestag.de/sucheJson/R002156/86959) | Nestlé Deutschland AG, Eintrags-ID 86959, Version 29 vom 02.10.2026. Organisation und Version sind getrennt identifizierbar. Der Eintrag ist kein Nachweis einer Parteispende. |
| [Deutscher Bundestag/Bundesrat – DIP, Drucksache 21/8910, S. 2](https://dserver.bundestag.de/btd/21/089/2108910.pdf#page=2) | Im geprüften Dokument stehen zwei Meldungen der The Goodforces GmbH am 27.07.2026 über jeweils 38.150 Euro an verschiedene Parteien. Eine Zusammenführung allein nach Datum, Spender und Betrag würde eine Meldung verlieren. Empfänger und Fundstelle berücksichtigen. Vorabfassung und spätere Fassung desselben Dokuments abgleichen. |

## Was die spätere App bestehen muss

Die folgenden kontrollierten Szenarien sind synthetisch. Sie ergänzen die realen Produkte um Lücken und Grenzfälle, die sich mit Live-Daten schwer reproduzieren lassen.

| Fall | Eingabe oder Ablauf | Erwartetes Ergebnis |
| --- | --- | --- |
| A01 | Bekanntes Produkt, nach Ersteinrichtung Flugmodus aktiv, App neu öffnen | Scanner und Textstatus funktionieren lokal. Kein Netzwerkdialog. |
| A02 | Unbekanntes Produkt offline zweimal unmittelbar hintereinander scannen, App schließen, online öffnen | Ein offener Eintrag, automatische Fortsetzung, ein Ergebnis im Verlauf. |
| A03 | Server übernimmt Scan, Antwort bricht ab, danach läuft die Zugangssitzung ab | Auftrag bleibt erhalten. Nach Anmeldung denselben Auftrag abrufen, keine doppelte Recherche. |
| A04 | Langsame Quelle, Budget erschöpft oder vorübergehender Serverfehler | Sofort weiterscannen. Offener Auftrag wird später bearbeitet. Ein endgültiger fehlender Katalogtreffer erzeugt keine Endlosschleife. |
| A05 | Lokaler Speicher voll oder neuer Snapshot beschädigt | Keine falsche Speicherbestätigung. Vorherigen gültigen Bestand und bestehende Aufträge erhalten. |
| A06 | Regionaler Honig eines nachweislich kleinen Betriebs, nur Etikett und Adresse bekannt | ⚪ Unbekannt. „Zu diesem kleinen Betrieb gibt es zu wenige verlässliche Angaben.“ Bei unbekannter Größe neutrale Kurzform. |
| A07 | Dieselbe GTIN mit zwei verschiedenen Ovalen, anschließend nur Barcode | Kein stillschweigend übernommenes Werk. Optional Oval erfassen, sonst Lücke anzeigen. |
| A08 | Foto lässt 016 oder 018 zu, beide Nummern sind im Testbestand vergeben | Keine automatische Zuordnung. Korrektur ermöglichen. Ein korrigierter Scan ändert keine andere Packung. |
| A09 | Gleichnamige GmbH und AG, eine davon mit Verstoß | Keine Zusammenführung über Suchnamen. Unklare Identität bleibt grau. |
| A10 | Eindeutig zugeordneter Markeninhaber mit rechtskräftigem Umweltverstoß vor einem Jahr, Abfüller unklar | 🟠 Bedenken mit benannter Rolle. Fehlenden Abfüller im Detail ausweisen. |
| A11 | Selbst gewählter Ausschluss eines Konzerns mit belegter aktueller Kontrolle, zusätzlich Warnhinweis | 🔴 Meiden. Die Ausschlussregel und der Beziehungspfad sind nachvollziehbar. |
| A12 | Dokumentierte, vollständige Prüfung eines eng begrenzten aktiven Kriteriums ohne Treffer | 🟢 Unauffällig mit sichtbarem Prüfumfang. Sobald eine weitere ungeprüfte Kategorie aktiv wird, ⚪ Unbekannt. |
| A13 | Ein notwendiger Beleg für die frühere Bewertung läuft ab, Aktualisierung scheitert | 🕓 Veraltet mit Datum. Bei ausdrücklichem Widerruf sofort neu bewerten. |
| A14 | Verkauf der Marke, Ereignis nur bei der früheren Mutter, weiteres Ereignis bei einer Schwesterfirma | Keine Übertragung auf die heutige Marke. Historischen Zusammenhang im Detail erhalten. |
| A15 | Private Spende, Registereintrag oder unbestätigter Medienvorwurf | Keine automatische Warnung. Keine Zuordnung der privaten Spende an die Firma. |
| A16 | Identische Meldung in zwei Dokumentversionen, zweite Spende an anderen Empfänger und Jahressumme | Zwei Einzelereignisse. Jahressumme getrennt. Korrektur ersetzt den alten Stand. |
| A17 | Eigene Freigabe, danach neue automatische Warnung und erneuter Abgleich | Persönliche Entscheidung bleibt gekennzeichnet, Warnung erkennbar. Nach Entfernen der Freigabe gilt die neue Warnung. |
| A18 | Bestätigtes Werk, widersprüchliche Eigentumsnachweise oder Kreis in der Kontrollkette | Werk anzeigen. Strittigen Pfad abbrechen und keine Bewertung daraus übernehmen. |
| A19 | Kamera verweigert, manuelle Eingabe mit ungültiger Prüfziffer, danach korrekte GTIN | Lesbaren Fehler anzeigen, Eingabe erhalten, nach Korrektur normal fortfahren. |

**Abnahme im Alltag.** Auf dem Zieltelefon mit echten Packungen zunächst A01–A05, A07 und A19 durchspielen. Danach den gleichen Prüfbestand online und offline mit festem Datum und identischer Regelversion vergleichen. Keine verlorenen bestätigten Aufträge, keine doppelte kostenpflichtige Verarbeitung bei Wiederholung desselben Scanauftrags, keine unbelegte Warnung und kein Grün bei einer Prüflücke. Zeit bis zur ersten sichtbaren Rückmeldung getrennt von der Dauer der Recherche erfassen.
