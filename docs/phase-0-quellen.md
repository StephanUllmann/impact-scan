# Phase 0 · Datenquellen und Nutzungsgrenzen

[Projektplan](plan-revised.md) · [Regeln](phase-0-regeln.md) · [Stichproben](phase-0-prueffaelle.md) · Prüfstand 20.12.2026

**Entscheidung für den Privatbetrieb.** Produktdaten, Beziehungen und Ereignisse werden aus getrennt nachvollziehbaren Quellen aufgebaut. Für jede Quelle ist unten festgelegt, welche Daten die App übernehmen soll. Offene Lizenzfragen begrenzen den jeweiligen Import. Sie verhindern keinen Scan. Eine öffentliche Weitergabe oder ein gemeinsamer Datenexport ist hier nicht vorgesehen.

## Welche Quellen welche Frage beantworten

### 1. Was ist in der Hand?

| Quelle und Zugang | Vorgesehene Nutzung und Grenze |
| --- | --- |
| Eigener Scan und Verpackungsaufdruck | GTIN, Text, Rolle und Kennzeichen als Beobachtung dieser Packung speichern. „Hergestellt für“ kennzeichnet einen Auftraggeber. Bei mehreren Ovalen ohne eindeutige Markierung bleibt der tatsächliche Betrieb offen. |
| [Open Food Facts API v3](https://openfoodfacts.github.io/openfoodfacts-server/api/) | Bei unbekannter GTIN nur Code, Name, Marken, Kennzeichen und Änderungsstand abrufen. Nutzerbeiträge liefern Kandidaten. Ein früherer Eintrag belegt kein Werk für die heutige Packung. Eigener User-Agent mit Kontakt, zusammengefasste Anfragen, beim Prüfstand höchstens 15 Produktabfragen pro Minute und IP. Bei Drosselung warten. |
| [BLtU des BVL](https://www.bvl.bund.de/SharedDocs/Flyer/nach_Themen/12_Flyer_BLtU.pdf?__blob=publicationFile&v=7) | Amtliche Zulassungsnummer, Betrieb, Ort, Kategorie und Listenstand abgleichen. Alte und neue Nummern getrennt berücksichtigen. Das Oval führt zum zuletzt bearbeitenden oder verpackenden Betrieb. Rohstoffherkunft, Eigentümer oder vollständige Lieferkette bleiben offen. |

**Open Food Facts** nennt [ODbL mit Namensnennung und Weitergabe unter gleichen Bedingungen](https://support.openfoodfacts.org/help/en-gb/12-api-data-reuse/94-are-there-conditions-to-use-the-api) für die Datenbank und die Database Contents License für Einzelinhalte. Quellennachweis am Treffer, getrennte Herkunft der übernommenen Daten und keine fremden Bilder. Vor einer Veröffentlichung oder Weitergabe eines kombinierten Bestands die ODbL-Pflichten für das Gesamtergebnis prüfen. Getrennte Tabellen allein entscheiden diese Frage nicht.

**BLtU** dokumentiert CSV und XML. Der Flyer-Kurzlink lieferte im Test 404, das [Registerportal](https://bltu.bvl.bund.de/bltu/app/process/bvl-btl_p_veroeffentlichung) auch beim erneuten Abruf 503. Eine ausdrückliche Lizenz für den vollständigen Offline-Spiegel konnte ich nicht bestätigen. Zunächst einzelne belegte Abgleiche mit Datum und Fundstelle verwenden. Ohne überprüfbare Fundstelle lediglich die abgelesene Nummer anzeigen. Vor einem Vollimport aktuellen Export, Nutzungsbedingungen, Spalten, Dubletten und entzogene Zulassungen prüfen. Keine dauerhafte Zuordnung aus einem bloßen Kürzel. Bei ausländischen Nummern das Land erhalten und nur passende nationale Listen heranziehen.

### 2. Wer ist beteiligt?

| Quelle und Zugang | Vorgesehene Nutzung und Grenze |
| --- | --- |
| [Wikidata](https://www.wikidata.org/wiki/Help:Data_access) · CC0 für strukturierte Daten | Q-ID, Namen, Aliase, Wikipedia-Verweis und Aussagen zu Hersteller (P176), Eigentümer (P127) und Muttergesellschaft (P749). Rang, Zeitqualifikatoren und Referenzen prüfen. Veraltete oder unbelegte Aussagen bleiben Hinweise. Die referenzierte Quelle separat prüfen. |
| [Wikipedia](https://foundation.wikimedia.org/wiki/Legal:Developer_app_guidelines) | Über den deutschen Wikidata-Sitelink zum Artikel. Seiten-ID und Revision verlinken, Abschnitte zu Geschichte und Übernahmen sowie Einzelnachweise zur Recherche nutzen. Keine Artikeltexte oder Bilder in den Offline-Bestand kopieren. Für spätere Textübernahme Lizenz des Inhalts, Urhebernennung, Änderungen und CC BY-SA beachten. |
| [GLEIF Level 2](https://www.gleif.org/en/lei-data/access-and-use-lei-data/level-2-data-who-owns-whom) · [CC0](https://www.gleif.org/en/meta/lei-data-terms-of-use) | LEI, juristischer Name, Sitz, Meldestatus, Zeitraum und direkte bzw. oberste bilanzielle Konsolidierung speichern. Selbstauskunft kenntlich machen. Eine Konsolidierung belegt keine konkrete Eigentumsquote. Fehlende LEI oder Meldeausnahme lässt die Beziehung offen. |
| [Unternehmensregister](https://www.unternehmensregister.de/) und Unternehmensangaben | Einzelne Registerangaben, Jahresabschlüsse oder Übernahmemeldungen gezielt zur Bestätigung heranziehen. Gericht, Nummer, Dokument, Stichtag und Fundstelle erfassen. Kein pauschaler Dokumentenimport. Ankündigung und vollzogenen Verkauf auseinanderhalten. |

Wikipedia und Wikidata können auf dieselbe Referenz zurückgehen. Eine mehrfach zitierte Mitteilung zählt einmal. Ein Artikel kann die Suche erheblich beschleunigen, auch wenn am Ende nur die verifizierte Primärquelle als Beleg zählt.

### 3. Welche politische Aktivität ist dokumentiert?

**Bundestag.** Die [Übersicht der Großspenden](https://www.bundestag.de/parlament/praesidium/parteienfinanzierung/fundstellen50000) und das [Verzeichnis der Rechenschaftsberichte](https://www.bundestag.de/parlament/praesidium/parteienfinanzierung/rechenschaftsberichte) erschließen zwei unterschiedliche Datenbestände. Für automatisierte Abrufe den [DIP-Zugang](https://www.bundestag.de/services/opendata) mit gültigem Schlüssel verwenden. Die [DIP-Nutzungsbedingungen](https://dip.bundestag.de/documents/nutzungsbedingungen_dip.pdf) erlauben die Weiterverarbeitung maschinenlesbarer Angaben und aus einzelnen PDFs extrahierter Daten. Quelle „Deutscher Bundestag/Bundesrat – DIP“, Drucksache, Seite und eigene Bearbeitung angeben. Originaldokumente unverändert lassen.

- Nach [§ 25 Abs. 3 PartG](https://www.gesetze-im-internet.de/partg/__25.html) werden seit 5. März 2024 Einzelspenden **über 35.000 Euro** zeitnah gemeldet. Für ältere Zeiträume gilt die jeweilige historische Grenze. Eingang der Spende oder Ankündigung, Eingang der Anzeige und Veröffentlichung getrennt erfassen.
- Die Jahresberichte erfassen namentlich Zuwendungen **über 10.000 Euro** je Zuwender und Partei im Kalenderjahr. Darin können auch Beiträge enthalten sein. Zeitverzug, fehlende Berichtsjahre und erfasste Parteien ausweisen. Jahresbeträge niemals pauschal auf Einzelspenden addieren.
- Für den Start nur eindeutig zugeordnete juristische Personen als Unternehmensspender erfassen. Private Zuwendungen, Namen von Privatspendern und Privatanschriften aus dem Import auslassen. Fehlender Treffer bedeutet höchstens „keine passende veröffentlichte Meldung im geprüften Zeitraum“.

**Lobbyregister.** [Open Data und API v2](https://www.lobbyregister.bundestag.de/informationen-und-hilfe/open-data-1049716) bieten JSON-Einzeldownloads und lesenden API-Zugriff mit Schlüssel. Zunächst die Organisation über Registernummer und versionierten Eintrag verlinken. Bei Zuordnung Organisationsname, Eintragsstand, Rolle und konkrete Regelungsvorhaben in der Detailansicht ausweisen. Direkte Vertretung, Auftrag und Verbandsmitgliedschaft trennen. Die Registrierung selbst ist neutral.

[§ 4 LobbyRG](https://www.gesetze-im-internet.de/lobbyrg/__4.html) regelt die Veröffentlichung einschließlich Einschränkungen. Für einen dauerhaften Gesamtspiegel ist hier keine pauschale Lizenz belegt. Bis zur Klärung nur gezielte Online-Abfrage und Quellenverweis, keine Kopie von Personenlisten, Kontaktdaten oder Anhängen. Bei Aktualisierung frühere Einträge nicht als aktiv ausgeben.

### 4. Was ist über Umwelt und Arbeitsbedingungen bekannt?

- Das [Umweltbundesamt](https://www.umweltbundesamt.de/themen/schadstofffreisetzungen-in-die-umwelt-auf-einen) bietet PRTR-Daten als SQLite und Excel an. Zunächst standortbezogene Angaben mit Stoff, Einheit, Berichtsjahr und Quellenlink zu **thru.de** unverändert anzeigen. [Nutzungsbedingungen](https://thru.de/nutzungsbedingungen/) beachten. Eine Meldepflicht oder eine gemeldete Menge allein belegt keinen Verstoß und keine Umweltbilanz des gescannten Produkts.
- Für Arbeit und Soziales zunächst einzelne zugängliche Behördenentscheidungen, Urteile und dokumentierte Abhilfemaßnahmen prüfen. Aktenzeichen, betroffene Gesellschaft, konkreten Standort, Verfahrensstand und Datum festhalten. Berichte über Vorwürfe dienen als Recherchehinweise. Eine flächendeckende offene Quelle wurde in Phase 0 nicht belegt. Diese Kategorie bleibt ohne ausreichende Einzelprüfung offen.

## Speicherung, Aktualisierung und KI

**Kein Google Search Grounding für den Faktenbestand.** Die [Google-Cloud-Bedingungen § 20(k) und (l)](https://cloud.google.com/terms/service-terms?hl=en) beschränken unter anderem automatisierte Auswertung, Caching und Datenbankaufbau. Auch die [Gemini Developer API](https://aistudio.google.com/docs/terms#grounding-with-google-search) bietet dafür keine passende allgemeine Ausnahme. Daher keine Übernahme dieser Antworten, Links oder daraus berechneter Signale. Vertex AI bleibt für eigene Fotos und ausdrücklich dafür geeignete Eingaben vorgesehen. Keine fremden Dokumente allein aufgrund öffentlicher Lesbarkeit an ein Modell senden.

| Zeitpunkt als Startwert | Vorgang |
| --- | --- |
| Bei neuem Scan oder korrigiertem Etikett | Lokale Daten prüfen, fehlende Produktdaten ergänzen. Ein Widerspruch öffnet die betreffende Zuordnung sofort wieder. |
| Wöchentlich | DIP auf neue Drucksachen und Berichtigungen prüfen. Berichtszeiträume und Lücken je Quelle erfassen. |
| Bei neuem Quellenstand, spätestens nach 30 Tagen prüfen | Freigegebene Betriebsdaten, Produktkandidaten, Registerlinks und offene Kandidaten aktualisieren. Nur tatsächlich benötigte Einträge nachladen. |
| Spätestens nach 90 Tagen | Eigentum und entscheidungsrelevante Ereignisse erneut prüfen. Neue Befunde, Fristablauf oder Widerruf wirken früher. |

Jeder Lauf protokolliert Quelle, Stand, geprüften Zeitraum, Abrufzeit, Ergebnis, Importversion und Nutzungsgrenze. Ein erfolgreicher Abruf bestätigt keine Vollständigkeit. Bei geändertem Schema oder Ausfall bleibt der letzte gültige Stand mit seinem ursprünglichen Datum bestehen. Bei widerrufenen Angaben die aktuelle Bewertung neu ermitteln. Kein Fehler darf als erfolgreicher Negativbefund gelten.
