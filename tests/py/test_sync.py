import copy
import datetime as dt
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import sync_zeit_puzzle as sync  # noqa: E402

FIXTURES = ROOT / "tests" / "fixtures"
RAW = json.loads((FIXTURES / "zeit_game.json").read_text(encoding="utf-8"))
NOW = "2026-11-12T08:00:00Z"  # Donnerstag


def utc(text):
    return sync.parse_iso(text)


def make_game(game_id, number, release):
    game = copy.deepcopy(RAW)
    game["id"] = game_id
    game["gameNr"] = str(number)
    game["name"] = f"Um die Ecke gedacht\n{number}"
    game["releaseDate"] = release
    for question in game["questions"]:
        question["game_id"] = game_id
    return game


class FakeZeit:
    """Kleiner HTTP-Server, der die ZEIT-API nachbildet (Format wie auf spiele.zeit.de)."""

    def __init__(self, games, failing=()):
        self.games = {g["id"]: g for g in games}
        self.failing = set(failing)
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.requests.append(self.path)
                if self.path == "/eckeapi/game/available/ecke":
                    listing = [
                        {k: g[k] for k in ("id", "name", "gameNr", "isContest", "releaseDate", "additionalInfo")}
                        for g in sorted(outer.games.values(), key=lambda g: g["releaseDate"], reverse=True)
                    ]
                    return self._reply(200, listing)
                prefix = "/eckeapi/game/"
                if self.path.startswith(prefix) and self.path[len(prefix):].isdigit():
                    game_id = int(self.path[len(prefix):])
                    if game_id in outer.failing:
                        return self._reply(500, {"error": "boom"})
                    if game_id in outer.games:
                        return self._reply(200, outer.games[game_id])
                self._reply(404, {"error": "not found"})

            def _reply(self, status, payload):
                body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def quick_fetch(url):
    return sync.fetch_json(url, retries=1, timeout=5)


class TimeTests(unittest.TestCase):
    def test_berlin_date_uses_local_day_not_utc_day(self):
        # ZEIT gibt Mitternacht Berlin als 23:00/22:00 UTC des Vortags an.
        self.assertEqual(sync.berlin_date(utc("2026-11-10T23:00:00.000Z")).isoformat(), "2026-11-11")
        self.assertEqual(sync.berlin_date(utc("2026-10-20T22:00:00.000Z")).isoformat(), "2026-10-21")

    def test_dst_switch_boundaries(self):
        self.assertEqual(sync.berlin_offset_hours(utc("2026-03-29T00:59:00Z")), 1)
        self.assertEqual(sync.berlin_offset_hours(utc("2026-03-29T01:00:00Z")), 2)
        self.assertEqual(sync.berlin_offset_hours(utc("2026-10-25T00:59:00Z")), 2)
        self.assertEqual(sync.berlin_offset_hours(utc("2026-10-25T01:00:00Z")), 1)

    def test_parse_iso_variants(self):
        self.assertEqual(utc("2026-11-10T23:00:00.000Z"), dt.datetime(2026, 11, 10, 23, tzinfo=dt.timezone.utc))
        self.assertEqual(utc("2026-11-11T00:00:00+01:00").hour, 23)
        with self.assertRaises(sync.SyncError):
            utc("gestern")


class ConvertTests(unittest.TestCase):
    def test_matches_golden_file(self):
        golden = (FIXTURES / "data" / "2026-11-11.json").read_text(encoding="utf-8")
        self.assertEqual(sync.dump_puzzle(sync.convert_game(RAW)), golden)

    def test_grid_and_clues(self):
        puzzle = sync.convert_game(RAW)
        self.assertEqual((puzzle["width"], puzzle["height"]), (7, 6))
        self.assertEqual("".join(puzzle["solution"][14:21]), "ATLASOB")
        self.assertEqual([c["number"] for c in puzzle["across"]], [1, 4, 5, 7])
        self.assertEqual([c["number"] for c in puzzle["down"]], [2, 3, 5, 6])
        self.assertEqual(puzzle["id"], "2026-11-11")
        self.assertEqual(puzzle["title"], "Um die Ecke gedacht Nr. 2999")

    def test_adjacent_words_keep_their_own_extent(self):
        puzzle = sync.convert_game(RAW)
        atlas = next(c for c in puzzle["across"] if c["number"] == 4)
        ob = next(c for c in puzzle["across"] if c["number"] == 5)
        self.assertEqual((atlas["x"], atlas["length"]), (0, 5))
        self.assertEqual((ob["x"], ob["length"]), (5, 2))  # direkt hinter ATLAS, ohne Blockfeld

    def test_across_and_down_share_a_number(self):
        puzzle = sync.convert_game(RAW)
        self.assertEqual(puzzle["cells"][2 * 7 + 5], {"number": 5})
        self.assertEqual([c["number"] for c in puzzle["across"]].count(5), 1)
        self.assertEqual([c["number"] for c in puzzle["down"]].count(5), 1)

    def test_conflicting_crossing_is_rejected(self):
        game = copy.deepcopy(RAW)
        next(q for q in game["questions"] if q["answer"] == "ATLAS")["answer"] = "ATLAZ"
        with self.assertRaisesRegex(sync.SyncError, "Widerspruch"):
            sync.convert_game(game)

    def test_declared_length_must_match(self):
        game = copy.deepcopy(RAW)
        game["questions"][0]["length"] = 4
        with self.assertRaisesRegex(sync.SyncError, "Laenge"):
            sync.convert_game(game)

    def test_umlauts_and_garbage_in_answers(self):
        self.assertEqual(sync.normalize_answer("Bär"), "BAER")
        self.assertEqual(sync.normalize_answer("Straße"), "STRASSE")
        self.assertEqual(sync.normalize_answer("Ost-West"), "OSTWEST")
        with self.assertRaises(sync.SyncError):
            sync.normalize_answer("A1")

    def test_missing_pieces_are_reported(self):
        for broken in ({}, {"questions": []}, {"questions": RAW["questions"]}):
            with self.assertRaises(sync.SyncError):
                sync.convert_game(broken)

    def test_validate_catches_inconsistent_files(self):
        puzzle = sync.convert_game(RAW)
        puzzle["solution"][0] = ""
        with self.assertRaises(sync.SyncError):
            sync.validate_puzzle(puzzle)

    def test_resolve_source(self):
        self.assertEqual(sync.resolve_source(None), ("https://spiele.zeit.de", None))
        self.assertEqual(sync.resolve_source(""), ("https://spiele.zeit.de", None))
        self.assertEqual(sync.resolve_source("https://spiele.zeit.de/ecke/"), ("https://spiele.zeit.de", None))
        self.assertEqual(sync.resolve_source("https://spiele.zeit.de/ecke/#1175"), ("https://spiele.zeit.de", 1175))
        with self.assertRaises(sync.SyncError):
            sync.resolve_source("kein url")


class SyncFlowTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "puzzles"
        self.zeit = None
        self.logs = []

    def tearDown(self):
        if self.zeit:
            self.zeit.close()
        self.tmp.cleanup()

    def start(self, games, failing=()):
        self.zeit = FakeZeit(games, failing)
        return self.zeit

    def run_sync(self, **kwargs):
        kwargs.setdefault("now", utc(NOW))
        return sync.sync(self.zeit.url, self.data, fetch=quick_fetch, log=self.logs.append, **kwargs)

    def index(self):
        return json.loads((self.data / "index.json").read_text(encoding="utf-8"))

    def standard_games(self):
        return [
            make_game(9003, 2999, "2026-11-10T23:00:00.000Z"),
            make_game(9002, 2998, "2026-11-03T23:00:00.000Z"),
            make_game(9001, 2997, "2026-10-20T22:00:00.000Z"),
            make_game(9004, 3000, "2026-11-17T23:00:00.000Z"),  # noch nicht veroeffentlicht
        ]

    def test_syncs_released_puzzles_newest_first_and_skips_future(self):
        self.start(self.standard_games())
        self.assertEqual(self.run_sync(), 0)
        index = self.index()
        self.assertEqual(index["current"], "2026-11-11")
        self.assertEqual([p["id"] for p in index["puzzles"]], ["2026-11-11", "2026-11-04", "2026-10-21"])
        self.assertEqual(index["puzzles"][0]["label"], "Nr. 2999 · 11.11.2026")
        for entry in index["puzzles"]:
            sync.validate_puzzle(json.loads((self.data / entry["file"]).read_text(encoding="utf-8")))
        self.assertFalse((self.data / "2026-11-18.json").exists())
        self.assertNotIn("/eckeapi/game/9004", self.zeit.requests)

    def test_second_run_changes_nothing(self):
        self.start(self.standard_games())
        self.run_sync()
        before = {p.name: p.read_bytes() for p in self.data.iterdir()}
        self.run_sync()
        self.assertEqual({p.name: p.read_bytes() for p in self.data.iterdir()}, before)
        self.assertIn("Geaendert: nichts", self.logs)

    def test_new_week_becomes_current_and_old_ones_stay(self):
        self.start(self.standard_games()[1:3])
        self.run_sync(now=utc("2026-11-05T08:00:00Z"))
        self.assertEqual(self.index()["current"], "2026-11-04")
        self.zeit.games[9003] = make_game(9003, 2999, "2026-11-10T23:00:00.000Z")
        self.run_sync()
        self.assertEqual(self.index()["current"], "2026-11-11")
        self.assertEqual(len(self.index()["puzzles"]), 3)

    def test_puzzle_dropped_by_zeit_stays_in_archive(self):
        self.start(self.standard_games()[:3])
        self.run_sync()
        del self.zeit.games[9001]
        self.run_sync()
        self.assertIn("2026-10-21", [p["id"] for p in self.index()["puzzles"]])
        self.assertTrue((self.data / "2026-10-21.json").exists())

    def test_one_broken_game_does_not_block_the_others(self):
        self.start(self.standard_games()[:3], failing={9002})
        self.assertEqual(self.run_sync(), 1)
        self.assertEqual([p["id"] for p in self.index()["puzzles"]], ["2026-11-11", "2026-10-21"])

    def test_contest_without_answers_is_skipped_not_failed(self):
        contest = make_game(9004, 3000, "2026-11-03T23:00:00.000Z")
        contest["isContest"] = True
        for question in contest["questions"]:
            question["answer"] = ""
        self.start([make_game(9003, 2999, "2026-11-10T23:00:00.000Z"), contest])
        self.assertEqual(self.run_sync(), 0)
        self.assertEqual([p["id"] for p in self.index()["puzzles"]], ["2026-11-11"])
        self.assertTrue(any("uebersprungen" in line for line in self.logs))

    def test_missing_answers_without_contest_flag_are_an_error(self):
        game = make_game(9003, 2999, "2026-11-10T23:00:00.000Z")
        game["questions"][0]["answer"] = ""
        with self.assertRaises(sync.SyncError):
            sync.convert_game(game)

    def test_all_failing_raises(self):
        self.start(self.standard_games()[:1], failing={9003})
        with self.assertRaises(sync.SyncError):
            self.run_sync()
        self.assertFalse(self.data.exists())

    def test_nothing_released_raises(self):
        self.start(self.standard_games()[3:])
        with self.assertRaisesRegex(sync.SyncError, "Keine veroeffentlichten"):
            self.run_sync()

    def test_only_id(self):
        self.start(self.standard_games())
        self.run_sync(only_id=9002)
        self.assertEqual([p["id"] for p in self.index()["puzzles"]], ["2026-11-04"])
        self.assertNotIn("/eckeapi/game/available/ecke", self.zeit.requests)

    def test_sample_puzzle_is_replaced_by_real_data(self):
        self.data.mkdir(parents=True)
        (self.data / "beispiel.json").write_text("{}", encoding="utf-8")
        (self.data / "index.json").write_text(
            json.dumps({"current": "beispiel", "puzzles": [
                {"id": "beispiel", "label": "Beispiel", "file": "beispiel.json", "sample": True}]}),
            encoding="utf-8")
        self.start(self.standard_games()[:1])
        self.run_sync()
        self.assertFalse((self.data / "beispiel.json").exists())
        self.assertEqual([p["id"] for p in self.index()["puzzles"]], ["2026-11-11"])

    def test_sample_is_kept_on_request(self):
        self.data.mkdir(parents=True)
        (self.data / "beispiel.json").write_text("{}", encoding="utf-8")
        (self.data / "index.json").write_text(
            json.dumps({"current": "beispiel", "puzzles": [
                {"id": "beispiel", "label": "Beispiel", "file": "beispiel.json", "sample": True}]}),
            encoding="utf-8")
        self.start(self.standard_games()[:1])
        self.run_sync(keep_samples=True)
        self.assertEqual(self.index()["current"], "2026-11-11")
        self.assertTrue((self.data / "beispiel.json").exists())

    def test_cli_main_end_to_end(self):
        self.start(self.standard_games())
        code = sync.main(["--base", self.zeit.url, "--data-dir", str(self.data), "--now", NOW])
        self.assertEqual(code, 0)
        self.assertEqual(self.index()["current"], "2026-11-11")

    def test_cli_reports_missing_puzzles(self):
        self.start([])
        code = sync.main(["--base", self.zeit.url, "--data-dir", str(self.data), "--now", NOW])
        self.assertEqual(code, 2)

    def test_unreachable_source_raises(self):
        self.start([])
        self.zeit.close()
        with self.assertRaises(sync.SyncError):
            self.run_sync()
        self.zeit = None

    def test_import_from_saved_api_response(self):
        code = sync.main(["--from-file", str(FIXTURES / "zeit_game.json"), "--data-dir", str(self.data)])
        self.assertEqual(code, 0)
        self.assertEqual(self.index()["current"], "2026-11-11")


if __name__ == "__main__":
    unittest.main()
