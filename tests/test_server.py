#!/usr/bin/env python3
"""Smoke tests for Async Key System (stdlib unittest only).

Run:  python3 -m unittest discover -s tests -v
"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server  # noqa: E402


def http_json(base, path, method="GET", payload=None, token=None):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["X-Admin-Token"] = token
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        finally:
            exc.close()
        return exc.code, json.loads(body) if body else {}


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        server._STORE = server.LocalStorage(os.path.join(cls.tmp.name, "keys.json"))
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.KeySystemHandler)
        cls.httpd.daemon_threads = True
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.tmp.cleanup()
        server._STORE = None

    def login(self):
        status, data = http_json(self.base, "/api/admin/login", "POST",
                                 {"password": server.ADMIN_PASSWORD})
        self.assertEqual(status, 200, data)
        return data["token"]

    def test_health(self):
        status, data = http_json(self.base, "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["storage"], "local")

    def test_login_bad_and_good(self):
        status, _ = http_json(self.base, "/api/admin/login", "POST", {"password": "wrong"})
        self.assertEqual(status, 401)
        token = self.login()
        status, data = http_json(self.base, "/api/admin/keys", token=token)
        self.assertEqual(status, 200)
        self.assertIn("keys", data)

    def test_admin_requires_token(self):
        status, _ = http_json(self.base, "/api/admin/keys")
        self.assertEqual(status, 401)

    def test_key_lifecycle(self):
        token = self.login()
        status, data = http_json(
            self.base, "/api/admin/keys", "POST",
            {"duration": -1, "note": "test", "script": "https://example.com/raw.lua"},
            token=token,
        )
        self.assertEqual(status, 200, data)
        entry = data["entry"]
        key = entry["key"]
        self.assertRegex(key, r"^ASYNCTAS-[A-Z2-9]{7}-[A-Z2-9]{9}-[A-Z2-9]{7}$")
        self.assertIsNone(entry["expires_at"])
        self.assertEqual(
            entry["script"],
            'loadstring(game:HttpGet("https://example.com/raw.lua"))()',
        )

        status, data = http_json(self.base, "/api/validate?key=" + key)
        self.assertTrue(data["valid"])
        self.assertEqual(data["script"], entry["script"])

        req = urllib.request.Request(self.base + "/api/script?key=" + key)
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read().decode("utf-8")
        self.assertEqual(body, entry["script"])

        status, data = http_json(
            self.base, "/api/admin/keys/update", "POST",
            {"key": key, "revoked": True, "script": "print('hi')"},
            token=token,
        )
        self.assertEqual(status, 200, data)
        status, data = http_json(self.base, "/api/validate?key=" + key)
        self.assertFalse(data["valid"])
        self.assertEqual(data["reason"], "revoked")

        status, data = http_json(self.base, "/api/admin/keys/delete", "POST",
                                 {"key": key}, token=token)
        self.assertEqual(status, 200)
        status, data = http_json(self.base, "/api/validate?key=" + key)
        self.assertEqual(data["reason"], "invalid")

    def test_expiring_key(self):
        token = self.login()
        status, data = http_json(self.base, "/api/admin/keys", "POST",
                                 {"duration": 1, "script": "print('1s')"}, token=token)
        self.assertEqual(status, 200, data)
        key = data["entry"]["key"]
        self.assertIsNotNone(data["entry"]["expires_at"])
        time.sleep(1.2)
        status, data = http_json(self.base, "/api/validate?key=" + key)
        self.assertFalse(data["valid"])
        self.assertEqual(data["reason"], "expired")

    def test_bad_duration(self):
        token = self.login()
        status, data = http_json(self.base, "/api/admin/keys", "POST",
                                 {"duration": 0}, token=token)
        self.assertEqual(status, 400, data)

    def test_invalid_key_format_lookup(self):
        status, data = http_json(self.base, "/api/validate?key=ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC")
        self.assertEqual(status, 200)
        self.assertFalse(data["valid"])


class FakeGistHandler(BaseHTTPRequestHandler):
    file_content = '{"keys": {}}'
    calls = []

    def log_message(self, *args):
        pass

    def _reply(self, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        FakeGistHandler.calls.append("GET")
        self._reply({"files": {"keys.json": {"content": FakeGistHandler.file_content}}})

    def do_PATCH(self):
        FakeGistHandler.calls.append("PATCH")
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        FakeGistHandler.file_content = payload["files"]["keys.json"]["content"]
        self._reply({"ok": True})


class GistStorageTests(unittest.TestCase):
    def test_gist_roundtrip(self):
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), FakeGistHandler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            base = "http://127.0.0.1:%d" % httpd.server_address[1]
            store = server.GistStorage("token", "gist123", api_base=base, cache_ttl=0)
            data = store.load()
            self.assertEqual(data, {"keys": {}})
            data["keys"]["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"] = {"script": "x"}
            store.save(data)
            self.assertEqual(store.load()["keys"]["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"]["script"], "x")
        finally:
            httpd.shutdown()
            httpd.server_close()


if __name__ == "__main__":
    unittest.main()
