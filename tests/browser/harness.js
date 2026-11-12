// Winziges Test-Framework (ohne Abhängigkeiten) für die Browser-Tests.
const registry = [];
let cleanups = [];
let currentGroup = "";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function group(name, define) {
  currentGroup = name;
  define();
  currentGroup = "";
}

export function test(name, fn, { timeout = 15_000 } = {}) {
  registry.push({ name: `${currentGroup} › ${name}`, fn, timeout });
}

/** Wird nach dem aktuellen Test ausgeführt (auch bei Fehlern). */
export function cleanup(fn) {
  cleanups.push(fn);
}

const show = (value) => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

export const assert = {
  ok(value, message = "Erwartet: wahr") {
    if (!value) throw new Error(message);
  },
  equal(actual, expected, message = "") {
    if (actual !== expected) throw new Error(`${message} erwartet ${show(expected)}, erhalten ${show(actual)}`.trim());
  },
  deepEqual(actual, expected, message = "") {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${message} erwartet ${show(expected)}, erhalten ${show(actual)}`.trim());
    }
  },
  throws(fn, pattern) {
    try {
      fn();
    } catch (error) {
      if (pattern && !pattern.test(error.message)) throw new Error(`Falsche Fehlermeldung: ${error.message}`);
      return;
    }
    throw new Error("Es wurde kein Fehler geworfen.");
  },
};

/** Wartet, bis check() etwas Wahres liefert. */
export async function eventually(check, { timeout = 4_000, interval = 25, message = "Bedingung nicht erfüllt" } = {}) {
  const start = performance.now();
  let lastError;
  for (;;) {
    try {
      const result = await check();
      if (result) return result;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (performance.now() - start > timeout) throw new Error(`${message}${lastError ? ` (${lastError.message})` : ""}`);
    await sleep(interval);
  }
}

export const hooks = {
  post: (path, body) => fetch(path, { method: "POST", body: body ? JSON.stringify(body) : undefined }),
  reset: () => hooks.post("/__test/db/reset"),
  dropStreams: () => hooks.post("/__test/db/drop-streams"),
  setConfig: (mode) => hooks.post("/__test/config", { mode }),
  streams: async () => (await (await fetch("/__test/db/streams")).json()).streams,
  dump: async () => (await fetch("/__test/db/dump")).json(),
};

export async function runAll(onResult) {
  const filter = new URLSearchParams(location.search).get("grep");
  const results = [];
  for (const entry of registry) {
    if (filter && !entry.name.toLowerCase().includes(filter.toLowerCase())) continue;
    cleanups = [];
    const started = performance.now();
    let timer;
    let result;
    try {
      await Promise.race([
        entry.fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timeout nach ${entry.timeout} ms`)), entry.timeout);
        }),
      ]);
      result = { name: entry.name, ok: true };
    } catch (error) {
      result = { name: entry.name, ok: false, error: error.stack ?? String(error) };
    }
    clearTimeout(timer);
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        /* Aufräumen darf den Test nicht kippen */
      }
    }
    result.ms = Math.round(performance.now() - started);
    results.push(result);
    onResult?.(result);
  }
  return results;
}
