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
    throw new Error(
      `Puzzle-Rohdaten enthalten nicht width/height/cells: ${JSON.stringify(raw).slice(0, 1000)}`
    );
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

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    const decoded = value
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/\\u0022/g, '"');
    try {
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}

function findPuzzleInScript(content) {
  const trimmed = content.trim();
  if (!trimmed) return null;

  const direct = findPuzzle(tryParseJson(trimmed));
  if (direct) return toPuzzleShape(direct);

  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "{" && trimmed[start] !== "[") continue;

    const opening = trimmed[start];
    const closing = opening === "{" ? "}" : "]";
    let depth = 0;
    let quote = null;
    let escaped = false;

    for (let end = start; end < trimmed.length; end += 1) {
      const character = trimmed[end];
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = null;
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        continue;
      }
      if (character === opening) depth += 1;
      else if (character === closing) depth -= 1;
      if (depth !== 0) continue;

      const candidate = findPuzzle(tryParseJson(trimmed.slice(start, end + 1)));
      if (candidate) return toPuzzleShape(candidate);
      break;
    }
  }

  return null;
}

function extractScriptTags(html) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(
    ([, attributes, content]) => ({
      content,
      source: attributes.match(/\bsrc=["']([^"']+)["']/i)?.[1] || null
    })
  );
}

async function tryExtractFromHtml(html, pageUrl) {
  const scripts = extractScriptTags(html);
  for (const { content } of scripts) {
    const puzzle = findPuzzleInScript(content);
    if (puzzle) return puzzle;
  }

  const page = new URL(pageUrl);
  const scriptUrls = scripts
    .map(({ source }) => source && new URL(source, page).toString())
    .filter((source) => source && new URL(source).origin === page.origin);
  const scriptContents = [];

  for (const scriptUrl of scriptUrls) {
    const response = await fetch(scriptUrl, {
      headers: {
        accept: "application/javascript,text/javascript,application/json",
        "user-agent": "Mozilla/5.0 (compatible; um-die-ecke-geschaut-puzzle-sync/1.0)"
      },
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) continue;
    const content = await response.text();
    scriptContents.push(content);
    const puzzle = findPuzzleInScript(content);
    if (puzzle) return puzzle;
  }

  const preview = html.replace(/\s+/g, " ").slice(0, 500);
  const referencedUrls = [...new Set(
    scriptContents
      .join("\n")
      .match(/https?:\/\/[^"'`\s]+|\/[^"'`\s]+(?:json|api)[^"'`\s]*/gi) || []
  )].slice(0, 20);
  const apiContext = scriptContents
    .join("\n")
    .match(/.{0,120}loadCrossword.{0,900}/gi)?.[0]
    ?.replace(/\s+/g, " ");
  throw new Error(
    `Konnte keine Puzzle-Daten finden. Scripts: ${scriptUrls.length}; Referenzen: ${referencedUrls.join(", ")}; API-Kontext: ${apiContext || "nicht gefunden"}. HTML: ${preview}`
  );
}

async function fetchPuzzle() {
  const res = await fetch(SOURCE_URL, {
    headers: {
      accept: "text/html,application/json",
      "user-agent": "Mozilla/5.0 (compatible; um-die-ecke-geschaut-puzzle-sync/1.0)"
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
  return tryExtractFromHtml(html, SOURCE_URL);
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
