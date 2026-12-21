# Phase 0 · Zuordnung und Ampelregeln

[Projektplan](plan-revised.md) · [Quellen](phase-0-quellen.md) · [Abnahmefälle](phase-0-prueffaelle.md)

Das Ziel ist eine kurze, erklärbare Kaufhilfe. Die folgenden Startwerte sind Produktentscheidungen für den ersten Test. Sie lassen sich ändern, ohne Quelldaten umzuschreiben.

> **Phase 4 · 21.12.2026.** [Aktuelle Eigentümerprüfung](phase-4.md) · Die bisherige Firmenzuordnung von `owner_…` bleibt zur Nachprüfung erhalten. Eine persönliche Handlung setzt jetzt eine eigene Personen-ID und eine belegte, zeitlich passende Kontrollkette voraus. Die neue Regel hat Vorrang vor den historischen Absätzen unten.

> **Geändert am 20.12.2026 (Themen).** Das Startprofil umfasst fünf aktive Themen: rechte und rechtsextreme Parteien, russische Kriegsanstrengungen, Petrokonzerne, Umweltverstöße, Arbeitsrechtsverstöße. Belegte Handlungen beherrschender Eigentümer zählen jetzt als Treffer (`owner_…`). Die Oberfläche übersetzt die Status: Meiden und Bedenken → „Ja“, Unauffällig → „Nein“, Unbekannt oder Veraltet → „Nichts bekannt“ bei belegter Firma ohne früheren Treffer, sonst „Unklar“. Wo der Text unten abweicht, gilt dieser Absatz.
>
> Datenformat: Ereignis mit `category: other` und `event_type: support:<thema>` oder `owner_support:<thema>`. Spenden von Eigentümern tragen `event_type: owner_donation` und hängen an der Firma. Eine vollständige Prüfung trägt das Kriterium `topic:<thema>`.

## Was als gesichert gilt

1. **Produkt finden.** Eine valide GTIN identifiziert den Produktdatensatz. Jede beobachtete Packung darf einen anderen Betrieb haben. Bei fehlender Prüfziffer oder unlesbarem Code keine stillschweigende Ergänzung. Manuelle Eingabe und Foto bleiben möglich.
2. **Betrieb bestimmen.** Originaltext und normalisierte Nummer erhalten. Nummern einzeln erkennen, Land und führende Nullen beibehalten, erlaubte Trennzeichen und Endkürzel je Format behandeln. Ein deutsches Oval braucht einen eindeutigen zeitlich passenden Registertreffer. Bei Mehrdeutigkeit oder plausibler Zeichenverwechslung offenlassen. Ein gültiger Treffer für eine andere Ziffer beweist die OCR-Lesung nicht.
3. **Rechtsträger identifizieren.** Stabile Kennungen wie LEI oder Registergericht mit Registerart und Nummer bevorzugen. Ohne Kennung vollständigen Namen einschließlich Rechtsform und Sitz mit einem unabhängigen Beleg prüfen. Suchnamen und Aliase sind mehrdeutig zulässig. Keine Verschmelzung allein wegen normalisierter Schreibweise.
4. **Jede Verbindung belegen.** Ein belastbarer Primärbeleg muss beide Seiten, die konkrete Rolle und den relevanten Zeitraum tragen. Ein Registereintrag gilt für den dort dokumentierten Sachverhalt. Ein Hinweis oder eine unbestätigte Modellantwort reicht nicht. Bei gleichwertigem Widerspruch bleibt nur die betroffene Aussage strittig.
5. **Ereignis prüfen.** Für jede Aussage den betroffenen Akteur, Zeitpunkt, Sachverhalt, Verfahrensstand und genaue Fundstelle nachweisen. Berichte, Vorwürfe, rechtskräftige Entscheidungen, Aufhebungen und Abhilfe unterscheiden. Eine Quellenliste für eine gesamte Modellantwort genügt nicht.

## Fachliches Datenmodell für D1

| Gegenstand               | Wesentliche Angaben                                                                                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Produkt und Beobachtung  | Interne Produkt-ID, GTIN als Text, Marke, Packungsbeobachtung mit Zeitpunkt, Originalkennzeichen, Lesart und Bestätigung. Mehrere Beobachtungen je GTIN.                                                  |
| Akteur                   | Stabile interne ID, Art (Marke, Betrieb, Rechtsträger, Konzern), vollständiger Name, Sitz, externe Kennungen und beliebig viele Aliase.                                                                   |
| Beziehung                | Ausgang, Rolle, Ziel, gültig von/bis, geprüft am, erneut prüfen bis, Belegstatus und Belegverweise. Mehrere gleichzeitige Beziehungen möglich.                                                            |
| Ereignis                 | Akteur, Kategorie, Typ, Ort, Datum oder Zeitraum, strukturierte Angaben, Verfahrensstand, Korrektur- oder Abhilfebezug. Bei Spenden Betrag in Cent, Währung, Empfänger, Meldungsart und Quellenschlüssel. |
| Beleg                    | Quelle, Datensatz-ID, URL, Dokumentversion, genaue Stelle, Veröffentlichungs- und Abrufdatum, Nutzungsgrenze. Zuordnung einzeln zu jeder gestützten oder bestrittenen Aussage.                            |
| Prüfung                  | Akteur, Kriterium, Zeitraum, Quellenstand, Abdeckung, Lücken, Ergebnis und nächste Prüfung. Auch ein geprüfter Zeitraum ohne Treffer ist dokumentierbar.                                                  |
| Persönliche Entscheidung | Ziel und Geltungsbereich, Regel oder eigener Status, Notiz, Zeitstempel. Getrennt von Quellen und automatischer Bewertung.                                                                                |
| Abgeleitete Bewertung    | Status, auslösende Regel, beteiligte Beleg- und Beziehungs-IDs, Prüfstand, Regelversion und frühestes Ablaufdatum. Jederzeit neu berechenbar.                                                             |

Rollen getrennt führen. Eine Marke gehört einem Inhaber (`brand_owned_by`). Die Packung kann hergestellt (`manufactured_by`), verpackt (`packaged_by`) oder nur einem letzten Bearbeitungsbetrieb zugeordnet sein (`last_handled_by`). Weitere Rollen sind Vertrieb (`distributed_by`), Betreiber (`operated_by`), Eigentum (`owned_by`), Kontrolle (`controlled_by`) und bilanzielle Konsolidierung (`consolidated_by`). Jede Rolle braucht den dafür passenden Nachweis.

**Zeit und Reichweite.** Für den aktuellen Scan zählen bestätigte direkte Akteure und deren nachweislich kontrollierende Unternehmen. Auch bei mehreren Beteiligten keine automatische Zurechnung an Schwesterfirmen, Minderheitsgesellschafter, private Eigentümer oder Verbandsmitglieder. Konsolidierung allein löst keine Vererbung aus. Eine Beziehung muss heute bestehen und bei der Zurechnung eines früheren Ereignisses auch damals gegolten haben. Eigene aktuelle Ereignisse der Tochter bleiben nach Verkauf bei ihr. Unbekannte historische Gültigkeit verhindert die Übertragung. Bei Zyklen den betroffenen Pfad abbrechen und als lückenhaft markieren.

## Bewertung

### Startprofil für den ersten Test

- **Rot** setzt einen ausdrücklich gewählten Ausschluss voraus, etwa einen bestimmten Konzern oder eine belegte Unternehmensspende an einen selbst gewählten Empfänger. Die Ausschlussliste ist anfangs leer.
- **Orange** gilt im Startprofil für belegte, bestands- oder rechtskräftig festgestellte Umwelt- oder Arbeitsrechtsverstöße der letzten 36 Monate, sofern sie nicht aufgehoben wurden. Dokumentierte Abhilfe wird mit angezeigt. Die Frist ist ein konfigurierbarer Vorschlag.
- **Politische Angaben** wie veröffentlichte Unternehmensspenden und konkrete Lobbyvorhaben sind zunächst sachliche Hinweise. Eine persönliche Regel kann sie nach Empfänger, Höhe, Zeitraum und Akteursrolle gewichten. Eine Registrierung, private Meinung, unbestätigte Anschuldigung oder bloße Emissionsmeldung löst keine Warnfarbe aus.
- **Prüfumfang** sind anfangs die aktivierten Ausschlüsse und die beiden Bereiche Umwelt und Arbeit. Für Grün müssen alle einschlägigen Akteure und Kontrollpfade geklärt sein. Je aktiver Regel muss eine dokumentierte Prüfung mit passender Quelle, Zeitraum und Geltungsbereich vorliegen. Eine auf einzelne Großspenden beschränkte Prüfung trägt nur eine entsprechend eng formulierte Regel. Der dokumentierte Zeitraum muss die gesamte Rückschau bis zum Quellenstand umfassen. Ab dem Prüfdatum gilt der Nachweis höchstens einen Monat und nur bis zu einer eventuell früheren Wiedervorlage. Bei fehlender Abdeckung bleibt der Bereich offen. Ohne aktive Kriterien gibt es kein Grün.

### Reihenfolge für die kurze Anzeige

| Vorrang | Ergebnis       | Auslöser und Erklärung                                                                                                                         |
| ------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | 🔴 Meiden      | Aktueller, eindeutig zugeordneter Treffer einer persönlichen Ausschlussregel. „Dein Ausschluss trifft auf den Markeninhaber zu.“               |
| 2       | 🟠 Bedenken    | Aktueller, belegter Warnhinweis. „Bestätigter Umweltverstoß beim Betreiber.“                                                                   |
| 3       | 🕓 Veraltet    | Ein früher belastbares Ergebnis lässt sich wegen abgelaufener Prüfung nicht mehr aktuell bestätigen. Datum und letzte Einschätzung im Detail.  |
| 4       | ⚪ Unbekannt   | Fehlende, mehrdeutige oder widersprüchliche Zuordnung, dünne Quellenlage oder unvollständiger Prüfumfang. Konkrete Lücke in einem Satz nennen. |
| 5       | 🟢 Unauffällig | Vollständige aktuelle Prüfung im gewählten Umfang ohne zutreffende Warn- oder Ausschlussregel. „Keine Treffer nach deinen Kriterien.“          |

Eine belegte Warnung beim Markeninhaber bleibt sichtbar, auch wenn der Abfüller fehlt. Eine strittige Verbindung selbst darf keine Warnung tragen. Ein widerrufener Beleg wird sofort entfernt und das Ergebnis neu berechnet. „Veraltet“ gilt nur bei Zeitablauf. Fehlende Informationen über kleine Unternehmen führen weder zur Aufwertung noch zur Abwertung. Unter dem breiten Startprofil ist anfangs viel Grau zu erwarten.

**Eigene Entscheidung.** Ein ausdrücklich gesetzter persönlicher Status hat für das gewählte Ziel Vorrang und trägt die Beschriftung „Deine Einschätzung“. Eine Lücke oder abweichende automatische Warnung bleibt sichtbar. Keine persönliche Freigabe füllt fehlende Belege auf. Aufheben stellt die aktuelle automatische Einschätzung wieder her. Aktualisierungen überschreiben weder Notizen noch persönliche Regeln.

**Reproduzierbarkeit.** Bei identischem Datenstand, Prüfdatum und Regelprofil liefern Gerät und Worker dieselbe Farbe und denselben Hauptgrund. Bei mehreren gleichrangigen Treffern zuerst die direkt betroffene Rolle, danach das jüngste Ereignis, zuletzt die stabile Ereignis-ID verwenden. Detailansicht zeigt alle weiteren Gründe und Lücken. Regeländerungen, Fristablauf, Korrekturen und neue Eigentümer lösen eine Neuberechnung aus.
