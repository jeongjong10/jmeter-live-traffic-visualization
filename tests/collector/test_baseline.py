"""Unit tests for the baseline run: kept outside the recent-run limit, set/cleared/read through the API."""
import http.client
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src" / "collector"))

import server  # noqa: E402
from run_store import RunStore  # noqa: E402


def record(store: RunStore, start: int, plan: str = "plan") -> str:
    run = store.start(start, {"testPlan": plan})
    store.append({"phase": "completed", "timestamp": start + 1}, None)
    store.end(start + 2)
    return run["id"]


class RunStoreBaselineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "runs"

    def tearDown(self):
        self.tmp.cleanup()

    def test_baseline_is_kept_outside_the_recent_run_limit(self):
        store = RunStore(self.root, keep=2)
        baseline = record(store, 1000, "baseline plan")
        store.set_baseline(baseline)
        for start in range(2, 7):
            record(store, start * 1000)
        ids = store.ids()
        # The two newest runs plus the baseline; the baseline does not take one of the two places.
        self.assertEqual([f"{6000:015d}", f"{5000:015d}", baseline], ids)
        self.assertEqual(baseline, store.baseline())
        self.assertEqual("baseline plan", store.meta(baseline)["plan"]["testPlan"])
        self.assertEqual([False, False, True], [row["baseline"] for row in store.summaries()])

    def test_cleared_baseline_falls_back_under_the_limit(self):
        store = RunStore(self.root, keep=2)
        baseline = record(store, 1000)
        store.set_baseline(baseline)
        record(store, 2000); record(store, 3000)
        store.set_baseline(None)
        self.assertIsNone(store.baseline())
        record(store, 4000)
        self.assertNotIn(baseline, store.ids())

    def test_unknown_run_cannot_be_the_baseline(self):
        store = RunStore(self.root)
        record(store, 1000)
        with self.assertRaises(KeyError):
            store.set_baseline("../outside")
        self.assertIsNone(store.baseline())

    def test_baseline_survives_a_restart_and_a_new_baseline_replaces_it(self):
        store = RunStore(self.root)
        first = record(store, 1000); second = record(store, 2000)
        store.set_baseline(first)
        self.assertEqual(first, RunStore(self.root).baseline())
        store.set_baseline(second)
        self.assertEqual(second, RunStore(self.root).baseline())


def call(port, method, path, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path, body=None if body is None else json.dumps(body), headers={"Content-Type": "application/json"})
    response = conn.getresponse()
    data = response.read()
    conn.close()
    return response.status, json.loads(data) if data else None


class BaselineApiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved_runs = server.RUNS
        server.RUNS = RunStore(Path(self.tmp.name) / "runs", keep=2)
        self.ended = record(server.RUNS, 1000, "ended plan")
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        server.RUNS = self.saved_runs
        self.tmp.cleanup()

    def test_set_read_and_clear(self):
        self.assertEqual((200, {"baseline": None}), call(self.port, "GET", "/api/baseline"))
        status, body = call(self.port, "POST", "/collector/api/baseline", {"id": self.ended})
        self.assertEqual(200, status)
        self.assertEqual({"id": self.ended, "startedAt": 1000, "endedAt": 1002, "testPlan": "ended plan"}, body["baseline"])
        self.assertEqual(self.ended, call(self.port, "GET", "/api/baseline")[1]["baseline"]["id"])
        self.assertTrue(call(self.port, "GET", "/api/runs")[1]["runs"][0]["baseline"])
        self.assertEqual((200, {"baseline": None}), call(self.port, "DELETE", "/api/baseline"))
        self.assertEqual((200, {"baseline": None}), call(self.port, "GET", "/api/baseline"))

    def test_rejects_unknown_malformed_and_running_runs(self):
        self.assertEqual(404, call(self.port, "POST", "/api/baseline", {"id": "999"})[0])
        self.assertEqual(400, call(self.port, "POST", "/api/baseline", {"run": self.ended})[0])
        running = server.RUNS.start(5000, None)["id"]
        self.assertEqual(409, call(self.port, "POST", "/api/baseline", {"id": running})[0])
        self.assertEqual((200, {"baseline": None}), call(self.port, "GET", "/api/baseline"))


if __name__ == "__main__":
    unittest.main()
