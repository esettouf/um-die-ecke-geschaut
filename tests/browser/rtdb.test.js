import { assert, cleanup, eventually, group, hooks, sleep, test } from "./harness.js";
import { RtdbClient, RtdbError, SseParser, applyEvent } from "../../js/rtdb.js";

const BASE = `${location.origin}/__rtdb`;
const unique = () => `t${Math.random().toString(36).slice(2, 10)}`;
const fast = { retryMinMs: 30, retryMaxMs: 150 };

group("applyEvent", () => {
  test("put ersetzt Teilbäume und löscht mit null (leere Eltern verschwinden)", () => {
    let tree = applyEvent(null, { type: "put", path: "/", data: { a: { b: 1 } } });
    tree = applyEvent(tree, { type: "put", path: "/a/c", data: 2 });
    assert.deepEqual(tree, { a: { b: 1, c: 2 } });
    tree = applyEvent(tree, { type: "put", path: "/a/b", data: null });
    tree = applyEvent(tree, { type: "put", path: "/a/c", data: null });
    assert.equal(tree, null);
  });

  test("patch führt zusammen, null löscht, Pfade mit Schrägstrich werden aufgelöst", () => {
    let tree = { cells: { c1: { l: "A" }, c2: { l: "B" } } };
    tree = applyEvent(tree, { type: "patch", path: "/cells", data: { c2: null, c3: { l: "C" } } });
    assert.deepEqual(tree, { cells: { c1: { l: "A" }, c3: { l: "C" } } });
    tree = applyEvent(tree, { type: "patch", path: "/", data: { "players/p1": { c: 1 } } });
    assert.deepEqual(tree.players, { p1: { c: 1 } });
  });

  test("Arrays aus Firebase werden zu Objekten, null-Einträge entfallen", () => {
    const tree = applyEvent(null, { type: "put", path: "/", data: ["x", null, "z"] });
    assert.deepEqual(tree, { 0: "x", 2: "z" });
  });

  test("Ursprünglicher Baum wird nicht verändert", () => {
    const before = { a: { b: 1 } };
    applyEvent(before, { type: "put", path: "/a/b", data: 2 });
    assert.deepEqual(before, { a: { b: 1 } });
  });
});

group("SseParser", () => {
  test("Ereignisse über mehrere Chunks, CRLF, Kommentare und mehrzeilige Daten", () => {
    const parser = new SseParser();
    assert.deepEqual(parser.feed("event: put\nda"), []);
    assert.deepEqual(parser.feed('ta: {"path":"/"}\n\nevent: keep-alive\r\ndata: null\r\n\r\n: kommentar\n\ndata: a\ndata: b\n\n'), [
      { type: "put", data: '{"path":"/"}' },
      { type: "keep-alive", data: "null" },
      { type: "message", data: "a\nb" },
    ]);
  });
});

group("RtdbClient gegen den Mock-Server", () => {
  test("put, patch und remove", async () => {
    await hooks.reset();
    const db = new RtdbClient(BASE);
    const path = `${unique()}/cells`;
    await db.put(`${path}/c1`, { l: "A", c: 1 });
    await db.patch(path, { c2: { l: "B", c: 2 }, c1: null });
    assert.deepEqual(await (await fetch(`${BASE}/${path}.json`)).json(), { c2: { l: "B", c: 2 } });
    await db.remove(path);
    assert.equal(await (await fetch(`${BASE}/${path}.json`)).json(), null);
  });

  test("Ungültige Schlüssel werden mit RtdbError abgelehnt", async () => {
    const db = new RtdbClient(BASE);
    let error;
    try {
      await db.put(`${unique()}/a.b`, 1);
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof RtdbError && error.status === 400, "RtdbError 400 erwartet");
  });

  test("listen liefert Schnappschuss und Änderungen anderer Clients", async () => {
    await hooks.reset();
    const path = `${unique()}/p`;
    const writer = new RtdbClient(BASE);
    await writer.put(`${path}/cells/c1`, { l: "A", c: 0 });
    const reader = new RtdbClient(BASE, fast);
    const trees = [];
    const states = [];
    const handle = reader.listen(path, { onTree: (t) => trees.push(t), onState: (s) => states.push(s) });
    cleanup(() => handle.stop());

    await eventually(() => trees.at(-1)?.cells?.c1?.l === "A", { message: "Schnappschuss fehlt" });
    assert.deepEqual(states.slice(0, 2), ["connecting", "online"]);
    await writer.patch(`${path}/cells`, { c2: { l: "B", c: 1 } });
    await eventually(() => trees.at(-1)?.cells?.c2?.l === "B", { message: "patch kam nicht an" });
    await writer.put(`${path}/cells/c1`, null);
    await eventually(() => trees.at(-1)?.cells?.c1 === undefined, { message: "Löschen kam nicht an" });
  });

  test("Nach Verbindungsabbruch wird neu verbunden und Verpasstes nachgeholt", async () => {
    await hooks.reset();
    const path = `${unique()}/p`;
    const writer = new RtdbClient(BASE);
    const reader = new RtdbClient(BASE, fast);
    const trees = [];
    const states = [];
    const handle = reader.listen(path, { onTree: (t) => trees.push(t), onState: (s) => states.push(s) });
    cleanup(() => handle.stop());
    await eventually(() => states.includes("online"));

    await hooks.dropStreams();
    await writer.put(`${path}/x`, "während der Trennung");
    await eventually(() => trees.at(-1)?.x === "während der Trennung", { message: "Nachholen fehlgeschlagen" });
    assert.ok(states.includes("offline"), `Zustände: ${states}`);
    assert.equal(states.at(-1), "online");
  });

  test("stop beendet den Stream und verhindert weiteres Verbinden", async () => {
    await hooks.reset();
    const reader = new RtdbClient(BASE, fast);
    const handle = reader.listen(`${unique()}/p`, { onTree() {} });
    await eventually(async () => (await hooks.streams()) === 1, { message: "Stream nicht offen" });
    handle.stop();
    await eventually(async () => (await hooks.streams()) === 0, { message: "Stream nicht geschlossen" });
    await sleep(250);
    assert.equal(await hooks.streams(), 0);
  });

  test("HTTP 403 meldet denied und versucht es nicht endlos", async () => {
    let calls = 0;
    const db = new RtdbClient(BASE, { ...fast, fetch: async () => (calls += 1, new Response("", { status: 403 })) });
    const states = [];
    const handle = db.listen("x/y", { onTree() {}, onState: (s) => states.push(s) });
    cleanup(() => handle.stop());
    await eventually(() => states.includes("denied"));
    await sleep(200);
    assert.equal(calls, 1);
  });

  test("Server-Fehler führen zu offline und Wiederholung mit Pause", async () => {
    let calls = 0;
    const db = new RtdbClient(BASE, { ...fast, fetch: async () => (calls += 1, new Response("", { status: 500 })) });
    const states = [];
    const handle = db.listen("x/y", { onTree() {}, onState: (s) => states.push(s) });
    cleanup(() => handle.stop());
    await eventually(() => calls >= 3, { message: "keine Wiederholungen" });
    assert.ok(states.includes("offline"));
    assert.ok(calls < 40, `zu viele Versuche: ${calls}`);
  });

  test("Stiller Stream (kein keep-alive) wird per Watchdog neu aufgebaut", async () => {
    let calls = 0;
    const encoder = new TextEncoder();
    const silent = async (_url, init) => {
      calls += 1;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: put\ndata: {"path":"/","data":null}\n\n'));
          init.signal.addEventListener("abort", () => controller.error(new DOMException("abort", "AbortError")));
        },
      });
      return new Response(body, { status: 200 });
    };
    const db = new RtdbClient(BASE, { ...fast, keepAliveTimeoutMs: 120, fetch: silent });
    const handle = db.listen("x/y", { onTree() {} });
    cleanup(() => handle.stop());
    await eventually(() => calls >= 3, { message: `nur ${calls} Verbindungsversuche` });
  });

  test("reconnect() verbindet sofort neu, wenn länger nichts ankam", async () => {
    await hooks.reset();
    const db = new RtdbClient(BASE, { retryMinMs: 5000, retryMaxMs: 5000 });
    const states = [];
    const handle = db.listen(`${unique()}/p`, { onTree() {}, onState: (s) => states.push(s) });
    cleanup(() => handle.stop());
    await eventually(() => states.includes("online"));
    await sleep(60);
    handle.reconnect(10_000); // erst kürzlich Daten: nichts passiert
    await sleep(100);
    assert.deepEqual(states, ["connecting", "online"]);
    handle.reconnect(0);
    await eventually(() => states.filter((s) => s === "online").length === 2, { message: `Zustände: ${states}` });
  });
});
