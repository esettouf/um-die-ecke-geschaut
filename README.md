# um-die-ecke-geschaut
Kreuzworträtsel, Multiplayer & Mobile first

## Was ist enthalten?
Dieses Repository enthält eine **mobile-first** Web-App, die als statische Seite (z. B. GitHub Pages) läuft.

- Aktuelles Rätsel + Archiv-Auswahl (`/data/puzzles/index.json`)
- Darstellung von Raster + Hinweisen
- Singleplayer mit lokalem Speichern
- Optionaler Multiplayer (live) über Firebase Realtime Database, ohne verpflichtende Benutzer-Authentifizierung
- Sync-Script, um das aktuelle ZEIT-Rätsel zu übernehmen

> Hinweis: In diesem Repo sind nur Beispielrätsel enthalten. Für echte ZEIT-Daten muss das Sync-Script ausgeführt und ggf. angepasst werden.

## Schnellstart lokal (zum Testen auf diesem Rechner)
Im Repository-Verzeichnis:

```bash
cd /home/runner/work/um-die-ecke-geschaut/um-die-ecke-geschaut
python3 -m http.server 4173
```

Dann öffnen: http://localhost:4173

## Deployment auf GitHub Pages (mit automatischem Test-Branch)
Dieses Repo enthält einen Workflow, der jeden Push auf Nicht-`main`-Branches automatisch nach `pages-preview` deployt.

1. In GitHub: **Settings → Pages**.
2. Bei **Build and deployment** als Source **Deploy from a branch** wählen.
3. Branch: `pages-preview`, Folder: `/ (root)`.
4. Danach reicht ein Push auf den PR-Branch (auch Copilot-Commits) und die Preview-Seite wird automatisch aktualisiert.

> Falls du in **Settings → Pages** nur den Bereich für eine verifizierte Domain siehst: Das passiert meist, wenn die Source schon auf **GitHub Actions** steht oder dir Rechte zum Ändern der Pages-Quelle fehlen. In dem Fall einmal mit Admin-Rechten die Source auf `pages-preview` stellen.

## Multiplayer konfigurieren (optional, ohne Login-Zwang)
Da GitHub Pages statisch ist, braucht Live-Multiplayer einen externen Realtime-Dienst.

Empfohlen: **Firebase Realtime Database** (kostenloses Kontingent, keine eigene Server-VM nötig).

1. Firebase-Projekt erstellen.
2. Realtime Database aktivieren.
3. (Optional offen, für private Runde besser einschränken) Regeln setzen, z. B.:

```json
{
  "rules": {
    ".read": true,
    ".write": true
  }
}
```

4. `config.example.js` nach `config.js` kopieren und Werte eintragen.
5. App neu laden. Multiplayer-Modus + Raumname aktivieren.

## ZEIT-Rätsel synchronisieren
Script:

```bash
node scripts/sync-zeit-puzzle.mjs
```

Optional mit anderer Quelle:

```bash
ZEIT_ECKE_URL="https://spiele.zeit.de/ecke/" node scripts/sync-zeit-puzzle.mjs
```

Die Synchronisation läuft nach dem Merge auf `main` jeden Montag automatisch. Bei
Bedarf kann sie in GitHub unter **Actions → Sync current crossword → Run workflow**
sofort gestartet werden. Das Feld **ZEIT puzzle URL** bleibt normalerweise leer;
es kann für eine geänderte oder alternative ZEIT-Quelle überschrieben werden.

Das Script aktualisiert:
- `data/puzzles/index.json` (setzt das neue Rätsel als `current`)
- `data/puzzles/<datum>.json`

Wenn ZEIT die Seitenstruktur ändert, muss `scripts/sync-zeit-puzzle.mjs` in der Parsing-Logik angepasst werden.

## „How to implement“ beim Import in ein neues Repository
1. Alle Dateien übernehmen.
2. Prüfen, ob `data/puzzles/index.json` und mind. ein Rätsel vorhanden sind.
3. (Optional) Firebase konfigurieren für Multiplayer.
4. GitHub Pages aktivieren.
5. Optionalen Wochen-Workflow erstellen (z. B. GitHub Actions), der `node scripts/sync-zeit-puzzle.mjs` ausführt und die geänderten JSON-Dateien committet.

## Wenn GitHub Pages nicht reicht
Falls du **persistenten Multiplayer mit Zugriffskontrolle** brauchst, nimm statt rein statisch:
- Cloudflare Pages + Workers + D1/KV
- Supabase (Postgres + Realtime)
- Fly.io/Render mit kleinem Node-WebSocket-Service

Damit bekommst du mehr Kontrolle über Datenschutz, Räume und Schreibrechte.
