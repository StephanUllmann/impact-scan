# Product

## Platform

web

## Users

Eine Privatperson in Deutschland, die im Supermarkt vor dem Regal steht: Telefon in einer Hand, Produkt in der anderen, wenig Zeit, oft schlechtes Netz. Deutschsprachig. Die App ist privat. Der Betreiber und wenige Freunde melden sich mit einem persönlichen Zugangscode an, der ein Jahr gilt. Themen und Entscheidungen sind persönlich, Produkte und Belege gemeinsam.

Der Betreiber [verwaltet die Zugangscodes](../../docs/deployment.md#4-zugangscodes-verwalten) über die Kommandozeile. Bei der [Umstellung von Cloudflare Access](../../docs/deployment.md#umstellung-von-cloudflare-access) meldet er sich auf Geräten mit bisherigen Daten zuerst als Admin an. Ein neuer Code derselben Person erhält die lokalen Daten. Bei einem Personenwechsel löscht die App nach Bestätigung auch offene Scans und Etikettenfotos.

## Product Purpose

Die App beantwortet pro Produkt eine Frage: „Wenn ich das hier kaufe, unterstützt das jemanden oder etwas, das ich nicht unterstützen möchte?“ Erfolg heißt: scannen, Antwort lesen, weitergehen. Einsätze ohne Öffnen der Details sind der Normalfall.

## Positioning

Jede Antwort stützt sich auf belegte, prüfbare Angaben zu Firma, Mutterkonzern und Eigentümern und auf die Themen, die der Nutzer selbst gewählt hat. Es gibt keine allgemeine Nachhaltigkeitsnote.

## Operating Context

Scan per Kamera oder Eingabe der GTIN, auch offline. Einstellen und Nachlesen passieren zu Hause, nicht am Regal.

## Capabilities and Constraints

- Antworten: **Ja** (belegter Treffer), **Nein** (alle aktiven Themen vollständig geprüft, kein Treffer), **Nichts bekannt** (Firma zugeordnet, kein Treffer hinterlegt, Prüfung unvollständig), **Unklar** (Firma oder Produkt nicht zugeordnet). „Nein“ und „Nichts bekannt“ müssen deutlich unterscheidbar bleiben.
- Standard ist die Antwort mit ein bis zwei Gründen. Belege, Firmenstruktur, Prüfumfang und Lücken erscheinen nur auf Abruf.
- Themen zum Start: rechte und rechtsextreme Parteien, russische Kriegsanstrengungen, Petrokonzerne. Themen sind einzeln abschaltbar und um eigene erweiterbar.
- Belegte Spenden oder öffentliche Unterstützung durch beherrschende Eigentümer zählen als Treffer und werden als „Eigentümer“ benannt. Bloße Vorwürfe zählen nie.
- Für die drei Startthemen gibt es noch keinen echten Datenbestand. Beispieldaten tragen immer die Kennzeichnung „[Test]“.
- Offen: konkrete Aufnahmekriterien und Quellen je Thema.

## Evidence on Hand

Synthetische Testprodukte in `packages/worker/seeds/0002_local_fixtures.sql`. Keine Nutzerzahlen, Stimmen oder Abdeckungsquoten vorhanden; nichts davon erfinden.

## Product Principles

1. Die Antwort zuerst, alles andere auf Abruf.
2. Nie mehr behaupten, als belegt ist.
3. Der Nutzer bestimmt die Themen.
4. Nichts darf den nächsten Scan aufhalten.

## Accessibility & Inclusion

Status muss ohne Farbe lesbar sein (Wort und Symbol). Einhändig bedienbar.
