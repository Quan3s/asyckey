"use strict";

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
} = require("../server.js");

const ADMIN_PASSWORD = "11082012";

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
  return { status: res.status, data };
}

async function login() {
  const { status, data } = await request("/api/admin/login", {
    method: "POST",
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(status, 200);
  return data.token;
}

test("health", async () => {
  const { status, data } = await request("/api/health");
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.storage, "local");
});

test("login sai và đúng mật khẩu", async () => {
  const bad = await request("/api/admin/login", { method: "POST", body: { password: "wrong" } });
  assert.equal(bad.status, 401);
  const token = await login();
  const list = await request("/api/admin/keys", { token });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.data.keys));
});

test("admin API yêu cầu token", async () => {
  const { status } = await request("/api/admin/keys");
  assert.equal(status, 401);
});

test("vòng đời key: tạo, xác minh, script, thu hồi, xóa", async () => {
  const token = await login();
  const created = await request("/api/admin/keys", {
    method: "POST",
    token,
    body: { duration: -1, note: "test", script: "https://example.com/raw.lua" },
  });
  assert.equal(created.status, 200);
  const entry = created.data.entry;
  const key = entry.key;
  assert.match(key, /^ASYNCTAS-[A-Z2-9]{7}-[A-Z2-9]{9}-[A-Z2-9]{7}$/);
  assert.equal(entry.expires_at, null);
  assert.equal(entry.script, 'loadstring(game:HttpGet("https://example.com/raw.lua"))()');

  const valid = await request(`/api/validate?key=${encodeURIComponent(key)}`);
  assert.equal(valid.data.valid, true);
  assert.equal(valid.data.script, entry.script);

  const scriptRes = await fetch(`${base}/api/script?key=${encodeURIComponent(key)}`);
  assert.equal(await scriptRes.text(), entry.script);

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
  const created = await request("/api/admin/keys", {
    method: "POST",
    token,
    body: { duration: 1, script: "print('1s')" },
  });
  assert.equal(created.status, 200);
  assert.notEqual(created.data.entry.expires_at, null);
  const key = created.data.entry.key;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const { data } = await request(`/api/validate?key=${encodeURIComponent(key)}`);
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
  const created = await request("/api/admin/keys", {
    method: "POST",
    token,
    body: { duration: -1, script: "print('acc')", max_accounts: 1 },
  });
  assert.equal(created.status, 200);
  const key = created.data.entry.key;
  assert.equal(created.data.entry.max_accounts, 1);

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
  const entry = list.data.keys.find((item) => item.key === key);
  assert.deepEqual(entry.accounts, ["UserA"]);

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

test("tạo loader Luau từ script gốc", async () => {
  const token = await login();
  const original = 'local API_URL = "https://inside.example"\nlocal s = [[abc]]\nprint("hello")\n';
  const generated = await request("/api/admin/loader", {
    method: "POST",
    token,
    body: { script: original, api_url: "https://keys.example.com/" },
  });
  assert.equal(generated.status, 200);
  const loader = generated.data.loader;
  assert.match(loader, /^local API_URL = "https:\/\/keys\.example\.com"$/m);
  assert.match(loader, /^local EMBEDDED_SCRIPT = \[=\[$/m);
  assert.ok(loader.includes(original));
  assert.ok(!loader.includes("local EMBEDDED_SCRIPT = nil"));
  assert.equal((loader.match(/^local API_URL = /gm) || []).length, 2);

  const badUrl = await request("/api/admin/loader", {
    method: "POST",
    token,
    body: { script: "print(1)", api_url: "javascript:alert(1)" },
  });
  assert.equal(badUrl.status, 400);

  const unauthenticated = await request("/api/admin/loader", {
    method: "POST",
    body: { script: "print(1)", api_url: "https://x.test" },
  });
  assert.equal(unauthenticated.status, 401);
});

test("GistStorage đọc/ghi roundtrip", async () => {
  let fileContent = '{"keys": {}}';
  const fake = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ files: { "keys.json": { content: fileContent } } }));
      return;
    }
    if (req.method === "PATCH") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        fileContent = payload.files["keys.json"].content;
        res.setHeader("Content-Type", "application/json");
        res.end('{"ok":true}');
      });
      return;
    }
    res.statusCode = 405;
    res.end();
  });

  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  try {
    const apiBase = `http://127.0.0.1:${fake.address().port}`;
    const gist = new GistStorage("token", "gist123", "keys.json", apiBase, 0);
    const data = await gist.load();
    assert.deepEqual(data, { keys: {} });
    data.keys["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"] = { script: "x" };
    await gist.save(data);
    const again = await gist.load();
    assert.equal(again.keys["ASYNCTAS-AAAAAAA-BBBBBBBBB-CCCCCCC"].script, "x");
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }
});
