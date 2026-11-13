import { runAll } from "./harness.js";

const out = document.getElementById("out");
const summary = document.getElementById("summary");
const MODULES = ["./puzzle.test.js", "./clock.test.js", "./rtdb.test.js", "./room.test.js", "./app.test.js"];

const results = [];
function print(result) {
  const line = document.createElement("div");
  line.className = result.ok ? "pass" : "fail";
  line.textContent = `${result.ok ? "OK    " : "FEHLER"}  ${result.name}${result.ms ? `  (${result.ms} ms)` : ""}`;
  out.append(line);
  if (!result.ok) {
    const detail = document.createElement("pre");
    detail.className = "fail";
    detail.textContent = result.error;
    out.append(detail);
  }
}

for (const path of MODULES) {
  try {
    await import(path);
  } catch (error) {
    const result = { name: `Laden von ${path}`, ok: false, error: error.stack ?? String(error) };
    results.push(result);
    print(result);
  }
}

results.push(...(await runAll(print)));
const failed = results.filter((result) => !result.ok);
summary.textContent = failed.length ? `${failed.length} von ${results.length} Tests fehlgeschlagen` : `Alle ${results.length} Tests bestanden`;
summary.className = failed.length ? "fail" : "pass";
document.title = failed.length ? "FAIL" : "PASS";
document.documentElement.dataset.done = "true";

await fetch("/__test/report", {
  method: "POST",
  body: JSON.stringify({ total: results.length, failed: failed.length, results }),
}).catch(() => {});
