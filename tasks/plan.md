# Phase 4 · Universeller Produktscan und Recherche zu Eigentümern

Umsetzungsplan vom 21.12.2026 · [Aktueller Stand](../docs/phase-4.md) · [Projektplan](../docs/plan-revised.md) · [Aufgaben und Abnahmetests](todo.md)

Beim Einkauf soll ein Scan auch bei Büchern, Elektronik und anderen Alltagsprodukten eine kurze Antwort auf die eigenen Kaufkriterien geben. Die Detailansicht erklärt, wer gehandelt hat, was belegt ist und wie die Person oder das Unternehmen mit dem Produkt verbunden ist. Ein Katalogtreffer allein beantwortet diese Fragen noch nicht.

## 1. Vom Barcode zum Produkt

Die PWA prüft die GTIN und den lokalen Katalog wie bisher. Der Worker fragt nur passende, noch offene Quellen ab. Ein eindeutiger Treffer genügt für die Produktanzeige. Die Unternehmensrecherche darf im Verlauf weiterlaufen.

| Fall                              | Geplanter Suchweg                                                                                                                                                                                | Ergebnis und Grenze                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mögliche ISBN-13 mit 978 oder 979 | [Deutsche Nationalbibliothek](https://blog.dnb.de/neu-im-dnblab-tool-zur-sru-schnittstellenabfrage-und-mehr/) per SRU, danach [Open Library](https://openlibrary.org/dev/docs/api/books)         | ISBN der Ausgabe abgleichen. Titel und Verlagsangabe übernehmen. Präfix allein genügt nicht. Bei fehlender Übereinstimmung die allgemeine Suche fortsetzen. |
| Allgemeine GTIN                   | [Gemeinsame API der Open-Facts-Projekte](https://openfoodfacts.github.io/documentation/docs/Product-Opener/api/tutorials/scanning-cosmetics-pet-food-and-other-products/) mit `product_type=all` | Lebensmittel, Kosmetik, Tiernahrung und sonstige Waren abdecken. Produkttyp, tatsächliche Quelle und Marke speichern.                                       |
| Elektronik und Haushaltsgeräte    | Über die allgemeine GTIN-Suche in Open Facts nachschlagen                                                                                                                                        | Bei fehlendem Eintrag oder fehlendem Produktnamen Marke und Modell manuell oder per Foto ergänzen.                                                          |
| Unbekannt oder widersprüchlich    | Manuelle Eingabe oder freiwilliges Produktfoto mit begrenzter KI-Auswertung                                                                                                                      | Name, Marke, Verlag oder Modell als korrigierbare Vorschläge anzeigen. Fotos nach Auswertung oder Verwerfen löschen.                                        |

Lebensmittelspezifische Hinweise wie „Oval scannen“ nur für passende Produkte zeigen. Die vorhandene Prüfung von Firmen, Mutterkonzernen und persönlichen Kriterien bleibt für alle Produktarten verfügbar. Bei Kleidung oder Elektronik können Markeninhaber und Hersteller verschieden sein.

Vor der Anbindung je Quelle Zugang, Abrufgrenzen, Speicherung, Offline-Nutzung und Quellenangabe in der [Quellenmatrix](../docs/phase-0-quellen.md) dokumentieren. Mit kostenlosen Katalogen starten. Keine automatische Umschaltung auf kostenpflichtige Dienste wie Go-UPC. Bestehende KI-Kontingente und Freigaben gelten weiter.

**Cache und Wiederaufnahme.** Die bisherige Monatsfrist gilt künftig je GTIN, Quelle und Suchumfang. Nur ein Treffer oder ein bestätigter Fehltreffer startet die Frist. Bei Drosselung, Zeitüberschreitung oder ungültiger Antwort bleibt die Suche offen. Ein alter Lebensmittel-Fehltreffer sperrt weder die Buchsuche noch die erweiterte Open-Facts-Abfrage. Bestehende Fehltreffer einmal je GTIN für die neuen Quellen vormerken. Nach dem Abgleich den Verlauf aktualisieren, ohne Scans zu duplizieren oder eigene Korrekturen zu überschreiben.

## 2. Vom Produkt zur verantwortlichen Person

1. **Rollen auflösen.** Bei Büchern Ausgabe und Verlag über die Rolle `published_by` verbinden. Ein Imprint kann mehrere mögliche Rechtsträger haben. Verlagsgruppe, Markeninhaber, Hersteller und Vertrieb jeweils getrennt belegen.
2. **Kontrolle prüfen.** Natürliche Personen als eigene Akteure mit stabiler ID erfassen. Beteiligung, Stimmrechte, tatsächliche Kontrolle und Gültigkeitszeitraum getrennt prüfen. Namensgleichheit, Geschäftsführung, Minderheitsbesitz allein oder Bilanzkonsolidierung reichen nicht aus.
3. **Handlung zuordnen.** Spenden und andere konkrete Unterstützung an der handelnden Person oder Firma erfassen. Empfänger, Datum oder Zeitraum, Handlung und Fundstelle dokumentieren. Bisherige `owner_support:…`- und `owner_donation`-Einträge bei der Umstellung prüfen. Keine Person aus einer bloßen Firmenzuordnung ableiten oder dasselbe Ereignis doppelt zählen.
4. **Zeitbezug prüfen.** Für eine aktuelle Warnung muss die Kontrollkette heute und zum Ereigniszeitpunkt belegt sein. Für fortdauernde Unterstützung den aktuellen Fortbestand prüfen. Standardmäßig gelten 36 Monate für abgeschlossene Handlungen. Frühere Eigentümer und ältere Fälle bleiben mit Datum im Verlauf nachvollziehbar. Bei Verkauf, Widerruf oder Korrektur alle betroffenen Produkte neu bewerten, auch nach dem nächsten Offline-Abgleich.

**Recherchegrenzen.** Wikidata liefert Kandidaten. Unternehmensberichte, Register und veröffentlichte Beteiligungsnachweise dienen der Prüfung. Für internationale Fälle gezielt öffentliche Behördenberichte, Gerichtsentscheidungen und offizielle Offenlegungen je Land auf Verwendbarkeit prüfen. Die Zuordnung der Organisation zum Thema und die Unterstützung durch die Person brauchen jeweils einen belastbaren Beleg. Die Bewertung muss die konkrete Aussage der Quelle wiedergeben. Suchtreffer, KI-Vorschläge, Vorwürfe und strittige Zuordnungen lösen keine automatische Warnung aus. Nur erforderliche öffentliche Angaben übernehmen. Kein pauschaler Import privater Spenderlisten oder Privatanschriften.

## 3. Was beim Scan erscheint

Das Thema „Rechtsextremismus und dessen Unterstützung“ umfasst auch internationale Organisationen, Vereine, Stiftungen und informelle Gruppen. Die bestehende Auswahl unter `far_right`, eigene Empfänger, Ausschlüsse und deaktivierte Themen bleiben erhalten. Ein persönlich gewählter Empfänger allein belegt keine extremistische Einordnung.

**Fiktiver Abnahmefall.** Eine Person kontrolliert eine Verlagsgruppe und hat im Prüfzeitraum nachweislich eine rechtsextremistische Organisation finanziert. Bei aktivem Thema erscheint etwa „Ja · Die Eigentümerin der Verlagsgruppe hat die Organisation finanziell unterstützt.“ Im Detail stehen Buch → Verlag → Gruppe → Eigentümerin, Handlung, Empfänger, Datum und Belege. Die App schreibt die Zahlung weder dem Verlag noch den Autoren zu und behauptet keinen direkten Geldfluss aus dem Buchkauf.

Bei offener Identität erscheint „Unklar“, bei belegter Firma und lückenhafter Prüfung ohne Treffer „Nichts bekannt“. „Nein“ erfordert vollständige aktuelle Prüfungen aller aktiven Themen. Die Abdeckung je Land, Quelle und Zeitraum muss erkennbar sein.

## 4. Umsetzung und Praxistest

Die [Arbeitspakete](todo.md) beginnen mit Katalog und Buchscan. Danach folgen weitere Produktarten, Personenrecherche und Bewertung. Abschließend mit realen Einkäufen je Produktart Trefferquote, offene Fälle, Fehlzuordnungen, Zeit bis zur ersten Antwort, Recherchedauer und laufende Kosten messen. Die Synchronisierung erst aufteilen, wenn Messwerte dafür sprechen.
