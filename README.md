# Facidra Record Finder

Lokale Suchanwendung für historische Geburts-/Tauf-, Heirats- und Sterbeeinträge. Der bestehende Matricula-Scraper und die Offline-Viewer bleiben im Repository. Der neue Finder ist ein separater Suchworkflow.

## Start

Node.js 22+:

```sh
npm ci
npx playwright install chromium
cp .env.example .env
# GEMINI_API_KEY in .env eintragen
npm start
```

Öffne http://127.0.0.1:3000/finder. Der Server lauscht standardmäßig nur lokal. Nicht unverändert öffentlich bereitstellen: Der ältere Server hat keine Benutzeranmeldung.

## Quellen und Katalog

- **GOV**: Der Finder benutzt die dokumentierte, öffentliche REST-API zur Ortsauflösung und zeitabhängigen Pfarrzugehörigkeit (Objekttypen Pfarrei/Kirchspiel). Bei Mehrdeutigkeit werden mehrere Orte berücksichtigt; mit Koordinaten kann man präzisieren. Daten: Geschichtliches Ortsverzeichnis, Verein für Computergenealogie, CC BY-SA 4.0, https://gov.genealogy.net/; API: https://docs.genealogy.net/gov/referenz/rest-api/.
- **Lokale Register**: Bereits vorhandene `downloads/<buch>/database.json` mit Seitenbildern werden automatisch erkannt. Metadaten wie Pfarre/Ort, Buchtyp und Datum kommen aus der bestehenden Datenbank.
- **Freigegebene Archivdaten**: Lege `finder-data/catalog.json` gemäß `finder/catalog.example.json` an. Pfarrkoordinaten, historische Ortsnamen/Filialen, optional GOV-ID (`govId`), Buchtyp, Laufzeit, Signatur, Original-Link sowie eine Liste lokaler Scanpfade. Pfade relativ zu `finder-data`; alternativ `FINDER_DATA_DIR`. Die Beispieldaten sind fiktiv, keine echten Kirchenbücher. Ein einmal importierter Pfarreikatalog wird vollständig lokal nach Entfernung und Ortszugehörigkeit durchsucht.
- **Matricula**: https://data.matricula-online.eu/de/nutzungsbedingungen/ untersagt derzeit systematischen/automatisierten Bild- und Metadatenabruf. Der neue Finder ruft daher weder die Kartenansicht noch Buchlisten noch Viewer automatisiert ab. Für einen direkten Anbieter-Connector ist eine ausdrückliche Freigabe und ein erlaubter Zugangsweg erforderlich. Nur Daten verwenden, deren Speicherung, KI-Verarbeitung und Darstellung zulässig sind. Der alte Scraper ist aus Kompatibilitätsgründen unverändert vorhanden; seine Nutzung liegt außerhalb des neuen Finder-Workflows.

## Suchstrategie

1. GOV-Zugehörigkeit und lokale Ortsnamen/Filialen priorisieren, danach nächstgelegene Pfarreien per Haversine-Distanz. Ausgewählte Suchgrenzen sind einstellbar.
2. Titel, Typ und Laufzeit filtern (u. a. Taufen/Geburten, Trauungen/Ehen/Copulationes, Sterbefälle/Defuncti). Unbekannte Typen bleiben möglich.
3. Jede zehnte verfügbare Seite plus Randseiten klassifizieren, bei leeren Seiten benachbarte probieren. Lokale Tintenanalyse aus dem bestehenden Viewer und konservativer Blank-Check vor API-Aufruf.
4. Bei plausibel monotonen Einzeltyp-Registern Zeitintervalle eingrenzen; gemischte, nicht monotone und unsichere Bücher konservativ prüfen. Die Option „Alle Seiten prüfen“ überspringt die heuristische Eingrenzung.
5. Detailmodell prüft nur plausible Einträge auf Übereinstimmung, gibt Quellenmetadaten, Transkription und normalisierte Fundstellenkoordinaten zurück. Ein wahrscheinlicher Treffer ist keine amtliche Bestätigung; auf dem Scan und Original prüfen.
6. Live-Fortschritt, Anzahl KI-Aufrufe, geschätzte Kosten, Stop und unvollständige Abdeckung. Suchjobs liegen im Arbeitsspeicher, Zeitklassifikationen werden nach Scan-Hash und Modell lokal zwischengespeichert.

## Kosten

Standardmodelle: Gemini 3.1 Flash-Lite für Zeit/Typ (max. 1100 px längste Kante, JPEG 76 %, kompakte JSON-Antwort); Gemini 3.8 Flash für Detailprüfung (max. 2800 px, JPEG 87 %, nur plausible Kandidaten). Modelle sind in .env konfigurierbar. Originalscans bleiben unverändert.

Der Finder zählt echte gemeldete Eingabe-, Ausgabe- und Thinking-Tokens, schätzt die USD-Kosten nach Standardtarif und begrenzt die Anzahl API-Aufrufe pro Suche. Unbekannte Modellpreise werden ausdrücklich angezeigt. Referenz: https://ai.google.dev/gemini-api/docs/pricing. Aufruflimit ist kein garantierter Geldbetrag. Keine versteckten automatischen kostenpflichtigen Wiederholungen. Bilder in dieser Pipeline werden an Gemini übertragen; nur dafür freigegebene Daten verwenden und den API-Datenschutz prüfen.

Beispielrechnung mit 20 Zeitabfragen à 800 Input-/70 Output-Tokens und 30 Detailabfragen à 1800 Input-/250 Output-Tokens: bei $0.25/$1.50 und ab 1.1.2027 $1.50/$7.50 je Mio. Tokens ca. $0.14. Reale Bildtoken, Thinking und Trefferzahl variieren.

## API

- GET /api/finder/catalog
- POST /api/finder/jobs (type: birth|marriage|death, name, place, startYear, endYear; optional partner, extra, lat/lon, radiusKm, maxParishes, maxCalls, exhaustive, gov, stopOnMatch)
- GET /api/finder/jobs/:id
- POST /api/finder/jobs/:id/cancel

Die Suche läuft im Hintergrund, der Browser fragt den Zustand periodisch ab. Für eine spätere produktive Mehrbenutzerversion sind Authentifizierung, dauerhafte Job-Persistenz, Datenschutz und ein autorisierter Archivzugang nötig. GOV- und Gemini-API-Ergebnisse sowie die Lesegenauigkeit müssen mit echten freigegebenen Scans validiert werden.
