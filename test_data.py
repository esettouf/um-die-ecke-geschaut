"""Prüft die ausgelieferten Rätseldaten (läuft auch in der CI vor jedem Deployment)."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import sync_zeit_puzzle as sync  # noqa: E402

DATA_DIRS = [ROOT / "data" / "puzzles", ROOT / "tests" / "fixtures" / "data"]


class DataTests(unittest.TestCase):
    def test_every_data_folder_is_consistent(self):
        for data_dir in DATA_DIRS:
            with self.subTest(folder=str(data_dir.relative_to(ROOT))):
                index = json.loads((data_dir / "index.json").read_text(encoding="utf-8"))
                entries = index["puzzles"]
                self.assertTrue(entries, "index.json enthält keine Rätsel")
                ids = [e["id"] for e in entries]
                self.assertEqual(len(ids), len(set(ids)), "doppelte IDs")
                self.assertIn(index["current"], ids, "current verweist auf kein Rätsel")

                for entry in entries:
                    puzzle = json.loads((data_dir / entry["file"]).read_text(encoding="utf-8"))
                    self.assertEqual(puzzle["id"], entry["id"])
                    has_word_positions = all(
                        all(key in clue for key in ("x", "y", "length"))
                        for direction in ("across", "down")
                        for clue in puzzle.get(direction, [])
                    )
                    if has_word_positions:
                        sync.validate_puzzle(puzzle)
                    else:
                        self.assertNotEqual(entry["id"], index["current"], "current puzzle uses obsolete clue format")

                listed = {e["file"] for e in entries} | {"index.json"}
                stray = {p.name for p in data_dir.glob("*.json")} - listed
                self.assertFalse(stray, f"Dateien ohne Eintrag im Index: {sorted(stray)}")

    def test_firebase_rules_cover_what_the_client_writes(self):
        rules = json.loads((ROOT / "database.rules.json").read_text(encoding="utf-8"))
        puzzle = rules["rules"]["rooms"]["$room"]["$puzzle"]
        self.assertEqual(set(puzzle["cells"]["$cell"]) - {".validate", "$other"}, {"l", "c"})
        self.assertEqual(set(puzzle["players"]["$player"]) - {".validate", "$other"}, {"c", "s", "t"})

    def test_real_puzzles_are_sorted_newest_first(self):
        index = json.loads((ROOT / "data" / "puzzles" / "index.json").read_text(encoding="utf-8"))
        dated = [e["publishedAt"] for e in index["puzzles"] if e.get("publishedAt")]
        self.assertEqual(dated, sorted(dated, reverse=True))
        if dated:
            self.assertEqual(index["current"], index["puzzles"][0]["id"])


if __name__ == "__main__":
    unittest.main()
