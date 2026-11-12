"""Minimaler Firebase-Realtime-Database-Ersatz fuer lokale Tests (nur Standardbibliothek).

Spricht den Teil der REST-Schnittstelle, den die App nutzt:
  GET/PUT/PATCH/DELETE <pfad>.json   und   GET mit "Accept: text/event-stream" (Streaming)
Streaming-Ereignisse entsprechen dem Firebase-Format: put/patch mit {"path", "data"},
keep-alive und beim Verbindungsaufbau ein put fuer den Wurzelpfad "/".
"""
from __future__ import annotations

import copy
import queue
import threading
import time

FORBIDDEN_KEY_CHARS = set('.$#[]/')


class RtdbError(ValueError):
    pass


def split_path(path: str) -> list:
    segments = [s for s in path.split("/") if s]
    for segment in segments:
        if any(ch in FORBIDDEN_KEY_CHARS or ord(ch) < 32 for ch in segment) or len(segment.encode()) > 768:
            raise RtdbError(f"Ungueltiger Schluessel: {segment!r}")
    return segments


class RtdbStore:
    def __init__(self, clock=time.time):
        self._root = None
        self._lock = threading.RLock()
        self._listeners = []  # (Pfadsegmente, Queue)
        self._clock = clock

    # ------------------------------------------------------------------ Baum-Helfer
    def _normalize(self, value):
        if isinstance(value, dict):
            if set(value) == {".sv"} and value[".sv"] == "timestamp":
                return int(self._clock() * 1000)
            out = {}
            for key, child in value.items():
                if not key or "/" in key or len(split_path(key)) != 1:
                    raise RtdbError(f"Ungueltiger Schluessel: {key!r}")
                child = self._normalize(child)
                if child is not None:
                    out[key] = child
            return out or None
        if isinstance(value, list):
            return self._normalize({str(i): v for i, v in enumerate(value)})
        return value

    def _set(self, node, segments, value):
        if not segments:
            return value
        head, rest = segments[0], segments[1:]
        base = dict(node) if isinstance(node, dict) else {}
        child = self._set(base.get(head), rest, value)
        if child is None:
            base.pop(head, None)
        else:
            base[head] = child
        return base or None

    def get(self, segments):
        with self._lock:
            node = self._root
            for segment in segments:
                if isinstance(node, dict) and segment in node:
                    node = node[segment]
                else:
                    return None
            return copy.deepcopy(node)

    # ----------------------------------------------------------------- Schreiben
    def put(self, segments, value):
        with self._lock:
            value = self._normalize(value)
            self._root = self._set(self._root, segments, value)
            self._notify(segments, "put", value)
            return value

    def patch(self, segments, updates):
        if not isinstance(updates, dict):
            raise RtdbError("PATCH erwartet ein Objekt.")
        with self._lock:
            resolved = {}
            for key, value in updates.items():
                child_segments = split_path(key)
                if not child_segments:
                    raise RtdbError("Leerer Schluessel im PATCH.")
                value = self._normalize(value)
                self._root = self._set(self._root, segments + child_segments, value)
                resolved[key] = value
            self._notify(segments, "patch", resolved)
            return resolved

    def delete(self, segments):
        return self.put(segments, None)

    def reset(self):
        with self._lock:
            self._root = None
            for listener_segments, q in self._listeners:
                q.put(("put", {"path": "/", "data": self.get(listener_segments)}))

    # ------------------------------------------------------------------ Streaming
    def subscribe(self, segments):
        with self._lock:
            q = queue.Queue()
            self._listeners.append((list(segments), q))
            return q, self.get(segments)

    def unsubscribe(self, q):
        with self._lock:
            self._listeners = [(s, other) for s, other in self._listeners if other is not q]

    def drop_streams(self):
        """Test-Hilfe: alle offenen Streams beenden (simuliert Netzabbruch)."""
        with self._lock:
            for _, q in self._listeners:
                q.put(None)
            self._listeners = []

    def stream_count(self):
        with self._lock:
            return len(self._listeners)

    def _notify(self, segments, kind, data):
        for listener_segments, q in self._listeners:
            n = len(listener_segments)
            if segments[:n] == listener_segments:
                q.put((kind, {"path": "/" + "/".join(segments[n:]), "data": copy.deepcopy(data)}))
            elif listener_segments[: len(segments)] == segments:
                q.put(("put", {"path": "/", "data": self.get(listener_segments)}))
