import { assert, cleanup, eventually, group, hooks, sleep, test } from "./harness.js";

const DATA = "tests/fixtures/data/";
const SOLUTION = "KATZE.." + ".U..I.." + "ATLASOB" + "TOR..FA" + ".....ED" + ".....N."; // 7 x 6, Index = y * 7 + x
const rand = () => Math.random().toString(36).slice(2, 8);

class App {
  constructor(frame) {
    this.frame = frame;
    this.win = frame.contentWindow;
    this.doc = frame.contentDocument;
  }

  $(selector) {
    return this.doc.querySelector(selector);
  }

  $$(selector) {
    return [...this.doc.querySelectorAll(selector)];
  }

  key(key, init = {}) {
    this.doc.body.dispatchEvent(new this.win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  }

  type(text) {
    for (const character of text) this.key(character);
  }

  click(selector) {
    this.$(selector).click();
  }

  cell(index) {
    return this.$(`.cell[data-index="${index}"]`);
  }

  clickCell(index) {
    this.cell(index).click();
  }

  /** Alle Buchstabenfelder als String, leere als "·". */
  get letters() {
    return this.$$(".cell:not(.block)").map((cell) => cell.querySelector(".ch").textContent || "·").join("");
  }

  get selected() {
    const cell = this.$(".cell.is-selected");
    return cell ? Number(cell.dataset.index) : null;
  }

  get clue() {
    return `${this.$("#clueTag").textContent}: ${this.$("#clueText").textContent}`;
  }

  get progress() {
    return this.$("#progressText").textContent;
  }

  get toastText() {
    return this.$("#toast").hidden ? "" : this.$("#toast").textContent;
  }

  get mode() {
    return this.$('.mode-btn[aria-pressed="true"]').dataset.mode;
  }

  color(selector) {
    return this.win.getComputedStyle(this.$(selector)).color;
  }
}

async function openApp({ room, pid = `p${rand()}`, width = 1000, height = 800, data = DATA, search = {}, keepStorage = false, expectError = false } = {}) {
  if (!keepStorage) localStorage.clear();
  const frame = document.createElement("iframe");
  frame.style.cssText = `width:${width}px;height:${height}px;border:1px solid #888;margin:4px;background:#fff`;
  const query = new URLSearchParams({ pid, ...(data ? { data } : {}), ...(room ? { room } : {}), ...search });
  frame.src = `/index.html?${query}`;
  document.getElementById("frames").append(frame);
  cleanup(() => frame.remove());
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  const app = new App(frame);
  if (expectError) {
    await eventually(() => !app.$("#errorBox").hidden, { message: "Fehlermeldung erscheint nicht" });
  } else {
    await eventually(() => app.doc.documentElement.dataset.ready === "true", { timeout: 6000, message: "App wird nicht bereit" });
  }
  return app;
}

async function solveCompletely(app) {
  for (let index = 0; index < SOLUTION.length; index += 1) {
    if (SOLUTION[index] === ".") continue;
    app.clickCell(index);
    app.key(SOLUTION[index]);
  }
}

group("App allein", () => {
  test("startet mit Gitter, Hinweisen, Fortschritt und aktivem Hinweis", async () => {
    const app = await openApp();
    assert.equal(app.$$(".cell:not(.block)").length, 22);
    assert.equal(app.$$(".clue").length, 8);
    assert.equal(app.$$("#acrossClues .clue").length, 4);
    assert.equal(app.progress, "0 / 22");
    assert.equal(app.clue, "1 waagerecht: Schnurrendes Haustier mit Samtpfoten");
    assert.equal(app.selected, 0);
    assert.ok(app.$("#puzzleTitle").textContent.includes("Nr. 2999"));
    const options = app.$$("#puzzleSelect option").map((o) => o.textContent);
    assert.deepEqual(options, ["Nr. 2999 · 11.11.2026 (aktuell)", "Nr. 2998 · 04.11.2026"]);
    assert.equal(app.mode, "single");
  });

  test("Tippen setzt Buchstaben, springt weiter, stoppt am Wortende; Rücktaste löscht", async () => {
    const app = await openApp();
    app.type("kat");
    assert.equal(app.letters.slice(0, 5), "KAT··");
    assert.equal(app.selected, 3);
    app.type("zex"); // x überschreibt das letzte Feld des Worts
    assert.equal(app.letters.slice(0, 5), "KATZX");
    assert.equal(app.selected, 4);
    app.key("Backspace"); // gefülltes Feld: nur leeren
    assert.equal(app.letters.slice(0, 5), "KATZ·");
    assert.equal(app.selected, 4);
    app.key("Backspace"); // leeres Feld: zurück und leeren
    assert.equal(app.letters.slice(0, 5), "KAT··");
    assert.equal(app.selected, 3);
  });

  test("Pfeiltasten überspringen Blockfelder; Leertaste und Tab wechseln Richtung/Hinweis", async () => {
    const app = await openApp();
    app.key("ArrowDown"); // über das Blockfeld hinweg zu ATLAS
    assert.equal(app.selected, 14);
    assert.equal(app.clue, "4 waagerecht: Kartenwerk in Buchform");
    app.key("ArrowRight");
    assert.equal(app.selected, 15);
    app.key(" ");
    assert.equal(app.clue, "2 senkrecht: Vierrädriges Fortbewegungsmittel");
    app.key("Tab");
    assert.equal(app.clue, "3 senkrecht: Gefrorenes Wasser");
    app.key("Tab", { shiftKey: true });
    assert.equal(app.clue, "2 senkrecht: Vierrädriges Fortbewegungsmittel");
  });

  test("Antippen eines Kreuzungsfelds wechselt zwischen waagerecht und senkrecht", async () => {
    const app = await openApp();
    app.clickCell(19);
    assert.equal(app.clue.split(":")[0], "5 waagerecht");
    app.clickCell(19);
    assert.equal(app.clue.split(":")[0], "5 senkrecht");
    assert.equal(app.$$(".cell.in-word").length, 4);
  });

  test("Ein Klick auf einen Hinweis wählt dessen erstes freies Feld", async () => {
    const app = await openApp();
    app.type("katze");
    app.click('.clue[data-word="down-4"]'); // AUTO: A ist schon belegt -> nächstes freies Feld
    assert.equal(app.selected, 8);
    assert.equal(app.$('.clue[data-word="across-0"]').classList.contains("done"), true);
  });

  test("Umlaute werden zu AE/OE/UE auf zwei Felder verteilt", async () => {
    const app = await openApp();
    app.type("ä");
    assert.equal(app.letters.slice(0, 3), "AE·");
    app.clickCell(0);
    app.type("Ü");
    assert.equal(app.letters.slice(0, 3), "UE·");
  });

  test("Prüfen markiert nur falsche Felder; Ändern entfernt die Markierung", async () => {
    const app = await openApp();
    app.type("kxtze");
    app.click("#checkBtn");
    assert.deepEqual(app.$$(".cell.is-wrong").map((c) => Number(c.dataset.index)), [1]);
    assert.ok(app.toastText.includes("1 Felder sind falsch"), app.toastText);
    app.clickCell(1);
    app.type("a");
    assert.equal(app.$$(".cell.is-wrong").length, 0);
    app.click("#checkBtn");
    assert.ok(app.toastText.includes("alles richtig"), app.toastText);
  });

  test("Tipp deckt den Buchstaben des markierten Felds auf", async () => {
    const app = await openApp();
    app.clickCell(8);
    app.click("#hintBtn");
    assert.equal(app.cell(8).querySelector(".ch").textContent, "U");
    assert.equal(app.progress, "1 / 22");
  });

  test("Vollständig richtig gelöst: Fortschritt, Banner, kein Banner nach Änderung", async () => {
    const app = await openApp();
    assert.ok(app.$("#banner").hidden);
    await solveCompletely(app);
    assert.equal(app.progress, "22 / 22");
    assert.ok(!app.$("#banner").hidden, "Banner fehlt");
    app.clickCell(0);
    app.type("x");
    assert.ok(app.$("#banner").hidden, "Banner bleibt trotz Fehler");
  });

  test("Zurücksetzen fragt nach: Abbrechen behält, OK leert", async () => {
    const app = await openApp();
    app.type("kat");
    app.click("#resetBtn");
    assert.ok(app.$("#confirmDialog").open);
    app.click('#confirmDialog button[value="cancel"]');
    await eventually(() => !app.$("#confirmDialog").open);
    assert.equal(app.letters.slice(0, 3), "KAT");
    app.click("#resetBtn");
    app.click("#confirmOk");
    await eventually(() => app.letters === "·".repeat(22), { message: app.letters });
  });

  test("Spielstand bleibt pro Rätsel erhalten (Neuladen und Rätselwechsel)", async () => {
    const first = await openApp();
    first.type("kat");
    await eventually(() => localStorage.getItem("udeg:v2:single:2026-11-11"), { message: "nicht gespeichert" });
    const reloaded = await openApp({ keepStorage: true });
    assert.equal(reloaded.letters.slice(0, 3), "KAT");

    const select = reloaded.$("#puzzleSelect");
    select.value = "2026-11-04";
    select.dispatchEvent(new reloaded.win.Event("change"));
    await eventually(() => reloaded.$("#puzzleTitle").textContent.includes("2998"), { message: "Rätselwechsel" });
    assert.equal(reloaded.letters, "·".repeat(22));
    reloaded.type("zz");
    select.value = "2026-11-11";
    select.dispatchEvent(new reloaded.win.Event("change"));
    await eventually(() => reloaded.letters.startsWith("KAT"), { message: "Zurückwechseln" });
    assert.equal(reloaded.letters.slice(0, 5), "KAT··");
  });

  test("Alter Einzelspieler-Spielstand wird übernommen und bleibt als Sicherung erhalten", async () => {
    localStorage.clear();
    const legacy = Array(42).fill("");
    legacy[0] = "K";
    legacy[1] = "A";
    localStorage.setItem("udeg:2026-11-11:single", JSON.stringify(legacy));
    const app = await openApp({ keepStorage: true });
    assert.equal(app.letters.slice(0, 3), "KA·");
    assert.deepEqual(JSON.parse(localStorage.getItem("udeg:2026-11-11:single")), legacy);
    assert.deepEqual(JSON.parse(localStorage.getItem("udeg:v2:single:2026-11-11")).cells, { 0: "K", 1: "A" });
  });

  test("Spielstand mit alter UTC-Rätsel-ID wird übernommen", async () => {
    localStorage.clear();
    const legacy = Array(42).fill("");
    legacy[0] = "K";
    legacy[1] = "A";
    localStorage.setItem("udeg:2026-11-10:single", JSON.stringify(legacy));
    const app = await openApp({ keepStorage: true });
    assert.equal(app.letters.slice(0, 3), "KA·");
    assert.deepEqual(JSON.parse(localStorage.getItem("udeg:2026-11-10:single")), legacy);
    assert.deepEqual(JSON.parse(localStorage.getItem("udeg:v2:single:2026-11-11")).cells, { 0: "K", 1: "A" });
  });

  test("Bildschirmtastatur tippt Buchstaben, Umlaute und löscht", async () => {
    const app = await openApp();
    assert.equal(app.$(".keyboard").offsetHeight, 0, "Tastatur sollte auf dem Desktop zunächst aus sein");
    app.click("#kbBtn");
    assert.ok(app.$(".keyboard").offsetHeight > 40);
    const press = (label) => app.$$(".kb-key").find((key) => key.textContent === label).click();
    press("K");
    press("Ä");
    assert.equal(app.letters.slice(0, 4), "KAE·");
    press("⌫");
    assert.equal(app.letters.slice(0, 4), "KA··");
  });

  test("Kaputte Daten zeigen eine Fehlermeldung statt einer leeren Seite", async () => {
    const app = await openApp({ data: "tests/fixtures/gibt-es-nicht/", expectError: true });
    assert.ok(app.$("#errorText").textContent.includes("Fehler beim Laden"));
  });
});

group("Layout", () => {
  test("Smartphone-Breite: Seite scrollt nicht seitlich, Dock klebt unten, Felder gut tippbar", async () => {
    const app = await openApp({ width: 390, height: 700 });
    const root = app.doc.documentElement;
    assert.ok(root.scrollWidth <= root.clientWidth, `Seite ist ${root.scrollWidth}px breit bei ${root.clientWidth}px`);
    const dock = app.$(".dock").getBoundingClientRect();
    assert.ok(Math.abs(dock.bottom - app.win.innerHeight) <= 2, `Dock endet bei ${dock.bottom}, Fenster ${app.win.innerHeight}`);
    const cell = app.$(".cell:not(.block)").getBoundingClientRect();
    assert.ok(cell.width >= 17.5, `Feldbreite ${cell.width}px`);
    assert.ok(app.$$(".cell:not(.block)").length > 20, "echtes Rätsel nicht geladen");
  });

  test("Desktop-Breite: Gitter und Hinweislisten stehen nebeneinander", async () => {
    const app = await openApp({ width: 1200, height: 800 });
    const board = app.$(".board").getBoundingClientRect();
    const lists = app.$(".lists").getBoundingClientRect();
    assert.ok(lists.left >= board.right - 1, `Listen links ${lists.left}, Brett rechts ${board.right}`);
  });
});

group("App gemeinsam", () => {
  test("Ohne Datenbank erklärt ein Dialog, was zu tun ist", async () => {
    await hooks.setConfig("none");
    cleanup(() => hooks.setConfig("mock"));
    const app = await openApp();
    app.click('.mode-btn[data-mode="multi"]');
    assert.ok(app.$("#setupDialog").open, "Hinweis-Dialog fehlt");
    assert.ok(app.$("#setupDialog").textContent.includes("config.js"));
    assert.equal(app.mode, "single");
    assert.ok(app.$("#roomPanel").hidden);
  });

  test("Desktop und Handy im selben Raum sehen die Buchstaben des jeweils anderen", async () => {
    await hooks.reset();
    const room = `raum-${rand()}`;
    const desktop = await openApp({ room, pid: "aaa", width: 1000 });
    const phone = await openApp({ room, pid: "bbb", width: 390, height: 700, keepStorage: true });

    await eventually(() => desktop.$("#roomStatus").textContent === "Verbunden" && phone.$("#roomStatus").textContent === "Verbunden", {
      message: `Status: ${desktop.$("#roomStatus").textContent} / ${phone.$("#roomStatus").textContent}`,
    });
    assert.equal(desktop.mode, "multi");

    desktop.type("kat");
    await eventually(() => phone.letters.slice(0, 3) === "KAT", { message: `Handy zeigt: ${phone.letters}` });

    phone.clickCell(8);
    phone.type("u");
    await eventually(() => desktop.letters.slice(0, 6) === "KAT··U", { message: `Desktop zeigt: ${desktop.letters}` });

    // Die Schriftfarbe zeigt, wer welchen Buchstaben eingetragen hat.
    const fromDesktop = phone.win.getComputedStyle(phone.cell(0).querySelector(".ch")).color;
    const fromPhone = phone.win.getComputedStyle(phone.cell(8).querySelector(".ch")).color;
    assert.ok(fromDesktop !== fromPhone, `gleiche Farbe ${fromDesktop}`);

    // Mitspieler samt Cursor
    await eventually(() => desktop.$("#players").textContent.includes("2 Spieler"), { message: desktop.$("#players").textContent });
    phone.clickCell(14);
    await eventually(() => desktop.cell(14).classList.contains("has-remote"), { message: "Cursor des Handys fehlt" });
  });

  test("Wer später dazukommt, sieht den bisherigen Stand sofort", async () => {
    await hooks.reset();
    const room = `raum-${rand()}`;
    const first = await openApp({ room, pid: "aaa" });
    await eventually(() => first.$("#roomStatus").textContent === "Verbunden", {
      message: `Sender-Verbindung: ${first.$("#roomStatus").textContent}`,
    });
    first.type("katze");
    await eventually(async () => {
      const dump = await hooks.dump();
      const puzzle = Object.values(dump?.rooms?.[room] ?? {}).find((value) => value?.cells);
      const cells = puzzle?.cells ?? {};
      if (Object.keys(cells).length !== 5) {
        throw new Error(JSON.stringify({ mode: first.mode, status: first.$("#roomStatus").textContent, letters: first.letters, room, cells }));
      }
      return true;
    });
    const late = await openApp({ room, pid: "ccc", width: 390, height: 700, keepStorage: true });
    await eventually(() => late.letters.slice(0, 5) === "KATZE", { message: `Nachzügler: ${late.letters}` });
  });

  test("Gleichzeitiges Tippen in verschiedenen Wörtern geht nicht verloren", async () => {
    await hooks.reset();
    const room = `raum-${rand()}`;
    const a = await openApp({ room, pid: "aaa" });
    const b = await openApp({ room, pid: "bbb", keepStorage: true });
    await eventually(() => a.$("#roomStatus").textContent === "Verbunden" && b.$("#roomStatus").textContent === "Verbunden");
    a.type("kat");
    b.clickCell(14);
    b.type("atl");
    const expected = "KAT··" + "··" + "ATL····" + "·".repeat(8);
    await eventually(() => a.letters === expected && b.letters === expected, { message: `A: ${a.letters} B: ${b.letters}` });
  });

  test("Zurücksetzen im Raum leert für alle", async () => {
    await hooks.reset();
    const room = `raum-${rand()}`;
    const a = await openApp({ room, pid: "aaa" });
    const b = await openApp({ room, pid: "bbb", keepStorage: true });
    a.type("kat");
    await eventually(() => b.letters.slice(0, 3) === "KAT");
    a.click("#resetBtn");
    assert.ok(a.$("#confirmText").textContent.includes("alle Mitspieler"));
    a.click("#confirmOk");
    await eventually(() => a.letters === "·".repeat(22) && b.letters === "·".repeat(22), { message: `A: ${a.letters} B: ${b.letters}` });
  });

  test("Verbindungsabbruch: danach wieder verbunden und Tippen funktioniert weiter", async () => {
    await hooks.reset();
    const room = `raum-${rand()}`;
    const a = await openApp({ room, pid: "aaa" });
    const b = await openApp({ room, pid: "bbb", keepStorage: true });
    await eventually(() => a.$("#roomStatus").textContent === "Verbunden");
    await hooks.dropStreams();
    await eventually(() => a.$("#roomStatus").textContent === "Verbunden" && b.$("#roomStatus").textContent === "Verbunden", {
      timeout: 8000, message: `Status A: ${a.$("#roomStatus").textContent}`,
    });
    a.type("kat");
    await eventually(() => b.letters.slice(0, 3) === "KAT", { timeout: 5000, message: `B: ${b.letters}` });
  });

  test("Neuer Raum und Beitreten per Name; Raum steht in der Adresse", async () => {
    await hooks.reset();
    const a = await openApp({ room: `raum-${rand()}`, pid: "aaa" });
    const before = a.$("#roomInput").value;
    a.click("#roomNewBtn");
    await eventually(() => a.$("#roomInput").value !== before && a.$("#roomInput").value.length === 6, { message: a.$("#roomInput").value });
    assert.ok(a.win.location.search.includes(`room=${a.$("#roomInput").value}`), a.win.location.search);

    a.$("#roomInput").value = "Familie Sonntag!";
    a.click("#roomJoinBtn");
    assert.equal(a.$("#roomInput").value, "familie-sonntag");
    assert.ok(a.win.location.search.includes("room=familie-sonntag"));
    a.$("#roomInput").value = "ab";
    a.click("#roomJoinBtn");
    assert.equal(a.$("#roomInput").value, "familie-sonntag", "zu kurzer Name darf nicht übernommen werden");
  });

  test("Wechsel Allein -> Gemeinsam -> Allein erhält den eigenen Stand", async () => {
    await hooks.reset();
    const app = await openApp();
    app.type("ka");
    app.click('.mode-btn[data-mode="multi"]');
    await eventually(() => app.mode === "multi" && !app.$("#roomPanel").hidden);
    assert.equal(app.letters, "·".repeat(22), "Raum startet leer");
    await eventually(() => app.$("#roomStatus").textContent === "Verbunden");
    app.type("z");
    app.click('.mode-btn[data-mode="single"]');
    assert.equal(app.letters.slice(0, 3), "KA·");
    assert.ok(app.$("#roomPanel").hidden);
    await sleep(100);
  });
});
