import { assert, cleanup, eventually, group, hooks, sleep, test } from "./harness.js";
import { RtdbClient, RtdbError } from "../../js/rtdb.js";
import { PLAYER_COLORS, RoomSession, colorForPlayer, randomPlayerId, randomRoomCode, sanitizeRoom } from "../../js/room.js";

const BASE = `${location.origin}/__rtdb`;
const unique = () => `r${Math.random().toString(36).slice(2, 10)}`;
const fast = { retryMinMs: 30, retryMaxMs: 150 };

/** Startet einen "Spieler" (eigene Sitzung wie ein eigenes Gerät) und merkt sich, was er sieht. */
function player(room, id, { color = 0, db = new RtdbClient(BASE, fast), puzzleId = "p1", legacyPuzzleId, legacyBoard, pollMs } = {}) {
  const seen = { players: [], statuses: [], timer: { start: null, finish: null, denied: false } };
  const session = new RoomSession({
    db, room, puzzleId, legacyPuzzleId, playerId: id, color, legacyBoard, pollMs,
    onPlayers: (players) => (seen.players = players),
    onStatus: (status) => seen.statuses.push(status),
    onTimer: (timer) => (seen.timer = timer),
  });
  session.start();
  cleanup(() => session.stop());
  const letters = () => [...session.cells].map(([i, v]) => `${i}${v.letter}`).sort().join(",");
  return { session, seen, letters };
}

group("Raumnamen", () => {
  test("sanitizeRoom macht Eingaben zu sicheren Schlüsseln", () => {
    assert.equal(sanitizeRoom("Familie Sonntag!"), "familie-sonntag");
    assert.equal(sanitizeRoom("Ärger & Öl"), "aerger-oel");
    assert.equal(sanitizeRoom("  a.b/c#d$e[f]  "), "abcdef");
    assert.equal(sanitizeRoom("a---b"), "a-b");
    assert.equal(sanitizeRoom("x".repeat(50)).length, 32);
    assert.equal(sanitizeRoom(null), "");
  });

  test("Zufällige Codes und IDs", () => {
    assert.ok(/^[a-z2-9]{6}$/.test(randomRoomCode()));
    assert.ok(/^[0-9a-f]{12}$/.test(randomPlayerId()));
    assert.ok(colorForPlayer("abc") < PLAYER_COLORS.length);
    assert.equal(colorForPlayer("abc"), colorForPlayer("abc"));
  });
});

group("Mehrspieler: Felder", () => {
  test("Buchstaben von Spieler A erscheinen bei Spieler B", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb", { color: 1 });
    a.session.setCell(3, "K");
    a.session.setCell(4, "A");
    await eventually(() => b.letters() === "3K,4A", { message: `B sieht: ${b.letters()}` });
    assert.equal(b.session.cells.get(3).color, 0);
  });

  test("Wer später beitritt, sieht die bereits eingetragenen Buchstaben", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    a.session.setCell(1, "X");
    a.session.setCell(2, "Y");
    await eventually(async () => Object.keys((await hooks.dump())?.rooms?.[room]?.p1?.cells ?? {}).length === 2);
    const late = player(room, "ccc", { color: 2 });
    await eventually(() => late.letters() === "1X,2Y", { message: `Nachzügler sieht: ${late.letters()}` });
  });

  test("Alte Firebase-Bretter werden migriert und nicht gelöscht", async () => {
    await hooks.reset();
    const room = unique();
    const db = new RtdbClient(BASE);
    await db.put(`rooms/${room}/puzzles/p1`, ["A", "B", "", "C"]);
    const migrated = player(room, "aaa");
    await eventually(() => migrated.letters() === "0A,1B,3C", { message: `Brett: ${migrated.letters()}` });
    assert.deepEqual(await db.get(`rooms/${room}/puzzles/p1`), { 0: "A", 1: "B", 2: "", 3: "C" });
    assert.deepEqual(await db.get(`rooms/${room}/p1/cells`), {
      c0: { l: "A", c: 0 }, c1: { l: "B", c: 0 }, c3: { l: "C", c: 0 },
    });
  });

  test("Alte Firebase-Bretter mit UTC-Rätsel-ID werden übernommen", async () => {
    await hooks.reset();
    const room = unique();
    const db = new RtdbClient(BASE);
    await db.put(`rooms/${room}/puzzles/2026-11-10`, ["A", "B"]);
    const migrated = player(room, "aaa", { puzzleId: "2026-11-11", legacyPuzzleId: "2026-11-10" });
    await eventually(() => migrated.letters() === "0A,1B", { message: `Brett: ${migrated.letters()}` });
    assert.deepEqual(await db.get(`rooms/${room}/puzzles/2026-11-10`), { 0: "A", 1: "B" });
  });

  test("Alte lokale Raum-Eingaben werden mit dem aktuellen Raum zusammengeführt", async () => {
    await hooks.reset();
    const room = unique();
    const legacy = ["A", "", "C"];
    const migrated = player(room, "aaa", { legacyBoard: legacy });
    await eventually(() => migrated.letters() === "0A,2C", { message: `Brett: ${migrated.letters()}` });
    assert.deepEqual(legacy, ["A", "", "C"]);
    assert.deepEqual(await new RtdbClient(BASE).get(`rooms/${room}/p1/cells`), {
      c0: { l: "A", c: 0 }, c2: { l: "C", c: 0 },
    });
  });

  test("Gleichzeitiges Tippen überschreibt sich nicht (Feld für Feld)", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb", { color: 1 });
    await eventually(() => a.seen.statuses.includes("online") && b.seen.statuses.includes("online"));
    for (let i = 0; i < 10; i += 1) {
      a.session.setCell(i, "A");
      b.session.setCell(20 + i, "B");
    }
    const expected = [...Array(10).keys()].flatMap((i) => [`${i}A`, `${20 + i}B`]).sort().join(",");
    await eventually(() => a.letters() === expected && b.letters() === expected, {
      message: `A: ${a.letters()} | B: ${b.letters()}`,
    });
  });

  test("Schnelles Überschreiben desselben Felds endet bei allen im selben Zustand", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb", { color: 1 });
    await eventually(() => a.seen.statuses.includes("online") && b.seen.statuses.includes("online"));
    for (const letter of ["A", "B", "C", "D", "E"]) a.session.setCell(7, letter);
    await eventually(() => b.letters() === "7E", { message: `B: ${b.letters()}` });
    await sleep(1800); // Schutzzeit für lokale Werte abwarten, dann darf nichts mehr kippen
    a.session.setCell(8, "Z"); // löst eine erneute Zusammenführung aus
    await eventually(() => a.letters() === "7E,8Z" && b.letters() === "7E,8Z", { message: `A: ${a.letters()} | B: ${b.letters()}` });
  });

  test("Löschen (null) wird übertragen", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb");
    a.session.setCell(5, "Q");
    await eventually(() => b.letters() === "5Q");
    a.session.setCell(5, null);
    await eventually(() => b.letters() === "", { message: `B sieht: ${b.letters()}` });
  });

  test("Räume und Rätsel sind voneinander getrennt", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const other = player(unique(), "bbb");
    const otherPuzzle = player(room, "ccc", { puzzleId: "p2" });
    a.session.setCell(1, "A");
    await eventually(async () => (await hooks.dump())?.rooms?.[room]?.p1?.cells?.c1);
    await sleep(200);
    assert.equal(other.letters(), "");
    assert.equal(otherPuzzle.letters(), "");
  });

  test("Ungültige Einträge im Raum werden ignoriert", async () => {
    await hooks.reset();
    const room = unique();
    const db = new RtdbClient(BASE);
    await db.patch(`rooms/${room}/p1/cells`, { c1: { l: "AB", c: 0 }, x9: { l: "Q" }, c2: { l: "Z", c: 3 }, c3: "kaputt" });
    const a = player(room, "aaa");
    await eventually(() => a.letters() === "2Z", { message: `A sieht: ${a.letters()}` });
  });
});

group("Mehrspieler: Uhr", () => {
  test("Start beim ersten Buchstaben, Ende beim Lösen, Fortsetzen bei Änderung – für alle gleich", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb", { color: 1 });
    await eventually(() => a.session.hasTree && b.session.hasTree);

    a.session.syncTimer({ started: false, solved: false });
    await sleep(150);
    assert.equal(b.seen.timer.start, null, "ohne Buchstaben läuft keine Uhr");

    a.session.syncTimer({ started: true, solved: false });
    await eventually(() => a.seen.timer.start > 0 && b.seen.timer.start === a.seen.timer.start, {
      message: `A: ${JSON.stringify(a.seen.timer)} B: ${JSON.stringify(b.seen.timer)}`,
    });
    const { start } = a.seen.timer;

    b.session.syncTimer({ started: true, solved: false }); // der Nachzügler startet nichts neu
    await sleep(200);
    assert.equal(a.seen.timer.start, start);
    assert.equal(b.seen.timer.start, start);

    b.session.syncTimer({ started: true, solved: true });
    await eventually(() => a.seen.timer.finish >= start && b.seen.timer.finish === a.seen.timer.finish, {
      message: `A: ${JSON.stringify(a.seen.timer)} B: ${JSON.stringify(b.seen.timer)}`,
    });

    a.session.syncTimer({ started: true, solved: false }); // Änderung nach dem Lösen: die Uhr läuft weiter
    await eventually(() => a.seen.timer.finish === null && b.seen.timer.finish === null, {
      message: `A: ${JSON.stringify(a.seen.timer)} B: ${JSON.stringify(b.seen.timer)}`,
    });
    assert.equal(b.seen.timer.start, start);
  });

  test("Wer später beitritt, bekommt Start und Ende des Raums", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    await eventually(() => a.session.hasTree);
    a.session.syncTimer({ started: true, solved: false });
    await eventually(() => a.seen.timer.start > 0);
    a.session.syncTimer({ started: true, solved: true });
    await eventually(() => a.seen.timer.finish > 0);

    const late = player(room, "ccc", { color: 2 });
    await eventually(() => late.seen.timer.finish === a.seen.timer.finish, { message: JSON.stringify(late.seen.timer) });
    assert.equal(late.seen.timer.start, a.seen.timer.start);
    assert.ok(Math.abs(late.session.serverNow() - Date.now()) < 5_000);
  });

  test("Ältere Firebase-Regeln ohne Uhr-Knoten: Uhr meldet denied, der Rest läuft weiter", async () => {
    const denied = {
      listen: (path, { onTree, onState }) => {
        onState("online");
        onTree(null);
        return { stop() {}, reconnect() {} };
      },
      get: async () => null,
      put: async () => {
        throw new RtdbError(401, "Permission denied");
      },
      patch: async () => {},
      remove: async () => {},
    };
    const a = player(unique(), "aaa", { db: denied });
    a.session.syncTimer({ started: true, solved: false });
    await eventually(() => a.seen.timer.denied, { message: JSON.stringify(a.seen.timer) });
    a.session.setCell(1, "A");
    await sleep(100);
    assert.equal(a.letters(), "1A");
  });
});

group("Mehrspieler: Verbindung", () => {
  test("Eingaben während der Trennung werden nachgeholt", async () => {
    await hooks.reset();
    const room = unique();
    const gate = { offline: false };
    const flaky = new RtdbClient(BASE, {
      ...fast,
      fetch: (url, init) => (gate.offline ? Promise.reject(new TypeError("offline")) : fetch(url, init)),
    });
    const a = player(room, "aaa", { db: flaky });
    const b = player(room, "bbb", { color: 1 });
    await eventually(() => a.seen.statuses.includes("online"));

    gate.offline = true;
    await hooks.dropStreams();
    a.session.setCell(3, "X");
    await eventually(() => a.seen.statuses.includes("offline"), { message: `Status A: ${a.seen.statuses}` });
    assert.equal(b.letters(), "", "B darf noch nichts sehen");

    gate.offline = false;
    await eventually(() => b.letters() === "3X", { timeout: 8000, message: `B sieht: ${b.letters()}` });
    await eventually(() => a.seen.statuses.at(-1) === "online", { message: `Status A: ${a.seen.statuses}` });
    assert.equal(a.letters(), "3X");
  });

  test("Bei blockiertem Live-Stream bleiben eigene Buchstaben, fremde kommen per Abfrage", async () => {
    const cells = {}; // "Server": der Stream meldet nach dem ersten Stand nie wieder etwas
    const stalled = {
      listen: (path, { onTree, onState }) => {
        onState("online");
        onTree(null);
        return { stop() {}, reconnect() {} };
      },
      get: async () => ({ cells: structuredClone(cells) }),
      put: async () => {},
      patch: async (path, body) => void Object.assign(cells, body),
      remove: async () => {},
    };
    const a = player(unique(), "aaa", { db: stalled, pollMs: 100 });
    a.session.setCell(4, "K");
    await sleep(2500); // länger als die Schutzzeit nach dem Senden
    assert.equal(a.letters(), "4K");
    cells.c9 = { l: "Q", c: 2 };
    await eventually(() => a.letters() === "4K,9Q", { message: `A sieht: ${a.letters()}` });
  });

  test("Nach Neuverbindung sieht B auch, was A währenddessen getippt hat", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa");
    const b = player(room, "bbb", { color: 1 });
    await eventually(() => b.seen.statuses.includes("online"));
    await hooks.dropStreams();
    a.session.setCell(9, "M");
    await eventually(() => b.letters() === "9M", { timeout: 6000, message: `B sieht: ${b.letters()}` });
  });
});

group("Mehrspieler: Mitspieler", () => {
  test("Spieler sehen einander samt Cursor, Abmeldung entfernt sie", async () => {
    await hooks.reset();
    const room = unique();
    const a = player(room, "aaa", { color: 0 });
    const b = player(room, "bbb", { color: 3 });
    await eventually(() => a.seen.players.length === 1 && b.seen.players.length === 1, {
      message: `A: ${JSON.stringify(a.seen.players)} B: ${JSON.stringify(b.seen.players)}`,
    });
    assert.equal(a.seen.players[0].id, "bbb");
    assert.equal(a.seen.players[0].color, 3);

    b.session.setCursor(12);
    await eventually(() => a.seen.players[0]?.cursor === 12, { message: `Cursor: ${a.seen.players[0]?.cursor}` });

    b.session.stop();
    await eventually(() => a.seen.players.length === 0, { message: "B wurde nicht entfernt" });
  });

  test("Alte Einträge verstorbener Sitzungen werden nicht als online gezeigt", async () => {
    await hooks.reset();
    const room = unique();
    const db = new RtdbClient(BASE);
    await db.put(`rooms/${room}/p1/players/ghost`, { c: 1, s: 4, t: Date.now() - 5 * 60_000 });
    await db.put(`rooms/${room}/p1/players/fresh`, { c: 2, s: 6, t: { ".sv": "timestamp" } });
    const a = player(room, "aaa");
    await eventually(() => a.seen.players.some((p) => p.id === "fresh"), { message: "frischer Spieler fehlt" });
    await sleep(300);
    assert.deepEqual(a.seen.players.map((p) => p.id), ["fresh"]);
  });
});
