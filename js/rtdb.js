// Minimaler Firebase-Realtime-Database-Client über die REST-Schnittstelle (ohne SDK):
//  - Schreiben:  PUT / PATCH / DELETE  <db>/<pfad>.json
//  - Live-Daten: GET <db>/<pfad>.json  mit  Accept: text/event-stream  (Server-Sent Events)

export class RtdbError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "RtdbError";
    this.status = status;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Wie Firebase: null-Kinder und leere Objekte verschwinden, Arrays werden zu Objekten. */
function normalize(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return normalize(Object.fromEntries(value.map((item, index) => [String(index), item])));
  if (isObject(value)) {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      const cleaned = normalize(child);
      if (cleaned !== null) out[key] = cleaned;
    }
    return Object.keys(out).length ? out : null;
  }
  return value;
}

function setAt(node, segments, value) {
  if (segments.length === 0) return normalize(value);
  const [head, ...rest] = segments;
  const base = isObject(node) ? { ...node } : {};
  const child = setAt(base[head], rest, value);
  if (child === null) delete base[head];
  else base[head] = child;
  return Object.keys(base).length ? base : null;
}

const splitPath = (path) => String(path).split("/").filter(Boolean);

/** Wendet ein Streaming-Ereignis ({type: "put"|"patch", path, data}) auf den lokalen Baum an. */
export function applyEvent(root, { type, path, data }) {
  const base = splitPath(path ?? "/");
  if (type === "put") return setAt(root, base, data);
  if (type === "patch") {
    let next = root;
    for (const [key, value] of Object.entries(data ?? {})) next = setAt(next, [...base, ...splitPath(key)], value);
    return next;
  }
  return root;
}

/** Zerlegt einen Text-Stream in Server-Sent-Events. */
export class SseParser {
  constructor() {
    this.buffer = "";
  }

  feed(text) {
    this.buffer += text;
    const events = [];
    for (let match = /\r?\n\r?\n/.exec(this.buffer); match; match = /\r?\n\r?\n/.exec(this.buffer)) {
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      let type = "message";
      const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") type = value;
        else if (field === "data") data.push(value);
      }
      if (data.length) events.push({ type, data: data.join("\n") }); // ohne data-Zeile (nur Kommentar) kein Ereignis
    }
    return events;
  }
}

export class RtdbClient {
  /**
   * @param {string} baseUrl  z. B. https://projekt-default-rtdb.europe-west1.firebasedatabase.app
   * @param {{fetch?: typeof fetch, keepAliveTimeoutMs?: number, retryMinMs?: number, retryMaxMs?: number}} options
   */
  constructor(baseUrl, options = {}) {
    this.base = String(baseUrl).replace(/\/+$/, "");
    this.fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.keepAliveTimeoutMs = options.keepAliveTimeoutMs ?? 45_000; // Firebase sendet alle ~30 s keep-alive
    this.retryMinMs = options.retryMinMs ?? 500;
    this.retryMaxMs = options.retryMaxMs ?? 10_000;
  }

  url(path, query = "") {
    return `${this.base}/${splitPath(path).map(encodeURIComponent).join("/")}.json${query}`;
  }

  /** Einmaliges Lesen (ohne Stream). */
  async get(path) {
    const response = await this.fetch(this.url(path), { cache: "no-store" });
    if (!response.ok) throw new RtdbError(response.status, `GET ${path}: HTTP ${response.status}`);
    return response.json();
  }

  async #write(method, path, body, extra = {}) {
    const response = await this.fetch(this.url(path, "?print=silent"), {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...extra,
    });
    if (!response.ok) throw new RtdbError(response.status, `${method} ${path}: HTTP ${response.status}`);
  }

  put(path, value, extra) {
    return this.#write("PUT", path, value, extra);
  }

  patch(path, updates, extra) {
    return this.#write("PATCH", path, updates, extra);
  }

  remove(path, extra) {
    return this.#write("DELETE", path, undefined, extra);
  }

  /**
   * Hält den Stream offen, spiegelt den Baum lokal und ruft onTree(baum) bei jeder Änderung.
   * Verbindet bei Abbruch (Mobilfunk, Standby, Server-Neustart) automatisch neu.
   * onState: "connecting" | "online" | "offline" | "denied"
   */
  listen(path, { onTree, onState = () => {} }) {
    let stopped = false;
    let controller = null;
    let watchdog = null;
    let wake = null;
    let skipDelay = false;
    let attempt = 0;
    let lastActivity = Date.now();

    const clearWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = null;
    };
    const armWatchdog = () => {
      clearWatchdog();
      lastActivity = Date.now();
      watchdog = setTimeout(() => controller?.abort(), this.keepAliveTimeoutMs);
    };
    const sleep = (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });

    const run = async () => {
      let tree = null;
      onState("connecting");
      while (!stopped) {
        controller = new AbortController();
        let denied = false;
        let online = false;
        try {
          const response = await this.fetch(this.url(path), {
            headers: { Accept: "text/event-stream" },
            cache: "no-store",
            signal: controller.signal,
          });
          if (response.status === 401 || response.status === 403) {
            denied = true;
          } else if (!response.ok || !response.body) {
            throw new RtdbError(response.status, `HTTP ${response.status}`);
          } else {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const parser = new SseParser();
            armWatchdog();
            while (!denied) {
              const { done, value } = await reader.read();
              if (done) break;
              armWatchdog();
              for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
                if (event.type === "put" || event.type === "patch") {
                  const payload = JSON.parse(event.data);
                  const firstSnapshot = event.type === "put" && payload.path === "/";
                  tree = applyEvent(tree, { type: event.type, ...payload });
                  if (firstSnapshot) attempt = 0;
                  if (!online) {
                    online = true;
                    onState("online");
                  }
                  onTree(tree);
                } else if (event.type === "cancel") {
                  denied = true;
                  controller.abort();
                } else if (event.type === "auth_revoked") {
                  controller.abort();
                }
              }
            }
          }
        } catch {
          // Netzabbruch, Timeout oder bewusster Abbruch: unten wird neu verbunden
        }
        clearWatchdog();
        if (stopped) return;
        if (denied) {
          onState("denied");
          return;
        }
        onState("offline");
        if (skipDelay) {
          skipDelay = false;
        } else {
          const delay = Math.min(this.retryMaxMs, this.retryMinMs * 2 ** attempt) * (0.5 + Math.random() / 2);
          attempt += 1;
          await sleep(delay);
          skipDelay = false;
        }
      }
    };
    run();

    return {
      stop: () => {
        stopped = true;
        clearWatchdog();
        controller?.abort();
        wake?.();
      },
      /** Sofort neu verbinden (z. B. nach Standby); mit idleMs nur, wenn länger nichts ankam. */
      reconnect: (idleMs = 0) => {
        if (stopped || Date.now() - lastActivity < idleMs) return;
        skipDelay = true;
        attempt = 0;
        wake?.();
        controller?.abort();
      },
    };
  }
}
