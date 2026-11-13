// Mehrspieler-Sitzung auf Basis von RtdbClient.
//
// Datenmodell (pro Raum und Rätsel):  rooms/<raum>/<rätsel>/
//   cells/c<index>  = { l: "A", c: <Spielerfarbe> }   ein Eintrag pro Feld
//   players/<id>    = { c: <Farbe>, s: <Cursor-Feld oder -1>, t: <Server-Zeit> }
//   timer           = { s: <Server-Zeit des ersten Buchstabens>, f: <Server-Zeit des Lösens> }
// Geschrieben wird immer nur das einzelne Feld (kein Überschreiben des ganzen Bretts),
// damit gleichzeitiges Tippen mehrerer Spieler sich nicht gegenseitig löscht.

import { applyEvent } from "./rtdb.js";

export const PLAYER_COLORS = [
  "#d9480f", "#1c7ed6", "#2f9e44", "#9c36b5", "#c2255c", "#0c8599", "#e67700", "#5f3dc4",
];

const HEARTBEAT_MS = 12_000;
const PLAYER_TTL_MS = 40_000;
const GUARD_MS = 1_500;
const FLUSH_DELAY_MS = 40;
const CURSOR_THROTTLE_MS = 300;
const POLL_MS = 5_000;
const ROOM_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const SERVER_TIME = { ".sv": "timestamp" };

/** Raumname -> sicherer Firebase-Schlüssel (a-z, 0-9, -, _). */
export function sanitizeRoom(input) {
  return String(input ?? "")
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
}

export function randomRoomCode(length = 6) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => ROOM_ALPHABET[byte % ROOM_ALPHABET.length]).join("");
}

export function randomPlayerId() {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const colorForPlayer = (playerId) =>
  [...String(playerId)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % PLAYER_COLORS.length;

function parseCells(raw) {
  const cells = new Map();
  for (const [key, value] of Object.entries(raw ?? {})) {
    const match = /^c(\d+)$/.exec(key);
    const letter = value?.l;
    if (!match || typeof letter !== "string" || letter.length !== 1) continue;
    cells.set(Number(match[1]), { letter, color: Number.isInteger(value.c) ? value.c : 0 });
  }
  return cells;
}

function sameCells(a, b) {
  if (a.size !== b.size) return false;
  for (const [index, value] of a) {
    const other = b.get(index);
    if (!other || other.letter !== value.letter || other.color !== value.color) return false;
  }
  return true;
}

const samePlayers = (a, b) =>
  a.length === b.length && a.every((p, i) => p.id === b[i].id && p.color === b[i].color && p.cursor === b[i].cursor);

export class RoomSession {
  /**
   * @param {object} options
   * @param {import("./rtdb.js").RtdbClient} options.db
   * @param {string} options.room  bereits bereinigter Raumname
   * @param {string} options.puzzleId
   * @param {string} options.playerId
   * @param {number} options.color  Index in PLAYER_COLORS
   * @param {(cells: Map<number, {letter: string, color: number}>) => void} [options.onCells]
   * @param {(players: Array<{id: string, color: number, cursor: number|null}>) => void} [options.onPlayers]
   * @param {(status: "connecting"|"online"|"offline"|"denied") => void} [options.onStatus]
   * @param {(timer: {start: number|null, finish: number|null, denied: boolean}) => void} [options.onTimer]  Serverzeiten in ms
   */
  constructor({ db, room, puzzleId, legacyPuzzleId, migrateLegacy = true, playerId, color, legacyBoard, onCells, onPlayers, onStatus, onTimer, now, pollMs = POLL_MS }) {
    this.db = db;
    this.migrateLegacy = migrateLegacy;
    this.pollMs = pollMs;
    this.base = `rooms/${room}/${puzzleId}`;
    this.legacyBases = [...new Set([puzzleId, legacyPuzzleId].filter(Boolean))]
      .map((id) => `rooms/${room}/puzzles/${id}`);
    this.legacyBoard = legacyBoard;
    this.playerId = playerId;
    this.color = color;
    this.onCells = onCells ?? (() => {});
    this.onPlayers = onPlayers ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.onTimer = onTimer ?? (() => {});
    this.now = now ?? (() => Date.now());

    this.cells = new Map(); // Anzeige: Feld -> {letter, color}
    this.players = [];
    this.timer = { start: null, finish: null, denied: false };
    this.timerBusy = new Set();
    this.status = "connecting";

    this.tree = {};
    this.treeVersion = 0; // zählt Stream-Ereignisse und eigene Schreibvorgänge
    this.lastPoll = -Infinity;
    this.pending = new Map(); // noch nicht gesendete Änderungen
    this.guard = new Map(); // Feld -> Zeitpunkt bis zu dem lokale Werte Vorrang haben
    this.flushing = false;
    this.failures = 0;
    this.streamState = "connecting";
    this.writeFailed = false;
    this.cursor = null;
    this.clockOffset = undefined;
    this.ignoredOwnTime = null;
    this.hasTree = false;
    this.timers = new Set();
    this.stopped = false;
  }

  start() {
    this.listener = this.db.listen(this.base, {
      onTree: (tree) => {
        this.treeVersion += 1;
        this.#onTree(tree);
      },
      onState: (state) => {
        this.streamState = state;
        if (state === "online") {
          this.#heartbeat();
          this.#scheduleFlush(0);
        }
        this.#publishStatus();
      },
    });
    this.#every(HEARTBEAT_MS, () => this.#heartbeat());
    this.#every(5_000, () => this.#refreshPlayers());
    this.#every(this.pollMs, () => this.#poll());
  }

  stop() {
    // Letzter Sendeversuch für noch nicht gesendete Eingaben, bevor die Seite oder der Raum geschlossen wird.
    if (this.pending.size) this.db.patch(`${this.base}/cells`, this.#cellsBody(this.pending), { keepalive: true }).catch(() => {});
    this.stopped = true;
    for (const timer of this.timers) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    this.listener?.stop();
    this.db.remove(`${this.base}/players/${this.playerId}`, { keepalive: true }).catch(() => {});
  }

  reconnect(idleMs) {
    this.listener?.reconnect(idleMs);
  }

  /** letter: "A".."Z" oder null/"" zum Löschen. */
  setCell(index, letter) {
    const value = letter ? { letter, color: this.color } : null;
    if (value) this.cells.set(index, value);
    else this.cells.delete(index);
    this.pending.set(index, value);
    this.guard.set(index, Infinity);
    this.#scheduleFlush(FLUSH_DELAY_MS);
  }

  setCursor(index) {
    if (index === this.cursor) return;
    this.cursor = index;
    if (this.cursorTimer) return;
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null;
      this.#heartbeat();
    }, CURSOR_THROTTLE_MS);
    this.timers.add(this.cursorTimer);
  }

  /** Geschätzte Serverzeit in ms. */
  serverNow() {
    return this.now() + (this.clockOffset ?? 0);
  }

  /** Gemeinsame Stoppuhr: läuft ab dem ersten Buchstaben, hält beim Lösen an und läuft bei einer Änderung weiter. */
  syncTimer({ started, solved }) {
    this.timerWish = { started, solved };
    if (!this.hasTree || this.stopped || this.timer.denied) return;
    const { start, finish } = this.timer;
    if (started && start === null) this.#writeTimer("s", SERVER_TIME);
    else if (start !== null && solved && finish === null) this.#writeTimer("f", SERVER_TIME);
    else if (!solved && finish !== null) this.#writeTimer("f", null);
  }

  // ------------------------------------------------------------------ intern
  #every(ms, callback) {
    this.timers.add(setInterval(callback, ms));
  }

  #publishStatus() {
    const reachable = this.streamState === "online" || this.now() - this.lastPoll < 2 * this.pollMs; // Abfrage ersetzt einen blockierten Stream
    const status =
      this.streamState === "denied" ? "denied" : !reachable ? this.streamState : this.writeFailed ? "offline" : "online";
    if (status !== this.status) {
      this.status = status;
      this.onStatus(status);
    }
  }

  #onTree(tree) {
    this.tree = tree ?? {};
    if (!this.hasTree) {
      this.hasTree = true;
      const own = this.tree.players?.[this.playerId];
      this.ignoredOwnTime = Number.isFinite(own?.t) ? own.t : null; // Rest einer früheren Sitzung
    }
    this.#publishTimer(); // vor den Feldern, damit die App beim Lösen den aktuellen Stand der Uhr kennt
    this.#mergeCells();
    this.#refreshPlayers();
    if (this.migrateLegacy && !this.legacyMigrationStarted) {
      this.legacyMigrationStarted = true;
      this.#migrateLegacyBoard();
    }
  }

  async #migrateLegacyBoard() {
    const legacy = {};
    for (const path of this.legacyBases) {
      try {
        const remote = await this.db.get(path);
        if (Array.isArray(remote) || (remote && typeof remote === "object")) {
          for (const [index, letter] of Object.entries(remote)) {
            if (/^\d+$/.test(index) && typeof letter === "string" && /^[A-Z]$/.test(letter)) {
              legacy[`c${index}`] = { l: letter, c: 0 };
            }
          }
        }
      } catch {
        // Older database rules may deny the legacy path; current room data remains usable.
      }
    }
    if (Array.isArray(this.legacyBoard)) {
      for (const [index, letter] of this.legacyBoard.entries()) {
        if (typeof letter === "string" && /^[A-Z]$/.test(letter)) {
          legacy[`c${index}`] ??= { l: letter, c: this.color };
        }
      }
    }
    if (!Object.keys(legacy).length || this.stopped) return;
    try {
      const current = await this.db.get(`${this.base}/cells`) ?? {};
      const missing = Object.fromEntries(Object.entries(legacy).filter(([key]) => current[key] == null));
      if (Object.keys(missing).length) await this.db.patch(`${this.base}/cells`, missing);
    } catch {
      // Keep the original data untouched if migration is unavailable.
    }
  }

  #mergeCells() {
    const next = parseCells(this.tree.cells);
    const time = this.now();
    for (const [index, until] of this.guard) {
      if (until <= time && !this.pending.has(index)) this.guard.delete(index);
    }
    for (const index of new Set([...this.pending.keys(), ...this.guard.keys()])) {
      const local = this.cells.get(index);
      if (local) next.set(index, local);
      else next.delete(index);
    }
    if (!sameCells(this.cells, next)) {
      this.cells = next;
      this.onCells(next);
    }
    this.#armGuardTimer();
  }

  /** Nach Ablauf der Schutzzeit erneut zusammenführen, sonst bliebe ein veränderter Fremdwert unsichtbar. */
  #armGuardTimer() {
    const expiries = [...this.guard.values()].filter(Number.isFinite);
    clearTimeout(this.guardTimer);
    this.timers.delete(this.guardTimer);
    if (this.stopped || expiries.length === 0) return;
    this.guardTimer = setTimeout(() => this.#mergeCells(), Math.max(0, Math.min(...expiries) - this.now()) + 20);
    this.timers.add(this.guardTimer);
  }

  #scheduleFlush(delay) {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.#flush(), delay);
    this.timers.add(this.flushTimer);
  }

  async #flush() {
    if (this.stopped || this.flushing || this.pending.size === 0) return;
    this.flushing = true;
    const batch = this.pending;
    this.pending = new Map();
    try {
      const body = this.#cellsBody(batch);
      this.inflight = this.db.patch(`${this.base}/cells`, body);
      await this.inflight;
      this.#writeThrough("patch", "/cells", body);
      const until = this.now() + GUARD_MS;
      for (const index of batch.keys()) if (!this.pending.has(index)) this.guard.set(index, until);
      this.failures = 0;
      this.writeFailed = false;
      this.#armGuardTimer();
    } catch {
      for (const [index, value] of batch) if (!this.pending.has(index)) this.pending.set(index, value);
      this.failures += 1;
      this.writeFailed = true;
      this.#scheduleFlush(Math.min(10_000, 1_000 * 2 ** this.failures));
    }
    this.flushing = false;
    this.#publishStatus();
    if (!this.writeFailed && this.pending.size) this.#scheduleFlush(0);
  }

  /** Bestätigte eigene Schreibvorgänge gelten sofort als Serverstand, auch wenn der Stream sie nicht (rechtzeitig) meldet. */
  #writeThrough(type, path, data) {
    this.tree = applyEvent(this.tree, { type, path, data }) ?? {};
    this.treeVersion += 1;
  }

  /** Sicherheitsnetz für Netze, die den Live-Stream blockieren oder zwischenspeichern. */
  async #poll() {
    const version = this.treeVersion;
    try {
      const remote = await this.db.get(this.base);
      if (this.stopped) return;
      this.lastPoll = this.now();
      if (version === this.treeVersion) this.#onTree(remote); // sonst war der Stream schneller
      this.#publishStatus();
    } catch {
      // Kein Netz: der Stream-Status meldet es
    }
  }

  #publishTimer() {
    if (this.stopped) return;
    const { s, f } = this.tree.timer ?? {};
    const start = Number.isFinite(s) ? s : null;
    const finish = Number.isFinite(f) ? f : null;
    if (start === this.timer.start && finish === this.timer.finish) return;
    this.timer = { ...this.timer, start, finish };
    this.onTimer(this.timer);
  }

  async #writeTimer(key, value) {
    if (this.timerBusy.has(key)) return;
    this.timerBusy.add(key);
    const path = `${this.base}/timer/${key}`;
    try {
      if (value === null) await this.db.remove(path);
      else await this.db.put(path, value);
      // Der Server hat den Zeitstempel gesetzt; zurückgelesen gilt er sofort, auch wenn der Stream ihn erst später meldet.
      this.#writeThrough("put", `/timer/${key}`, value === null ? null : await this.db.get(path));
      this.#publishTimer();
      if (key === "s" && this.timerWish) this.syncTimer(this.timerWish); // war das Rätsel schon gelöst, fehlt noch das Ende
    } catch (error) {
      if (!this.stopped && (error?.status === 401 || error?.status === 403)) {
        this.timer = { ...this.timer, denied: true }; // ältere Firebase-Regeln kennen den Knoten "timer" nicht
        this.onTimer(this.timer);
      }
    }
    this.timerBusy.delete(key);
  }

  #cellsBody(batch) {
    const body = {};
    for (const [index, value] of batch) body[`c${index}`] = value ? { l: value.letter, c: value.color } : null;
    return body;
  }

  #heartbeat() {
    if (this.stopped) return;
    this.db
      .put(`${this.base}/players/${this.playerId}`, { c: this.color, s: this.cursor ?? -1, t: { ".sv": "timestamp" } })
      .catch(() => {});
  }

  #refreshPlayers() {
    if (!this.hasTree) return;
    const records = this.tree.players ?? {};
    const own = records[this.playerId];
    if (Number.isFinite(own?.t) && own.t !== this.ignoredOwnTime && own.t !== this.lastOwnTime) {
      this.lastOwnTime = own.t;
      this.clockOffset = own.t - this.now(); // Serverzeit - Gerätezeit
    }

    const serverNow = this.now() + (this.clockOffset ?? 0);
    const list = [];
    for (const [id, record] of Object.entries(records)) {
      if (id === this.playerId || !Number.isFinite(record?.t)) continue;
      if (this.clockOffset !== undefined && serverNow - record.t > PLAYER_TTL_MS) continue;
      list.push({
        id,
        color: Number.isInteger(record.c) ? record.c : 0,
        cursor: Number.isInteger(record.s) && record.s >= 0 ? record.s : null,
      });
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    if (!samePlayers(this.players, list)) {
      this.players = list;
      this.onPlayers(list);
    }
  }
}
