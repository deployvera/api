import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";

// Yönetim alanı kapsamı: tüm yönetici okumaları kilit ister (4842230), yazma ve hassas okuma ayrıca işlem bazlı reauth ister.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const { issueToken } = await import("./session.js");
const mfa = await import("./mfa.js");
const redis = (await import("../config/redis.js")).default;
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });

const base = "http://127.0.0.1:15871/api";
const server = spawn(process.execPath, ["src/index.js"], {
  env: { ...process.env, PORT: "15871", BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" },
  stdio: ["ignore", "pipe", "pipe"],
});
let logs = "";
for (const stream of [server.stdout, server.stderr]) stream.on("data", (v) => { logs = (logs + v).slice(-3000); });
const ids = [];
const call = async (path, { method = "GET", jwt, headers = {}, body } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

try {
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch { /* henüz açılmadı */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(ready, logs);

  const mk = async (role) => {
    const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`scope-${crypto.randomUUID()}@example.test`}, 'test-only', ${role}, 'ACTIVE', true) RETURNING id, email`;
    ids.push(row.id);
    return { ...row, jwt: issueToken({ id: row.id, email: row.email, role }).token };
  };
  const admin = await mk("admin");
  const customer = await mk("user");
  const missing = crypto.randomUUID();

  // Yönetici olmayan: okuma da yazma da 404 (yönetim alanı yokmuş gibi).
  assert.equal((await call("/admin/services", { jwt: customer.jwt })).status, 404);
  assert.equal((await call(`/admin/users/${customer.id}/status`, { method: "POST", jwt: customer.jwt, body: { status: "ACTIVE" } })).status, 404);

  const readPaths = [
    "/admin/overview", "/admin/users?scope=ALL", `/admin/users/${customer.id}`, `/admin/users/${customer.id}/workspace`,
    "/admin/services", "/admin/databases", "/admin/deployments", "/admin/invoices", "/admin/plans", "/admin/tickets",
    "/admin/logins", "/admin/audit", "/admin/revenue", "/admin/domain-prices", "/admin/domain-registrations",
  ];
  const deploymentReadPaths = [`/admin/deployments/${missing}`, `/admin/deployments/${missing}/builds`,
    `/admin/deployments/${missing}/build-settings`, `/admin/deployments/${missing}/security`,
    `/admin/deployments/${missing}/source-migration`];

  // Okumalar kilitsiz: ADMIN_UNLOCK_REQUIRED (okuma da kilit ister).
  for (const path of [...readPaths, ...deploymentReadPaths]) {
    const result = await call(path, { jwt: admin.jwt });
    assert.equal(result.status, 403, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    assert.equal(result.body.code, "ADMIN_UNLOCK_REQUIRED", path);
  }

  // Kilit açılınca okumalar 200 döner.
  const grant = await mfa.grantUnlock(admin.id);
  const unlocked = { "X-Admin-Unlock": grant.token };
  for (const path of readPaths) {
    const result = await call(path, { jwt: admin.jwt, headers: unlocked });
    assert.equal(result.status, 200, `${path}: ${result.status} ${JSON.stringify(result.body)}\n${logs}`);
  }
  // Dağıtım ayrıntısı/derleme geçmişi/ayarları kapıyı geçer; hedef yoksa uygulama kodu 404 döner.
  for (const path of deploymentReadPaths) {
    const result = await call(path, { jwt: admin.jwt, headers: unlocked });
    assert.equal(result.body?.code, "DEPLOYMENT_NOT_FOUND", `${path}: ${result.status} ${JSON.stringify(result.body)}`);
  }

  // Hassas okumalar (ham log, derleme logu, arşiv): kilit şart.
  for (const path of [`/admin/deployments/${missing}/logs`, `/admin/deployments/${missing}/builds/${missing}`,
    "/admin/log-archive", "/admin/platform-database/logs"]) {
    const result = await call(path, { jwt: admin.jwt });
    assert.equal(result.status, 403, path);
    assert.equal(result.body.code, "ADMIN_UNLOCK_REQUIRED", path);
  }

  // Yazma: kilit yoksa ADMIN_UNLOCK_REQUIRED (işlem hiç çalışmaz).
  const writes = [
    ["POST", `/admin/users/${customer.id}/status`, { status: "ACTIVE" }],
    ["POST", `/admin/invoices/${missing}/cancel`, {}],
    ["POST", `/admin/deployments/${missing}/restart`, {}],
    ["POST", `/admin/deployments/${missing}/deploy`, {}],
    ["POST", `/admin/tickets/${missing}/replies`, { message: "x" }],
    ["POST", "/admin/log-archive/export", { legalReference: "x" }],
    ["PUT", "/admin/domain-prices/com", {}],
    ["POST", "/admin/newsletter/campaigns", { kind: "x", subjects: {}, bodies: {} }],
  ];
  for (const [method, path, body] of writes) {
    const result = await call(path, { method, jwt: admin.jwt, body });
    assert.equal(result.status, 403, `${method} ${path}: ${result.status} ${JSON.stringify(result.body)}`);
    assert.equal(result.body.code, "ADMIN_UNLOCK_REQUIRED", `${method} ${path}`);
  }

  // Yeniden doğrulama ucu kilitsiz erişilebilir: yanlış şifre kapıda değil, uygulamada reddedilir.
  const wrong = await call("/admin/reauth", { method: "POST", jwt: admin.jwt, body: { password: "yanlis", code: "000000" } });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "WRONG_PASSWORD");

  // Kilit açılınca yazma bir sonraki kapıya (işlem bazlı reauth) geçer.
  for (const [method, path, body] of writes.slice(0, 3)) {
    const result = await call(path, { method, jwt: admin.jwt, headers: unlocked, body });
    assert.equal(result.status, 401, `${method} ${path}: ${result.status}`);
    assert.equal(result.body.code, "REAUTH_REQUIRED", `${method} ${path}`);
  }
  // Log okuması kilitle yeter, şifre istemez (71f0614): kapıdan geçer, olmayan dağıtım için işleyici 404 döner.
  const log = await call(`/admin/deployments/${missing}/logs`, { jwt: admin.jwt, headers: unlocked });
  assert.equal(log.status, 404);
  assert.equal(log.body.code, "DEPLOYMENT_NOT_FOUND");

  console.log("✓ admin scope: okuma kilit ister, yazma/sır ayrıca reauth ister, log okuması istemez, yönetici olmayan 404");
} finally {
  server.kill();
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`.catch(() => {});
  for (const id of ids) await redis.del(`admin:unlock:${id}`).catch(() => {});
  await owner.end();
  await sqlApp.end?.({ timeout: 1 }).catch?.(() => {});
  redis.quit?.().catch?.(() => {});
}
