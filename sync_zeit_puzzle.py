#!/usr/bin/env python3
"""Holt "Um die Ecke gedacht" von ZEIT Spiele und schreibt es nach data/puzzles/.

Nur Python-Standardbibliothek (3.9+). Aufruf:

    python scripts/sync_zeit_puzzle.py                 # letzte verfuegbare Raetsel holen
    python scripts/sync_zeit_puzzle.py --id 1175       # genau ein Raetsel
    python scripts/sync_zeit_puzzle.py --from-file game.json   # gespeicherte API-Antwort importieren

Die Datenquelle ist die JSON-API der ZEIT-Spieleseite:
    GET <base>/eckeapi/game/available/ecke   -> Liste der letzten Raetsel
    GET <base>/eckeapi/game/<id>             -> Raetsel inkl. Fragen und Antworten
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASE = "https://spiele.zeit.de"
GAME_KEY = "ecke"
USER_AGENT = "Mozilla/5.0 (compatible; um-die-ecke-geschaut-sync/2.0)"
UTC = dt.timezone.utc

UMLAUTS = {"Ä": "AE", "Ö": "OE", "Ü": "UE", "ß": "SS"}


class SyncError(Exception):
    """Fachlicher Fehler: Daten unbrauchbar oder Quelle nicht erreichbar."""


class SkipPuzzle(SyncError):
    """Raetsel kann nicht uebernommen werden, ist aber kein Fehler (z. B. Gewinnspiel ohne Antworten)."""


# --------------------------------------------------------------------------- Zeit

def parse_iso(value: str) -> dt.datetime:
    """ISO-8601 (auch mit 'Z' und Millisekunden) -> timezone-aware UTC datetime."""
    text = str(value).strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError as exc:
        raise SyncError(f"Ungueltiges Datum: {value!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _last_sunday(year: int, month: int) -> dt.date:
    last_day = dt.date(year, month, 31)  # Maerz und Oktober haben 31 Tage
    return last_day - dt.timedelta(days=(last_day.weekday() + 1) % 7)


def berlin_offset_hours(moment: dt.datetime) -> int:
    """MEZ/MESZ ohne tz-Datenbank (Windows hat oft keine): EU-Regel, Umstellung 01:00 UTC."""
    year = moment.year
    start = dt.datetime.combine(_last_sunday(year, 3), dt.time(1), tzinfo=UTC)
    end = dt.datetime.combine(_last_sunday(year, 10), dt.time(1), tzinfo=UTC)
    return 2 if start <= moment < end else 1


def berlin_date(moment: dt.datetime) -> dt.date:
    return (moment + dt.timedelta(hours=berlin_offset_hours(moment))).date()


def format_german_date(day: dt.date) -> str:
    return f"{day.day:02d}.{day.month:02d}.{day.year}"


# ----------------------------------------------------------------------- Konvertierung

def normalize_answer(answer: str) -> str:
    text = str(answer).upper()
    for src, dst in UMLAUTS.items():
        text = text.replace(src, dst)
    text = re.sub(r"[\s\-'.]", "", text)
    if not re.fullmatch(r"[A-Z]+", text):
        raise SyncError(f"Antwort enthaelt unerwartete Zeichen: {answer!r}")
    return text


def _require_int(value, label: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise SyncError(f"{label} ist keine gueltige Zahl: {value!r}")
    return value


def convert_game(raw: dict) -> dict:
    """ZEIT-API-Antwort -> Raetselformat der App (siehe README, Abschnitt Datenformat)."""
    if not isinstance(raw, dict) or not isinstance(raw.get("questions"), list):
        raise SyncError("Antwort enthaelt keine 'questions'-Liste.")
    if not raw["questions"]:
        raise SyncError("Raetsel enthaelt keine Fragen.")
    if not raw.get("releaseDate"):
        raise SyncError("Raetsel enthaelt kein 'releaseDate'.")

    release = parse_iso(raw["releaseDate"])
    published = berlin_date(release)

    if raw.get("isContest") and any(not str(q.get("answer") or "").strip() for q in raw["questions"]):
        raise SkipPuzzle("Gewinnspiel ohne Antworten in der API")

    entries = []
    for question in raw["questions"]:
        direction = question.get("direction")
        if direction not in ("h", "v"):
            raise SyncError(f"Frage {question.get('nr')}: unbekannte Richtung {direction!r}")
        answer = normalize_answer(question.get("answer", ""))
        declared = question.get("length")
        if declared is not None and declared != len(answer):
            raise SyncError(
                f"Frage {question.get('nr')}: Laenge {declared} passt nicht zu {answer!r}"
            )
        text = str(question.get("question", "")).strip()
        if not text:
            raise SyncError(f"Frage {question.get('nr')} hat keinen Hinweistext.")
        entries.append(
            {
                "number": _require_int(question.get("nr"), "nr", 1),
                "x": _require_int(question.get("xc"), "xc", 1) - 1,
                "y": _require_int(question.get("yc"), "yc", 1) - 1,
                "dir": "across" if direction == "h" else "down",
                "answer": answer,
                "clue": " ".join(text.split()),
            }
        )

    width = max(e["x"] + (len(e["answer"]) if e["dir"] == "across" else 1) for e in entries)
    height = max(e["y"] + (len(e["answer"]) if e["dir"] == "down" else 1) for e in entries)

    solution = [""] * (width * height)
    numbers = {}
    for entry in entries:
        dx, dy = (1, 0) if entry["dir"] == "across" else (0, 1)
        start = (entry["x"], entry["y"])
        if numbers.setdefault(start, entry["number"]) != entry["number"]:
            raise SyncError(f"Feld {start[0] + 1},{start[1] + 1} hat widerspruechliche Nummern.")
        for offset, letter in enumerate(entry["answer"]):
            index = (entry["y"] + dy * offset) * width + entry["x"] + dx * offset
            if solution[index] not in ("", letter):
                raise SyncError(
                    f"Widerspruch bei Frage {entry['number']} ({entry['dir']}): "
                    f"{letter!r} kollidiert mit {solution[index]!r}"
                )
            solution[index] = letter

    cells = []
    for index, letter in enumerate(solution):
        number = numbers.get((index % width, index // width))
        cells.append({"number": number} if number else ({} if letter else {"block": True}))

    def clues(direction: str) -> list:
        chosen = sorted(
            (e for e in entries if e["dir"] == direction),
            key=lambda e: (e["number"], e["y"], e["x"]),
        )
        return [
            {
                "number": e["number"],
                "clue": e["clue"],
                "x": e["x"],
                "y": e["y"],
                "length": len(e["answer"]),
            }
            for e in chosen
        ]

    raw_number = str(raw.get("gameNr", "")).strip()
    number = int(raw_number) if raw_number.isdigit() else None
    name = " ".join(str(raw.get("name", "")).split()) or "Um die Ecke gedacht"
    title = f"Um die Ecke gedacht Nr. {number}" if number else name

    puzzle = {
        "id": published.isoformat(),
        "number": number,
        "title": title,
        "publishedAt": published.isoformat(),
        "releaseDate": release.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "gameId": raw.get("id"),
        "width": width,
        "height": height,
        "cells": cells,
        "solution": solution,
        "across": clues("across"),
        "down": clues("down"),
    }
    validate_puzzle(puzzle)
    return puzzle


def validate_puzzle(puzzle: dict) -> None:
    """Konsistenzpruefung (auch fuer gespeicherte Dateien genutzt)."""
    width, height = puzzle.get("width"), puzzle.get("height")
    if not (isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0):
        raise SyncError("width/height fehlen oder sind ungueltig.")
    size = width * height
    cells, solution = puzzle.get("cells"), puzzle.get("solution")
    if not isinstance(cells, list) or len(cells) != size:
        raise SyncError("cells hat nicht width*height Eintraege.")
    if not isinstance(solution, list) or len(solution) != size:
        raise SyncError("solution hat nicht width*height Eintraege.")
    for index, (cell, letter) in enumerate(zip(cells, solution)):
        if bool(cell.get("block")) != (letter == ""):
            raise SyncError(f"Feld {index}: Block und Loesungsbuchstabe passen nicht zusammen.")
        if letter and not re.fullmatch(r"[A-Z]", letter):
            raise SyncError(f"Feld {index}: ungueltiger Buchstabe {letter!r}")

    covered = set()
    for direction, (dx, dy) in (("across", (1, 0)), ("down", (0, 1))):
        for clue in puzzle.get(direction, []):
            x, y, length = clue.get("x"), clue.get("y"), clue.get("length")
            if not all(isinstance(v, int) for v in (x, y, length)) or length < 1:
                raise SyncError(f"{direction} {clue.get('number')}: x/y/length fehlen.")
            end_x, end_y = x + dx * (length - 1), y + dy * (length - 1)
            if not (0 <= x < width and 0 <= y < height and end_x < width and end_y < height):
                raise SyncError(f"{direction} {clue.get('number')}: liegt ausserhalb des Gitters.")
            if cells[y * width + x].get("number") != clue.get("number"):
                raise SyncError(f"{direction} {clue.get('number')}: Startfeld hat andere Nummer.")
            if not clue.get("clue"):
                raise SyncError(f"{direction} {clue.get('number')}: Hinweistext fehlt.")
            for offset in range(length):
                index = (y + dy * offset) * width + x + dx * offset
                if cells[index].get("block"):
                    raise SyncError(f"{direction} {clue.get('number')}: laeuft ueber ein Blockfeld.")
                covered.add(index)
    uncovered = [i for i, c in enumerate(cells) if not c.get("block") and i not in covered]
    if uncovered:
        raise SyncError(f"{len(uncovered)} Felder gehoeren zu keinem Hinweis (z. B. Feld {uncovered[0]}).")


# ------------------------------------------------------------------------------ HTTP

def _is_loopback(url: str) -> bool:
    return (urllib.parse.urlsplit(url).hostname or "") in ("localhost", "127.0.0.1", "::1")


def fetch_json(url: str, retries: int = 3, timeout: float = 30.0):
    """GET + JSON-Parsing mit einfachem Retry. Loopback-Ziele umgehen Proxys (Tests)."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({})) if _is_loopback(url) \
        else urllib.request.build_opener()
    request = urllib.request.Request(
        url, headers={"Accept": "application/json", "User-Agent": USER_AGENT}
    )
    last_error = None
    for attempt in range(retries):
        try:
            with opener.open(request, timeout=timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last_error = SyncError(f"{url}: HTTP {exc.code}")
            if exc.code < 500 and exc.code != 429:
                break
        except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError) as exc:
            last_error = SyncError(f"{url}: {exc}")
        if attempt + 1 < retries:
            time.sleep(1.5 * (attempt + 1))
    raise last_error or SyncError(f"{url}: unbekannter Fehler")


def resolve_source(value: str | None) -> tuple[str, int | None]:
    """ZEIT_ECKE_URL (z. B. https://spiele.zeit.de/ecke/#1175) -> (Basis-URL, optionale Spiel-ID)."""
    if not value:
        return DEFAULT_BASE, None
    parts = urllib.parse.urlsplit(value.strip())
    if not parts.scheme or not parts.netloc:
        raise SyncError(f"Ungueltige Quell-URL: {value!r}")
    base = f"{parts.scheme}://{parts.netloc}"
    match = re.fullmatch(r"#?(\d+)", parts.fragment) or re.search(r"/eckeapi/game/(\d+)", parts.path)
    return base, int(match.group(1)) if match else None


def list_available(base: str, fetch=fetch_json) -> list:
    data = fetch(f"{base}/eckeapi/game/available/{GAME_KEY}")
    if isinstance(data, dict):
        data = next((v for v in data.values() if isinstance(v, list)), [])
    if not isinstance(data, list):
        raise SyncError("Unerwartetes Format der Raetselliste.")
    return [item for item in data if isinstance(item, dict) and item.get("id") is not None]


# ------------------------------------------------------------------------------ Index

def index_entry(puzzle: dict) -> dict:
    day = dt.date.fromisoformat(puzzle["publishedAt"])
    prefix = f"Nr. {puzzle['number']} · " if puzzle.get("number") else ""
    return {
        "id": puzzle["id"],
        "label": f"{prefix}{format_german_date(day)}",
        "file": f"{puzzle['id']}.json",
        "number": puzzle.get("number"),
        "publishedAt": puzzle["publishedAt"],
    }


def dump_json(value) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def dump_puzzle(puzzle: dict) -> str:
    """Wie dump_json, aber Gitter zeilenweise und Hinweise einzeilig (lesbare Diffs)."""
    width = puzzle["width"]

    def one_line(value) -> str:
        return json.dumps(value, ensure_ascii=False)

    def block(items: list) -> str:
        if not items:
            return "[]"
        return "[\n" + ",\n".join("    " + item for item in items) + "\n  ]"

    parts = []
    for key, value in puzzle.items():
        if key in ("cells", "solution"):
            rows = [", ".join(one_line(v) for v in value[i:i + width]) for i in range(0, len(value), width)]
            body = block(rows)
        elif key in ("across", "down"):
            body = block([one_line(item) for item in value])
        else:
            body = one_line(value)
        parts.append(f"  {one_line(key)}: {body}")
    return "{\n" + ",\n".join(parts) + "\n}\n"


def write_if_changed(path: Path, text: str) -> bool:
    if path.exists() and path.read_text(encoding="utf-8") == text:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return True


def store_puzzles(puzzles: list, data_dir: Path, keep_samples: bool = False) -> dict:
    """Schreibt Raetsel + index.json. Gibt {'changed': [...], 'current': id} zurueck."""
    data_dir.mkdir(parents=True, exist_ok=True)
    index_path = data_dir / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8")) if index_path.exists() \
        else {"current": None, "puzzles": []}

    changed = []
    entries = {e["id"]: e for e in index.get("puzzles", [])}

    # Alte App-Versionen hatten keine Wortpositionen/-laengen; solche Archive sind nicht spielbar.
    for puzzle_id, entry in list(entries.items()):
        if keep_samples and entry.get("sample"):
            continue
        file_name = entry.get("file", "")
        if Path(file_name).name != file_name or not file_name.endswith(".json"):
            entries.pop(puzzle_id)
            changed.append(f"{file_name} (ungueltiger Indexeintrag)")
            continue
        file_path = data_dir / file_name
        try:
            validate_puzzle(json.loads(file_path.read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError, KeyError, SyncError):
            entries.pop(puzzle_id)
            file_path.unlink(missing_ok=True)
            changed.append(f"{file_name} (veraltetes/ungueltiges Raetsel entfernt)")

    for puzzle in puzzles:
        entry = index_entry(puzzle)
        if write_if_changed(data_dir / entry["file"], dump_puzzle(puzzle)):
            changed.append(entry["file"])
        entries[entry["id"]] = entry

    if not keep_samples and any(not e.get("sample") for e in entries.values()):
        for sample_id in [k for k, e in entries.items() if e.get("sample")]:
            sample = entries.pop(sample_id)
            (data_dir / sample["file"]).unlink(missing_ok=True)
            changed.append(f"{sample['file']} (entfernt)")

    ordered = sorted(
        entries.values(),
        key=lambda e: (e.get("publishedAt") or "", e.get("number") or 0),
        reverse=True,
    )
    dated = [e for e in ordered if e.get("publishedAt")]
    new_index = {"current": (dated or ordered)[0]["id"], "puzzles": ordered}
    listed_files = {entry["file"] for entry in ordered} | {"index.json"}
    for file_path in data_dir.glob("*.json"):
        if file_path.name not in listed_files:
            file_path.unlink()
            changed.append(f"{file_path.name} (nicht im Index, entfernt)")
    if write_if_changed(index_path, dump_json(new_index)):
        changed.append("index.json")
    return {"changed": changed, "current": new_index["current"]}


# ------------------------------------------------------------------------------- Sync

def sync(base: str, data_dir: Path, only_id: int | None = None, now: dt.datetime | None = None,
         keep_samples: bool = False, fetch=fetch_json, log=print) -> int:
    now = now or dt.datetime.now(UTC)
    if only_id is not None:
        game_ids = [only_id]
    else:
        available = list_available(base, fetch)
        released = [g for g in available if g.get("releaseDate") and parse_iso(g["releaseDate"]) <= now]
        released.sort(key=lambda g: parse_iso(g["releaseDate"]), reverse=True)
        game_ids = [g["id"] for g in released]
        log(f"{len(available)} Raetsel verfuegbar, {len(game_ids)} bereits veroeffentlicht.")
    if not game_ids:
        raise SyncError("Keine veroeffentlichten Raetsel gefunden.")

    puzzles, failures = [], []
    for game_id in game_ids:
        try:
            puzzles.append(convert_game(fetch(f"{base}/eckeapi/game/{game_id}")))
            log(f"Spiel {game_id}: ok ({puzzles[-1]['id']})")
        except SkipPuzzle as exc:
            log(f"Spiel {game_id}: uebersprungen ({exc})")
        except SyncError as exc:
            failures.append(f"Spiel {game_id}: {exc}")
            log(f"FEHLER {failures[-1]}")
    if not puzzles:
        raise SyncError("Kein Raetsel konnte uebernommen werden." if failures else "Alle Raetsel wurden uebersprungen.")

    result = store_puzzles(puzzles, data_dir, keep_samples)
    log("Geaendert: " + (", ".join(result["changed"]) or "nichts"))
    log(f"Aktuelles Raetsel: {result['current']}")
    return 1 if failures else 0


def import_files(paths: list, data_dir: Path, keep_samples: bool = False, log=print) -> int:
    puzzles = [convert_game(json.loads(Path(p).read_text(encoding="utf-8"))) for p in paths]
    result = store_puzzles(puzzles, data_dir, keep_samples)
    log("Geaendert: " + (", ".join(result["changed"]) or "nichts"))
    log(f"Aktuelles Raetsel: {result['current']}")
    return 0


def main(argv: list | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--base", default=os.environ.get("ZEIT_ECKE_URL"),
                        help="Quell-URL (Standard: %s; auch env ZEIT_ECKE_URL)" % DEFAULT_BASE)
    parser.add_argument("--id", type=int, help="nur dieses Spiel holen")
    parser.add_argument("--from-file", action="append", default=[],
                        help="gespeicherte API-Antwort (JSON) importieren statt Netzwerk")
    parser.add_argument("--data-dir", default=str(ROOT / "data" / "puzzles"))
    parser.add_argument("--now", help="aktuelle Zeit ueberschreiben (ISO, fuer Tests)")
    parser.add_argument("--keep-samples", action="store_true", help="Beispielraetsel behalten")
    args = parser.parse_args(argv)

    data_dir = Path(args.data_dir)
    try:
        if args.from_file:
            return import_files(args.from_file, data_dir, args.keep_samples)
        base, hash_id = resolve_source(args.base)
        now = parse_iso(args.now) if args.now else None
        return sync(base, data_dir, args.id or hash_id, now, args.keep_samples)
    except SyncError as exc:
        print(f"FEHLER: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
