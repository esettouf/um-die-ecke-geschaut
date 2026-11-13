import { assert, group, test } from "./harness.js";
import {
  adjacentWord, boardFromObject, boardToObject, buildModel, checkBoard, emptyBoard, firstEmptyCell,
  hasBothWords, helpLockedUntil, isWordFilled, lettersFromText, neighbor, resolveDirection, stepInWord, wordAt,
} from "../../js/puzzle.js";

const fixture = await (await fetch("/tests/fixtures/data/2026-11-11.json")).json();
const model = () => buildModel(fixture);
const at = (x, y) => y * fixture.width + x;

group("Eingabe", () => {
  test("Umlaute werden wie bei ZEIT zu AE/OE/UE/SS", () => {
    assert.deepEqual(lettersFromText("äöüß"), ["A", "E", "O", "E", "U", "E", "S", "S"]);
    assert.deepEqual(lettersFromText("u\u0308"), ["U", "E"]); // Ü als u + Trema
  });

  test("Alles außer Buchstaben wird ignoriert", () => {
    assert.deepEqual(lettersFromText("a-b 1!"), ["A", "B"]);
    assert.deepEqual(lettersFromText(""), []);
    assert.deepEqual(lettersFromText(null), []);
  });
});

group("Modell", () => {
  test("Größe, Felder und Wörter", () => {
    const m = model();
    assert.equal(m.width, 7);
    assert.equal(m.height, 6);
    assert.equal(m.playable, 22);
    assert.equal(m.words.length, 8);
    assert.ok(m.hasSolution);
  });

  test("Hinweisreihenfolge: nach Nummer, waagerecht vor senkrecht", () => {
    const m = model();
    const labels = m.order.map((id) => m.byId.get(id)).map((w) => `${w.number}${w.dir[0]}`);
    assert.deepEqual(labels, ["1a", "2d", "3d", "4a", "5a", "5d", "6d", "7a"]);
  });

  test("Ein Feld kann zu zwei Wörtern gehören (gleiche Nummer waagerecht und senkrecht)", () => {
    const m = model();
    const index = at(5, 2);
    assert.equal(m.cells[index].number, 5);
    assert.ok(hasBothWords(m, index));
    assert.equal(wordAt(m, index, "across").clue, "Fragewort: … oder nicht?");
    assert.equal(wordAt(m, index, "down").clue, "Hier wird das Brot gebacken");
    assert.ok(!hasBothWords(m, 0));
  });

  test("Aneinandergrenzende Wörter ohne Blockfeld behalten ihre eigene Länge", () => {
    const m = model();
    assert.deepEqual(wordAt(m, at(0, 2), "across").cells, [14, 15, 16, 17, 18]); // ATLAS
    assert.deepEqual(wordAt(m, at(5, 2), "across").cells, [19, 20]); // OB direkt dahinter
    assert.equal(wordAt(m, at(4, 2), "across").id, wordAt(m, at(0, 2), "across").id);
  });

  test("Veraltetes Format (Hinweise ohne Position) wird klar gemeldet", () => {
    const old = structuredClone(fixture);
    for (const clue of old.across) delete clue.length;
    assert.throws(() => buildModel(old), /veraltet/);
  });

  test("Wörter über Blockfelder oder aus dem Gitter werden abgelehnt", () => {
    const outside = structuredClone(fixture);
    outside.across[0].length = 9;
    assert.throws(() => buildModel(outside), /nicht im Gitter/);
    const throughBlock = structuredClone(fixture);
    throughBlock.across[0].length = 7; // KATZE + zwei Blockfelder
    assert.throws(() => buildModel(throughBlock), /nicht im Gitter/);
  });

  test("Überlappende Wörter in gleicher Richtung werden abgelehnt", () => {
    const overlap = structuredClone(fixture);
    overlap.across.push({ number: 9, clue: "doppelt", x: 2, y: 0, length: 2 });
    assert.throws(() => buildModel(overlap), /überlappen/);
  });

  test("Falsche Größenangaben werden abgelehnt", () => {
    assert.throws(() => buildModel({ width: 0, height: 3 }), /Größe/);
    assert.throws(() => buildModel({ ...fixture, cells: fixture.cells.slice(1) }), /Anzahl/);
  });

  test("Ohne Lösung ist Prüfen nicht möglich", () => {
    const m = buildModel({ ...fixture, solution: [] });
    assert.ok(!m.hasSolution);
    const board = emptyBoard(m);
    board[0] = "X";
    assert.deepEqual(checkBoard(m, board).wrong, []);
    assert.ok(!checkBoard(m, board).solved);
  });
});

group("Freischaltung von Prüfen und Tipp", () => {
  const puzzle = { publishedAt: "2026-11-11" };

  test("Eine Woche gesperrt, ab Mittwoch 0 Uhr Berliner Zeit frei", () => {
    assert.equal(helpLockedUntil(puzzle, new Date("2026-11-11T12:00:00Z")), "2026-11-18");
    assert.equal(helpLockedUntil(puzzle, new Date("2026-11-17T22:59:00Z")), "2026-11-18"); // 23:59 in Berlin
    assert.equal(helpLockedUntil(puzzle, new Date("2026-11-17T23:00:00Z")), null); // 00:00 in Berlin
    assert.equal(helpLockedUntil(puzzle, new Date("2027-01-01T00:00:00Z")), null);
  });

  test("Sommer-/Winterzeit verschiebt den Tag nicht", () => {
    const summer = { publishedAt: "2026-10-21" }; // Zeitumstellung am 25.10.
    assert.equal(helpLockedUntil(summer, new Date("2026-10-27T22:30:00Z")), "2026-10-28"); // 23:30 in Berlin
    assert.equal(helpLockedUntil(summer, new Date("2026-10-27T23:00:00Z")), null);
  });

  test("Monats- und Jahreswechsel", () => {
    assert.equal(helpLockedUntil({ publishedAt: "2026-12-30" }, new Date("2026-12-31T12:00:00Z")), "2027-01-06");
  });

  test("Ohne Erscheinungsdatum gibt es keine Sperre", () => {
    assert.equal(helpLockedUntil({}, new Date()), null);
    assert.equal(helpLockedUntil(null, new Date()), null);
    assert.equal(helpLockedUntil({ publishedAt: "bald" }, new Date()), null);
  });
});

group("Navigation", () => {
  test("neighbor überspringt Blockfelder und bleibt am Rand stehen", () => {
    const m = model();
    assert.equal(neighbor(m, at(0, 2), 0, -1), at(0, 0)); // über das Blockfeld hinweg
    assert.equal(neighbor(m, at(4, 0), 0, 1), at(4, 1));
    assert.equal(neighbor(m, at(4, 0), 1, 0), at(4, 0)); // rechts nur Blöcke bis zum Rand
    assert.equal(neighbor(m, 0, -1, 0), 0);
  });

  test("stepInWord liefert null am Wortende", () => {
    const m = model();
    const atlas = wordAt(m, at(0, 2), "across");
    assert.equal(stepInWord(atlas, at(0, 2), 1), at(1, 2));
    assert.equal(stepInWord(atlas, at(4, 2), 1), null);
    assert.equal(stepInWord(atlas, at(0, 2), -1), null);
    assert.equal(stepInWord(atlas, 0, 1), null);
  });

  test("adjacentWord springt vor und zurück und läuft im Kreis", () => {
    const m = model();
    const first = m.byId.get(m.order[0]);
    const last = m.byId.get(m.order.at(-1));
    assert.equal(adjacentWord(m, first.id, -1).id, last.id);
    assert.equal(adjacentWord(m, last.id, 1).id, first.id);
    assert.equal(adjacentWord(m, first.id, 1).id, m.order[1]);
  });

  test("resolveDirection weicht auf die vorhandene Richtung aus", () => {
    const m = model();
    assert.equal(resolveDirection(m, at(0, 0), "down"), "across"); // K hat nur ein waagerechtes Wort
    assert.equal(resolveDirection(m, at(1, 1), "across"), "down"); // U hat nur ein senkrechtes
    assert.equal(resolveDirection(m, at(1, 0), "down"), "down");
  });

  test("firstEmptyCell nimmt das erste leere Feld, sonst das erste", () => {
    const m = model();
    const kat = wordAt(m, 0, "across");
    const board = emptyBoard(m);
    board[0] = "K";
    board[1] = "A";
    assert.equal(firstEmptyCell(kat, board), 2);
    for (const index of kat.cells) board[index] = "X";
    assert.equal(firstEmptyCell(kat, board), 0);
    assert.ok(isWordFilled(kat, board));
  });
});

group("Prüfung", () => {
  const solved = (m) => m.cells.map((cell) => cell.solution);

  test("Leeres Brett", () => {
    const m = model();
    const result = checkBoard(m, emptyBoard(m));
    assert.deepEqual([result.total, result.filled, result.wrong.length, result.solved], [22, 0, 0, false]);
  });

  test("Komplett richtig", () => {
    const m = model();
    const result = checkBoard(m, solved(m));
    assert.ok(result.solved && result.complete);
  });

  test("Falsche Buchstaben werden gefunden, leere nicht als falsch gezählt", () => {
    const m = model();
    const board = solved(m);
    board[0] = "Z";
    board[1] = "";
    const result = checkBoard(m, board);
    assert.deepEqual(result.wrong, [0]);
    assert.equal(result.filled, 21);
    assert.ok(!result.complete && !result.solved);
  });

  test("Speicherformat: dünn besetzt, ungültige Einträge werden ignoriert", () => {
    const m = model();
    const board = emptyBoard(m);
    board[0] = "K";
    board[19] = "O";
    const stored = boardToObject(board);
    assert.deepEqual(stored, { 0: "K", 19: "O" });
    const restored = boardFromObject(m, { ...stored, 5: "X", 999: "Q", 7: "ä", abc: "Z" }); // 5/6/7: Blockfelder
    assert.equal(restored[0], "K");
    assert.equal(restored[19], "O");
    assert.equal(restored[5], "");
    assert.equal(restored.length, m.size);
    assert.deepEqual(boardFromObject(m, null), emptyBoard(m));
  });
});
