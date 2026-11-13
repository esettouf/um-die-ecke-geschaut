// Rätsel-Modell: Wörter, Navigation und Prüfung. Reine Funktionen ohne DOM (leicht testbar).

const DIRECTIONS = ["across", "down"];

export const other = (dir) => (dir === "across" ? "down" : "across");

/** Tastatureingabe -> Liste einzelner Buchstaben. Ä/Ö/Ü/ß werden wie bei ZEIT zu AE/OE/UE/SS. */
export function lettersFromText(text) {
  let value = String(text ?? "").normalize("NFC").toUpperCase(); // ß -> SS
  for (const [from, to] of [["Ä", "AE"], ["Ö", "OE"], ["Ü", "UE"]]) value = value.replaceAll(from, to);
  return value.replace(/[^A-Z]/g, "").split("").filter(Boolean);
}

export function buildModel(puzzle) {
  const { width, height } = puzzle ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error("Rätsel ungültig: Größe fehlt.");
  }
  const size = width * height;
  if (!Array.isArray(puzzle.cells) || puzzle.cells.length !== size) {
    throw new Error("Rätsel ungültig: Anzahl der Felder passt nicht zur Größe.");
  }
  const solution = Array.isArray(puzzle.solution) ? puzzle.solution : [];

  const cells = puzzle.cells.map((cell, index) => ({
    index,
    x: index % width,
    y: Math.floor(index / width),
    block: Boolean(cell?.block),
    number: cell?.number ?? null,
    solution: cell?.block ? "" : String(solution[index] ?? "").toUpperCase(),
    words: { across: null, down: null },
  }));

  const words = [];
  for (const dir of DIRECTIONS) {
    const [dx, dy] = dir === "across" ? [1, 0] : [0, 1];
    for (const clue of puzzle[dir] ?? []) {
      if (![clue.x, clue.y, clue.length].every(Number.isInteger)) {
        throw new Error("Rätselformat veraltet (Hinweise ohne Position). Bitte Sync erneut ausführen.");
      }
      const indices = [];
      for (let step = 0; step < clue.length; step += 1) {
        const x = clue.x + dx * step;
        const y = clue.y + dy * step;
        if (x < 0 || y < 0 || x >= width || y >= height || cells[y * width + x].block) {
          throw new Error(`Rätsel ungültig: Hinweis ${clue.number} (${dir}) liegt nicht im Gitter.`);
        }
        indices.push(y * width + x);
      }
      const word = { id: `${dir}-${words.length}`, dir, number: clue.number, clue: clue.clue, cells: indices };
      for (const index of indices) {
        if (cells[index].words[dir]) throw new Error(`Rätsel ungültig: Wörter überlappen bei Feld ${index}.`);
        cells[index].words[dir] = word.id;
      }
      words.push(word);
    }
  }

  const byId = new Map(words.map((word) => [word.id, word]));
  const order = [...words]
    .sort((a, b) => a.number - b.number || (a.dir === b.dir ? 0 : a.dir === "across" ? -1 : 1))
    .map((word) => word.id);
  const playable = cells.filter((cell) => !cell.block).length;
  const hasSolution = cells.every((cell) => cell.block || /^[A-Z]$/.test(cell.solution));

  return { width, height, size, cells, words, byId, order, playable, hasSolution };
}

export const emptyBoard = (model) => Array(model.size).fill("");

export function wordAt(model, index, dir) {
  const id = model.cells[index]?.words[dir];
  return id ? model.byId.get(id) : null;
}

/** Bevorzugte Richtung, falls dort ein Wort liegt; sonst die andere. */
export function resolveDirection(model, index, preferred) {
  if (wordAt(model, index, preferred)) return preferred;
  if (wordAt(model, index, other(preferred))) return other(preferred);
  return preferred;
}

export function hasBothWords(model, index) {
  return Boolean(wordAt(model, index, "across") && wordAt(model, index, "down"));
}

/** Nächstes/vorheriges Feld im Wort (delta = ±1) oder null am Ende. */
export function stepInWord(word, index, delta) {
  const position = word.cells.indexOf(index);
  return position === -1 ? null : (word.cells[position + delta] ?? null);
}

/** Nächstes Nicht-Block-Feld in Richtung (dx, dy); bleibt stehen, wenn keins existiert. */
export function neighbor(model, index, dx, dy) {
  let x = model.cells[index].x + dx;
  let y = model.cells[index].y + dy;
  while (x >= 0 && y >= 0 && x < model.width && y < model.height) {
    const candidate = y * model.width + x;
    if (!model.cells[candidate].block) return candidate;
    x += dx;
    y += dy;
  }
  return index;
}

export function adjacentWord(model, wordId, delta) {
  const position = model.order.indexOf(wordId);
  const next = (position + delta + model.order.length) % model.order.length;
  return model.byId.get(model.order[next]);
}

export const firstEmptyCell = (word, board) => word.cells.find((index) => !board[index]) ?? word.cells[0];

export const isWordFilled = (word, board) => word.cells.every((index) => board[index]);

export function checkBoard(model, board) {
  let filled = 0;
  const wrong = [];
  for (const cell of model.cells) {
    const letter = board[cell.index];
    if (cell.block || !letter) continue;
    filled += 1;
    if (model.hasSolution && letter !== cell.solution) wrong.push(cell.index);
  }
  return {
    total: model.playable,
    filled,
    wrong,
    complete: filled === model.playable,
    solved: model.hasSolution && filled === model.playable && wrong.length === 0,
  };
}

const BERLIN_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });

/** Kalendertag JJJJ-MM-TT in Berlin (die ZEIT veröffentlicht mittwochs um 0 Uhr Berliner Zeit). */
function berlinDay(date) {
  const parts = Object.fromEntries(BERLIN_DAY.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Prüfen und Tipp gibt es erst eine Woche nach Erscheinen: liefert den ersten freien Tag (JJJJ-MM-TT) oder null. */
export function helpLockedUntil(puzzle, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(puzzle?.publishedAt ?? "")) return null;
  const [year, month, day] = puzzle.publishedAt.split("-").map(Number);
  const unlock = new Date(Date.UTC(year, month - 1, day + 7)).toISOString().slice(0, 10);
  return berlinDay(now) < unlock ? unlock : null;
}

/** Dünn besetztes Objekt {index: Buchstabe} für localStorage. */
export function boardToObject(board) {
  const out = {};
  board.forEach((letter, index) => {
    if (letter) out[index] = letter;
  });
  return out;
}

export function boardFromObject(model, object) {
  const board = emptyBoard(model);
  for (const [key, value] of Object.entries(object ?? {})) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < model.size && !model.cells[index].block) {
      board[index] = lettersFromText(value)[0] ?? "";
    }
  }
  return board;
}
