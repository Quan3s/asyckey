#!/usr/bin/env node
"use strict";

/**
 * Async Key System - Roblox key server (Node.js, no npm dependencies).
 *
 * - Keys are stored in a GitHub Gist (GITHUB_TOKEN + GIST_ID) or a local JSON
 *   file when Gist is not configured.
 * - ADMIN_PASSWORD is required; the server refuses to start without it.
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

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const GIST_ID = (process.env.GIST_ID || "").trim();
const GIST_FILENAME = process.env.GIST_FILENAME || "keys.json";
const GIST_DESCRIPTION = "async-key-system";
const GITHUB_API = (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const SESSION_TTL = Number(process.env.SESSION_TTL || 12 * 3600);
const READ_CACHE_TTL = Number(process.env.READ_CACHE_TTL || 5);
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || "");
const ALLOW_INSECURE_HTTP = /^(1|true|yes)$/i.test(process.env.ALLOW_INSECURE_HTTP || "");
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 60);
const RATE_LIMIT_BURST = Number(process.env.RATE_LIMIT_BURST || 15);
const KEY_PREFIX = "ASYNCTAS";
const MAX_SCRIPT_BYTES = 512 * 1024;

const LOGIN_MAX_FAILS = 3;
const LOGIN_LOCK_SECONDS = 30 * 60;
const LOGIN_MAP_MAX = 5000;
const ACCOUNT_RE = /^[A-Za-z0-9_]{3,20}$/;
const HWID_RE = /^[A-Za-z0-9_.:+/=-]{8,256}$/;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class StorageError extends Error {}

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
    let raw;
    try {
      raw = await fsp.readFile(this.file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return { keys: {} };
      throw new StorageError(`Không đọc được file key: ${err.message}`);
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new StorageError("File key local bị hỏng JSON. Không ghi đè để tránh mất key.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new StorageError("File key local không phải JSON object.");
    }
    if (!data.keys || typeof data.keys !== "object" || Array.isArray(data.keys)) {
      throw new StorageError("File key local thiếu object keys.");
    }
    return data;
  }

  async ensureReady() {
    // Local storage không cần khởi tạo gì thêm.
  }

  async save(data) {
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.copyFile(this.file, `${this.file}.bak`);
    } catch (err) {
      if (err.code !== "ENOENT") throw new StorageError(`Không backup được file key: ${err.message}`);
    }
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
    await fsp.rename(tmp, this.file);
  }
}

class GistStorage {
  constructor(token, gistId, filename = "keys.json", apiBase = GITHUB_API, cacheTtl = READ_CACHE_TTL, idFile = null) {
    this.mode = "gist";
    this.token = token;
    this.gistId = gistId;
    this.filename = filename;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.cacheTtl = cacheTtl;
    this.idFile = idFile;
    this.cache = null;
    this.cacheAt = 0;
    this.lastContent = null;
    this.creating = null;
  }

  async request(pathname, method, payload) {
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
      response = await fetch(`${this.apiBase}${pathname}`, options);
    } catch (err) {
      throw new StorageError(`Không kết nối được GitHub API: ${err.message}`);
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new StorageError(`GitHub API ${response.status}: ${detail}`);
    }
    if (response.status === 204) return {};
    return response.json();
  }

  async api(method, payload) {
    await this.ensureGist();
    return this.request(`/gists/${this.gistId}`, method, payload);
  }

  async ensureGist() {
    if (this.gistId) return;
    if (this.creating) return this.creating;
    this.creating = (async () => {
      if (this.idFile) {
        try {
          const saved = (await fsp.readFile(this.idFile, "utf8")).trim();
          if (saved) {
            this.gistId = saved;
            return;
          }
        } catch (err) {
          if (err.code !== "ENOENT") {
            throw new StorageError(`Không đọc được file gist ID: ${err.message}`);
          }
        }
      }
      const found = await this.findGist();
      this.gistId = found || await this.createGist();
      if (this.idFile) {
        await fsp.mkdir(path.dirname(this.idFile), { recursive: true });
        await fsp.writeFile(this.idFile, `${this.gistId}\n`, "utf8");
      }
    })();
    try {
      await this.creating;
    } finally {
      this.creating = null;
    }
  }

  async findGist() {
    let list;
    try {
      list = await this.request("/gists?per_page=100", "GET");
    } catch (err) {
      console.error("[keysystem] Không liệt kê được gist, sẽ tạo gist mới:", err.message);
      return null;
    }
    if (!Array.isArray(list)) return null;
    for (const gist of list) {
      if (gist && gist.description === GIST_DESCRIPTION
          && gist.files && gist.files[this.filename]) {
        return gist.id;
      }
    }
    return null;
  }

  async createGist() {
    const gist = await this.request("/gists", "POST", {
      description: GIST_DESCRIPTION,
      public: false,
      files: {
        [this.filename]: { content: JSON.stringify({ keys: {} }, null, 2) },
      },
    });
    if (!gist || !gist.id) {
      throw new StorageError("GitHub không trả về gist ID khi tạo gist.");
    }
    console.log(`[keysystem] Đã tạo gist mới: ${gist.html_url || gist.id}`);
    return gist.id;
  }

  async ensureReady() {
    await this.ensureGist();
  }

  async fetchRaw(url) {
    let response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.token}`, "User-Agent": "async-key-system" },
      });
    } catch (err) {
      throw new StorageError(`Không kết nối được GitHub: ${err.message}`);
    }
    if (!response.ok) throw new StorageError(`GitHub raw ${response.status}: không đọc được gist.`);
    return response.text();
  }

  async extractContent(gist) {
    const fileInfo = (gist.files || {})[this.filename];
    if (!fileInfo) {
      throw new StorageError(`Gist không có file "${this.filename}". Kiểm tra GIST_FILENAME.`);
    }
    let content = String(fileInfo.content ?? "");
    if (fileInfo.truncated && fileInfo.raw_url) {
      content = String(await this.fetchRaw(fileInfo.raw_url));
    }
    if (!content.trim()) throw new StorageError(`File "${this.filename}" trong Gist đang rỗng.`);
    return content;
  }

  async load() {
    if (this.cache !== null && (Date.now() - this.cacheAt) / 1000 < this.cacheTtl) {
      return structuredClone(this.cache);
    }
    const gist = await this.api("GET");
    const content = await this.extractContent(gist);
    let data;
    try {
      data = JSON.parse(content);
    } catch {
      throw new StorageError("Nội dung Gist không phải JSON hợp lệ. Không ghi đè để tránh mất key.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new StorageError("Nội dung Gist không phải JSON object.");
    }
    if (!data.keys || typeof data.keys !== "object" || Array.isArray(data.keys)) {
      throw new StorageError('Gist thiếu object "keys".');
    }
    this.cache = data;
    this.cacheAt = Date.now();
    this.lastContent = content;
    return structuredClone(data);
  }

  async save(data) {
    const gist = await this.api("GET");
    const currentContent = await this.extractContent(gist);
    if (this.lastContent !== null && currentContent !== this.lastContent) {
      throw new StorageError("Gist đã bị thay đổi bởi tiến trình khác. Thử lại thao tác.");
    }
    const newContent = JSON.stringify(data, null, 2);
    await this.api("PATCH", {
      files: {
        [this.filename]: { content: newContent },
        [`${this.filename}.bak`]: { content: currentContent },
      },
    });
    this.lastContent = newContent;
    this.cache = structuredClone(data);
    this.cacheAt = Date.now();
  }
}

let store = null;

function makeStorage() {
  if (GITHUB_TOKEN) {
    return new GistStorage(
      GITHUB_TOKEN,
      GIST_ID,
      GIST_FILENAME,
      GITHUB_API,
      READ_CACHE_TTL,
      path.join(DATA_DIR, "gist_id"),
    );
  }
  if (GIST_ID) {
    console.error("[keysystem] Có GIST_ID nhưng thiếu GITHUB_TOKEN -> dùng lưu trữ local.");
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

function luaString(value) {
  return JSON.stringify(String(value));
}

function normalizeScript(value) {
  const script = String(value || "").trim();
  if (URL_ONLY_RE.test(script)) {
    return `loadstring(game:HttpGet(${luaString(script)}))()`;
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

function entryProblem(entry) {
  const status = entryStatus(entry);
  if (status === "revoked") {
    return { valid: false, reason: "revoked", message: "Key đã bị thu hồi." };
  }
  if (status === "expired") {
    return { valid: false, reason: "expired", message: "Key đã hết hạn." };
  }
  return null;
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

function normalizeAccountsInPlace(entry) {
  if (!Array.isArray(entry.accounts)) entry.accounts = [];
  entry.accounts = entry.accounts
    .map((item) => {
      if (typeof item === "string") {
        return { name: item, user_id: null, hwid: null, first_used: null };
      }
      if (item && typeof item === "object") {
        return {
          name: String(item.name || ""),
          user_id: item.user_id ?? null,
          hwid: item.hwid ?? null,
          first_used: item.first_used ?? null,
        };
      }
      return null;
    })
    .filter((item) => item && item.name);
  return entry.accounts;
}

function publicAccounts(entry) {
  return normalizeAccountsInPlace(entry).map((item) => ({
    name: item.name,
    user_id: item.user_id,
    hwid: item.hwid,
  }));
}

function publicEntry(key, entry) {
  const accounts = publicAccounts(entry);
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

function parseAccountIdentity(accountName, userId, hwidValue) {
  const name = String(accountName || "").trim();
  if (!name) {
    return { ok: false, reason: "account_required", message: "Cần gửi tên account Roblox (account)." };
  }
  if (!ACCOUNT_RE.test(name)) {
    return {
      ok: false,
      reason: "account_invalid",
      message: "Tên account chỉ gồm chữ, số, dấu _ và dài 3-20 ký tự.",
    };
  }
  let uid = null;
  if (userId !== undefined && userId !== null && String(userId).trim() !== "") {
    const parsed = Number(userId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, reason: "account_invalid", message: "user_id không hợp lệ." };
    }
    uid = parsed;
  }
  let hwid = null;
  const rawHwid = String(hwidValue || "").trim();
  if (rawHwid) {
    if (!HWID_RE.test(rawHwid)) {
      return { ok: false, reason: "account_invalid", message: "hwid không hợp lệ." };
    }
    hwid = rawHwid;
  }
  return { ok: true, name, userId: uid, hwid };
}

function accountMatches(bound, identity) {
  // Nếu key đã bind user_id/hwid thì request BẮT BUỘC phải gửi và khớp,
  // không được fallback về so sánh tên.
  if (bound.user_id) {
    return identity.userId !== null
      && identity.userId !== undefined
      && Number(bound.user_id) === identity.userId;
  }
  if (bound.hwid) {
    return identity.hwid !== null
      && identity.hwid !== undefined
      && String(bound.hwid) === identity.hwid;
  }
  return String(bound.name).toLowerCase() === identity.name.toLowerCase();
}

function validResult(key, entry, maxAccounts, used, includeScript) {
  const result = {
    valid: true,
    status: "active",
    key,
    expires_at: entry.expires_at ?? null,
    max_accounts: maxAccounts,
    accounts_used: used,
  };
  if (includeScript) result.script = entry.script || "";
  return result;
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

async function validateKey(rawKey, accountName, userId, hwid, options = {}) {
  const key = normalizeKey(rawKey);
  if (!key) return { valid: false, reason: "missing", message: "Thiếu key." };

  const target = getStore();
  const includeScript = Boolean(options.includeScript);
  let data = await target.load();
  let entry = (data.keys || {})[key];
  if (!entry || typeof entry !== "object") {
    return { valid: false, reason: "invalid", message: "Key không tồn tại." };
  }
  let problem = entryProblem(entry);
  if (problem) return problem;

  const maxAccounts = entryMaxAccounts(entry);
  let accounts = normalizeAccountsInPlace(entry);
  if (maxAccounts <= 0) {
    return validResult(key, entry, maxAccounts, accounts.length, includeScript);
  }

  const identity = parseAccountIdentity(accountName, userId, hwid);
  if (!identity.ok) {
    return { valid: false, reason: identity.reason, message: identity.message };
  }
  if (accounts.some((item) => accountMatches(item, identity))) {
    return validResult(key, entry, maxAccounts, accounts.length, includeScript);
  }

  // Chỉ khóa khi thật sự cần bind account mới.
  return withDataLock(async () => {
    data = await target.load();
    entry = (data.keys || {})[key];
    if (!entry || typeof entry !== "object") {
      return { valid: false, reason: "invalid", message: "Key không tồn tại." };
    }
    problem = entryProblem(entry);
    if (problem) return problem;
    const max = entryMaxAccounts(entry);
    accounts = normalizeAccountsInPlace(entry);
    if (max > 0) {
      if (accounts.some((item) => accountMatches(item, identity))) {
        return validResult(key, entry, max, accounts.length, includeScript);
      }
      if (accounts.length >= max) {
        return {
          valid: false,
          reason: "account_limit",
          message: `Key đã đủ ${max} account.`,
        };
      }
      accounts.push({
        name: identity.name,
        user_id: identity.userId,
        hwid: identity.hwid,
        first_used: nowTs(),
      });
      entry.updated_at = nowTs();
      await target.save(data);
    }
    return validResult(key, entry, max, accounts.length, includeScript);
  });
}

async function checkKey(rawKey, accountName, userId, hwid) {
  const key = normalizeKey(rawKey);
  if (!key) return { valid: false, reason: "missing", message: "Thiếu key." };
  const data = await getStore().load();
  const entry = (data.keys || {})[key];
  if (!entry || typeof entry !== "object") {
    return { valid: false, reason: "invalid", message: "Key không tồn tại." };
  }
  const problem = entryProblem(entry);
  if (problem) return problem;

  const maxAccounts = entryMaxAccounts(entry);
  const accounts = normalizeAccountsInPlace(entry);
  if (maxAccounts <= 0) {
    return validResult(key, entry, maxAccounts, accounts.length, false);
  }
  if (!String(accountName || "").trim()) {
    return { valid: false, reason: "account_required", message: "Key này cần account Roblox." };
  }
  const identity = parseAccountIdentity(accountName, userId, hwid);
  if (!identity.ok) {
    return { valid: false, reason: identity.reason, message: identity.message };
  }
  if (accounts.some((item) => accountMatches(item, identity))) {
    return validResult(key, entry, maxAccounts, accounts.length, false);
  }
  if (accounts.length < maxAccounts) {
    return {
      ...validResult(key, entry, maxAccounts, accounts.length, false),
      can_bind: true,
    };
  }
  return { valid: false, reason: "account_limit", message: `Key đã đủ ${maxAccounts} account.` };
}

// ---------------------------------------------------------------------------
// Loader generator
// ---------------------------------------------------------------------------

function normalizeApiUrl(value) {
  const apiUrl = String(value || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s"']+$/.test(apiUrl)) {
    throw new ApiError(400, "API URL không hợp lệ.");
  }
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(apiUrl);
  if (apiUrl.startsWith("http://") && !isLocal && !ALLOW_INSECURE_HTTP) {
    throw new ApiError(400, "API URL phải dùng HTTPS (trừ localhost khi dev).");
  }
  return apiUrl;
}

async function buildLoader(apiUrl) {
  const template = await fsp.readFile(path.join(BASE_DIR, "keysystem.lua"), "utf8");
  return template.replace(
    /^local API_URL = .*$/m,
    () => `local API_URL = ${luaString(apiUrl)}`,
  );
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

const rateBuckets = new Map();

function rateLimit(ip, capacity = RATE_LIMIT_BURST, refillPerSec = RATE_LIMIT_PER_MIN / 60) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket) {
    bucket = { tokens: capacity, last: now };
    rateBuckets.set(ip, bucket);
  }
  const elapsed = (now - bucket.last) / 1000;
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerSec);
  bucket.last = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function enforceRateLimit(req) {
  if (!rateLimit(clientIp(req))) {
    throw new ApiError(429, "Quá nhiều request. Thử lại sau.");
  }
}

// ---------------------------------------------------------------------------
// Admin sessions / login throttling
// ---------------------------------------------------------------------------

const sessions = new Map();
const loginFailures = new Map();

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
  if (TRUST_PROXY) {
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1];
  }
  return req.socket.remoteAddress || "unknown";
}

function loginThrottleKey(req) {
  return clientIp(req);
}

function loginRetryAfter(throttleKey) {
  const item = loginFailures.get(throttleKey);
  if (!item) return 0;
  const remaining = Math.ceil((item.lockedUntil - Date.now()) / 1000);
  if (remaining > 0) return remaining;
  if (item.lockedUntil) loginFailures.delete(throttleKey);
  return 0;
}

function registerLoginFailure(throttleKey) {
  const item = loginFailures.get(throttleKey) || { count: 0, lockedUntil: 0, lastAt: 0 };
  item.count += 1;
  item.lastAt = Date.now();
  if (item.count >= LOGIN_MAX_FAILS) {
    item.lockedUntil = Date.now() + LOGIN_LOCK_SECONDS * 1000;
    item.count = 0;
  }
  loginFailures.set(throttleKey, item);
  if (loginFailures.size > LOGIN_MAP_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, value] of loginFailures) {
      if ((value.lastAt || 0) < oldestAt) {
        oldestAt = value.lastAt || 0;
        oldestKey = key;
      }
    }
    if (oldestKey) loginFailures.delete(oldestKey);
  }
}

// Dọn Map định kỳ để không phình vô hạn.
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, item] of rateBuckets) {
    if (now - item.last > 10 * 60 * 1000) rateBuckets.delete(key);
  }
  for (const [key, item] of loginFailures) {
    if (item.lockedUntil < now && now - (item.lastAt || 0) > 60 * 60 * 1000) {
      loginFailures.delete(key);
    }
  }
  for (const [token, expires] of sessions) {
    if (expires < now) sessions.delete(token);
  }
}, 60 * 1000);
cleanupTimer.unref();

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const STATIC_ROUTES = {
  "/": "index.html",
  "/index.html": "index.html",
  "/admin": "admin.html",
  "/admin.html": "admin.html",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; "),
};

function luaEscape(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, " ")
    .replace(/\n/g, " ");
}

function sendRaw(res, status, body, contentType, headOnly = false) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(headOnly ? undefined : body);
}

function sendJson(res, payload, status = 200, headOnly = false) {
  sendRaw(
    res,
    status,
    Buffer.from(JSON.stringify(payload), "utf8"),
    "application/json; charset=utf-8",
    headOnly,
  );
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
  const trimmed = raw.trim();
  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype === "application/x-www-form-urlencoded" && !looksJson) {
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

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      // Bỏ qua cookie hỏng thay vì làm sập request.
    }
  }
  return out;
}

function isHttps(req) {
  if (req.socket.encrypted) return true;
  if (TRUST_PROXY) {
    return String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  }
  return false;
}

function sessionCookie(req, token, maxAgeSeconds) {
  const parts = [
    `aks_session=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps(req)) parts.push("Secure");
  return parts.join("; ");
}

function adminToken(req) {
  let token = String(req.headers["x-admin-token"] || "");
  if (!token) {
    const auth = String(req.headers.authorization || "");
    if (auth.toLowerCase().startsWith("bearer ")) token = auth.slice(7).trim();
  }
  if (!token) token = parseCookies(req).aks_session || "";
  if (!sessionValid(token)) {
    throw new ApiError(401, "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.");
  }
  return token;
}

async function serveStatic(res, name, headOnly = false) {
  let body;
  try {
    body = await fsp.readFile(path.join(STATIC_DIR, name));
  } catch {
    throw new ApiError(404, "Không tìm thấy file.");
  }
  sendRaw(res, 200, body, "text/html; charset=utf-8", headOnly);
}

async function serveScript(res, rawKey, accountName, userId, hwid) {
  const result = await validateKey(rawKey, accountName, userId, hwid, { includeScript: true });
  const script = result.valid
    ? result.script || "-- Key hợp lệ nhưng chưa có script được gán."
    : `error("[Async Key System] ${luaEscape(result.message || "Key không hợp lệ.")}")`;
  sendRaw(res, 200, Buffer.from(script, "utf8"), "text/plain; charset=utf-8");
}

async function adminLogin(req, res) {
  const throttleKey = loginThrottleKey(req);
  const retry = loginRetryAfter(throttleKey);
  if (retry > 0) throw new ApiError(429, `Thử quá nhiều lần. Đợi ${retry} giây.`);

  const body = await readBody(req);
  if (!safeEqual(body.password || "", ADMIN_PASSWORD)) {
    registerLoginFailure(throttleKey);
    throw new ApiError(401, "Sai mật khẩu admin.");
  }
  loginFailures.delete(throttleKey);
  const token = createSession();
  res.setHeader("Set-Cookie", sessionCookie(req, token, SESSION_TTL));
  sendJson(res, { ok: true, token, expires_in: SESSION_TTL });
}

function optionsResponse(res) {
  res.writeHead(204, {
    ...SECURITY_HEADERS,
    Allow: "GET, HEAD, POST, OPTIONS",
    "Content-Length": 0,
  });
  res.end();
}

async function route(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;
  const method = req.method || "GET";

  if (method === "OPTIONS") return optionsResponse(res);

  const headOnly = method === "HEAD";
  if (method === "GET" || headOnly) {
    if (pathname in STATIC_ROUTES) return serveStatic(res, STATIC_ROUTES[pathname], headOnly);
    if (pathname === "/api/health") {
      return sendJson(res, { ok: true, service: "async-key-system", time: nowTs() }, 200, headOnly);
    }
    if (pathname === "/api/validate" || pathname === "/api/check" || pathname === "/api/script") {
      enforceRateLimit(req);
    }
    if (pathname === "/api/validate") {
      return sendJson(
        res,
        await validateKey(
          url.searchParams.get("key") || "",
          url.searchParams.get("account") || "",
          url.searchParams.get("user_id") || "",
          url.searchParams.get("hwid") || "",
        ),
      );
    }
    if (pathname === "/api/check") {
      return sendJson(
        res,
        await checkKey(
          url.searchParams.get("key") || "",
          url.searchParams.get("account") || "",
          url.searchParams.get("user_id") || "",
          url.searchParams.get("hwid") || "",
        ),
      );
    }
    if (pathname === "/api/script") {
      return serveScript(
        res,
        url.searchParams.get("key") || "",
        url.searchParams.get("account") || "",
        url.searchParams.get("user_id") || "",
        url.searchParams.get("hwid") || "",
      );
    }
    if (pathname === "/api/admin/keys") {
      adminToken(req);
      return sendJson(res, {
        ok: true,
        storage: getStore().mode,
        keys: await listKeys(),
      });
    }
    throw new ApiError(404, "Không tìm thấy đường dẫn.");
  }

  if (method === "POST") {
    if (pathname === "/api/validate" || pathname === "/api/check" || pathname === "/api/script") {
      enforceRateLimit(req);
    }
    if (pathname === "/api/validate") {
      const body = await readBody(req);
      return sendJson(res, await validateKey(body.key, body.account, body.user_id, body.hwid));
    }
    if (pathname === "/api/check") {
      const body = await readBody(req);
      return sendJson(res, await checkKey(body.key, body.account, body.user_id, body.hwid));
    }
    if (pathname === "/api/script") {
      const body = await readBody(req);
      return serveScript(res, body.key, body.account, body.user_id, body.hwid);
    }
    if (pathname === "/api/admin/login") return adminLogin(req, res);
    if (pathname === "/api/admin/logout") {
      const token = adminToken(req);
      sessions.delete(token);
      res.setHeader("Set-Cookie", "aks_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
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
      const apiUrl = normalizeApiUrl(body.api_url);
      return sendJson(res, { ok: true, loader: await buildLoader(apiUrl) });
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
      if (err instanceof StorageError) {
        console.error("[keysystem] storage error:", err.message);
        sendJson(res, { ok: false, error: err.message }, 500);
        return;
      }
      console.error("[keysystem] error:", err);
      sendJson(res, { ok: false, error: "Lỗi máy chủ." }, 500);
    });
  });
}

async function main() {
  if (!ADMIN_PASSWORD) {
    console.error("[keysystem] Thiếu ADMIN_PASSWORD. Đặt biến môi trường trước khi chạy.");
    process.exit(1);
  }
  const storage = getStore();
  try {
    if (typeof storage.ensureReady === "function") {
      await storage.ensureReady();
    }
  } catch (err) {
    console.error("[keysystem] Không khởi tạo được storage:", err.message);
    process.exit(1);
  }
  if (storage.mode === "gist" && !GIST_ID) {
    console.warn(
      `[keysystem] Đang dùng gist ${storage.gistId}. Nên đặt GIST_ID trong env để cố định trên Railway.`,
    );
  }

  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`[keysystem] http://${HOST}:${PORT}  storage=${storage.mode}`);
    if (!TRUST_PROXY) {
      console.log("[keysystem] TRUST_PROXY=0: dùng socket IP. Bật TRUST_PROXY=1 khi chạy sau proxy.");
    }
  });

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[keysystem] ${signal}: đợi request đang chạy rồi thoát...`);
    server.close();
    const timeout = setTimeout(() => process.exit(1), 15000);
    timeout.unref();
    dataQueue.finally(() => {
      clearTimeout(timeout);
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[keysystem] Lỗi khởi động:", err);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  getStore,
  setStore,
  LocalStorage,
  GistStorage,
  StorageError,
  generateKey,
  normalizeScript,
  normalizeApiUrl,
  entryStatus,
  rateLimit,
  clientIp,
  buildLoader,
  ApiError,
};
