import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";

// Mobil okuma penceresi: salt okuma, cihaz+yönetici bağlı, süreli, iptal edilebilir; yazma için asla geçerli değil.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const mobile = await import("./admin-mobile.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const base = "http://127.0.0.1:15847/api";
const keysA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const keysB = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = (k) => k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const server = spawn(process.execPath, ["src/index.js"], { env: { ...process.env, PORT: "15847", BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"] });
let logs = ""; for (const s of [server.stdout, server.stderr]) s.on("data", (v) => { logs = (logs + v).slice(-3000); });
const ids = [];
async function call(path, token, { method = "GET", body, headers = {}, read = false } = {}) {
  const response = await fetch(base + path, { method, headers: { Authorization: `${read ? "MobileRead" : "Mobile"} ${token}`,
    "Content-Type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { /* HTML 404 */ }
  return { status: response.status, body: parsed };
}
async function approve(token, keys, method, path, body = {}) {
  const bodyHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const challenge = await call("/mobile/admin/challenge", token, { method: "POST", body: { method, path, bodyHash } });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  const signature = crypto.sign("RSA-SHA256", Buffer.from(challenge.body.payload), keys.privateKey).toString("base64");
  return call("/mobile/admin/authorize", token, { method: "POST", body: { nonce: challenge.body.nonce, signature } });
}
const openWindow = async (token, keys) => {
  const grant = await approve(token, keys, "POST", "/mobile/admin/read-window", {});
  assert.equal(grant.status, 200);
  return call("/mobile/admin/read-window", token, { method: "POST", body: {}, headers: { "X-Admin-Reauth": grant.body.token } });
};
const enrollAdmin = async (keys, label) => {
  const [row] = await owner`INSERT INTO users (email, password, role, status)
    VALUES (${`read-window-${crypto.randomUUID()}@example.test`}, 'test-only', 'admin', 'ACTIVE') RETURNING id`;
  ids.push(row.id);
  const enrolled = await mobile.enroll((await mobile.createPairing(row.id, { credential: crypto.createHash("sha256").update("test-only").digest("hex") })).code, label, pub(keys));
  return { id: row.id, ...enrolled };
};
const W = (w) => ({ "X-Admin-Read-Window": w });

try {
  let ready = false;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch {} await new Promise((r) => setTimeout(r, 200)); }
  assert.ok(ready, logs);
  const a = await enrollAdmin(keysA, "Phone A");
  const b = await enrollAdmin(keysB, "Phone B");
  const [{ id: customer }] = await owner`INSERT INTO users (email, password, role, status)
    VALUES (${`read-window-cust-${crypto.randomUUID()}@example.test`}, 'test-only', 'user', 'ACTIVE') RETURNING id`;
  ids.push(customer);
  const missing = crypto.randomUUID();
  const readPaths = [`/admin/users/${customer}`, `/admin/users/${customer}/workspace`];

  // TTL: varsayılan 60 dk, ortamla ayarlanır, üst sınır 2 saat.
  delete process.env.MOBILE_READ_WINDOW_TTL_SECONDS;
  assert.equal(mobile.readWindowTtlSeconds(), 3600);
  process.env.MOBILE_READ_WINDOW_TTL_SECONDS = "999999"; assert.equal(mobile.readWindowTtlSeconds(), 7200);
  process.env.MOBILE_READ_WINDOW_TTL_SECONDS = "900"; assert.equal(mobile.readWindowTtlSeconds(), 900);
  delete process.env.MOBILE_READ_WINDOW_TTL_SECONDS;

  // 1) Pencere yokken ayrıntı ve arşiv okumaları kanıt ister.
  for (const path of [...readPaths, "/admin/log-archive", `/admin/deployments/${missing}/logs`]) {
    const r = await call(path, a.token); assert.equal(r.status, 401, path); assert.equal(r.body.code, "REAUTH_REQUIRED");
  }
  assert.equal((await call("/mobile/admin/read-window", a.token, { method: "POST", body: {} })).status, 401, "opening needs a signed proof");
  assert.equal((await call("/mobile/admin/read-window", a.dashboardToken, { method: "POST", body: {}, read: true })).status, 401, "MobileRead cannot open");

  // 2) Açılış: imzalı tek kullanımlık kanıt -> pencere; kanıt tekrar oynatılamaz.
  const grant = await approve(a.token, keysA, "POST", "/mobile/admin/read-window", {});
  const opened = await call("/mobile/admin/read-window", a.token, { method: "POST", body: {}, headers: { "X-Admin-Reauth": grant.body.token } });
  assert.equal(opened.status, 201, JSON.stringify(opened.body) + logs);
  assert.equal(opened.body.expiresInSeconds, 3600);
  assert.equal((await call("/mobile/admin/read-window", a.token, { method: "POST", body: {}, headers: { "X-Admin-Reauth": grant.body.token } })).status, 401, "proof is single use");
  let w = opened.body.token;

  // 3) Pencere okuma için tekrar kullanılabilir.
  for (let i = 0; i < 2; i++) for (const path of readPaths) {
    const r = await call(path, a.token, { headers: W(w) }); assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`);
  }
  assert.equal((await call("/admin/log-archive", a.token, { headers: W(w) })).body.code, "LOG_ARCHIVE_SCOPE_REQUIRED", "archive gate passes");
  assert.equal((await call(`/admin/log-archive?userId=${customer}`, a.token, { headers: W(w) })).status, 200);
  assert.equal((await call(`/admin/deployments/${missing}/logs`, a.token, { headers: W(w) })).body?.code, "DEPLOYMENT_NOT_FOUND");

  // 4) Yazma ve eylem kanıtı isteyen her şey pencereyi REDDEDER (başlık hangi biçimde gelirse gelsin).
  const target = `/admin/users/${customer}/status`;
  for (const headers of [W(w), { "X-Admin-Reauth": w }, { ...W(w), "X-Admin-Reauth": w }]) {
    assert.equal((await call(target, a.token, { method: "POST", body: { status: "ACTIVE" }, headers })).status, 401);
    assert.equal((await call("/mobile/admin/push", a.token, { method: "PUT", body: { token: "ExpoPushToken[test_token_123456]" }, headers })).status, 401);
    assert.equal((await call("/mobile/admin/session", a.token, { method: "DELETE", headers })).status, 401);
    assert.equal((await call("/admin/log-archive/export", a.token, { method: "POST", body: { legalReference: "x" }, headers })).status, 401);
    assert.equal((await call("/mobile/admin/read-window", a.token, { method: "POST", body: {}, headers })).status, 401, "a window cannot open another window");
  }
  // Pencere yalnız GET'te geçer: aynı jetonla yazma yöntemi okuma kapısından geçmez.
  assert.equal((await call(readPaths[0], a.token, { method: "POST", body: {}, headers: W(w) })).status === 200, false);
  // Okuma kapısı olmayan uçlar (örn. hizmet listesi mobilde zaten açık) etkilenmez; pencere hiçbir kapıyı genişletmez.
  assert.equal((await call(`/admin/users/${customer}`, a.token, { headers: W("x".repeat(43)) })).status, 401, "wrong token");

  // 5) Başka yönetici/cihaz aynı jetonla okuyamaz.
  const bOpened = await openWindow(b.token, keysB); assert.equal(bOpened.status, 201);
  assert.equal((await call(readPaths[0], b.token, { headers: W(w) })).status, 401, "A's window must not work on B's device");
  assert.equal((await call(readPaths[0], a.token, { headers: W(bOpened.body.token) })).status, 401, "B's window must not work on A's device");
  assert.equal((await call(readPaths[0], b.token, { headers: W(bOpened.body.token) })).status, 200);

  // 6) Süre dolunca reddedilir (hem alan hem anahtar süresi).
  const key = `mobile:read-window:${a.device.id}`;
  await redis.hSet(key, { e: String(Date.now() - 1000) });
  assert.equal((await call(readPaths[0], a.token, { headers: W(w) })).status, 401, "expired by timestamp");
  await redis.del(key);
  assert.equal((await call(readPaths[0], a.token, { headers: W(w) })).status, 401, "expired by TTL");

  // 7) Yeniden açılış eski jetonu geçersiz kılar; iptal sonrası reddedilir.
  const second = await openWindow(a.token, keysA); assert.equal(second.status, 201);
  const third = await openWindow(a.token, keysA); assert.equal(third.status, 201);
  assert.equal((await call(readPaths[0], a.token, { headers: W(second.body.token) })).status, 401, "superseded window");
  assert.equal((await call(readPaths[0], a.token, { headers: W(third.body.token) })).status, 200);
  const closed = await call("/mobile/admin/read-window", a.token, { method: "DELETE" });
  assert.equal(closed.status, 200); assert.equal(closed.body.closed, true);
  assert.equal((await call(readPaths[0], a.token, { headers: W(third.body.token) })).status, 401, "revoked window");
  assert.equal((await call("/mobile/admin/read-window", a.token, { method: "DELETE" })).body.closed, false);

  // 8) Cihaz iptal/değiştirilince B'nin penceresi de ölür.
  await mobile.enroll((await mobile.createPairing(b.id, { credential: crypto.createHash("sha256").update("test-only").digest("hex") })).code, "Replacement", pub(keysB));
  assert.equal((await call(readPaths[0], b.token, { headers: W(bOpened.body.token) })).status, 401, "revoked device");

  // 9) Denetim: her açılış, her pencereli okuma (artan sayaç) ve kapanış kaydı; jeton/ham URL yok.
  const audit = await owner`SELECT action, detail FROM admin_audit WHERE admin_id = ${a.id} ORDER BY created_at, id`;
  for (const row of audit) if (typeof row.detail === "string") row.detail = JSON.parse(row.detail);
  const count = (action) => audit.filter((r) => r.action === action).length;
  assert.equal(count("MOBILE_READ_WINDOW_OPENED"), 3);
  assert.equal(count("MOBILE_READ_WINDOW_CLOSED"), 1);
  const reads = audit.filter((r) => r.action === "MOBILE_READ_WINDOW_READ");
  assert.ok(reads.length >= 6);
  assert.deepEqual(reads.slice(0, 4).map((r) => r.detail.reads), [1, 2, 3, 4]);
  assert.ok(reads.every((r) => r.detail.windowId && r.detail.mobileDeviceId === a.device.id && r.detail.route));
  assert.equal(JSON.stringify(audit).includes(w), false, "token must never reach the audit log");
  assert.equal(JSON.stringify(audit).includes(customer) && reads.some((r) => JSON.stringify(r.detail).includes("?")), false);

  console.log("✓ mobile read window: reads reusable, writes/MFA proofs unaffected, device+admin bound, expiry, revocation, audit");
} finally {
  server.kill("SIGTERM");
  for (const id of ids) { await owner`DELETE FROM admin_audit WHERE admin_id = ${id}`.catch(() => {}); await owner`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  await Promise.all([sql.end(), owner.end(), redis.quit()]);
}
