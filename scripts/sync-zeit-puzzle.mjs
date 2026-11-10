#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const INDEX_FILE = path.join(ROOT, "data", "puzzles", "index.json");
const PUZZLE_DIR = path.join(ROOT, "data", "puzzles");
const SOURCE_URL = process.env.ZEIT_ECKE_URL || "https://spiele.zeit.de/ecke/";

function parseDateFromText(text) {
  const m = text.match(/(20\d{2}-\d{2}-\d{2})/);
  return m?.[1] || new Date().toISOString().slice(0, 10);
}

function toPuzzleShape(raw) {
  if (!raw || !raw.width || !raw.height || !Array.isArray(raw.cells)) {
    throw new Error("Puzzle-Rohdaten enthalten nicht width/height/cells");
  }

  return {
    id: raw.id || parseDateFromText(raw.publishedAt || ""),
    title: raw.title || "ZEIT Um die Ecke gedacht",
    publishedAt: raw.publishedAt || new Date().toISOString().slice(0, 10),
    width: raw.width,
    height: raw.height,
    cells: raw.cells,
    solution: raw.solution || [],
    across: raw.across || [],
    down: raw.down || []
  };
}

function findPuzzle(value) {
  if (!value || typeof value !== "object") return null;
  if (value.width && value.height && Array.isArray(value.cells)) return value;

  for (const child of Object.values(value)) {
    const candidate = findPuzzle(child);
    if (candidate) return candidate;
  }
  return null;
}

function tryExtractFromHtml(html) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, content] of scripts) {
    const trimmed = content.trim();
    if (!trimmed) continue;

    try {
      const json = JSON.parse(trimmed);
      const candidate = findPuzzle(json);
      if (candidate) return toPuzzleShape(candidate);
    } catch {
      // Some pages wrap JSON in a JavaScript assignment.
      const start = trimmed.indexOf("{");
      const end = trimmed.lastIndexOf("}");
      if (start < 0 || end <= start) continue;

      try {
        const candidate = findPuzzle(JSON.parse(trimmed.slice(start, end + 1)));
        if (candidate) return toPuzzleShape(candidate);
      } catch {
        continue;
      }
    }
  }

  throw new Error("Konnte keine Puzzle-Daten im HTML finden. Prüfe die Parser-Regeln im Script.");
}

async function fetchPuzzle() {
  const res = await fetch(SOURCE_URL, {
    headers: {
      accept: "text/html,application/json",
      "user-agent": "um-die-ecke-geschaut-puzzle-sync/1.0"
    },
    signal: AbortSignal.timeout(30_000)
  });
  if (!res.ok) {
    throw new Error(`Abruf von ${SOURCE_URL} fehlgeschlagen: ${res.status}`);
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const raw = await res.json();
    return toPuzzleShape(raw?.puzzle || raw);
  }

  const html = await res.text();
  return tryExtractFromHtml(html);
}

async function updateIndex(puzzle) {
  const index = JSON.parse(await fs.readFile(INDEX_FILE, "utf8"));
  const file = `${puzzle.id}.json`;
  const label = `Woche vom ${new Date(puzzle.publishedAt).toLocaleDateString("de-DE")}`;

  const nextPuzzles = index.puzzles.filter((p) => p.id !== puzzle.id);
  nextPuzzles.unshift({ id: puzzle.id, label, file });

  index.current = puzzle.id;
  index.puzzles = nextPuzzles;

  await fs.writeFile(INDEX_FILE, `${JSON.stringify(index, null, 2)}\n`);
  await fs.writeFile(path.join(PUZZLE_DIR, file), `${JSON.stringify(puzzle, null, 2)}\n`);

  return file;
}

const puzzle = await fetchPuzzle();
const file = await updateIndex(puzzle);
console.log(`Aktuelles Rätsel gespeichert: ${file}`);
