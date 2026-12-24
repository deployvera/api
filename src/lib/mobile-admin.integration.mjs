import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import postgres from "postgres";
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const mobile = await import("./admin-mobile.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const base = "http://127.0.0.1:15839/api";
const deviceKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const devicePublicKey = deviceKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const server = spawn(process.execPath, ["src/index.js"], { env: { ...process.env, PORT: "15839", BILLING_CRON_ENABLED: "false", ADMIN_PUSH_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"] });
let logs = ""; server.stdout.on("data", (v) => { logs = (logs + v).slice(-3000); }); server.stderr.on("data", (v) => { logs = (logs + v).slice(-3000); });
let ids = [];
async function request(path, token, method = "GET", body, proof, read = false, readWindow) {
  const response = await fetch(base + path, { method, headers: { Authorization: `${read ? "MobileRead" : "Mobile"} ${token}`,
    "Content-Type": "application/json", ...(proof ? { "X-Admin-Reauth": proof } : {}),
    ...(readWindow ? { "X-Admin-Read-Window": readWindow } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}
async function approve(token, method, path, body = {}) {
  const bodyHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const challenge = await request("/mobile/admin/challenge", token, "POST", { method, path, bodyHash });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  const signature = crypto.sign("RSA-SHA256", Buffer.from(challenge.body.payload), deviceKeys.privateKey).toString("base64");
  return request("/mobile/admin/authorize", token, "POST", { nonce: challenge.body.nonce, signature });
}
try {
  let ready = false;
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch {} await new Promise((r) => setTimeout(r, 150)); }
  assert.ok(ready, logs);
  for (const role of ["admin", "user"]) { const [row] = await owner`INSERT INTO users (email, password, role, status)
    VALUES (${`mobile-http-${crypto.randomUUID()}@example.test`}, 'test-only', ${role}, 'ACTIVE') RETURNING id`; ids.push(row.id); }
  const enrolled = await mobile.enroll((await mobile.createPairing(ids[0], { credential: crypto.createHash("sha256").update("test-only").digest("hex") })).code, "HTTP test phone", devicePublicKey);
  const dashboard = await request("/mobile/admin/dashboard", enrolled.dashboardToken, "GET", undefined, undefined, true);
  assert.equal(dashboard.status, 200); assert.ok("users" in dashboard.body.counts); assert.equal("revenue_total" in dashboard.body.counts, false);
  assert.equal((await request("/admin/users", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 404);
  assert.equal((await request("/mobile/admin/push", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 200);
  assert.equal((await request("/mobile/admin/push", enrolled.dashboardToken, "PUT", { token: "ExpoPushToken[test_token_123456]" }, undefined, true)).status, 401);
  assert.equal((await request("/mobile/admin/push", enrolled.token, "PUT", { token: "ExpoPushToken[test_token_123456]" })).status, 401);
  const pushBody = { token: "ExpoPushToken[test_token_123456]" };
  const pushGrant = await approve(enrolled.token, "PUT", "/mobile/admin/push", pushBody);
  assert.equal((await request("/mobile/admin/push", enrolled.token, "PUT", { token: "ExpoPushToken[test_token_123456]" }, pushGrant.body.token)).status, 200);
  // Panel-API eşdeğerliği: web paneli bu listeler için TOTP kilidi ister; cihaz jetonu tek başına yetmez,
  // mobil okuma penceresi gerekir (uygulama pencereyi açıp isteği bir kez yineler).
  for (const path of ["/admin/users?scope=ALL", "/admin/tickets", "/admin/audit"]) {
    const result = await request(path, enrolled.token);
    assert.equal(result.status, 401, `${path} must need a read window: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.readWindow, true);
  }
  const windowGrant = await approve(enrolled.token, "POST", "/mobile/admin/read-window", {});
  assert.equal(windowGrant.status, 200, JSON.stringify(windowGrant.body));
  const opened = await request("/mobile/admin/read-window", enrolled.token, "POST", {}, windowGrant.body.token);
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  for (const path of ["/admin/users?scope=ALL", "/admin/services", "/admin/databases", "/admin/plans", "/admin/invoices", "/admin/tickets", "/admin/audit", "/admin/logins", "/admin/revenue", "/mobile/admin/alerts"]) {
    const result = await request(path, enrolled.token, "GET", undefined, undefined, false, opened.body.token);
    assert.equal(result.status, 200, `${path}: ${JSON.stringify(result.body)}\n${logs}`);
  }
  // Kilit düzeyi yazma (ör. destek yanıtı, kötüye kullanım kararı) cihaz imzalı işlem kanıtı ister.
  assert.equal((await request("/admin/abuse-signals/00000000-0000-4000-8000-000000000000/resolve", enrolled.token, "POST",
    { action: "DISMISS", allowlist: false })).status, 401, "device token alone cannot resolve abuse signals");
  // Denetim: cihaz jetonu tek başına kişisel/teknik ayrıntı (reauth düzeyi) okumalarını açmaz.
  for (const path of [`/admin/users/${ids[1]}/workspace`, `/admin/users/${ids[1]}`, "/admin/log-archive"]) {
    const result = await request(path, enrolled.token); assert.equal(result.status, 401, `${path} must require reauth: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.code, "REAUTH_REQUIRED");
  }
  const target = `/admin/users/${ids[1]}/status`;
  assert.equal((await request(target, enrolled.token, "POST", { status: "ACTIVE" })).status, 401);
  const actionBody = { status: "ACTIVE" };
  const grant = await approve(enrolled.token, "POST", target, actionBody); assert.equal(grant.status, 200);
  assert.equal((await request(`/admin/users/${ids[0]}/status`, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token)).status, 401);
  const action = await request(target, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token); assert.equal(action.status, 200, JSON.stringify(action.body));
  assert.equal((await request(target, enrolled.token, "POST", { status: "ACTIVE" }, grant.body.token)).status, 401);
  await owner`UPDATE admin_mobile_devices SET public_key_pem=NULL, signing_key_created_at=NULL,
    legacy_authorize_until=now()+interval '7 days' WHERE id=${enrolled.device.id}`;
  assert.equal((await request("/mobile/admin/authorize", enrolled.token, "POST",
    { method: "POST", path: "/admin/mobile-devices/pairing" })).status, 428,
  "legacy bearer must not renew its authority through a new pairing");
  const missingKeyPairing = await mobile.createPairing(ids[0], {
    credential: crypto.createHash("sha256").update("test-only").digest("hex"),
  });
  assert.equal((await request("/mobile/admin/pair", enrolled.token, "POST",
    { code: missingKeyPairing.code, label: "Keyless replacement" })).status, 400,
  "all new pairings must include a device public key");
  await mobile.enroll((await mobile.createPairing(ids[0], { credential: crypto.createHash("sha256").update("test-only").digest("hex") })).code, "Replacement", devicePublicKey);
  assert.equal((await request("/admin/users", enrolled.token)).status, 401);
  assert.equal((await request("/mobile/admin/dashboard", enrolled.dashboardToken, "GET", undefined, undefined, true)).status, 401);
  console.log("✓ mobile HTTP: overview privacy, all admin lists, customer workspace, bound/replay-safe actions and revocation");
} finally {
  server.kill("SIGTERM");
  for (const id of ids) { await owner`DELETE FROM admin_audit WHERE admin_id = ${id}`; await owner`DELETE FROM users WHERE id = ${id}`; }
  await Promise.all([sql.end(), owner.end(), redis.quit()]);
}
