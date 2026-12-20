---
name: impact-scan
description: Ein ruhiges Farbfeld beantwortet am Regal eine Frage.
colors:
  ink: "#14324c"
  ink-soft: "#46607a"
  ground: "#ffffff"
  ground-tint: "#eef4f8"
  line: "#c9d6e0"
  answer-yes: "#f4b06a"
  answer-no: "#aad491"
  answer-none: "#b4d9ef"
  answer-unclear: "#d9dfe3"
  pending: "#f3e09a"
  error-text: "#8f3d12"
typography:
  answer:
    fontFamily: "Archivo, system-ui, sans-serif"
    fontSize: "4rem"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Archivo, system-ui, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 600
  body:
    fontFamily: "Archivo, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.45
components:
  button:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.ink}"
    padding: "0.5rem 1rem"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
---

## Overview

Vorbild ist Otl Aichers Leitsystem für München 1972: helle Farbfelder, tiefblaue Schrift, einfache Zeichen. Der Nutzer wünschte es „etwas weniger boulevardplakativ“, also gedämpfte Töne und mittlere Schriftstärke. Heller Grund, weil die App unter Ladenlicht gelesen wird.

## Colors

Die vier Antwortfarben gehören ausschließlich der Antwort (Scan, Verlauf, Kopf der Details). Gelb steht für Offenes und Hinweise. Es gibt kein Rot. Jede Antwort trägt immer auch Wort und Symbol.

## Typography

Nur Archivo, selbst gehostet für den Offline-Betrieb. Stärken 400 bis 600. Längere Antwortwörter stehen in 2.5rem.

## Layout

Scan-Ansicht: Kamera oben, Antwort darunter an fester Stelle, Navigation unten. Ab 48rem Breite stehen Kamera und Antwort nebeneinander. Andere Ansichten: eine Spalte, höchstens 42rem.

## Elevation & Depth

Flach, keine Schatten. Die Detailansicht liegt über einem blauen Schleier.

## Shapes

Rechteckig ohne Rundung. Rund sind nur die Antwortsymbole und Schalter.

## Components

- **Antwortfeld:** Wort, ganzer Satz zur Bedeutung, Produkt, höchstens zwei Gründe, ein Knopf. Zieht sich in 260 ms auf.
- **Thementafel:** dunkles Quadrat mit Zeichen; jedes Thema hat überall dasselbe.
- **Klappbereich:** Alles außer den Gründen ist in den Details zunächst zugeklappt.
- Bedienflächen sind mindestens 2.75rem hoch.

## Do's and Don'ts

- „Nein“ und „Nichts bekannt“ nie gleich aussehen lassen.
- „Ja“ nie ohne den erklärenden Satz zeigen.
- Keine Belege oder Firmenstruktur auf der Scan-Ansicht.
