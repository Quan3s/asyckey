#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Async Key System - Roblox key server (Python stdlib only).

- Keys are stored in a GitHub Gist (GITHUB_TOKEN + GIST_ID) or a local JSON
  file when Gist is not configured.
- Admin password defaults to 11082012 (override with ADMIN_PASSWORD).
- Roblox clients validate a key through /api/validate or /api/script.
"""

from __future__ import annotations

import copy
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
DATA_DIR = os.path.join(BASE_DIR, "data")
LOCAL_STORE_PATH = os.path.join(DATA_DIR, "keys.json")

ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "11082012")
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
GIST_ID = os.environ.get("GIST_ID", "").strip()
GIST_FILENAME = os.environ.get("GIST_FILENAME", "keys.json")
GITHUB_API = os.environ.get("GITHUB_API_BASE", "https://api.github.com").rstrip("/")
PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("HOST", "0.0.0.0")
SESSION_TTL = int(os.environ.get("SESSION_TTL", str(12 * 3600)))
READ_CACHE_TTL = float(os.environ.get("READ_CACHE_TTL", "5"))
KEY_PREFIX = "ASYNCTAS"
MAX_SCRIPT_BYTES = 512 * 1024

DATA_LOCK = threading.RLock()
_STORE = None
_STORE_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------

class Storage:
    mode = "base"

    def load(self) -> dict:
        raise NotImplementedError

    def save(self, data: dict) -> None:
        raise NotImplementedError


class LocalStorage(Storage):
    mode = "local"

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.RLock()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if not os.path.exists(path):
            self._write({"keys": {}})

    def _read(self) -> dict:
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (FileNotFoundError, json.JSONDecodeError):
            return {"keys": {}}
        if not isinstance(data, dict):
            return {"keys": {}}
        data.setdefault("keys", {})
        return data

    def _write(self, data: dict) -> None:
        tmp = "%s.%s.%s.tmp" % (self.path, os.getpid(), threading.get_ident())
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, self.path)

    def load(self) -> dict:
        with self._lock:
            return self._read()

    def save(self, data: dict) -> None:
        with self._lock:
            self._write(data)


class GistStorage(Storage):
    mode = "gist"

    def __init__(self, token: str, gist_id: str, filename: str = "keys.json",
                 api_base: str = GITHUB_API, cache_ttl: float = READ_CACHE_TTL):
        self.token = token
        self.gist_id = gist_id
        self.filename = filename
        self.api_base = api_base.rstrip("/")
        self.cache_ttl = cache_ttl
        self._lock = threading.RLock()
        self._cache = None
        self._cache_at = 0.0

    def _api(self, method: str, payload: dict | None = None) -> dict:
        if not self.gist_id:
            raise RuntimeError("Thiếu GIST_ID.")
        url = "%s/gists/%s" % (self.api_base, self.gist_id)
        headers = {
            "Authorization": "Bearer " + self.token,
            "Accept": "application/vnd.github+json",
            "User-Agent": "async-key-system",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        body = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:300]
            raise RuntimeError("GitHub API %s: %s" % (exc.code, detail)) from exc
        except urllib.error.URLError as exc:
            raise RuntimeError("Không kết nối được GitHub API: %s" % (exc.reason,)) from exc
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise RuntimeError("GitHub API trả về dữ liệu không hợp lệ.") from exc

    def _fetch_raw(self, url: str) -> str:
        req = urllib.request.Request(url, headers={
            "Authorization": "Bearer " + self.token,
            "User-Agent": "async-key-system",
        })
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            raise RuntimeError("GitHub raw %s: không đọc được gist." % exc.code) from exc
        except urllib.error.URLError as exc:
            raise RuntimeError("Không kết nối được GitHub: %s" % (exc.reason,)) from exc

    def load(self) -> dict:
        with self._lock:
            if self._cache is not None and (time.monotonic() - self._cache_at) < self.cache_ttl:
                return copy.deepcopy(self._cache)
            gist = self._api("GET")
            files = gist.get("files") or {}
            file_info = files.get(self.filename) or {}
            content = (file_info.get("content") or "").strip()
            if file_info.get("truncated") and file_info.get("raw_url"):
                content = self._fetch_raw(file_info["raw_url"]).strip()
            data = {"keys": {}}
            if content:
                try:
                    parsed = json.loads(content)
                    if isinstance(parsed, dict):
                        data = parsed
                        data.setdefault("keys", {})
                except json.JSONDecodeError:
                    pass
            self._cache = data
            self._cache_at = time.monotonic()
            return copy.deepcopy(data)

    def save(self, data: dict) -> None:
        with self._lock:
            payload = {
                "files": {
                    self.filename: {
                        "content": json.dumps(data, ensure_ascii=False, indent=2),
                    }
                }
            }
            self._api("PATCH", payload)
            self._cache = copy.deepcopy(data)
            self._cache_at = time.monotonic()


def make_storage() -> Storage:
    if GITHUB_TOKEN and GIST_ID:
        return GistStorage(GITHUB_TOKEN, GIST_ID)
    if GITHUB_TOKEN and not GIST_ID:
        print("[keysystem] Có GITHUB_TOKEN nhưng thiếu GIST_ID -> dùng lưu trữ local.",
              file=sys.stderr)
    return LocalStorage(LOCAL_STORE_PATH)


def get_store() -> Storage:
    global _STORE
    with _STORE_LOCK:
        if _STORE is None:
            _STORE = make_storage()
        return _STORE


# ---------------------------------------------------------------------------
# Keys
# ---------------------------------------------------------------------------

KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
URL_ONLY_RE = re.compile(r"^https?://\S+$")


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def now_ts() -> int:
    return int(time.time())


def generate_key() -> str:
    def seg(n: int) -> str:
        return "".join(secrets.choice(KEY_ALPHABET) for _ in range(n))

    return "%s-%s-%s-%s" % (KEY_PREFIX, seg(7), seg(9), seg(7))


def normalize_key(value) -> str:
    return str(value or "").strip().upper()


def normalize_script(value) -> str:
    script = str(value or "").strip()
    if URL_ONLY_RE.match(script):
        url = script.replace('"', "%22")
        return 'loadstring(game:HttpGet("%s"))()' % url
    return script


def entry_status(entry: dict) -> str:
    if entry.get("revoked"):
        return "revoked"
    expires_at = entry.get("expires_at")
    if expires_at is not None and int(expires_at) <= now_ts():
        return "expired"
    return "active"


def public_entry(key: str, entry: dict) -> dict:
    return {
        "key": key,
        "status": entry_status(entry),
        "created_at": entry.get("created_at"),
        "updated_at": entry.get("updated_at"),
        "expires_at": entry.get("expires_at"),
        "note": entry.get("note", ""),
        "script": entry.get("script", ""),
        "revoked": bool(entry.get("revoked")),
    }


def list_keys() -> list:
    data = get_store().load()
    items = []
    for key, entry in (data.get("keys") or {}).items():
        if isinstance(entry, dict):
            items.append(public_entry(key, entry))
    items.sort(key=lambda item: item.get("created_at") or 0, reverse=True)
    return items


def create_key(duration: int, script: str, note: str) -> dict:
    expires_at = None if duration == -1 else now_ts() + duration
    with DATA_LOCK:
        store = get_store()
        data = store.load()
        keys = data.setdefault("keys", {})
        key = generate_key()
        while key in keys:
            key = generate_key()
        entry = {
            "created_at": now_ts(),
            "updated_at": now_ts(),
            "expires_at": expires_at,
            "script": script,
            "note": note,
            "revoked": False,
        }
        keys[key] = entry
        store.save(data)
    return public_entry(key, entry)


def update_key(payload: dict) -> dict:
    key = normalize_key(payload.get("key"))
    if not key:
        raise ApiError(400, "Thiếu key.")
    with DATA_LOCK:
        store = get_store()
        data = store.load()
        keys = data.get("keys") or {}
        entry = keys.get(key)
        if not isinstance(entry, dict):
            raise ApiError(404, "Key không tồn tại.")

        if "script" in payload:
            script = normalize_script(payload.get("script"))
            if len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
                raise ApiError(413, "Script quá lớn.")
            entry["script"] = script
        if "note" in payload:
            entry["note"] = str(payload.get("note") or "").strip()[:200]
        if "revoked" in payload:
            raw_revoked = payload.get("revoked")
            if isinstance(raw_revoked, str):
                entry["revoked"] = raw_revoked.strip().lower() in ("1", "true", "yes", "on")
            else:
                entry["revoked"] = bool(raw_revoked)
        if payload.get("duration") is not None:
            duration = parse_duration(payload)
            entry["expires_at"] = None if duration == -1 else now_ts() + duration
        elif "expires_at" in payload:
            raw_expiry = payload.get("expires_at")
            if raw_expiry is None:
                entry["expires_at"] = None
            else:
                try:
                    entry["expires_at"] = int(raw_expiry)
                except (TypeError, ValueError):
                    raise ApiError(400, "expires_at phải là số nguyên hoặc null.")

        entry["updated_at"] = now_ts()
        store.save(data)
    return public_entry(key, entry)


def delete_key(key_value) -> str:
    key = normalize_key(key_value)
    if not key:
        raise ApiError(400, "Thiếu key.")
    with DATA_LOCK:
        store = get_store()
        data = store.load()
        keys = data.get("keys") or {}
        if key not in keys:
            raise ApiError(404, "Key không tồn tại.")
        del keys[key]
        store.save(data)
    return key


def validate_key(raw_key) -> dict:
    key = normalize_key(raw_key)
    if not key:
        return {"valid": False, "reason": "missing", "message": "Thiếu key."}
    data = get_store().load()
    entry = (data.get("keys") or {}).get(key)
    if not isinstance(entry, dict):
        return {"valid": False, "reason": "invalid", "message": "Key không tồn tại."}
    status = entry_status(entry)
    if status == "revoked":
        return {"valid": False, "reason": "revoked", "message": "Key đã bị thu hồi."}
    if status == "expired":
        return {"valid": False, "reason": "expired", "message": "Key đã hết hạn."}
    return {
        "valid": True,
        "status": "active",
        "key": key,
        "script": entry.get("script", ""),
        "expires_at": entry.get("expires_at"),
    }


def parse_duration(payload: dict) -> int:
    try:
        duration = int(payload.get("duration", -1))
    except (TypeError, ValueError):
        raise ApiError(400, "Thời hạn không hợp lệ.")
    if duration < -1 or duration == 0:
        raise ApiError(400, "Thời hạn phải là -1 (vĩnh viễn) hoặc số giây > 0.")
    return duration


# ---------------------------------------------------------------------------
# Admin sessions / login throttling
# ---------------------------------------------------------------------------

SESSIONS = {}
SESSIONS_LOCK = threading.Lock()

LOGIN_FAILURES = {}
LOGIN_LOCK = threading.Lock()
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECONDS = 60


def create_session() -> str:
    token = secrets.token_urlsafe(32)
    with SESSIONS_LOCK:
        SESSIONS[token] = time.time() + SESSION_TTL
    return token


def session_valid(token: str) -> bool:
    if not token:
        return False
    with SESSIONS_LOCK:
        expires = SESSIONS.get(token)
        if not expires:
            return False
        if expires < time.time():
            SESSIONS.pop(token, None)
            return False
        return True


def revoke_session(token: str) -> None:
    with SESSIONS_LOCK:
        SESSIONS.pop(token, None)


def login_retry_after(ip: str) -> int:
    with LOGIN_LOCK:
        item = LOGIN_FAILURES.get(ip)
        if not item:
            return 0
        count, locked_until = item
        remaining = int(locked_until - time.time())
        if remaining > 0:
            return remaining
        if locked_until:
            LOGIN_FAILURES.pop(ip, None)
        return 0


def register_login_failure(ip: str) -> None:
    with LOGIN_LOCK:
        count, _ = LOGIN_FAILURES.get(ip, (0, 0))
        count += 1
        locked_until = time.time() + LOGIN_LOCK_SECONDS if count >= LOGIN_MAX_FAILS else 0
        LOGIN_FAILURES[ip] = (count, locked_until)


def reset_login_failures(ip: str) -> None:
    with LOGIN_LOCK:
        LOGIN_FAILURES.pop(ip, None)


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------

STATIC_ROUTES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/admin": "admin.html",
    "/admin.html": "admin.html",
}


def lua_escape(text: str) -> str:
    return (str(text).replace("\\", "\\\\").replace('"', '\\"')
            .replace("\r", " ").replace("\n", " "))


class KeySystemHandler(BaseHTTPRequestHandler):
    server_version = "AsyncKeySystem/1.0"
    protocol_version = "HTTP/1.1"

    # -- helpers ---------------------------------------------------------
    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8")

    def _read_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > MAX_SCRIPT_BYTES + 64 * 1024:
            raise ApiError(413, "Body quá lớn.")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype == "application/x-www-form-urlencoded":
            parsed = urllib.parse.parse_qs(raw.decode("utf-8", "replace"))
            return {k: v[-1] for k, v in parsed.items()}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "JSON không hợp lệ.")
        if not isinstance(data, dict):
            raise ApiError(400, "Body phải là JSON object.")
        return data

    def _admin_token(self) -> str:
        token = self.headers.get("X-Admin-Token") or ""
        if not token:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                token = auth[7:].strip()
        if not session_valid(token):
            raise ApiError(401, "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.")
        return token

    def _serve_static(self, name: str) -> None:
        path = os.path.join(STATIC_DIR, name)
        try:
            with open(path, "rb") as fh:
                body = fh.read()
        except OSError:
            raise ApiError(404, "Không tìm thấy file.")
        self._send(200, body, "text/html; charset=utf-8")

    def _serve_script(self, raw_key) -> None:
        result = validate_key(raw_key)
        if result.get("valid"):
            script = result.get("script") or "-- Key hợp lệ nhưng chưa có script được gán."
        else:
            script = 'error("[Async Key System] %s")' % lua_escape(
                result.get("message") or "Key không hợp lệ."
            )
        self._send(200, script.encode("utf-8"), "text/plain; charset=utf-8")

    # -- routes ----------------------------------------------------------
    def do_GET(self):
        try:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)

            if path in STATIC_ROUTES:
                return self._serve_static(STATIC_ROUTES[path])
            if path == "/api/health":
                return self._json({
                    "ok": True,
                    "service": "async-key-system",
                    "storage": get_store().mode,
                    "time": now_ts(),
                })
            if path in ("/api/validate", "/api/check"):
                return self._json(validate_key(query.get("key", [""])[0]))
            if path == "/api/script":
                return self._serve_script(query.get("key", [""])[0])
            if path == "/api/admin/keys":
                self._admin_token()
                return self._json({"ok": True, "keys": list_keys()})
            raise ApiError(404, "Không tìm thấy đường dẫn.")
        except ApiError as exc:
            self._json({"ok": False, "error": exc.message}, exc.status)
        except Exception as exc:  # pragma: no cover - defensive
            print("[keysystem] GET error: %r" % (exc,), file=sys.stderr)
            self._json({"ok": False, "error": "Lỗi máy chủ."}, 500)

    def do_POST(self):
        try:
            path = urllib.parse.urlparse(self.path).path

            if path in ("/api/validate", "/api/check"):
                body = self._read_body()
                return self._json(validate_key(body.get("key")))

            if path == "/api/admin/login":
                return self._admin_login()
            if path == "/api/admin/logout":
                token = self._admin_token()
                revoke_session(token)
                return self._json({"ok": True})
            if path == "/api/admin/keys":
                self._admin_token()
                body = self._read_body()
                duration = parse_duration(body)
                script = normalize_script(body.get("script"))
                if len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
                    raise ApiError(413, "Script quá lớn.")
                note = str(body.get("note") or "").strip()[:200]
                return self._json({"ok": True, "entry": create_key(duration, script, note)})
            if path == "/api/admin/keys/update":
                self._admin_token()
                return self._json({"ok": True, "entry": update_key(self._read_body())})
            if path == "/api/admin/keys/delete":
                self._admin_token()
                body = self._read_body()
                return self._json({"ok": True, "deleted": delete_key(body.get("key"))})

            raise ApiError(404, "Không tìm thấy đường dẫn.")
        except ApiError as exc:
            self._json({"ok": False, "error": exc.message}, exc.status)
        except Exception as exc:  # pragma: no cover - defensive
            print("[keysystem] POST error: %r" % (exc,), file=sys.stderr)
            self._json({"ok": False, "error": "Lỗi máy chủ."}, 500)

    def _admin_login(self) -> None:
        ip = self.client_address[0]
        retry = login_retry_after(ip)
        if retry > 0:
            raise ApiError(429, "Thử quá nhiều lần. Đợi %d giây." % retry)
        body = self._read_body()
        password = str(body.get("password") or "")
        if not hmac.compare_digest(password.encode("utf-8"), ADMIN_PASSWORD.encode("utf-8")):
            register_login_failure(ip)
            raise ApiError(401, "Sai mật khẩu admin.")
        reset_login_failures(ip)
        token = create_session()
        self._json({"ok": True, "token": token, "expires_in": SESSION_TTL})


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), KeySystemHandler)
    server.daemon_threads = True
    print("[keysystem] http://%s:%s  storage=%s" % (HOST, PORT, get_store().mode))
    if ADMIN_PASSWORD == "11082012":
        print("[keysystem] CẢNH BÁO: đang dùng mật khẩu admin mặc định. "
              "Đặt ADMIN_PASSWORD khi deploy.", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[keysystem] bye")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
