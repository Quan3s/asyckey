#!/usr/bin/env node
"use strict";

/**
 * Async Key System - Roblox key server (Node.js, no npm dependencies).
 *
 * - Keys are stored in a GitHub Gist (GITHUB_TOKEN + GIST_ID) or a local JSON
 *   file when Gist is not configured.
 * - Admin password defaults to 11082012 (override with ADMIN_PASSWORD).
 * - Roblox clients validate a key through /api/validate or /api/script.
 */

const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const BASE_DIR = __dirname;
const STATIC_DIR = path.join(BASE_DIR, "static");
const DATA_DIR = path.join(BASE_DIR, "data");
const LOCAL_STORE_PATH = path.join(DATA_DIR, "keys.json");

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "11082012";
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const GIST_ID = (process.env.GIST_ID || "").trim();
const GIST_FILENAME = process.env.GIST_FILENAME || "keys.json";
const GITHUB_API = (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const SESSION_TTL = Number(process.env.SESSION_TTL || 12 * 3600);
const READ_CACHE_TTL = Number(process.env.READ_CACHE_TTL || 5);
const KEY_PREFIX = "ASYNCTAS";
const MAX_SCRIPT_BYTES = 512 * 1024;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const nowTs = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

class LocalStorage {
  constructor(file) {
    this.mode = "local";
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, JSON.stringify({ keys: {} }, null, 2));
    }
  }

  async load() {
    try {
      const raw = await fsp.readFile(this.file, "utf8");
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) return { keys: {} };
      if (!data.keys || typeof data.keys !== "object") data.keys = {};
      return data;
    } catch {
      return { keys: {} };
    }
  }

  async save(data) {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
    await fsp.rename(tmp, this.file);
  }
}

class GistStorage {
  constructor(token, gistId, filename = "keys.json", apiBase = GITHUB_API, cacheTtl = READ_CACHE_TTL) {
    this.mode = "gist";
    this.token = token;
    this.gistId = gistId;
    this.filename = filename;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.cacheTtl = cacheTtl;
    this.cache = null;
    this.cacheAt = 0;
  }

  async api(method, payload) {
    if (!this.gistId) throw new Error("Thiếu GIST_ID.");
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "async-key-system",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const options = { method, headers };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(payload);
    }
    let response;
    try {
      response = await fetch(`${this.apiBase}/gists/${this.gistId}`, options);
    } catch (err) {
      throw new Error(`Không kết nối được GitHub API: ${err.message}`);
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`GitHub API ${response.status}: ${detail}`);
    }
    if (response.status === 204) return {};
    return response.json();
  }

  async fetchRaw(url) {
    let response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}`, "User-Agent": "async-key-system" },
      });
    } catch (err) {
      throw new Error(`Không kết nối được GitHub: ${err.message}`);
    }
    if (!response.ok) throw new Error(`GitHub raw ${response.status}: không đọc được gist.`);
    return response.text();
  }

  async load() {
    if (this.cache !== null && (Date.now() - this.cacheAt) / 1000 < this.cacheTtl) {
      return structuredClone(this.cache);
    }
    const gist = await this.api("GET");
    const fileInfo = (gist.files || {})[this.filename] || {};
    let content = String(fileInfo.content || "").trim();
    if (fileInfo.truncated && fileInfo.raw_url) {
      content = String(await this.fetchRaw(fileInfo.raw_url)).trim();
    }
    let data = { keys: {} };
    if (content) {
      try {
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed;
          if (!data.keys || typeof data.keys !== "object") data.keys = {};
        }
      } catch {
        /* giữ data rỗng nếu gist bị hỏng */
      }
    }
    this.cache = data;
    this.cacheAt = Date.now();
    return structuredClone(data);
  }

  async save(data) {
    const payload = {
      files: { [this.filename]: { content: JSON.stringify(data, null, 2) } },
    };
    await this.api("PATCH", payload);
    this.cache = structuredClone(data);
    this.cacheAt = Date.now();
  }
}

let store = null;

function makeStorage() {
  if (GITHUB_TOKEN && GIST_ID) return new GistStorage(GITHUB_TOKEN, GIST_ID);
  if (GITHUB_TOKEN && !GIST_ID) {
    console.error("[keysystem] Có GITHUB_TOKEN nhưng thiếu GIST_ID -> dùng lưu trữ local.");
  }
  return new LocalStorage(LOCAL_STORE_PATH);
}

function getStore() {
  if (!store) store = makeStorage();
  return store;
}

function setStore(next) {
  store = next;
}

// Serialize read-modify-write operations on the key data.
let dataQueue = Promise.resolve();

function withDataLock(fn) {
  const run = dataQueue.then(fn, fn);
  dataQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const URL_ONLY_RE = /^https?:\/\/\S+$/;

function randomSegment(length) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
  }
  return out;
}

function generateKey() {
  return `${KEY_PREFIX}-${randomSegment(7)}-${randomSegment(9)}-${randomSegment(7)}`;
}

function normalizeKey(value) {
  return String(value || "").trim().toUpperCase();
}

function normalizeScript(value) {
  const script = String(value || "").trim();
  if (URL_ONLY_RE.test(script)) {
    return `loadstring(game:HttpGet("${script.replace(/"/g, "%22")}"))()`;
  }
  return script;
}

function entryStatus(entry) {
  if (entry.revoked) return "revoked";
  if (entry.expires_at !== null && entry.expires_at !== undefined) {
    if (Number(entry.expires_at) <= nowTs()) return "expired";
  }
  return "active";
}

function publicEntry(key, entry) {
  const accounts = Array.isArray(entry.accounts) ? entry.accounts : [];
  return {
    key,
    status: entryStatus(entry),
    created_at: entry.created_at ?? null,
    updated_at: entry.updated_at ?? null,
    expires_at: entry.expires_at ?? null,
    note: entry.note || "",
    script: entry.script || "",
    revoked: Boolean(entry.revoked),
    max_accounts: entryMaxAccounts(entry),
    accounts,
    accounts_used: accounts.length,
  };
}

function entryMaxAccounts(entry) {
  const value = Number(entry.max_accounts);
  return Number.isInteger(value) && value > 0 ? value : -1;
}

function toBool(value) {
  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

async function listKeys() {
  const data = await getStore().load();
  const items = [];
  for (const [key, entry] of Object.entries(data.keys || {})) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      items.push(publicEntry(key, entry));
    }
  }
  items.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  return items;
}

async function createKey(duration, script, note, maxAccounts = -1) {
  return withDataLock(async () => {
    const target = getStore();
    const data = await target.load();
    if (!data.keys || typeof data.keys !== "object") data.keys = {};
    let key = generateKey();
    while (Object.prototype.hasOwnProperty.call(data.keys, key)) key = generateKey();
    const entry = {
      created_at: nowTs(),
      updated_at: nowTs(),
      expires_at: duration === -1 ? null : nowTs() + duration,
      script,
      note,
      revoked: false,
      max_accounts: maxAccounts,
      accounts: [],
    };
    data.keys[key] = entry;
    await target.save(data);
    return publicEntry(key, entry);
  });
}

function parseMaxAccounts(payload) {
  if (!("max_accounts" in payload) || payload.max_accounts === null || payload.max_accounts === "") {
    return -1;
  }
  const value = Number(payload.max_accounts);
  if (!Number.isInteger(value) || (value !== -1 && value < 1)) {
    throw new ApiError(400, "max_accounts phải là -1 (không giới hạn) hoặc số nguyên >= 1.");
  }
  return value;
}

function parseDuration(payload) {
  const raw = payload.duration === undefined ? -1 : payload.duration;
  const duration = Number(raw);
  if (!Number.isInteger(duration) || duration < -1 || duration === 0) {
    throw new ApiError(400, "Thời hạn phải là -1 (vĩnh viễn) hoặc số giây > 0.");
  }
  return duration;
}

async function updateKey(payload) {
  const key = normalizeKey(payload.key);
  if (!key) throw new ApiError(400, "Thiếu key.");
  return withDataLock(async () => {
    const target = getStore();
    const data = await target.load();
    const entry = (data.keys || {})[key];
    if (!entry || typeof entry !== "object") throw new ApiError(404, "Key không tồn tại.");

    if ("script" in payload) {
      const script = normalizeScript(payload.script);
      if (Buffer.byteLength(script, "utf8") > MAX_SCRIPT_BYTES) {
        throw new ApiError(413, "Script quá lớn.");
      }
      entry.script = script;
    }
    if ("note" in payload) {
      entry.note = String(payload.note || "").trim().slice(0, 200);
    }
    if ("revoked" in payload) {
      entry.revoked = toBool(payload.revoked);
    }
    if ("max_accounts" in payload) {
      entry.max_accounts = parseMaxAccounts(payload);
    }
    if ("reset_accounts" in payload && toBool(payload.reset_accounts)) {
      entry.accounts = [];
    }
    if (payload.duration !== undefined && payload.duration !== null) {
      const duration = parseDuration(payload);
      entry.expires_at = duration === -1 ? null : nowTs() + duration;
    } else if ("expires_at" in payload) {
      const raw = payload.expires_at;
      if (raw === null || raw === undefined) {
        entry.expires_at = null;
      } else {
        const expiry = Number(raw);
        if (!Number.isInteger(expiry)) {
          throw new ApiError(400, "expires_at phải là số nguyên hoặc null.");
        }
        entry.expires_at = expiry;
      }
    }
    entry.updated_at = nowTs();
    data.keys[key] = entry;
    await target.save(data);
    return publicEntry(key, entry);
  });
}

async function deleteKey(value) {
  const key = normalizeKey(value);
  if (!key) throw new ApiError(400, "Thiếu key.");
  return withDataLock(async () => {
    const target = getStore();
    const data = await target.load();
    if (!data.keys || !(key in data.keys)) throw new ApiError(404, "Key không tồn tại.");
    delete data.keys[key];
    await target.save(data);
    return key;
  });
}

async function validateKey(rawKey, accountName) {
  const key = normalizeKey(rawKey);
  if (!key) return { valid: false, reason: "missing", message: "Thiếu key." };
  return withDataLock(async () => {
    const target = getStore();
    const data = await target.load();
    const entry = (data.keys || {})[key];
    if (!entry || typeof entry !== "object") {
      return { valid: false, reason: "invalid", message: "Key không tồn tại." };
    }
    const status = entryStatus(entry);
    if (status === "revoked") {
      return { valid: false, reason: "revoked", message: "Key đã bị thu hồi." };
    }
    if (status === "expired") {
      return { valid: false, reason: "expired", message: "Key đã hết hạn." };
    }

    const maxAccounts = entryMaxAccounts(entry);
    if (!Array.isArray(entry.accounts)) entry.accounts = [];

    if (maxAccounts > 0) {
      const account = String(accountName || "").trim();
      if (!account) {
        return {
          valid: false,
          reason: "account_required",
          message: "Cần gửi tên account Roblox (account).",
        };
      }
      const alreadyBound = entry.accounts.some(
        (item) => String(item).toLowerCase() === account.toLowerCase(),
      );
      if (!alreadyBound) {
        if (entry.accounts.length >= maxAccounts) {
          return {
            valid: false,
            reason: "account_limit",
            message: `Key đã đủ ${maxAccounts} account.`,
          };
        }
        entry.accounts.push(account);
        entry.updated_at = nowTs();
        await target.save(data);
      }
    }

    return {
      valid: true,
      status: "active",
      key,
      script: entry.script || "",
      expires_at: entry.expires_at ?? null,
      max_accounts: maxAccounts,
      accounts_used: entry.accounts.length,
    };
  });
}

// ---------------------------------------------------------------------------
// Loader generator
// ---------------------------------------------------------------------------

function luaString(value) {
  return JSON.stringify(String(value));
}

function luaLongString(value) {
  const text = String(value);
  let level = 0;
  while (text.includes(`]${"=".repeat(level)}]`)) level += 1;
  const equals = "=".repeat(level);
  return `[${equals}[\n${text}]${equals}]`;
}

async function buildLoader(script, apiUrl) {
  const template = await fsp.readFile(path.join(BASE_DIR, "keysystem.lua"), "utf8");
  let loader = template.replace(
    /^local API_URL = .*$/m,
    () => `local API_URL = ${luaString(apiUrl)}`,
  );
  loader = loader.replace(
    /^local EMBEDDED_SCRIPT = .*$/m,
    () => `local EMBEDDED_SCRIPT = ${luaLongString(script)}`,
  );
  return loader;
}

// ---------------------------------------------------------------------------
// Admin sessions / login throttling
// ---------------------------------------------------------------------------

const sessions = new Map();
const loginFailures = new Map();
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_SECONDS = 60;

function createSession() {
  const token = crypto.randomBytes(32).toString("base64url");
  sessions.set(token, Date.now() + SESSION_TTL * 1000);
  return token;
}

function sessionValid(token) {
  if (!token) return false;
  const expires = sessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function loginRetryAfter(ip) {
  const item = loginFailures.get(ip);
  if (!item) return 0;
  const remaining = Math.ceil((item.lockedUntil - Date.now()) / 1000);
  if (remaining > 0) return remaining;
  if (item.lockedUntil) loginFailures.delete(ip);
  return 0;
}

function registerLoginFailure(ip) {
  const item = loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  item.count += 1;
  if (item.count >= LOGIN_MAX_FAILS) item.lockedUntil = Date.now() + LOGIN_LOCK_SECONDS * 1000;
  loginFailures.set(ip, item);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const STATIC_ROUTES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/admin": "admin.html",
  "/admin.html": "admin.html",
};

function luaEscape(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, " ")
    .replace(/\n/g, " ");
}

function sendRaw(res, status, body, contentType) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendJson(res, payload, status = 200) {
  sendRaw(res, status, Buffer.from(JSON.stringify(payload), "utf8"), "application/json; charset=utf-8");
}

async function readBody(req) {
  const limit = MAX_SCRIPT_BYTES + 64 * 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, "Body quá lớn.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype === "application/x-www-form-urlencoded") {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "JSON không hợp lệ.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ApiError(400, "Body phải là JSON object.");
  }
  return data;
}

function adminToken(req) {
  let token = String(req.headers["x-admin-token"] || "");
  if (!token) {
    const auth = String(req.headers.authorization || "");
    if (auth.toLowerCase().startsWith("bearer ")) token = auth.slice(7).trim();
  }
  if (!sessionValid(token)) {
    throw new ApiError(401, "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.");
  }
  return token;
}

async function serveStatic(res, name) {
  let body;
  try {
    body = await fsp.readFile(path.join(STATIC_DIR, name));
  } catch {
    throw new ApiError(404, "Không tìm thấy file.");
  }
  sendRaw(res, 200, body, "text/html; charset=utf-8");
}

async function serveScript(res, rawKey, accountName) {
  const result = await validateKey(rawKey, accountName);
  const script = result.valid
    ? result.script || "-- Key hợp lệ nhưng chưa có script được gán."
    : `error("[Async Key System] ${luaEscape(result.message || "Key không hợp lệ.")}")`;
  sendRaw(res, 200, Buffer.from(script, "utf8"), "text/plain; charset=utf-8");
}

async function adminLogin(req, res) {
  const ip = clientIp(req);
  const retry = loginRetryAfter(ip);
  if (retry > 0) throw new ApiError(429, `Thử quá nhiều lần. Đợi ${retry} giây.`);
  const body = await readBody(req);
  if (!safeEqual(body.password || "", ADMIN_PASSWORD)) {
    registerLoginFailure(ip);
    throw new ApiError(401, "Sai mật khẩu admin.");
  }
  loginFailures.delete(ip);
  const token = createSession();
  sendJson(res, { ok: true, token, expires_in: SESSION_TTL });
}

async function route(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;
  const method = req.method || "GET";

  if (method === "GET") {
    if (pathname in STATIC_ROUTES) return serveStatic(res, STATIC_ROUTES[pathname]);
    if (pathname === "/api/health") {
      return sendJson(res, {
        ok: true,
        service: "async-key-system",
        storage: getStore().mode,
        time: nowTs(),
      });
    }
    if (pathname === "/api/validate" || pathname === "/api/check") {
      return sendJson(
        res,
        await validateKey(
          url.searchParams.get("key") || "",
          url.searchParams.get("account") || "",
        ),
      );
    }
    if (pathname === "/api/script") {
      return serveScript(
        res,
        url.searchParams.get("key") || "",
        url.searchParams.get("account") || "",
      );
    }
    if (pathname === "/api/admin/keys") {
      adminToken(req);
      return sendJson(res, { ok: true, keys: await listKeys() });
    }
    throw new ApiError(404, "Không tìm thấy đường dẫn.");
  }

  if (method === "POST") {
    if (pathname === "/api/validate" || pathname === "/api/check") {
      const body = await readBody(req);
      return sendJson(res, await validateKey(body.key, body.account));
    }
    if (pathname === "/api/admin/login") return adminLogin(req, res);
    if (pathname === "/api/admin/logout") {
      const token = adminToken(req);
      sessions.delete(token);
      return sendJson(res, { ok: true });
    }
    if (pathname === "/api/admin/keys") {
      adminToken(req);
      const body = await readBody(req);
      const duration = parseDuration(body);
      const script = normalizeScript(body.script);
      if (Buffer.byteLength(script, "utf8") > MAX_SCRIPT_BYTES) {
        throw new ApiError(413, "Script quá lớn.");
      }
      const note = String(body.note || "").trim().slice(0, 200);
      const maxAccounts = parseMaxAccounts(body);
      return sendJson(res, {
        ok: true,
        entry: await createKey(duration, script, note, maxAccounts),
      });
    }
    if (pathname === "/api/admin/keys/update") {
      adminToken(req);
      return sendJson(res, { ok: true, entry: await updateKey(await readBody(req)) });
    }
    if (pathname === "/api/admin/keys/delete") {
      adminToken(req);
      const body = await readBody(req);
      return sendJson(res, { ok: true, deleted: await deleteKey(body.key) });
    }
    if (pathname === "/api/admin/loader") {
      adminToken(req);
      const body = await readBody(req);
      const script = String(body.script ?? "");
      if (!script.trim()) throw new ApiError(400, "Chưa nhập script gốc.");
      if (Buffer.byteLength(script, "utf8") > MAX_SCRIPT_BYTES) {
        throw new ApiError(413, "Script quá lớn.");
      }
      const apiUrl = String(body.api_url || "").trim().replace(/\/+$/, "");
      if (!/^https?:\/\/[^\s"']+$/.test(apiUrl)) {
        throw new ApiError(400, "API URL không hợp lệ.");
      }
      return sendJson(res, { ok: true, loader: await buildLoader(script, apiUrl) });
    }
    throw new ApiError(404, "Không tìm thấy đường dẫn.");
  }

  throw new ApiError(405, "Phương thức không được hỗ trợ.");
}

function createServer() {
  return http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof ApiError) {
        sendJson(res, { ok: false, error: err.message }, err.status);
        return;
      }
      console.error("[keysystem] error:", err);
      sendJson(res, { ok: false, error: "Lỗi máy chủ." }, 500);
    });
  });
}

function main() {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`[keysystem] http://${HOST}:${PORT}  storage=${getStore().mode}`);
    if (ADMIN_PASSWORD === "11082012") {
      console.error("[keysystem] CẢNH BÁO: đang dùng mật khẩu admin mặc định. Đặt ADMIN_PASSWORD khi deploy.");
    }
  });
}

if (require.main === module) main();

module.exports = {
  createServer,
  getStore,
  setStore,
  LocalStorage,
  GistStorage,
  generateKey,
  normalizeScript,
  entryStatus,
  buildLoader,
  luaLongString,
  ApiError,
};
