"use strict";

process.env.RATE_LIMIT_BURST = "1000";
process.env.RATE_LIMIT_PER_MIN = "1000";
process.env.ADMIN_PASSWORD = "test-admin-password";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createServer,
  setStore,
  LocalStorage,
  GistStorage,
  normalizeScript,
  normalizeApiUrl,
  clientIp,
  rateLimit,
} = require("../server.js");

const ADMIN_PASSWORD = "test-admin-password";

let server;
let base;
let tmp;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "asyckey-"));
  setStore(new LocalStorage(path.join(tmp, "keys.json")));
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  setStore(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function request(pathname, options = {}) {
  const { method = "GET", body, token } = options;
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  if (token) headers["X-Admin-Token"] = token;
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

async function login() {
  const { status, data } = await request("/api/admin/login", {
    method: "POST",
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(status, 200);
  return data.token;
}

async function createKey(token, body = {}) {
  const { status, data } = await request("/api/admin/keys", {
    method: "POST",
    token,
    body: { duration: -1, script: "print('x')", ...body },
  });
  assert.equal(status, 200, data);
  return data.entry;
}

test("health không lộ chế độ lưu trữ", async () => {
  const { status, data } = await request("/api/health");
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.storage, undefined);
});

test("security headers cho HTML", async () => {
  const res = await fetch(base + "/");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("HEAD và OPTIONS", async () => {
  const head = await fetch(base + "/api/health", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const options = await fetch(base + "/api/health", { method: "OPTIONS" });
  assert.equal(options.status, 204);
});

test("login sai và đúng mật khẩu, cookie phiên", async () => {
  const bad = await request("/api/admin/login", { method: "POST", body: { password: "wrong" } });
  assert.equal(bad.status, 401);

  const res = await fetch(base + "/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.token);
  const cookie = res.headers.get("set-cookie");
  assert.match(cookie, /aks_session=/);
  assert.match(cookie, /HttpOnly/);

  const list = await fetch(base + "/api/admin/keys", {
    headers: { Cookie: cookie.split(";")[0] },
  });
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.ok(Array.isArray(payload.keys));
  assert.equal(payload.storage, "local");
});

test("admin API yêu cầu token", async () => {
  const { status } = await request("/api/admin/keys");
  assert.equal(status, 401);
});

test("cookie hỏng trả 401 thay vì 500", async () => {
  const res = await fetch(base + "/api/admin/keys", {
    headers: { Cookie: "aks_session=%E0%A4%A" },
  });
  assert.equal(res.status, 401);
});

test("POST JSON vẫn parse khi content-type là form", async () => {
  const token = await login();
  const entry = await createKey(token);
  const res = await fetch(base + "/api/validate", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: JSON.stringify({ key: entry.key }),
  });
  const data = await res.json();
  assert.equal(data.valid, true);
});

test("vòng đời key: tạo, xác minh, script, thu hồi, xóa", async () => {
  const token = await login();
  const entry = await createKey(token, {
    note: "test",
    script: "https://example.com/raw.lua",
  });
  const key = entry.key;
  assert.match(key, /^ASYNCTAS-[A-Z2-9]{7}-[A-Z2-9]{9}-[A-Z2-9]{7}$/);
  assert.equal(entry.expires_at, null);
  assert.equal(entry.script, 'loadstring(game:HttpGet("https://example.com/raw.lua"))()');

  const valid = await request(`/api/validate?key=${encodeURIComponent(key)}`);
  assert.equal(valid.data.valid, true);
  assert.equal(valid.data.script, undefined, "validate không được trả script");

  const scriptRes = await fetch(`${base}/api/script?key=${encodeURIComponent(key)}`);
  assert.equal(await scriptRes.text(), entry.script);

  const postScript = await fetch(`${base}/api/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  assert.equal(await postScript.text(), entry.script);

  const updated = await request("/api/admin/keys/update", {
    method: "POST",
    token,
    body: { key, revoked: true, script: "print('hi')" },
  });
  assert.equal(updated.status, 200);

  const revoked = await request(`/api/validate?key=${encodeURIComponent(key)}`);
  assert.equal(revoked.data.valid, false);
  assert.equal(revoked.data.reason, "revoked");

  const deleted = await request("/api/admin/keys/delete", {
    method: "POST",
    token,
    body: { key },
  });
  assert.equal(deleted.status, 200);

  const gone = await request(`/api/validate?key=${encodeURIComponent(key)}`);
  assert.equal(gone.data.reason, "invalid");
});

test("key có hạn sẽ hết hạn", async () => {
  const token = await login();
  const entry = await createKey(token, { duration: 1, script: "print('1s')" });
  assert.notEqual(entry.expires_at, null);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const { data } = await request(`/api/validate?key=${encodeURIComponent(entry.key)}`);
  assert.equal(data.valid, false);
  assert.equal(data.reason, "expired");
});

test("thời hạn không hợp lệ bị từ chối", async () => {
  const token = await login();
  const { status } = await request("/api/admin/keys", {
    method: "POST",
    token,
    body: { duration: 0 },
  });
  assert.equal(status, 400);
});

test("giới hạn account thật theo tên Roblox", async () => {
  const token = await login();
  const entry = await createKey(token, { max_accounts: 1 });
  const key = entry.key;

  const missing = await request(`/api/validate?key=${encodeURIComponent(key)}`);
  assert.equal(missing.data.valid, false);
  assert.equal(missing.data.reason, "account_required");

  const first = await request(`/api/validate?key=${encodeURIComponent(key)}&account=UserA`);
  assert.equal(first.data.valid, true);

  const sameAccountDifferentCase = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=usera`,
  );
  assert.equal(sameAccountDifferentCase.data.valid, true);

  const second = await request(`/api/validate?key=${encodeURIComponent(key)}&account=UserB`);
  assert.equal(second.data.valid, false);
  assert.equal(second.data.reason, "account_limit");

  const list = await request("/api/admin/keys", { token });
  const listed = list.data.keys.find((item) => item.key === key);
  assert.deepEqual(listed.accounts.map((item) => item.name), ["UserA"]);

  const reset = await request("/api/admin/keys/update", {
    method: "POST",
    token,
    body: { key, reset_accounts: true },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.data.entry.accounts, []);

  const retry = await request(`/api/validate?key=${encodeURIComponent(key)}&account=UserB`);
  assert.equal(retry.data.valid, true);
});

test("account sai định dạng bị từ chối", async () => {
  const token = await login();
  const entry = await createKey(token, { max_accounts: 1 });
  const key = entry.key;

  for (const account of ["ab", "Bad-Name!", "x".repeat(8000)]) {
    const { data } = await request(
      `/api/validate?key=${encodeURIComponent(key)}&account=${encodeURIComponent(account)}`,
    );
    assert.equal(data.valid, false);
    assert.equal(data.reason, "account_invalid");
  }
});

test("bind theo user_id ổn định hơn tên account", async () => {
  const token = await login();
  const entry = await createKey(token, { max_accounts: 1 });
  const key = entry.key;

  const first = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=UserA&user_id=111`,
  );
  assert.equal(first.data.valid, true);

  const wrongId = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=UserA&user_id=222`,
  );
  assert.equal(wrongId.data.valid, false);
  assert.equal(wrongId.data.reason, "account_limit");

  const sameIdOtherName = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=Renamed&user_id=111`,
  );
  assert.equal(sameIdOtherName.data.valid, true);

  // Bỏ hẳn user_id/hwid thì không được fallback về so sánh tên.
  const nameOnly = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=UserA`,
  );
  assert.equal(nameOnly.data.valid, false);
  assert.equal(nameOnly.data.reason, "account_limit");
});

test("dùng hwid (kể cả base64) khi client không gửi user_id", async () => {
  const token = await login();
  const entry = await createKey(token, { max_accounts: 1 });
  const key = entry.key;
  const hwid = "abc+def/ghi=";

  const first = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=UserA&hwid=${encodeURIComponent(hwid)}`,
  );
  assert.equal(first.data.valid, true);

  const sameHwid = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=OtherName&hwid=${encodeURIComponent(hwid)}`,
  );
  assert.equal(sameHwid.data.valid, true);

  const otherHwid = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=OtherName&hwid=ffff000011112222`,
  );
  assert.equal(otherHwid.data.valid, false);
  assert.equal(otherHwid.data.reason, "account_limit");

  const badHwid = await request(
    `/api/validate?key=${encodeURIComponent(key)}&account=UserA&hwid=bad`,
  );
  assert.equal(badHwid.data.valid, false);
  assert.equal(badHwid.data.reason, "account_invalid");
});

test("/api/check chỉ đọc, không bind account", async () => {
  const token = await login();
  const entry = await createKey(token, { max_accounts: 1 });
  const key = entry.key;

  const noAccount = await request(`/api/check?key=${encodeURIComponent(key)}`);
  assert.equal(noAccount.data.valid, false);
  assert.equal(noAccount.data.reason, "account_required");

  const canBind = await request(`/api/check?key=${encodeURIComponent(key)}&account=UserA`);
  assert.equal(canBind.data.valid, true);
  assert.equal(canBind.data.can_bind, true);

  let list = await request("/api/admin/keys", { token });
  let listed = list.data.keys.find((item) => item.key === key);
  assert.deepEqual(listed.accounts, [], "check không được bind account");

  await request(`/api/validate?key=${encodeURIComponent(key)}&account=UserA`);

  const bound = await request(`/api/check?key=${encodeURIComponent(key)}&account=UserA`);
  assert.equal(bound.data.valid, true);
  assert.equal(bound.data.can_bind, undefined);

  const full = await request(`/api/check?key=${encodeURIComponent(key)}&account=UserB`);
  assert.equal(full.data.valid, false);
  assert.equal(full.data.reason, "account_limit");

  list = await request("/api/admin/keys", { token });
  listed = list.data.keys.find((item) => item.key === key);
  assert.deepEqual(listed.accounts.map((item) => item.name), ["UserA"]);
});

test("normalizeScript escape đúng URL có backslash", () => {
  const url = "https://x.test/a\\";
  assert.equal(normalizeScript(url), `loadstring(game:HttpGet(${JSON.stringify(url)}))()`);
});

test("normalizeApiUrl bắt buộc HTTPS trừ localhost", () => {
  assert.equal(normalizeApiUrl("https://keys.example.com/"), "https://keys.example.com");
  assert.equal(normalizeApiUrl("http://localhost:8080"), "http://localhost:8080");
  assert.throws(() => normalizeApiUrl("http://evil.example.com"), /HTTPS/);
  assert.throws(() => normalizeApiUrl("javascript:alert(1)"), /không hợp lệ/);
});

test("tạo loader Luau: chỉ API_URL, không nhúng script", async () => {
  const token = await login();
  const generated = await request("/api/admin/loader", {
    method: "POST",
    token,
    body: { api_url: "https://keys.example.com" },
  });
  assert.equal(generated.status, 200);
  const loader = generated.data.loader;
  assert.match(loader, /^local API_URL = "https:\/\/keys\.example\.com"$/m);
  assert.ok(!loader.includes("EMBEDDED_SCRIPT"));
  assert.ok(!loader.includes("local EMBEDDED_SCRIPT"));

  const insecure = await request("/api/admin/loader", {
    method: "POST",
    token,
    body: { api_url: "http://evil.example.com" },
  });
  assert.equal(insecure.status, 400);

  const unauthenticated = await request("/api/admin/loader", {
    method: "POST",
    body: { api_url: "https://x.test" },
  });
  assert.equal(unauthenticated.status, 401);
});

test("clientIp bỏ qua X-Forwarded-For khi không tin proxy", () => {
  assert.equal(
    clientIp({
      headers: { "x-forwarded-for": "1.2.3.4" },
      socket: { remoteAddress: "127.0.0.1" },
    }),
    "127.0.0.1",
  );
});

test("rate limiter theo IP", () => {
  assert.equal(rateLimit("test-rate-ip", 2, 0), true);
  assert.equal(rateLimit("test-rate-ip", 2, 0), true);
  assert.equal(rateLimit("test-rate-ip", 2, 0), false);
});

function startFakeGist(initialContent) {
  const state = {
    content: initialContent,
    missingFile: false,
    patches: [],
    posts: [],
    listGists: [],
  };
  const fake = http.createServer((req, res) => {
    if (req.method === "GET") {
      if (req.url === "/gists" || req.url.startsWith("/gists?")) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(state.listGists));
        return;
      }
      const files = state.missingFile
        ? {}
        : { "keys.json": { content: state.content } };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ files }));
      return;
    }
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        state.posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          id: "newgist123",
          html_url: "https://gist.github.com/newgist123",
        }));
      });
      return;
    }
    if (req.method === "PATCH") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        state.patches.push(payload);
        state.content = payload.files["keys.json"].content;
        res.setHeader("Content-Type", "application/json");
        res.end('{"ok":true}');
      });
      return;
    }
    res.statusCode = 405;
    res.end();
  });
  return new Promise((resolve) => {
    fake.listen(0, "127.0.0.1", () => {
      resolve({ fake, state, apiBase: `http://127.0.0.1:${fake.address().port}` });
    });
  });
}

test("GistStorage roundtrip + backup trước khi ghi", async () => {
  const { fake, state, apiBase } = await startFakeGist('{"keys": {}}');
  try {
    const gist = new GistStorage("token", "gist123", "keys.json", apiBase, 0);
    const data = await gist.load();
    assert.deepEqual(data, { keys: {} });
    const before = state.content;
    data.keys["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"] = { script: "x" };
    await gist.save(data);
    assert.equal(state.patches.length, 1);
    assert.equal(state.patches[0].files["keys.json.bak"].content, before);
    const again = await gist.load();
    assert.equal(again.keys["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"].script, "x");
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }
});

test("GistStorage tự tạo gist khi GIST_ID trống", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asyckey-gist-"));
  const idFile = path.join(dir, "gist_id");
  const { fake, state, apiBase } = await startFakeGist('{"keys": {}}');
  try {
    const gist = new GistStorage("token", "", "keys.json", apiBase, 0, idFile);
    const data = await gist.load();
    assert.deepEqual(data, { keys: {} });
    assert.equal(state.posts.length, 1);
    assert.equal(state.posts[0].public, false);
    assert.equal(state.posts[0].description, "async-key-system");
    assert.equal(fs.readFileSync(idFile, "utf8").trim(), "newgist123");

    const again = new GistStorage("token", "", "keys.json", apiBase, 0, idFile);
    await again.load();
    assert.equal(state.posts.length, 1, "lần sau dùng lại gist ID đã lưu");
  } finally {
    await new Promise((resolve) => fake.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GistStorage tìm lại gist cũ theo description", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asyckey-gist-"));
  const idFile = path.join(dir, "gist_id");
  const { fake, state, apiBase } = await startFakeGist('{"keys": {}}');
  state.listGists = [{
    id: "existing123",
    description: "async-key-system",
    files: { "keys.json": {} },
  }];
  try {
    const gist = new GistStorage("token", "", "keys.json", apiBase, 0, idFile);
    await gist.load();
    assert.equal(state.posts.length, 0);
    assert.equal(gist.gistId, "existing123");
    assert.equal(fs.readFileSync(idFile, "utf8").trim(), "existing123");
  } finally {
    await new Promise((resolve) => fake.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GistStorage không ghi đè khi JSON hỏng hoặc thiếu file", async () => {
  const corrupt = await startFakeGist("{broken json");
  try {
    const gist = new GistStorage("token", "gist123", "keys.json", corrupt.apiBase, 0);
    await assert.rejects(() => gist.load(), /JSON/);
    assert.equal(corrupt.state.patches.length, 0);
  } finally {
    await new Promise((resolve) => corrupt.fake.close(resolve));
  }

  const missing = await startFakeGist('{"keys": {}}');
  missing.state.missingFile = true;
  try {
    const gist = new GistStorage("token", "gist123", "keys.json", missing.apiBase, 0);
    await assert.rejects(() => gist.load(), /không có file/);
  } finally {
    await new Promise((resolve) => missing.fake.close(resolve));
  }
});

test("GistStorage phát hiện ghi đè từ tiến trình khác", async () => {
  const { fake, state, apiBase } = await startFakeGist('{"keys": {}}');
  try {
    const gist = new GistStorage("token", "gist123", "keys.json", apiBase, 0);
    await gist.load();
    state.content = JSON.stringify({ keys: { OTHER: { script: "y" } } });
    await assert.rejects(() => gist.save({ keys: {} }), /thay đổi/);
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }
});

// Test này để cuối vì nó khóa IP 127.0.0.1 trong 30 phút.
test("login sai 3 lần bị khóa 30 phút theo IP thật", async () => {
  for (let i = 0; i < 3; i += 1) {
    const { status } = await request("/api/admin/login", {
      method: "POST",
      body: { password: "wrong" },
    });
    assert.equal(status, 401);
  }
  const locked = await request("/api/admin/login", {
    method: "POST",
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(locked.status, 429);
  assert.match(locked.data.error, /Đợi/);
});
