# Important Note: This project is entirely AI-generated. No line of code was written by myself. There was an idea for a fun game, so I implemented it.

# Um die Ecke geschaut

Mobile-first Kreuzworträtsel-App für „Um die Ecke gedacht“ (ZEIT) – als Singleplayer oder Multiplayer spielbar,
mit automatischem Wochen-Sync. Läuft komplett statisch auf **GitHub Pages**.

- Gitter mit Wort-Hervorhebung, Hinweisleiste, Bildschirmtastatur (Handy), Zoom, Prüfen, Tipp, Fortschritt
- Tipp gibt es erst eine Woche nach Erscheinen des Rätsels; Prüfen ebenso, außer alle Felder sind ausgefüllt
  (ein zweiter Klick auf Prüfen blendet die Markierungen wieder aus)
- Ä/Ö/Ü/ß werden wie bei ZEIT zu AE/OE/UE/SS eingegeben
- Spielzeit: Die Uhr startet mit dem ersten Buchstaben und hält an, sobald das Rätsel gelöst ist. Allein zählt sie nur bei
  sichtbarer Seite und bleibt auf dem Gerät gespeichert; im Multiplayer läuft eine Uhr für den ganzen Raum
- Gestaltung nach dem Vorbild der New York Times (Cormorant-Wortmarke, Serifen, feine Linien, helle und dunkle Ausgabe)
- Spielstand wird automatisch auf dem Gerät gespeichert, Archiv aller bisher synchronisierten Rätsel
- **Multiplayer** über einen Raum-Link: Buchstaben, Farben und Cursor aller Mitspieler live
- Impressum am Seitenende (Quellenangabe ZEIT, Urheberrecht, Datenschutz)
- Jeden Donnerstag holt eine GitHub-Action das neue Rätsel von ZEIT und veröffentlicht die Seite neu

## Lokal ausprobieren und testen

Voraussetzung: **Python 3.9+** (nur Standardbibliothek, nichts zu installieren) und für die Browser-Tests
Edge, Chrome oder Chromium.

```bash
python scripts/dev_server.py              # http://localhost:4173
python scripts/dev_server.py --lan        # zusätzlich im WLAN erreichbar, z. B. vom Handy
python tests/run_tests.py                 # alle Tests (Python + Browser)
python tests/run_tests.py --python-only   # nur Sync, Dev-Server, Daten
python tests/run_tests.py --browser-only  # nur Spiel, Multiplayer, Layout (headless Browser)
python tests/run_tests.py --grep Raum     # nur Browser-Tests, deren Name „Raum“ enthält
```

Der Dev-Server enthält einen **eingebauten Ersatz für Firebase**. Solange in `config.js` keine echte
Datenbank steht, funktioniert „Multiplayer“ damit ohne jede Einrichtung: zwei Browser-Fenster (oder PC und
Handy per `--lan`, Adresse wird beim Start angezeigt) öffnen, in beiden auf **Multiplayer** tippen, den Link
über „Link teilen“ im zweiten Gerät öffnen. Bei `--lan` fragt die Windows-Firewall beim ersten Start nach Freigabe.

## Multiplayer einrichten (Firebase)

GitHub Pages liefert nur statische Dateien. Für Live-Multiplayer braucht die Seite daher eine kleine Datenbank
(Firebase Realtime Database, kostenloses Spark-Kontingent genügt). **Ohne diese Einrichtung zeigt die Seite einen
Hinweis und „Multiplayer“ bleibt aus** – genau das war vorher der Fehler: `config.js` enthielt keine Datenbank, die
App tat so, als wäre alles in Ordnung, und die Buchstaben kamen nie beim anderen Gerät an.

1. In der [Firebase Console](https://console.firebase.google.com) ein Projekt anlegen (Analytics kann aus bleiben).
2. **Build → Realtime Database → Datenbank erstellen**, Standort z. B. `europe-west1`, Start im *gesperrten Modus*.
3. Reiter **Regeln**: den Inhalt von [database.rules.json](database.rules.json) einfügen und **Veröffentlichen**.
   Die Regeln erlauben nur das Lesen/Schreiben eines Raums, wenn man dessen Namen kennt (ein Raum-Code ist also
   wie ein Passwort), und prüfen das Format der Einträge. Im Regel-Simulator der Konsole lassen sie sich testen.
   Wer die Regeln schon früher veröffentlicht hat, muss sie für die gemeinsame Uhr (Knoten `timer`) einmal neu einfügen.
4. Oben im Reiter **Daten** steht die Adresse, z. B. `https://mein-projekt-default-rtdb.europe-west1.firebasedatabase.app`.
5. In [config.js](config.js) eintragen (Vorlage: [config.example.js](config.example.js)):

   ```js
   window.UM_ECKE_CONFIG = {
     databaseURL: "https://mein-projekt-default-rtdb.europe-west1.firebasedatabase.app",
   };
   ```

6. Committen und pushen. Die Adresse ist kein Geheimnis; der Schutz sind die Regeln und die Raum-Codes.

Die App nutzt die REST-Schnittstelle von Firebase direkt (kein SDK, keine Anmeldung). Geschrieben wird immer nur das
einzelne Feld, nie das ganze Brett – gleichzeitiges Tippen mehrerer Personen überschreibt sich daher nicht.
Bricht die Verbindung ab (Handy gesperrt, Funkloch), verbindet die Seite automatisch neu und holt Verpasstes nach;
eigene Eingaben werden bis dahin zwischengespeichert. Datenschutz: Es werden nur Raumname, Buchstaben und eine
zufällige Spieler-ID gespeichert, keine Namen.

## ZEIT-Rätsel synchronisieren

Quelle ist die JSON-Schnittstelle der ZEIT-Spieleseite (`/eckeapi/game/available/ecke` und `/eckeapi/game/<id>`).
Das Skript holt alle derzeit verfügbaren Rätsel (ZEIT hält nur die letzten vier Wochen vor), legt sie unter
`data/puzzles/<datum>.json` ab und setzt das neueste als `current` in `data/puzzles/index.json`. Ältere Rätsel
bleiben im Archiv. Beispielrätsel verschwinden automatisch, sobald echte Daten da sind.

- **Automatisch:** [.github/workflows/sync-puzzle.yml](.github/workflows/sync-puzzle.yml) läuft donnerstags
  (04:17, 09:17, 15:17 UTC) und freitags als Reserve, committet Änderungen und stößt die Veröffentlichung an.
  Ein Lauf ohne neues Rätsel ändert nichts.
- **Sofort:** GitHub → *Actions → Sync current crossword → Run workflow*.
- **Von Hand:** `python scripts/sync_zeit_puzzle.py` (optional `--id 1175`, `--base https://…`).
- **Ohne Netzzugang zur ZEIT-Seite** (z. B. Firmenproxy): Die Antwort von `https://spiele.zeit.de/eckeapi/game/<id>` im
  Browser speichern und importieren: `python scripts/sync_zeit_puzzle.py --from-file game.json`.

Das Datum eines Rätsels ist der Veröffentlichungstag in Berlin (ZEIT gibt Mitternacht Berlin als 22:00/23:00 UTC
des Vortags an – ein reines UTC-Datum wäre um einen Tag falsch).

## Auf GitHub hochladen und veröffentlichen

1. Auf GitHub ein **leeres** Repository anlegen (ohne README/.gitignore), z. B. `um-die-ecke-geschaut`.
2. Im Projektordner (hier ist bereits ein Git-Repository mit erstem Commit angelegt):

   ```bash
   git remote add origin https://github.com/<benutzer>/um-die-ecke-geschaut.git
   git push -u origin main
   ```

   Gibt es das Repository schon (z. B. vom Cloud-Agenten)? Dann die Dateien in den Klon kopieren, **die nicht mehr
   benötigten löschen** (`app.js`, `scripts/sync-zeit-puzzle.mjs`, `data/puzzles/2026-11-02.json`,
   `data/puzzles/2026-11-03.json`, `data/puzzles/2026-11-09.json`) und normal committen/pushen.

   Liegt der Ordner auf einem Netzlaufwerk, meldet Git `detected dubious ownership`. Am einfachsten den Ordner auf ein
   lokales Laufwerk kopieren; alternativ den in der Fehlermeldung genannten Befehl
   `git config --global --add safe.directory …` einmal ausführen.
3. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
4. **Settings → Actions → General → Workflow permissions:** *Read and write permissions* (für den Sync-Commit).
5. **Actions → Deploy to GitHub Pages → Run workflow.** Nach ein bis zwei Minuten ist die Seite unter
   `https://<benutzer>.github.io/<repo>/` erreichbar.
6. **Actions → Sync current crossword → Run workflow** einmal von Hand starten: holt die echten Rätsel und ersetzt das
   Beispielrätsel. Danach läuft alles wöchentlich von allein.

Jeder Push auf `main` testet und veröffentlicht neu; Pull Requests werden nur getestet.

## Aufbau

```text
index.html, styles.css, icon.svg, config.js      Oberfläche und Einstellungen
fonts/                                            Schriften (Source Serif 4, Libre Franklin, Cormorant Garamond; SIL OFL)
js/puzzle.js                                      Rätselmodell: Wörter, Navigation, Prüfung (ohne DOM)
js/clock.js                                       Spielzeit: Anzeigeformat und Stoppuhr
js/rtdb.js                                        Firebase-REST-Client mit Live-Stream und Auto-Reconnect
js/room.js                                        Mehrspieler-Sitzung: Felder, Mitspieler, Cursor, Offline-Puffer
js/app.js                                         Oberfläche und Zusammenspiel
data/puzzles/                                     index.json + ein JSON pro Rätsel (vom Sync geschrieben)
scripts/sync_zeit_puzzle.py                       ZEIT-Sync
scripts/dev_server.py, scripts/mock_rtdb.py       Dev-Server mit Firebase-Ersatz
tests/py/                                         Python-Tests (Sync, Dev-Server, Datenprüfung)
tests/browser/                                    Browser-Tests (Logik, Multiplayer, Oberfläche, Layout)
database.rules.json                               Firebase-Regeln
.github/workflows/                                pages.yml (Tests + Veröffentlichung), sync-puzzle.yml (Wochen-Sync)
```

### Datenformat eines Rätsels

```jsonc
{
  "id": "2026-11-11", "number": 2876, "title": "Um die Ecke gedacht Nr. 2876",
  "width": 18, "height": 11,
  "cells":    [ {"number": 1}, {}, {"block": true}, … ],   // zeilenweise, width*height Einträge
  "solution": [ "K", "A", "", … ],                         // "" = Blockfeld
  "across":   [ {"number": 1, "clue": "…", "x": 0, "y": 0, "length": 5} ],   // x/y ab 0
  "down":     [ … ]
}
```

Jedes Wort hat Startfeld **und Länge**, weil bei „Um die Ecke gedacht“ Wörter ohne Blockfeld direkt aneinanderstoßen
und ein Feld sowohl ein waagerechtes als auch ein senkrechtes Wort mit derselben Nummer starten kann.

## Fehlersuche

| Beobachtung | Ursache / Lösung |
| --- | --- |
| „Multiplayer ist noch nicht eingerichtet“ | `databaseURL` in `config.js` fehlt, siehe Firebase-Abschnitt |
| Status „Zugriff verweigert“ | Firebase-Regeln nicht veröffentlicht oder falsche Adresse |
| Gemeinsame Uhr zeigt „–:–“ | Die veröffentlichten Firebase-Regeln kennen den Knoten `timer` noch nicht: [database.rules.json](database.rules.json) erneut einfügen und veröffentlichen |
| Status „Offline – versuche es erneut“ | Keine Verbindung zur Datenbank; die Seite verbindet selbst neu |
| Neues Rätsel fehlt | *Actions → Sync current crossword* ansehen; ggf. von Hand starten |
| Sync meldet „HTTP 407“ o. ä. | Der Rechner erreicht spiele.zeit.de nicht (z. B. Firmenproxy); in GitHub Actions läuft der Sync auf GitHub-Servern ohne diese Sperre, oder `--from-file` nutzen |
| Seite nach dem Deploy leer/alt | Hart neu laden (Strg+F5); Pages braucht nach dem Deploy bis zu eine Minute |
