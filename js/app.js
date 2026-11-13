import {
  adjacentWord, boardFromObject, boardToObject, buildModel, checkBoard, emptyBoard, firstEmptyCell,
  hasBothWords, helpLockedUntil, isWordFilled, lettersFromText, neighbor, other, resolveDirection, stepInWord, wordAt,
} from "./puzzle.js";
import { RtdbClient } from "./rtdb.js";
import { ActiveClock, formatDuration } from "./clock.js";
import {
  PLAYER_COLORS, RoomSession, colorForPlayer, randomPlayerId, randomRoomCode, sanitizeRoom,
} from "./room.js";

const $ = (id) => document.getElementById(id);
const els = Object.fromEntries(
  [
    "app", "puzzleSelect", "roomPanel", "roomInput", "roomJoinBtn", "roomNewBtn", "roomShareBtn",
    "roomStatus", "players", "grid", "gridWrap", "progressBar", "progressText", "timer", "banner", "bannerTime", "checkBtn", "checkLabel",
    "hintBtn", "zoomBtn", "kbBtn", "acrossClues", "downClues", "prevClue", "nextClue", "clueTag", "clueText",
    "keyboard", "toast", "setupDialog", "errorBox", "errorText", "retryBtn",
  ].map((id) => [id, $(id)]),
);

// ------------------------------------------------------------------ Konfiguration & Speicher
const config = window.UM_ECKE_CONFIG ?? {};
const databaseURL = config.databaseURL ?? config.firebase?.databaseURL ?? null;
const db = databaseURL && !/YOUR_/.test(databaseURL) ? new RtdbClient(databaseURL) : null;

const store = {
  get(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* Speicher voll oder gesperrt: Spiel läuft trotzdem weiter */
    }
  },
};

const PREFS_KEY = "udeg:v2:prefs";
const singleKey = (puzzleId) => `udeg:v2:single:${puzzleId}`;
const params = new URLSearchParams(location.search);
// ?data=ordner/ lädt Rätsel aus einem anderen Ordner (nur für Tests)
const dataParam = params.get("data") ?? "";
const dataBase = /^[\w./-]+$/.test(dataParam) && !dataParam.includes("..") ? dataParam.replace(/\/?$/, "/") : "data/puzzles/";
// ?now=2026-11-20T12:00:00Z überschreibt die Uhrzeit (nur für Tests)
const fakeNow = new Date(params.get("now") ?? NaN);
const currentTime = () => (Number.isNaN(fakeNow.getTime()) ? new Date() : fakeNow);
const prefs = store.get(PREFS_KEY) ?? {};
const savePrefs = () => store.set(PREFS_KEY, prefs);
// Spieler-ID pro Tab (sessionStorage): zwei Tabs im selben Browser zählen als zwei Spieler.
// ?pid=… überschreibt sie (nur für Tests, wo mehrere Fenster denselben Speicher teilen).
function tabPlayerId() {
  try {
    let id = sessionStorage.getItem("udeg:v2:pid");
    if (!id) {
      id = randomPlayerId();
      sessionStorage.setItem("udeg:v2:pid", id);
    }
    return id;
  } catch {
    return randomPlayerId();
  }
}
const playerId = (params.get("pid") ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 16) || tabPlayerId();
const myColor = colorForPlayer(playerId);

const ZOOM_LEVELS = [1, 1.5, 2.2];
const KEY_ROWS = ["QWERTZUIOPÜ", "ASDFGHJKLÖÄ", "YXCVBNM"];

const state = {
  index: null,
  entry: null,
  puzzle: null,
  model: null,
  board: [],
  authors: [],
  wrong: new Set(),
  sel: { index: null, dir: "across" },
  cellEls: [],
  mode: "single",
  room: "",
  session: null,
  status: "connecting",
  players: [],
  zoom: Math.min(prefs.zoom ?? 0, ZOOM_LEVELS.length - 1),
  keyboard: prefs.keyboard ?? matchMedia("(pointer: coarse)").matches,
  solvedShown: false,
  solved: false,
  complete: false,
  clock: null, // Allein: Stoppuhr, die nur bei sichtbarer Seite läuft
  timer: { start: null, finish: null, denied: false }, // Gemeinsam: Serverzeiten der Raumuhr
  timerDeniedShown: false,
  saveTimer: null,
};

// ---------------------------------------------------------------------------- Hilfsfunktionen
let toastTimer = null;
function toast(message, ms = 2800) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

async function fetchJson(path) {
  const response = await fetch(new URL(path, document.baseURI), { cache: "no-cache" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

const activeWord = () => (state.sel.index === null ? null : wordAt(state.model, state.sel.index, state.sel.dir));

// ------------------------------------------------------------------------------- Rendering
function renderGrid() {
  const { model } = state;
  els.grid.style.setProperty("--cols", model.width);
  els.grid.style.setProperty("--rows", model.height);
  els.grid.replaceChildren();
  const at = (x, y) => (x >= 0 && y >= 0 && x < model.width && y < model.height ? model.cells[y * model.width + x] : null);
  const sameWord = (a, b, dir) => Boolean(b && !b.block && a.words[dir] && a.words[dir] === b.words[dir]);
  state.cellEls = model.cells.map((cell) => {
    const el = document.createElement("div");
    el.className = "cell";
    if (cell.block) {
      el.classList.add("block");
      el.setAttribute("aria-hidden", "true");
    } else {
      // Dicke Linie, wo ein Wort beginnt oder endet
      const right = at(cell.x + 1, cell.y);
      const below = at(cell.x, cell.y + 1);
      el.classList.toggle("wall-l", !sameWord(cell, at(cell.x - 1, cell.y), "across"));
      el.classList.toggle("wall-t", !sameWord(cell, at(cell.x, cell.y - 1), "down"));
      el.classList.toggle("wall-r", !right || right.block);
      el.classList.toggle("wall-b", !below || below.block);
      el.setAttribute("role", "gridcell");
      el.dataset.index = String(cell.index);
      if (cell.number) {
        const number = document.createElement("span");
        number.className = "num";
        number.textContent = String(cell.number);
        el.append(number);
      }
      const letter = document.createElement("span");
      letter.className = "ch";
      el.append(letter);
    }
    els.grid.append(el);
    return el;
  });
}

function renderClues() {
  for (const [dir, list] of [["across", els.acrossClues], ["down", els.downClues]]) {
    list.replaceChildren();
    for (const word of state.model.words.filter((w) => w.dir === dir)) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "clue";
      button.dataset.word = word.id;
      const number = document.createElement("span");
      number.className = "n";
      number.textContent = String(word.number);
      const text = document.createElement("span");
      text.className = "t";
      text.textContent = word.clue;
      button.append(number, text);
      item.append(button);
      list.append(item);
    }
  }
}

function paintAll() {
  const { model, board, sel } = state;
  const word = activeWord();
  const inWord = new Set(word?.cells);
  const cursors = new Map(state.players.filter((p) => p.cursor !== null).map((p) => [p.cursor, p]));
  const multi = state.mode === "multi";

  for (const cell of model.cells) {
    if (cell.block) continue;
    const el = state.cellEls[cell.index];
    const letter = board[cell.index] ?? "";
    const chEl = el.lastElementChild;
    if (chEl.textContent !== letter) chEl.textContent = letter;
    const remote = cursors.get(cell.index);
    const author = multi && letter ? state.authors[cell.index] : null;
    el.classList.toggle("is-selected", cell.index === sel.index);
    el.classList.toggle("in-word", inWord.has(cell.index));
    el.classList.toggle("is-wrong", state.wrong.has(cell.index));
    el.classList.toggle("has-remote", Boolean(remote));
    if (remote) el.style.setProperty("--remote", PLAYER_COLORS[remote.color % PLAYER_COLORS.length]);
    else el.style.removeProperty("--remote");
    if (author !== null && author !== undefined) el.style.setProperty("--author", PLAYER_COLORS[author % PLAYER_COLORS.length]);
    else el.style.removeProperty("--author");
    el.setAttribute(
      "aria-label",
      `Zeile ${cell.y + 1}, Spalte ${cell.x + 1}${cell.number ? `, Nummer ${cell.number}` : ""}, ${letter || "leer"}`,
    );
  }
  els.checkLabel.textContent = state.wrong.size ? "Ausblenden" : "Prüfen";
}

function renderClueBar() {
  const word = activeWord();
  els.clueTag.textContent = word ? `${word.number} ${word.dir === "across" ? "waagerecht" : "senkrecht"}` : "";
  els.clueText.textContent = word ? word.clue : "Tippe ein Feld an";
  for (const button of document.querySelectorAll(".clue")) {
    const isActive = button.dataset.word === word?.id;
    button.classList.toggle("active", isActive);
    if (isActive) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
    button.classList.toggle("done", isWordFilled(state.model.byId.get(button.dataset.word), state.board));
    if (isActive) scrollIntoOwnContainer(button);
  }
}

/** Scrollt nur den Hinweis-Container, nie die ganze Seite. */
function scrollIntoOwnContainer(element) {
  const container = element.closest("ol");
  if (!container || container.scrollHeight <= container.clientHeight) return;
  const item = element.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  if (item.top < box.top) container.scrollTop -= box.top - item.top + 4;
  else if (item.bottom > box.bottom) container.scrollTop += item.bottom - box.bottom + 4;
}

/** Hält das aktive Feld sichtbar (auch hinter Dock/Tastatur bei Zoom); scroll-margin steht in styles.css. */
function ensureCellVisible(index) {
  state.cellEls[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderProgress() {
  const result = checkBoard(state.model, state.board);
  els.progressText.textContent = `${result.filled} / ${result.total}`;
  els.progressBar.style.width = `${(result.filled / Math.max(1, result.total)) * 100}%`;
  els.progressBar.parentElement.setAttribute("aria-valuenow", String(result.filled));
  els.progressBar.parentElement.setAttribute("aria-valuemax", String(result.total));
  if (result.solved && !state.solvedShown) {
    state.solvedShown = true;
    els.banner.hidden = false;
    toast("Geschafft! Alle Felder sind richtig.", 5000);
  } else if (!result.solved) {
    state.solvedShown = false;
    els.banner.hidden = true;
  }
  state.solved = result.solved;
  state.complete = result.complete;
}

function afterChange() {
  renderProgress();
  renderHelpLock();
  renderClueBar();
  if (state.mode === "multi") state.session?.syncTimer({ started: state.board.some(Boolean), solved: state.solved });
  renderTimer();
}

// ------------------------------------------------------------------------------ Spielzeit
function clockRunning() {
  return state.mode === "single" && !state.solved && document.visibilityState === "visible" && state.board.some(Boolean);
}

/** Bisherige Spielzeit in ms; null, wenn die gemeinsame Uhr nicht verfügbar ist. */
function elapsedMs() {
  if (state.mode === "single") return state.clock?.tick(clockRunning()) ?? 0;
  const { start, finish, denied } = state.timer;
  if (denied) return null;
  if (start === null) return 0;
  return Math.max(0, (finish ?? state.session?.serverNow() ?? Date.now()) - start);
}

function renderTimer() {
  if (!state.model) return;
  const ms = elapsedMs();
  const text = ms === null ? "–:–" : formatDuration(ms);
  els.timer.textContent = text;
  els.timer.classList.toggle("is-stopped", state.solved);
  els.bannerTime.textContent = state.solved && ms !== null ? ` in ${text}` : "";
}

function renderModeUi() {
  const multi = state.mode === "multi";
  for (const button of document.querySelectorAll(".mode-btn")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === state.mode));
  }
  els.roomPanel.hidden = !multi;
  els.roomInput.value = state.room;
  els.app.classList.toggle("is-multi", multi);
  renderRoomStatus();
}

const STATUS_TEXT = {
  connecting: "Verbinde …",
  online: "Verbunden",
  offline: "Offline – versuche es erneut",
  denied: "Zugriff verweigert (Firebase-Regeln prüfen)",
};

function renderRoomStatus() {
  els.roomStatus.dataset.state = state.status;
  els.roomStatus.textContent = STATUS_TEXT[state.status] ?? state.status;
  els.players.replaceChildren();
  const all = [{ id: playerId, color: myColor, me: true }, ...state.players];
  for (const player of all) {
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.setProperty("--c", PLAYER_COLORS[player.color % PLAYER_COLORS.length]);
    dot.title = player.me ? "Du" : "Mitspieler";
    els.players.append(dot);
  }
  const label = document.createElement("span");
  label.textContent = state.players.length ? `${all.length} Spieler` : "Nur du – teile den Link";
  els.players.append(label);
}

function renderKeyboardToggle() {
  els.app.classList.toggle("kb-on", state.keyboard);
  els.kbBtn.setAttribute("aria-pressed", String(state.keyboard));
}

function renderZoom() {
  els.gridWrap.style.setProperty("--zoom", String(ZOOM_LEVELS[state.zoom]));
  els.zoomBtn.setAttribute("aria-pressed", String(state.zoom > 0));
}

const formatDay = (day) => day.split("-").reverse().join(".");

/** Tipp ist eine Woche gesperrt, Prüfen ebenso, außer alle Felder sind ausgefüllt (oder es stehen noch Markierungen zum Ausblenden). */
function renderHelpLock() {
  const until = helpLockedUntil(state.puzzle, currentTime());
  const day = until ? formatDay(until) : "";
  const checkLocked = Boolean(until) && !state.complete && state.wrong.size === 0;
  setLocked(els.checkBtn, checkLocked, `Ab dem ${day} oder sobald alle Felder ausgefüllt sind`);
  setLocked(els.hintBtn, Boolean(until), `Ab dem ${day} verfügbar`);
  return until;
}

// aria-disabled statt disabled, damit ein Tipp auf dem Handy erklärt, warum der Knopf gesperrt ist
function setLocked(button, locked, title) {
  if (locked) button.setAttribute("aria-disabled", "true");
  else button.removeAttribute("aria-disabled");
  button.title = locked ? title : "";
}

function helpBlocked(kind) {
  const until = renderHelpLock();
  const blocked = Boolean(until) && (kind === "hint" || !state.complete);
  if (blocked) {
    const day = formatDay(until);
    toast(kind === "check"
      ? `Prüfen gibt es ab dem ${day} oder sobald alle Felder ausgefüllt sind.`
      : `Tipp gibt es erst ab dem ${day}, eine Woche nach Erscheinen.`);
  }
  return blocked;
}

// ----------------------------------------------------------------------------- Auswahl
function select(index, dir = state.sel.dir) {
  state.sel = { index, dir: resolveDirection(state.model, index, dir) };
  state.session?.setCursor(index);
  paintAll();
  renderClueBar();
  ensureCellVisible(index);
}

function selectWord(word) {
  select(firstEmptyCell(word, state.board), word.dir);
}

function onCellClick(index) {
  if (index === state.sel.index && hasBothWords(state.model, index)) select(index, other(state.sel.dir));
  else select(index);
}

function jumpWord(delta) {
  const word = activeWord() ?? state.model.byId.get(state.model.order[0]);
  selectWord(adjacentWord(state.model, word.id, delta));
}

function toggleDirection() {
  if (state.sel.index !== null) select(state.sel.index, other(state.sel.dir));
}

function move(dx, dy, dir) {
  select(neighbor(state.model, state.sel.index, dx, dy), dir);
}

// --------------------------------------------------------------------------------- Eingabe
function setLetter(index, letter) {
  if (state.board[index] === letter) return;
  state.board[index] = letter;
  state.authors[index] = letter ? myColor : null;
  state.wrong.delete(index);
  if (state.mode === "multi") state.session?.setCell(index, letter || null);
  else scheduleSave();
  paintAll();
  afterChange();
}

function typeText(text) {
  for (const letter of lettersFromText(text)) {
    const index = state.sel.index;
    if (index === null) return;
    setLetter(index, letter);
    const next = activeWord() ? stepInWord(activeWord(), index, 1) : null;
    if (next !== null) select(next);
  }
}

function backspace() {
  const index = state.sel.index;
  if (index === null) return;
  if (state.board[index]) {
    setLetter(index, "");
    return;
  }
  const previous = activeWord() ? stepInWord(activeWord(), index, -1) : null;
  if (previous !== null) {
    select(previous);
    setLetter(previous, "");
  }
}

function onKeyDown(event) {
  if (!state.model || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  if (document.querySelector("dialog[open]")) return;
  const target = event.target;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable) return;

  const arrows = {
    ArrowLeft: [-1, 0, "across"], ArrowRight: [1, 0, "across"], ArrowUp: [0, -1, "down"], ArrowDown: [0, 1, "down"],
  };
  if (arrows[event.key]) {
    move(...arrows[event.key]);
  } else if (event.key === "Backspace") {
    backspace();
  } else if (event.key === "Delete") {
    if (state.sel.index !== null) setLetter(state.sel.index, "");
  } else if (event.key === "Tab" && (target === document.body || target === els.grid)) {
    jumpWord(event.shiftKey ? -1 : 1);
  } else if ((event.key === " " || event.key === "Enter") && target.tagName !== "BUTTON") {
    toggleDirection();
  } else if (event.key.length === 1 && lettersFromText(event.key).length) {
    typeText(event.key);
  } else {
    return;
  }
  event.preventDefault();
}

function renderKeyboard() {
  els.keyboard.replaceChildren();
  KEY_ROWS.forEach((row, rowIndex) => {
    const rowEl = document.createElement("div");
    rowEl.className = "kb-row";
    for (const key of row) rowEl.append(makeKey(key, key));
    if (rowIndex === 2) {
      rowEl.append(makeKey("⌫", "Backspace", "kb-wide", "Löschen"));
    }
    els.keyboard.append(rowEl);
  });
}

function makeKey(label, value, extraClass = "", ariaLabel = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `kb-key ${extraClass}`.trim();
  button.textContent = label;
  button.dataset.key = value;
  if (ariaLabel) button.setAttribute("aria-label", ariaLabel);
  return button;
}

// ------------------------------------------------------------------------------ Aktionen
function checkSolution() {
  if (state.wrong.size) {
    state.wrong = new Set();
    paintAll();
    renderHelpLock();
    return;
  }
  if (helpBlocked("check")) return;
  const result = checkBoard(state.model, state.board);
  if (!state.model.hasSolution) {
    toast("Für dieses Rätsel gibt es keine Lösung zum Prüfen.");
    return;
  }
  state.wrong = new Set(result.wrong);
  paintAll();
  if (result.solved) toast("Alles richtig!");
  else if (result.wrong.length) toast(`${result.wrong.length} Felder sind falsch (rot markiert).`);
  else toast(`Bisher alles richtig – noch ${result.total - result.filled} Felder offen.`);
}

function giveHint() {
  if (helpBlocked("hint")) return;
  const index = state.sel.index;
  if (index === null || !state.model.hasSolution) return;
  setLetter(index, state.model.cells[index].solution);
  const next = activeWord() ? stepInWord(activeWord(), index, 1) : null;
  if (next !== null) select(next);
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveNow, 250);
}

function saveNow() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  if (state.mode === "single" && state.puzzle) {
    store.set(singleKey(state.puzzle.id), { cells: boardToObject(state.board), ms: Math.round(elapsedMs()) });
  }
}

function legacyRoomBoard(puzzleId, room) {
  if (!puzzleId) return null;
  const prefix = `udeg:${puzzleId}:multi:`;
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix) && sanitizeRoom(key.slice(prefix.length)) === room) return store.get(key);
    }
  } catch {
    return null;
  }
  return null;
}

function migrateLegacySingleBoard(puzzle, model) {
  if (store.get(singleKey(puzzle.id))?.cells) return;
  const legacyIds = [puzzle.id, puzzle.releaseDate?.slice(0, 10)].filter((id, index, ids) => id && ids.indexOf(id) === index);
  for (const id of legacyIds) {
    const legacy = store.get(`udeg:${id}:single`);
    if (!Array.isArray(legacy)) continue;
    const board = boardFromObject(model, legacy);
    store.set(singleKey(puzzle.id), { cells: boardToObject(board) });
    return;
  }
}

function shareLink() {
  const url = roomUrl();
  if (navigator.share) {
    navigator.share({ title: "Um die Ecke geschaut", text: "Komm in meinen Rätselraum:", url }).catch(() => {});
  } else if (navigator.clipboard?.writeText && window.isSecureContext) {
    navigator.clipboard.writeText(url).then(() => toast("Link kopiert."), () => window.prompt("Link kopieren:", url));
  } else {
    window.prompt("Link kopieren:", url);
  }
}

function roomUrl() {
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("room", state.room);
  if (state.puzzle) url.searchParams.set("p", state.puzzle.id);
  return url.toString();
}

function syncUrl() {
  const url = new URL(location.href);
  url.search = "";
  if (state.mode === "multi") {
    url.searchParams.set("room", state.room);
    url.searchParams.set("p", state.puzzle.id);
  }
  history.replaceState(null, "", url);
}

// ----------------------------------------------------------------------------- Mehrspieler
function stopSession() {
  state.session?.stop();
  state.session = null;
  state.players = [];
}

function startSession() {
  stopSession();
  state.board = emptyBoard(state.model);
  state.authors = [];
  state.wrong = new Set();
  state.status = "connecting";
  state.timer = { start: null, finish: null, denied: false };
  // Alte Eingaben nur einmal pro Gerät und Raum übernehmen, sonst kämen sie nach einem Zurücksetzen wieder.
  const migratedKey = `udeg:v2:room-migrated:${state.room}:${state.puzzle.id}`;
  const migrateLegacy = !store.get(migratedKey);
  store.set(migratedKey, true);
  state.session = new RoomSession({
    db,
    room: state.room,
    puzzleId: state.puzzle.id,
    legacyPuzzleId: state.puzzle.releaseDate?.slice(0, 10),
    migrateLegacy,
    playerId,
    color: myColor,
    legacyBoard: legacyRoomBoard(state.puzzle.id, state.room)
      ?? legacyRoomBoard(state.puzzle.releaseDate?.slice(0, 10), state.room),
    onCells: applyRemoteCells,
    onTimer: (timer) => {
      state.timer = timer;
      if (timer.denied && !state.timerDeniedShown) {
        state.timerDeniedShown = true;
        toast("Die gemeinsame Uhr braucht die aktualisierten Firebase-Regeln (siehe README).", 6000);
      }
      renderTimer();
    },
    onPlayers: (players) => {
      state.players = players;
      renderRoomStatus();
      paintAll();
    },
    onStatus: (status) => {
      const was = state.status;
      state.status = status;
      renderRoomStatus();
      if (status === "offline" && was === "online") toast("Verbindung verloren – Eingaben werden nachgeholt.");
      if (status === "online" && was === "offline") toast("Wieder verbunden.");
    },
  });
  state.session.start();
  state.session.setCursor(state.sel.index);
  renderRoomStatus();
  paintAll();
  afterChange();
}

function applyRemoteCells(cells) {
  let changed = false;
  for (const cell of state.model.cells) {
    if (cell.block) continue;
    const entry = cells.get(cell.index);
    const letter = entry && /^[A-Z]$/.test(entry.letter) ? entry.letter : "";
    const author = letter ? entry.color : null;
    if (state.board[cell.index] !== letter || (letter && state.authors[cell.index] !== author)) {
      if (state.board[cell.index] !== letter) state.wrong.delete(cell.index);
      state.board[cell.index] = letter;
      state.authors[cell.index] = author;
      changed = true;
    }
  }
  if (changed) {
    paintAll();
    afterChange();
  }
}

async function setMode(mode) {
  if (mode === state.mode || !state.model) return;
  saveNow();
  if (mode === "multi") {
    if (!db) {
      els.setupDialog.showModal?.();
      renderModeUi();
      return;
    }
    state.room ||= randomRoomCode();
    prefs.room = state.room;
  } else {
    stopSession();
  }
  state.mode = mode;
  prefs.mode = mode;
  savePrefs();
  if (mode === "multi") startSession();
  else loadSingleBoard();
  renderModeUi();
  syncUrl();
}

function joinRoom(name) {
  if (!state.model) return;
  const room = sanitizeRoom(name);
  if (room.length < 3) {
    toast("Der Raumname braucht mindestens 3 Zeichen (Buchstaben, Zahlen, Bindestrich).");
    els.roomInput.value = state.room;
    return;
  }
  state.room = room;
  prefs.room = room;
  savePrefs();
  els.roomInput.value = room;
  startSession();
  syncUrl();
  toast(`Raum „${room}“ beigetreten.`);
}

// ---------------------------------------------------------------------------- Rätsel laden
function loadSingleBoard() {
  const saved = store.get(singleKey(state.puzzle.id));
  state.clock = new ActiveClock(saved?.ms);
  if (saved?.cells) {
    state.board = boardFromObject(state.model, saved.cells);
  } else {
    const legacyId = state.puzzle.releaseDate?.slice(0, 10);
    const legacy = store.get(`udeg:${state.puzzle.id}:single`)
      ?? (legacyId && legacyId !== state.puzzle.id ? store.get(`udeg:${legacyId}:single`) : null);
    state.board = boardFromObject(state.model, legacy);
    if (Array.isArray(legacy)) store.set(singleKey(state.puzzle.id), { cells: boardToObject(state.board) });
  }
  state.authors = [];
  state.wrong = new Set();
  paintAll();
  afterChange();
}

async function showPuzzle(entry) {
  const puzzle = await fetchJson(`${dataBase}${entry.file}`);
  puzzle.id = puzzle.id ?? entry.id;
  const model = buildModel(puzzle);
  migrateLegacySingleBoard(puzzle, model);
  Object.assign(state, { entry, puzzle, model, wrong: new Set(), solvedShown: false });
  document.title = `${puzzle.title ?? "Rätsel"} – Um die Ecke geschaut`;
  renderGrid();
  renderClues();
  renderZoom();
  state.board = emptyBoard(model);
  state.sel = { index: null, dir: "across" };
  if (state.mode === "multi") startSession();
  else loadSingleBoard();
  const first = model.byId.get(model.order[0]);
  if (first) selectWord(first);
  syncUrl();
}

function fillSelect() {
  els.puzzleSelect.replaceChildren();
  for (const entry of state.index.puzzles) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = `${entry.label}${entry.id === state.index.current ? " (aktuell)" : ""}${entry.sample ? " · Beispiel" : ""}`;
    els.puzzleSelect.append(option);
  }
}

// ----------------------------------------------------------------------------- Events
function bindEvents() {
  const dock = document.querySelector(".dock");
  if (window.ResizeObserver) {
    new ResizeObserver(() => document.documentElement.style.setProperty("--dock-h", `${dock.offsetHeight}px`)).observe(dock);
  }
  els.grid.addEventListener("click", (event) => {
    const cell = event.target.closest(".cell:not(.block)");
    if (cell) onCellClick(Number(cell.dataset.index));
  });
  for (const list of [els.acrossClues, els.downClues]) {
    list.addEventListener("click", (event) => {
      const button = event.target.closest(".clue");
      if (!button) return;
      selectWord(state.model.byId.get(button.dataset.word));
    });
  }
  els.keyboard.addEventListener("click", (event) => {
    const key = event.target.closest(".kb-key");
    if (!key || !state.model) return;
    if (key.dataset.key === "Backspace") backspace();
    else typeText(key.dataset.key);
  });
  document.addEventListener("keydown", onKeyDown);
  els.prevClue.addEventListener("click", () => state.model && jumpWord(-1));
  els.nextClue.addEventListener("click", () => state.model && jumpWord(1));
  els.clueText.parentElement.addEventListener("click", (event) => {
    if (!event.target.closest("button")) toggleDirection();
  });
  els.checkBtn.addEventListener("click", checkSolution);
  els.hintBtn.addEventListener("click", giveHint);
  els.zoomBtn.addEventListener("click", () => {
    state.zoom = (state.zoom + 1) % ZOOM_LEVELS.length;
    prefs.zoom = state.zoom;
    savePrefs();
    renderZoom();
    if (state.sel.index !== null) ensureCellVisible(state.sel.index);
  });
  els.kbBtn.addEventListener("click", () => {
    state.keyboard = !state.keyboard;
    prefs.keyboard = state.keyboard;
    savePrefs();
    renderKeyboardToggle();
  });
  for (const button of document.querySelectorAll(".mode-btn")) {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  }
  els.roomJoinBtn.addEventListener("click", () => joinRoom(els.roomInput.value));
  els.roomInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") joinRoom(els.roomInput.value);
  });
  els.roomNewBtn.addEventListener("click", () => joinRoom(randomRoomCode()));
  els.roomShareBtn.addEventListener("click", shareLink);
  els.puzzleSelect.addEventListener("change", async () => {
    const entry = state.index.puzzles.find((p) => p.id === els.puzzleSelect.value);
    if (!entry) return;
    saveNow();
    try {
      await showPuzzle(entry);
    } catch (error) {
      toast(`Rätsel konnte nicht geladen werden: ${error.message}`, 6000);
    }
  });
  els.retryBtn.addEventListener("click", () => location.reload());

  document.addEventListener("visibilitychange", () => {
    renderTimer(); // hält die Stoppuhr beim Verlassen der Seite an
    if (document.visibilityState === "visible") state.session?.reconnect(10_000);
    else saveNow();
  });
  window.addEventListener("online", () => state.session?.reconnect(0));
  window.addEventListener("pagehide", (event) => {
    saveNow();
    if (!event.persisted) stopSession();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && state.mode === "multi" && state.model) startSession();
  });
}

// ------------------------------------------------------------------------------------ Start
async function init() {
  renderKeyboard();
  renderKeyboardToggle();
  bindEvents();

  const wantedRoom = sanitizeRoom(params.get("room") ?? "");
  if (wantedRoom.length >= 3) {
    state.room = wantedRoom;
    prefs.room = wantedRoom;
  } else {
    state.room = sanitizeRoom(prefs.room ?? "");
  }
  state.mode = wantedRoom.length >= 3 || prefs.mode === "multi" ? "multi" : "single";
  if (state.mode === "multi" && !db) state.mode = "single";
  if (state.mode === "multi" && !state.room) state.room = randomRoomCode();
  if (wantedRoom.length >= 3 && !db) els.setupDialog.showModal?.();
  if (state.mode === "multi") {
    prefs.mode = "multi";
    prefs.room = state.room;
    savePrefs();
  }

  state.index = await fetchJson(`${dataBase}index.json`);
  if (!Array.isArray(state.index.puzzles) || state.index.puzzles.length === 0) {
    throw new Error("Es sind noch keine Rätsel vorhanden. Bitte den Sync ausführen (siehe README).");
  }
  fillSelect();
  const byId = (id) => state.index.puzzles.find((p) => p.id === id);
  const entry = byId(params.get("p")) ?? byId(state.index.current) ?? state.index.puzzles[0];
  els.puzzleSelect.value = entry.id;
  renderModeUi();
  await showPuzzle(entry);
  setInterval(renderTimer, 500);
  document.documentElement.dataset.ready = "true";
}

init().catch((error) => {
  els.errorText.textContent = `Fehler beim Laden: ${error.message}`;
  els.errorBox.hidden = false;
});
