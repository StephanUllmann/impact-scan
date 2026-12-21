# Phase 4 · Aufgaben und Abnahmetests

[Umsetzungsplan](plan.md) · [Bisherige Abnahmefälle A01–A19](../docs/phase-0-prueffaelle.md)

Stand 21.12.2026 · [Bedienung und Nachweise](../docs/phase-4.md). Der Gerätetest und die vollständige Praxisauswertung stehen aus. Zu jeder Aufgabe gehört ein Abnahmetest. Für automatisierte Tests feste Antworten der Quellen und ein festes Prüfdatum verwenden. Der reale Buchdatensatz dient ausschließlich der Katalogprüfung. Personen, Firmen und Vorwürfe in den Bewertungstests sind vollständig erfunden.

## Katalog und erster Buchscan

- [x] **4.1 · D1 und gemeinsame Datentypen um Produktart, Quelle und Suchumfang erweitern**. Einen alten Bestand migrieren. Lebensmittel-Treffer, führende Nullen, persönliche Korrekturen und offene Aufträge bleiben erhalten.
- [x] **4.2 · Monatsfrist und Wiederaufnahme pro Quelle in Worker und Offline-Bestand umstellen** (nach 4.1). Zwei Scans derselben GTIN lösen pro fälliger Quelle nur eine Abfrage aus. Ein alter OFF-404 blockiert keine neue Quelle. 429 und Netzfehler starten keine Monatsfrist.
- [x] **4.3 · ISBN-Suche und Verlagsanzeige einbinden** (nach 4.2). [ISBN 9783831047185](https://d-nb.info/1285900022) ergibt „Das große Buch von Allem“ und DK, auch nach einem früheren OFF-Fehltreffer. Bei fehlendem DNB-Treffer Open Library prüfen. Falsche Ausgabe verwerfen.

- [x] **Zwischenprüfung** · Eine vorhandene Testdatenbank aktualisieren. Den bisherigen Fehltreffer nachholen, das Buch offline erneut öffnen und genau einen aktualisierten Verlaufseintrag prüfen. Keinen Konzern allein aus „DK“ ableiten.

## Weitere Produktarten

- [x] **4.4 · Open-Facts-Abfrage erweitern und Bedienung an Produktart anpassen** (nach 4.2). Je ein Test für Lebensmittel, Kosmetik, Tiernahrung und Haushaltsware liefert die richtige Quelle trotz Weiterleitung. Beim Buch fehlt der Oval-Dialog. A07 bleibt gültig.
- [x] **4.5 · Unvollständige Gerätedaten aus Open Products Facts ergänzen** (nach 4.4). Ein Treffer mit Marke allein bleibt ohne Modellangabe. Bei einem reinen Barcode-Eintrag lassen sich Produktart, Marke und Modell manuell speichern. Ein erneuter Scan zeigt die Ergänzung.
- [x] **4.6 · Manuelle Ergänzung und freiwilliges Produktfoto anbieten** (nach 4.4). Bei unbekannter Ware einen Vorschlag korrigieren oder verwerfen. Ohne KI bleibt die Eingabe möglich. Kein Foto bleibt nach Auswertung oder Abbruch gespeichert.

- [x] **Zwischenprüfung** · Abrufgrenzen und Offline-Rechte je Katalog dokumentieren. Katalogarten, Netzabbruch und Wiederanmeldung automatisiert prüfen. A01–A05 und A19 auf echter Hardware bleiben Teil von 4.12.

## Eigentum und Recherche

- [x] **4.7 · Verlag und natürliche Person in Rollen, D1 und Snapshot aufnehmen** (nach 4.3). Zwei Verlage derselben Person getrennt abbilden. Bei der Migration bestehender Eigentümerereignisse bleiben Quellen erhalten. Unklare Altzuordnungen zur Prüfung vorlegen.
- [x] **4.8 · Beteiligungen und Kontrolle recherchieren und zeitlich prüfen** (nach 4.7). Für einen fiktiven Verlag die Kette bis zur kontrollierenden Person belegen. Namensvetter, bloße Minderheitsbeteiligung, Schwesterfirma, Zyklen und widersprüchliche Nachweise ergeben keinen geerbten Treffer.
- [x] **4.9 · Internationale Quellen für Organisationen und Unterstützung erschließen** (nach 4.7). Einen Fall außerhalb Deutschlands über den Einzelnachweis oder einen geprüften Import erfassen. Belege für Organisation und Handlung separat prüfen. Fehlende Länderabdeckung und strittige Fälle bleiben sichtbar.

- [x] **Zwischenprüfung** · Die fiktive Kette anhand der Fundstellen von Hand nachvollziehen. Einen Beleg entfernen und sicherstellen, dass der betroffene Pfad keine Warnung mehr trägt. A09, A14–A16 und A18 prüfen.

## Bewertung, Anzeige und Alltag

- [x] **4.10 · Thema erweitern und persönliche Regeln übernehmen** (nach 4.8, 4.9). Bei aktivem Thema zählen belegte Spenden und andere nachgewiesene Unterstützung. Deaktivierte Themen, eigene Empfänger und Ausschlüsse bleiben erhalten. Eine unbestätigte Behauptung genügt nie.
- [x] **4.11 · Kurzantwort und Belegpfad bis zur Person anzeigen** (nach 4.10). Fiktiver Buchfall ergibt „Ja“ mit der Person als Handelnder. Verkauf, unbekannter Beginn der Kontrolle, Ablauf der 36 Monate oder Widerruf entfernen den automatischen Treffer. Bei Prüflücken erscheint kein „Nein“.
- [ ] **4.12 · Verlauf und Geräteabgleich mit realen Einkäufen prüfen** (nach 4.5, 4.6, 4.11). Worker und PWA liefern bei gleichem Stand dieselbe Antwort. Frühere Bewertungen und Korrekturen bleiben datiert nachvollziehbar. Treffer, Lücken, Fehler, Zeiten und Kosten pro Produktart auswerten.

- [ ] **Abschluss** · Bei jeder Zwischenprüfung und zum Abschluss `pnpm test`, `pnpm typecheck` und `pnpm build` ausführen. Abschließend die Geräteergebnisse und Kosten gemeinsam auswerten und den weiteren Quellenbedarf im Projektplan festhalten.
