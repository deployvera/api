// Gerçek sunucu + PostgreSQL + Redis: TOTP ile kilit açma, uuid -> sahip çözümü, askıdaki hizmet, denetim, sızıntı. Coolify sahtedir.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const mfa = await import("./mfa.js");
const redis = (await import("../config/redis.js")).default;
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });

const totp = (secret) => {
  const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = crypto.createHmac("sha1", key).update(counter).digest();
  return String((d.readUInt32BE(d[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
};

const SECRET = `gizli-${crypto.randomUUID()}`;
const writes = [];
const coolify = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : null;
    if (req.method !== "GET") writes.push({ method: req.method, url: req.url, body });
    res.setHeader("Content-Type", "application/json");
    // Sağlayıcı gönderilen değeri hata gövdesinde geri yansıtırsa da dışarı çıkmamalı.
    if (body?.key === "VITE_BOOM") { res.statusCode = 422; return res.end(JSON.stringify({ message: `bad value ${body.value}` })); }
    return res.end(req.method === "GET" ? "[]" : "{}");
  });
});
await new Promise((r) => coolify.listen(0, "127.0.0.1", r));

const TOKEN = crypto.randomBytes(32).toString("hex");
const PORT = "15873";
const base = `http://127.0.0.1:${PORT}`;
const server = spawn(process.execPath, ["src/index.js"], {
  env: { ...process.env, PORT, BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false", ENGINE_ADMIN_ACTION_TOKEN: TOKEN,
    ENGINE_OWNER_LOOKUP_TOKEN: "", COOLIFY_URL: `http://127.0.0.1:${coolify.address().port}`, COOLIFY_TOKEN: "test-only", COOLIFY_SERVER_UUID: "test-server" },
  stdio: ["ignore", "pipe", "pipe"],
});
let logs = "";
for (const stream of [server.stdout, server.stderr]) stream.on("data", (v) => { logs += v; });
const responses = [];
const call = async (route, { body, grant, headers = {} } = {}) => {
  const response = await fetch(`${base}/internal/engine/admin/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...(grant ? { "X-Admin-Grant": grant } : {}), ...headers },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  responses.push(text);
  return { status: response.status, body: JSON.parse(text), cache: response.headers.get("cache-control") };
};

const users = [];
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch { /* henüz açılmadı */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(ready, logs);

  const mk = async (role) => {
    const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`engine-admin-${crypto.randomUUID()}@example.test`}, 'test-only', ${role}, 'ACTIVE', true) RETURNING id, email`;
    users.push(row.id);
    return row;
  };
  const admin = await mk("admin");
  const customer = await mk("user");
  const { secret } = await mfa.startEnrollment(admin.id, admin.email);
  await mfa.completeEnrollment(admin.id, totp(secret));

  const [plan] = await owner`SELECT id FROM plans WHERE id <> 'container-free' AND id LIKE 'container-%' LIMIT 1`;
  const project = async (status) => {
    const [svc] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${customer.id},${plan.id},0,${status}) RETURNING id`;
    const uuid = crypto.randomBytes(12).toString("hex");
    const [dep] = await owner`INSERT INTO deployments(user_id,service_id,name,status,domain,coolify_app_uuid)
      VALUES (${customer.id},${svc.id},'motor-test','LIVE',${`m-${uuid}.example.test`},${uuid}) RETURNING id`;
    return { uuid, id: dep.id };
  };
  const active = await project("ACTIVE");
  const suspended = await project("SUSPENDED");

  assert.equal((await call("unlock", { headers: { "X-Forwarded-For": "1.2.3.4" } })).status, 404);
  const denied = await call("unlock", { body: { email: customer.email, code: "123456" } });
  assert.deepEqual([denied.status, denied.body], [401, { error: "INVALID" }]);

  const code = totp(secret);
  const unlocked = await call("unlock", { body: { email: admin.email, code } });
  assert.equal(unlocked.status, 200, logs.slice(-2000));
  assert.equal(unlocked.cache, "no-store");
  const { grant } = unlocked.body;
  assert.deepEqual((await call("unlock", { body: { email: admin.email, code } })).body, { error: "INVALID" });
  console.log("✓ TOTP ile onay; müşteri ve yinelenen kod reddedilir; `error` alanı korunur");

  const act = (uuid, action, params = {}) => call("actions", { grant, body: { uuid, action, params } });
  const blocked = await act(suspended.uuid, "deploy");
  assert.deepEqual([blocked.status, blocked.body.error], [409, "SERVICE_SUSPENDED"]);
  assert.equal(writes.length, 0);
  assert.equal((await act("0".repeat(24), "deploy")).status, 404);
  console.log("✓ askıdaki hizmet panel kuralıyla reddedilir; bilinmeyen uuid 404");

  const saved = await act(active.uuid, "env_set", { key: "VITE_TOKEN", value: SECRET });
  assert.equal(saved.status, 200, JSON.stringify(saved.body) + logs.slice(-2000));
  assert.deepEqual(saved.body.data, { applyMode: "REBUILD", applied: false });
  assert.equal(writes.at(-1).body.value, SECRET);
  assert.ok(writes.at(-1).url.includes(active.uuid));
  const boom = await act(active.uuid, "env_set", { key: "VITE_BOOM", value: SECRET });
  assert.deepEqual([boom.status, boom.body], [502, { error: "UPSTREAM" }]);

  const audit = await owner`SELECT action, target_id, detail FROM admin_audit WHERE admin_id = ${admin.id} ORDER BY created_at`;
  const actions = audit.map((r) => r.action);
  for (const a of ["ENGINE_ADMIN_UNLOCK", "ENGINE_ADMIN_UNLOCK_FAILED", "ENGINE_ADMIN_ACTION_AUTHORIZED", "ENGINE_ADMIN_DEPLOY", "ENGINE_ADMIN_ENV_SET"]) {
    assert.ok(actions.includes(a), a);
  }
  assert.ok(audit.some((r) => r.target_id === active.id && r.detail?.key === "VITE_TOKEN" && r.detail?.success === true));
  assert.ok(audit.some((r) => r.target_id === suspended.id && r.detail?.code === "SERVICE_SUSPENDED"));
  assert.ok(!JSON.stringify([audit, responses]).includes(SECRET));
  assert.ok(!logs.includes(SECRET), "ortam değeri sunucu günlüğünde");
  console.log("✓ sahibin kimliğiyle yazılır; ortam değeri yanıtta, denetimde, günlükte yok");

  await owner`UPDATE users SET role = 'user' WHERE id = ${admin.id}`;
  const after = await act(active.uuid, "rollback_options");
  assert.deepEqual([after.status, after.body], [401, { error: "LOCKED" }]);
  console.log("✓ yetkisi alınan yöneticinin onayı düşer");
} finally {
  server.kill("SIGTERM");
  coolify.close();
  for (const id of users) {
    await owner`DELETE FROM deployments WHERE user_id = ${id}`.catch(() => {});
    await owner`DELETE FROM services WHERE user_id = ${id}`.catch(() => {});
  }
  await owner.end(); await sqlApp.end(); await redis.quit();
}
