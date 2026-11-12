#!/usr/bin/env python3
"""Lokaler Entwicklungsserver: statische Dateien + Firebase-Ersatz unter /__rtdb.

    python scripts/dev_server.py                # http://127.0.0.1:4173
    python scripts/dev_server.py --lan          # auch fuer Handy im selben WLAN erreichbar

Solange in config.js keine echte Firebase-Adresse steht, liefert der Server eine
config.js aus, die den eingebauten Ersatz (/__rtdb) nutzt. So lassen sich Multiplayer
mit mehreren Browsern/Geraeten testen, ohne ein Firebase-Projekt anzulegen.
Nur Standardbibliothek, Python 3.9+.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import queue
import re
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mock_rtdb import RtdbError, RtdbStore, split_path  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RTDB_PREFIX = "/__rtdb"
MAX_BODY = 1_000_000

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
}

REAL_DB_URL = re.compile(r"""databaseURL\s*:\s*["']https?://(?!YOUR)""")
MOCK_CONFIG = (
    "// Vom Dev-Server erzeugt: lokaler Firebase-Ersatz (siehe scripts/dev_server.py)\n"
    "window.UM_ECKE_CONFIG = { databaseURL: location.origin + \"/__rtdb\", devMock: true };\n"
)


class DevServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, root=ROOT, test_hooks=False, keepalive=15.0, verbose=False):
        super().__init__(address, DevHandler)
        self.root = Path(root).resolve()
        self.store = RtdbStore()
        self.test_hooks = test_hooks
        self.keepalive = keepalive
        self.verbose = verbose
        self.reports = []
        self.report_event = threading.Event()
        self.config_mode = "auto"  # "none": config.js ohne Datenbank ausliefern (Test-Hook)

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return  # Browser hat die Verbindung geschlossen, kein Fehler
        super().handle_error(request, client_address)


class DevHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "UmDieEckeDev/1.0"

    # ------------------------------------------------------------------ Grundlagen
    def log_message(self, fmt, *args):
        if self.server.verbose:
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, PATCH, DELETE, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization")
        self.send_header("Access-Control-Max-Age", "600")

    def _send(self, status, body=b"", content_type="application/json; charset=utf-8", head=False):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.close_connection = True
        if body and not head:
            self.wfile.write(body)

    def _json(self, status, value):
        self._send(status, json.dumps(value, ensure_ascii=False))

    def _read_body(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            chunks = []
            total = 0
            while True:
                line = self.rfile.readline()
                if not line:
                    raise RtdbError("Chunked-Anfrage wurde vorzeitig beendet.")
                try:
                    size = int(line.split(b";", 1)[0].strip(), 16)
                except ValueError as exc:
                    raise RtdbError("Ungueltige Chunk-Groesse.") from exc
                if size == 0:
                    while self.rfile.readline().strip():
                        pass
                    break
                total += size
                if total > MAX_BODY:
                    raise RtdbError("Anfrage zu gross.")
                chunk = self.rfile.read(size)
                if len(chunk) != size or self.rfile.read(2) != b"\r\n":
                    raise RtdbError("Chunked-Anfrage wurde vorzeitig beendet.")
                chunks.append(chunk)
            raw = b"".join(chunks)
        else:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                raise RtdbError("Anfrage zu gross.")
            raw = self.rfile.read(length) if length else b""
        return json.loads(raw.decode("utf-8")) if raw.strip() else None

    # --------------------------------------------------------------------- Routing
    def do_OPTIONS(self):
        self._send(204)

    def do_HEAD(self):
        self._route("GET", head=True)

    def do_GET(self):
        self._route("GET")

    def do_PUT(self):
        self._route("PUT")

    def do_PATCH(self):
        self._route("PATCH")

    def do_POST(self):
        self._route("POST")

    def do_DELETE(self):
        self._route("DELETE")

    def _route(self, method, head=False):
        parts = urlsplit(self.path)
        path = unquote(parts.path)
        try:
            if path == RTDB_PREFIX or path.startswith(RTDB_PREFIX + "/"):
                return self._rtdb(method, path[len(RTDB_PREFIX):], parse_qs(parts.query))
            if path.startswith("/__test/") and self.server.test_hooks:
                return self._test_hook(method, path)
            if method == "GET":
                return self._static(path, head)
            return self._json(405, {"error": "Methode nicht erlaubt"})
        except (RtdbError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            return self._json(400, {"error": str(exc)})

    # ------------------------------------------------------------------ Statisch
    def _static(self, path, head):
        if path == "/config.js":
            return self._config_js(head)
        relative = path.lstrip("/") or "index.html"
        target = (self.server.root / relative).resolve()
        inside = self.server.root in target.parents or target == self.server.root
        hidden = any(part.startswith(".") and part not in (".nojekyll",) for part in target.relative_to(self.server.root).parts) \
            if inside else True
        if not inside or hidden:
            return self._json(404, {"error": "nicht gefunden"})
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            return self._json(404, {"error": "nicht gefunden"})
        content_type = MIME.get(target.suffix.lower()) or mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self._send(200, target.read_bytes(), content_type, head)

    def _config_js(self, head):
        if self.server.config_mode == "none":
            return self._send(200, "window.UM_ECKE_CONFIG = { databaseURL: null };\n", MIME[".js"], head)
        config = self.server.root / "config.js"
        text = config.read_text(encoding="utf-8") if config.is_file() else ""
        body = text if REAL_DB_URL.search(text) else MOCK_CONFIG
        self._send(200, body, MIME[".js"], head)

    # ------------------------------------------------------------------ Test-Hooks
    def _test_hook(self, method, path):
        store = self.server.store
        if method == "POST" and path == "/__test/report":
            self.server.reports.append(self._read_body())
            self.server.report_event.set()
            return self._json(200, {"ok": True})
        if method == "POST" and path == "/__test/db/reset":
            store.reset()
            return self._json(200, {"ok": True})
        if method == "POST" and path == "/__test/db/drop-streams":
            store.drop_streams()
            return self._json(200, {"ok": True})
        if method == "POST" and path == "/__test/config":
            mode = (self._read_body() or {}).get("mode")
            if mode not in ("auto", "none"):
                return self._json(400, {"error": "mode muss auto oder none sein"})
            self.server.config_mode = mode
            return self._json(200, {"ok": True})
        if method == "GET" and path == "/__test/db/dump":
            return self._json(200, store.get([]))
        if method == "GET" and path == "/__test/db/streams":
            return self._json(200, {"streams": store.stream_count()})
        return self._json(404, {"error": "unbekannter Test-Hook"})

    # ---------------------------------------------------------------------- RTDB
    def _rtdb(self, method, rest, query):
        rest = rest[:-5] if rest.endswith(".json") else rest
        segments = split_path(rest)
        store = self.server.store
        silent = query.get("print", [""])[0] == "silent"

        if method == "GET":
            if "text/event-stream" in (self.headers.get("Accept") or ""):
                return self._stream(segments)
            return self._json(200, store.get(segments))
        if method == "PUT":
            value = store.put(segments, self._read_body())
            return self._send(204) if silent else self._json(200, value)
        if method == "PATCH":
            value = store.patch(segments, self._read_body())
            return self._send(204) if silent else self._json(200, value)
        if method == "DELETE":
            store.delete(segments)
            return self._send(204) if silent else self._json(200, None)
        return self._json(405, {"error": "Methode nicht erlaubt"})

    def _sse(self, event, data):
        self.wfile.write(f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8"))
        self.wfile.flush()

    def _stream(self, segments):
        store = self.server.store
        channel, initial = store.subscribe(segments)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self._cors()
        self.end_headers()
        self.close_connection = True
        try:
            self._sse("put", {"path": "/", "data": initial})
            while True:
                try:
                    item = channel.get(timeout=self.server.keepalive)
                except queue.Empty:
                    self._sse("keep-alive", None)
                    continue
                if item is None:
                    break
                self._sse(*item)
        except OSError:
            pass  # Client hat die Verbindung beendet
        finally:
            store.unsubscribe(channel)


def create_server(root=ROOT, host="127.0.0.1", port=0, test_hooks=False, keepalive=15.0, verbose=False):
    return DevServer((host, port), root, test_hooks, keepalive, verbose)


def lan_addresses():
    addresses = set()
    try:
        addresses.update(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    return sorted(a for a in addresses if not a.startswith("127."))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4173)
    parser.add_argument("--lan", action="store_true", help="an alle Netzwerkschnittstellen binden (0.0.0.0)")
    parser.add_argument("--test-hooks", action="store_true", help="/__test/* Endpunkte aktivieren")
    parser.add_argument("--verbose", action="store_true", help="Anfragen protokollieren")
    parser.add_argument("--keepalive", type=float, default=15.0, help="Sekunden zwischen keep-alive-Ereignissen im Stream")
    args = parser.parse_args(argv)

    host = "0.0.0.0" if args.lan else args.host
    server = create_server(ROOT, host, args.port, args.test_hooks, args.keepalive, args.verbose)
    print(f"Server laeuft: http://localhost:{args.port}  (Strg+C beendet)")
    if args.lan:
        for address in lan_addresses():
            print(f"  im WLAN/LAN:  http://{address}:{args.port}")
        print("  Hinweis: Die Windows-Firewall fragt beim ersten Start ggf. nach Freigabe.")
    print("  Multiplayer-Ersatz unter /__rtdb aktiv, solange config.js keine echte Firebase-Adresse enthaelt.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBeendet.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
