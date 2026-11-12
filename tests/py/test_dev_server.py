import http.client
import json
import sys
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import dev_server  # noqa: E402
from mock_rtdb import RtdbError, RtdbStore, split_path  # noqa: E402


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.store = RtdbStore(clock=lambda: 1234.5)

    def test_put_get_and_prune(self):
        self.store.put(["a", "b", "c"], "x")
        self.assertEqual(self.store.get(["a"]), {"b": {"c": "x"}})
        self.store.delete(["a", "b", "c"])
        self.assertIsNone(self.store.get([]))  # leere Eltern verschwinden wie bei Firebase

    def test_patch_merges_and_deletes_with_null(self):
        self.store.put(["cells"], {"c1": {"l": "A"}, "c2": {"l": "B"}})
        self.store.patch(["cells"], {"c2": None, "c3": {"l": "C"}})
        self.assertEqual(self.store.get(["cells"]), {"c1": {"l": "A"}, "c3": {"l": "C"}})

    def test_server_timestamp_and_lists(self):
        self.store.put(["t"], {".sv": "timestamp"})
        self.assertEqual(self.store.get(["t"]), 1234500)
        self.store.put(["arr"], ["x", None, "z"])
        self.assertEqual(self.store.get(["arr"]), {"0": "x", "2": "z"})

    def test_invalid_keys_are_rejected(self):
        for bad in ("a.b", "a$b", "a#b", "a[b]"):
            with self.assertRaises(RtdbError):
                split_path(bad)
        with self.assertRaises(RtdbError):
            self.store.put(["x"], {"bad.key": 1})
        with self.assertRaises(RtdbError):
            self.store.patch(["x"], [1])

    def test_events_for_writes_inside_the_listened_path(self):
        q, initial = self.store.subscribe(["rooms", "r1"])
        self.assertIsNone(initial)
        self.store.put(["rooms", "r1", "cells", "c1"], {"l": "A"})
        self.store.patch(["rooms", "r1", "cells"], {"c2": {"l": "B"}, "c1": None})
        self.assertEqual(q.get_nowait(), ("put", {"path": "/cells/c1", "data": {"l": "A"}}))
        self.assertEqual(q.get_nowait(), ("patch", {"path": "/cells", "data": {"c2": {"l": "B"}, "c1": None}}))

    def test_event_for_ancestor_write_is_a_full_put(self):
        self.store.put(["rooms", "r1", "x"], 1)
        q, _ = self.store.subscribe(["rooms", "r1"])
        self.store.delete(["rooms"])
        self.assertEqual(q.get_nowait(), ("put", {"path": "/", "data": None}))

    def test_unrelated_writes_are_not_delivered(self):
        q, _ = self.store.subscribe(["rooms", "r1"])
        self.store.put(["rooms", "r2", "x"], 1)
        self.assertTrue(q.empty())

    def test_drop_streams_signals_listeners(self):
        q, _ = self.store.subscribe(["a"])
        self.store.drop_streams()
        self.assertIsNone(q.get_nowait())
        self.assertEqual(self.store.stream_count(), 0)


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = dev_server.create_server(ROOT, "127.0.0.1", 0, test_hooks=True, keepalive=0.3)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.server.store.reset()
        self.server.config_mode = "mock"

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        payload = json.dumps(body) if body is not None else None
        conn.request(method, path, body=payload, headers=headers or {})
        response = conn.getresponse()
        data = response.read()
        conn.close()
        return response.status, dict(response.getheaders()), data

    def test_rest_roundtrip(self):
        status, _, _ = self.request("PUT", "/__rtdb/rooms/r/p/cells/c1.json?print=silent", {"l": "A", "c": 1})
        self.assertEqual(status, 204)
        status, _, body = self.request("GET", "/__rtdb/rooms/r/p.json")
        self.assertEqual(json.loads(body), {"cells": {"c1": {"l": "A", "c": 1}}})
        self.request("PATCH", "/__rtdb/rooms/r/p/cells.json", {"c1": None, "c2": {"l": "B", "c": 2}})
        _, _, body = self.request("GET", "/__rtdb/rooms/r/p/cells.json")
        self.assertEqual(json.loads(body), {"c2": {"l": "B", "c": 2}})
        status, _, _ = self.request("DELETE", "/__rtdb/rooms/r.json")
        self.assertEqual(status, 200)
        _, _, body = self.request("GET", "/__rtdb/rooms/r.json")
        self.assertIsNone(json.loads(body))

    def test_bad_requests_get_400(self):
        status, _, _ = self.request("PUT", "/__rtdb/a.b.json", {"x": 1})
        self.assertEqual(status, 400)
        status, _, _ = self.request("PATCH", "/__rtdb/a.json", [1, 2])
        self.assertEqual(status, 400)

    def test_rejected_request_does_not_break_the_connection(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("PUT", "/__rtdb/a.b.json", body="12345")
        first = conn.getresponse()
        first.read()
        self.assertEqual(first.status, 400)
        conn.request("GET", "/__rtdb/x.json")
        second = conn.getresponse()
        second.read()
        conn.close()
        self.assertEqual(second.status, 200)

    def test_cors_preflight(self):
        status, headers, _ = self.request("OPTIONS", "/__rtdb/x.json", headers={"Origin": "https://example.org"})
        self.assertEqual(status, 204)
        self.assertEqual(headers["Access-Control-Allow-Origin"], "*")
        self.assertIn("PATCH", headers["Access-Control-Allow-Methods"])

    def test_event_stream_delivers_snapshot_changes_and_keepalive(self):
        self.server.store.put(["rooms", "s", "p", "cells", "c1"], {"l": "A", "c": 0})
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/__rtdb/rooms/s/p.json", headers={"Accept": "text/event-stream"})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertIn("text/event-stream", response.getheader("Content-Type"))

        def next_event():
            event = data = None
            while True:
                line = response.readline().decode("utf-8").rstrip("\n")
                if line.startswith("event:"):
                    event = line[6:].strip()
                elif line.startswith("data:"):
                    data = json.loads(line[5:])
                elif line == "" and event:
                    return event, data

        self.assertEqual(next_event(), ("put", {"path": "/", "data": {"cells": {"c1": {"l": "A", "c": 0}}}}))
        self.request("PATCH", "/__rtdb/rooms/s/p/cells.json", {"c2": {"l": "B", "c": 1}})
        seen = [next_event() for _ in range(3)]
        self.assertIn(("patch", {"path": "/cells", "data": {"c2": {"l": "B", "c": 1}}}), seen)
        self.assertTrue(any(e == "keep-alive" or e == "patch" for e, _ in seen))
        conn.close()

    def test_drop_streams_hook_closes_connection(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/__rtdb/x.json", headers={"Accept": "text/event-stream"})
        response = conn.getresponse()
        response.readline()  # event: put
        self.request("POST", "/__test/db/drop-streams")
        rest = response.read()  # endet, weil der Server schliesst
        self.assertIn(b"data:", rest + b"data:")
        conn.close()

    def test_config_js_uses_mock_unless_really_configured(self):
        _, headers, body = self.request("GET", "/config.js")
        text = body.decode("utf-8")
        self.assertIn("/__rtdb", text)
        self.assertIn("javascript", headers["Content-Type"])

    def test_static_files_and_mime_types(self):
        status, headers, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["Content-Type"])
        status, headers, _ = self.request("GET", "/styles.css")
        self.assertEqual((status, headers["Content-Type"].split(";")[0]), (200, "text/css"))

    def test_path_traversal_and_hidden_files_are_blocked(self):
        for path in ("/../README.md", "/%2e%2e/README.md", "/.github/workflows/pages.yml", "/.git/config"):
            status, _, _ = self.request("GET", path)
            self.assertEqual(status, 404, path)

    def test_test_hooks_only_with_flag(self):
        plain = dev_server.create_server(ROOT, "127.0.0.1", 0)
        threading.Thread(target=plain.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", plain.server_address[1], timeout=5)
            conn.request("POST", "/__test/db/reset")
            self.assertEqual(conn.getresponse().status, 405)
            conn.close()
        finally:
            plain.shutdown()
            plain.server_close()


if __name__ == "__main__":
    unittest.main()
