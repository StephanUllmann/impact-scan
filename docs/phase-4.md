# Phase 4 · Produkte und Eigentumsnachweise

## Ein Buch oder Gerät scannen

ISBN-13 wie eine EAN scannen oder die Ziffern eingeben. Bei Büchern steht der Verlag in der Detailansicht. Eine Verlagsangabe wie „DK“ kann ein Imprint sein. Sie belegt keine Konzernzugehörigkeit. Die Firmenrecherche liefert Kandidaten, die einzeln zu prüfen sind.

Bei fehlendem Katalogeintrag oder einem allgemeinen Produkt ohne Namen lässt sich in der Detailansicht **Produkt ergänzen** öffnen. Produktart, Name oder Modell und Marke oder Verlag eingeben. Optional ein Foto zuschneiden, auslesen und den Vorschlag bearbeiten. Erst **Produkt speichern** übernimmt die Angaben. Das Speichern benötigt eine Verbindung. Der Fotoauftrag nutzt die bestehende OCR-Warteschlange und das OCR-Tageskontingent. Nach Auswertung oder Verwerfen entfernt die App die Bilddaten. Ein bestätigter eigener Produkteintrag bleibt bei Katalogabfragen erhalten.

## Aktualisieren

Die Worker-Migrationen 0006 und 0007 müssen vor dem neuen Worker angewendet werden. Für lokale Installationen genügt `pnpm db:migrate:local`. Das bestehende [Deployment](deployment.md) wendet die Migrationen bei einer Veröffentlichung an. Ein erneuter Seed ist unnötig.

- DNB, Open Library und die vier Open-Facts-Kataloge sind ohne zusätzliche Schlüssel eingebunden. Für Open Icecat optional den Benutzernamen des kostenlosen Partnerkontos als Worker-Variable `ICECAT_USERNAME` hinterlegen. Ohne Zugang entfällt diese Abfrage. [Quellen und Abrufgrenzen](phase-0-quellen.md#phase-4--zusätzliche-produktquellen)
- Beim Abgleich verarbeitet `POST /api/catalog/retry` bis zu drei frühere Lebensmittel-Fehltreffer. Gedrosselte Quellen bleiben vorgemerkt. Der Geräteverlauf wird mit dem neuen Snapshot neu bewertet. Der ursprüngliche Scanauftrag behält seine ID und seine damalige Antwort.
- Die älteren API-Werte `off_hit`, `off_not_found` und `off_deferred` bezeichnen aus Kompatibilitätsgründen den gesamten Katalogvorgang. Für die tatsächliche Quelle gelten `product.source` und `product.sourceUrl`.

## Einen geprüften Eigentumsnachweis übernehmen

Unter **Daten → Eigentumsnachweise importieren** einen JSON-Datensatz einfügen, die Vorschau und alle Fundstellen prüfen und die Übernahme bestätigen. Die Schnittstelle ist `POST /api/imports/ownership`. Die App prüft Struktur, Konflikte und zeitliche Zuordnung. Sie verifiziert den Inhalt der verlinkten Dokumente nicht selbst. Nur öffentlich dokumentierte Tatsachen übernehmen. Keine privaten Adressen, Kontaktdaten oder Spenderlisten erfassen.

Das folgende Beispiel ist vollständig erfunden und nur für einen isolierten Testbestand gedacht. Das Testprodukt muss dort bereits vorhanden sein. Die Beispiel-URLs sind Platzhalter.

```json
{
  "gtin": "2000000000206",
  "publisher": {
    "id": "test-verlag",
    "name": "Fiktiver Verlag",
    "validFrom": "2020-01-01",
    "evidence": {
      "id": "test-ausgabe",
      "sourceName": "Testimpressum",
      "url": "https://example.org/ausgabe",
      "citationLocator": "Verlagsangabe, Seite 2"
    }
  },
  "group": {
    "id": "test-gruppe",
    "name": "Fiktive Gruppe",
    "validFrom": "2021-01-01",
    "evidence": {
      "id": "test-konzern",
      "sourceName": "Testregister",
      "url": "https://example.org/gruppe",
      "citationLocator": "Beherrschungsvertrag, Absatz 3"
    }
  },
  "person": {
    "id": "test-person",
    "name": "Fiktive Person",
    "control": "voting_majority",
    "validFrom": "2022-01-01",
    "evidence": {
      "id": "test-stimmen",
      "sourceName": "Testregister",
      "url": "https://example.org/stimmen",
      "citationLocator": "Stimmrechtsmehrheit, Seite 8"
    }
  },
  "action": {
    "id": "test-zahlung",
    "country": "US",
    "recipient": "Fiktive Organisation",
    "kind": "donation",
    "classificationTopic": "far_right",
    "proceduralStatus": "official_disclosure",
    "occurredOn": "2026-03-01",
    "evidence": {
      "id": "test-handlung",
      "sourceName": "Fiktive Offenlegung",
      "url": "https://example.org/zahlung",
      "citationLocator": "Einzelzahlung, Zeile 4"
    },
    "classification": {
      "id": "test-einordnung",
      "sourceName": "Fiktiver Behördenbericht",
      "url": "https://example.org/einordnung",
      "citationLocator": "Einordnung der Organisation, Seite 12"
    }
  }
}
```

- `publisher` bezeichnet bei anderen Waren den Markeninhaber. `group` entfällt bei direkter Kontrolle. `person.control` akzeptiert Stimmrechtsmehrheit (`voting_majority`), Alleineigentum (`sole_owner`) oder Beherrschungsvertrag (`control_agreement`). Ein beendeter Zeitraum erhält `validTo`.
- `action` ist optional. Der Import unterstützt einzelne datierte Spenden, Sachleistungen (`material_support`) und organisatorische Unterstützung (`organizational_support`). Zulässige Nachweisstände sind `official_disclosure`, `confirmed_violation` und `final_ruling`. Für die Einordnung der Organisation und das Ereignis sind getrennte Fundstellen erforderlich.
- IDs bleiben über Importe hinweg stabil. Pro Ausgabe einen eigenen Verlagsnachweis verwenden. Wiederholungen mit identischen Daten erzeugen keine zweite Handlung. Änderungen an bestehenden Nachweisen über `POST /api/review/statements` widerrufen und korrigierte Belege mit neuen IDs importieren. Beziehungs-IDs bestehen aus `verified-` und der jeweiligen Beleg-ID. Die Ereignis-ID besteht aus `verified-` und der ID der Handlung.
- Zuordnungen sind nach einem Monat erneut zu prüfen. Bei einem Verkauf die bisherige Kontrollbeziehung widerrufen und den abgeschlossenen Zeitraum neu belegen. Frühere Bewertungen stehen im lokalen Verlauf. Der Standardzeitraum für Ereignisse beträgt 36 Monate.

## Praxistest

Die [Auswertung für D1](../scripts/phase4-stats.sql) gruppiert Serveraufträge nach aktueller Produktart. Sie zählt eine manuelle Ergänzung gesondert. Die Abschlusszeit enthält Wartezeiten bei Wiederholungen. Kosten sind Schätzungen aus den zugeordneten KI-Aufrufen mit den konfigurierten Preisen. Rein lokale Treffer, die erste sichtbare Reaktion des Geräts und die fachliche Richtigkeit einer Zuordnung erfordern einen getrennten Gerätetest.

Auf dem Zielgerät Lebensmittel, Buch, Kosmetik, Elektronik und eine unbekannte Ware nacheinander scannen. Anzeige und Modell mit dem Produkt vergleichen. Beim zweiten Durchgang den Flugmodus verwenden. Eine offene Suche nach Wiederverbindung abgleichen. Eine Korrektur oder einen Widerruf auf dem zweiten Gerät prüfen. Fehlzuordnungen und Zeit bis zur ersten sichtbaren Antwort separat erfassen.
