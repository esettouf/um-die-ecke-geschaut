const els = {
  select: document.getElementById("puzzleSelect"),
  grid: document.getElementById("grid"),
  across: document.getElementById("acrossClues"),
  down: document.getElementById("downClues"),
  status: document.getElementById("status"),
  saveBtn: document.getElementById("saveBtn"),
  resetBtn: document.getElementById("resetBtn"),
  checkBtn: document.getElementById("checkBtn"),
  roomWrap: document.getElementById("roomWrap"),
  roomInput: document.getElementById("roomInput")
};

let currentPuzzle = null;
let mode = "single";
let stopRealtime = null;
let activeRealtimePath = null;

const config = window.UM_ECKE_CONFIG || {};

async function loadIndex() {
  const res = await fetch(new URL("data/puzzles/index.json", document.baseURI));
  if (!res.ok) throw new Error("Konnte Rätselindex nicht laden");
  return res.json();
}

async function loadPuzzle(file) {
  const res = await fetch(new URL(`data/puzzles/${file}`, document.baseURI));
  if (!res.ok) throw new Error("Konnte Rätsel nicht laden");
  return res.json();
}

function status(msg) {
  els.status.textContent = msg;
}

function boardKey(puzzleId) {
  const room = els.roomInput.value.trim();
  return mode === "multi" ? `udeg:${puzzleId}:multi:${room}` : `udeg:${puzzleId}:single`;
}

function readBoard() {
  return [...els.grid.querySelectorAll("input.cell")].map((el) => el.value || "");
}

function writeBoard(values) {
  for (const input of els.grid.querySelectorAll("input.cell")) {
    input.value = (values?.[Number(input.dataset.index)] || "").slice(0, 1).toUpperCase();
  }
}

function saveLocal() {
  if (!currentPuzzle) return;
  localStorage.setItem(boardKey(currentPuzzle.id), JSON.stringify(readBoard()));
  status("Gespeichert.");
}

function restoreLocal() {
  if (!currentPuzzle) return;
  const raw = localStorage.getItem(boardKey(currentPuzzle.id));
  writeBoard(raw ? JSON.parse(raw) : []);
}

function resetBoard() {
  writeBoard([]);
  saveLocal();
  status("Zurückgesetzt.");
}

function checkSolution() {
  if (!currentPuzzle?.solution) return;
  const board = readBoard();
  const wrong = board.filter((letter, i) => {
    const expected = currentPuzzle.solution[i] || "";
    return expected && letter !== expected;
  }).length;
  status(wrong === 0 ? "Alles korrekt 🎉" : `${wrong} Felder sind noch falsch oder leer.`);
}

function renderClues(puzzle) {
  els.across.innerHTML = "";
  els.down.innerHTML = "";
  for (const clue of puzzle.across) {
    const li = document.createElement("li");
    li.value = clue.number;
    li.textContent = clue.clue;
    els.across.append(li);
  }
  for (const clue of puzzle.down) {
    const li = document.createElement("li");
    li.value = clue.number;
    li.textContent = clue.clue;
    els.down.append(li);
  }
}

function renderGrid(puzzle) {
  els.grid.innerHTML = "";
  els.grid.style.gridTemplateColumns = `repeat(${puzzle.width}, var(--size))`;

  puzzle.cells.forEach((cell, index) => {
    const wrap = document.createElement("div");
    wrap.className = "cell-wrap";

    if (cell.block) {
      const block = document.createElement("div");
      block.className = "cell block";
      wrap.append(block);
      els.grid.append(wrap);
      return;
    }

    const input = document.createElement("input");
    input.className = "cell";
    input.maxLength = 1;
    input.setAttribute("aria-label", `Feld ${index + 1}`);
    input.dataset.index = String(index);
    input.addEventListener("input", () => {
      input.value = input.value.toUpperCase().replace(/[^A-ZÄÖÜß]/g, "").slice(0, 1);
      localStorage.setItem(boardKey(puzzle.id), JSON.stringify(readBoard()));
      syncRealtime();
    });

    if (cell.number) {
      const n = document.createElement("span");
      n.className = "cell-number";
      n.textContent = String(cell.number);
      wrap.append(n);
    }

    wrap.append(input);
    els.grid.append(wrap);
  });
}

let syncTimer = null;
function syncRealtime() {
  if (mode !== "multi" || !window.__firebaseRealtime?.setBoard) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    window.__firebaseRealtime.setBoard(activeRealtimePath, readBoard());
  }, 250);
}

async function setupMultiplayer(puzzleId) {
  if (stopRealtime) {
    stopRealtime();
    stopRealtime = null;
  }
  activeRealtimePath = null;

  if (mode !== "multi") return;
  const room = els.roomInput.value.trim();
  if (!room) {
    status("Für Multiplayer bitte einen Raum-Namen eintragen.");
    return;
  }

  if (!config.firebase) {
    status("Multiplayer nicht konfiguriert. Siehe README (Firebase-Setup). Einzelspieler funktioniert.");
    return;
  }

  if (!window.__firebaseRealtime) {
    const [{ initializeApp }, { getDatabase, ref, onValue, set }] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.2.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.2.0/firebase-database.js")
    ]);

    const app = initializeApp(config.firebase);
    const db = getDatabase(app);

    window.__firebaseRealtime = {
      connect(path, onRemoteBoard) {
        const boardRef = ref(db, path);
        const off = onValue(boardRef, (snap) => {
          if (Array.isArray(snap.val())) {
            onRemoteBoard(snap.val());
          }
        });
        return () => off();
      },
      setBoard(path, values) {
        if (!path) return Promise.resolve();
        return set(ref(db, path), values);
      }
    };
  }

  const path = `rooms/${room}/puzzles/${puzzleId}`;
  activeRealtimePath = path;
  stopRealtime = window.__firebaseRealtime.connect(path, (remoteBoard) => {
    writeBoard(remoteBoard);
    localStorage.setItem(boardKey(currentPuzzle.id), JSON.stringify(remoteBoard));
    status(`Verbunden mit Raum „${room}“.`);
  });

  syncRealtime();
}

async function showPuzzle(entry) {
  currentPuzzle = await loadPuzzle(entry.file);
  renderGrid(currentPuzzle);
  renderClues(currentPuzzle);
  restoreLocal();
  await setupMultiplayer(currentPuzzle.id);
}

function bindModeSwitching() {
  for (const radio of document.querySelectorAll('input[name="mode"]')) {
    radio.addEventListener("change", async () => {
      mode = document.querySelector('input[name="mode"]:checked')?.value || "single";
      els.roomWrap.classList.toggle("hidden", mode !== "multi");
      restoreLocal();
      await setupMultiplayer(currentPuzzle?.id);
    });
  }

  els.roomInput.addEventListener("change", async () => {
    restoreLocal();
    await setupMultiplayer(currentPuzzle?.id);
  });

  els.saveBtn.addEventListener("click", saveLocal);
  els.resetBtn.addEventListener("click", resetBoard);
  els.checkBtn.addEventListener("click", checkSolution);
}

async function init() {
  bindModeSwitching();

  const index = await loadIndex();

  for (const puzzle of index.puzzles) {
    const option = document.createElement("option");
    option.value = puzzle.file;
    option.textContent = `${puzzle.label}${puzzle.id === index.current ? " (aktuell)" : ""}`;
    els.select.append(option);
  }

  const currentEntry = index.puzzles.find((p) => p.id === index.current) || index.puzzles[0];
  els.select.value = currentEntry.file;

  els.select.addEventListener("change", async () => {
    const next = index.puzzles.find((p) => p.file === els.select.value);
    if (!next) return;
    await showPuzzle(next);
  });

  await showPuzzle(currentEntry);
  status("Bereit.");
}

init().catch((err) => {
  status(`Fehler beim Laden: ${err.message}`);
});
