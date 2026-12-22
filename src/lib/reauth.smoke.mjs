import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.ENCRYPTION_KEY ||= "0000000000000000000000000000000000000000000000000000000000000000";

const redisClient = (await import("../config/redis.js")).default;
const {
  grantActionReauth,
  consumeActionReauth,
  grantAccountReauth,
  consumeAccountReauth,
  grantAccountReadReauth,
  checkAccountReadReauth,
  revokeReauth,
  grantAccountWindow,
  getAccountWindow,
} = await import("./mfa.js");
const { isWindowIntent, windowSeconds } = await import("./account-reauth-window.js");

const userId = crypto.randomUUID();

const admin = await grantActionReauth(userId, "POST", "/admin/invoices/one/refund");
assert.equal(
  await consumeActionReauth(userId, admin.token, "POST", "/admin/invoices/two/refund"),
  false,
  "yönetici kanıtı başka hedefte çalışmamalı",
);
assert.equal(
  await consumeActionReauth(userId, admin.token, "POST", "/admin/invoices/one/refund"),
  true,
  "doğru hedef ilk kullanımda kabul edilmeli",
);
assert.equal(
  await consumeActionReauth(userId, admin.token, "POST", "/admin/invoices/one/refund"),
  false,
  "yönetici kanıtı ikinci kez kullanılamamalı",
);

const bodyHash = crypto.createHash("sha256").update(JSON.stringify({ status: "SUSPENDED" })).digest("hex");
const bound = await grantActionReauth(userId, "POST", "/admin/users/one/status", undefined, bodyHash);
assert.equal(
  await consumeActionReauth(userId, bound.token, "POST", "/admin/users/one/status", "0".repeat(64)),
  false,
  "mobil kanıtı değiştirilmiş istek gövdesinde çalışmamalı",
);
assert.equal(
  await consumeActionReauth(userId, bound.token, "POST", "/admin/users/one/status", bodyHash),
  true,
  "mobil kanıtı yalnız imzalanan istek gövdesinde çalışmalı",
);

const account = await grantAccountReauth(userId, "POST", "/database-connections/one/session");
assert.equal(
  await consumeAccountReauth(userId, account.token, "GET", "/database-connections/one/session"),
  false,
  "hesap kanıtı farklı yöntemde çalışmamalı",
);
assert.equal(
  await consumeAccountReauth(userId, account.token, "POST", "/database-connections/one/session"),
  true,
);

await revokeReauth(userId);

const read = await grantAccountReadReauth(userId, "GET", "/deployments/one/sensitive-logs");
assert.equal(
  await checkAccountReadReauth(userId, read.token, "GET", "/deployments/one/sensitive-logs"),
  true,
);
assert.equal(
  await checkAccountReadReauth(userId, read.token, "GET", "/deployments/two/sensitive-logs"),
  false,
  "log access must stay bound to one deployment",
);
assert.equal(
  await checkAccountReadReauth(userId, read.token, "GET", "/deployments/one/sensitive-logs"),
  true,
  "sanitized log polling grant remains reusable during its short TTL",
);

// --- 5 dakikalık mutlak pencere ---
assert.equal(windowSeconds(undefined), 300);
assert.equal(windowSeconds("99999"), 600, "üst sınır 10 dk");
assert.equal(windowSeconds("abc"), 300);
for (const [m, p] of [
  ["GET", "/deployments/a/logs"], ["GET", "/deployments/a/builds/b"], ["GET", "/deployments/a/sensitive-logs"],
  ["GET", "/deployments/a/log-archive"], ["GET", "/deployments/a/log-archive/2026-12-21"],
  ["GET", "/managed-databases/a/logs"], ["GET", "/deployments/a/envs"], ["POST", "/deployments/a/envs"],
  ["POST", "/deployments/a/envs/bulk"], ["DELETE", "/deployments/a/envs/k"],
]) assert.equal(isWindowIntent(m, p), true, `${m} ${p} pencereye dahil`);
for (const [m, p] of [
  ["POST", "/mfa/setup"], ["DELETE", "/me"], ["PATCH", "/me"], ["POST", "/me/access-tokens"],
  ["POST", "/assistant-tokens"], ["POST", "/oauth/authorize/approve"], ["POST", "/approvals/a/approve"],
  ["DELETE", "/github"], ["POST", "/services/a/cancel"], ["DELETE", "/services/a"],
  ["DELETE", "/deployments/a"], ["POST", "/deployments/a/workspace"], ["PATCH", "/deployments/a/preview-auth"],
  ["POST", "/database-connections/a/session"], ["GET", "/managed-databases/a/dump"],
  ["POST", "/managed-databases/a/restore"], ["GET", "/managed-databases/a/connection"],
  ["PUT", "/deployments/a/envs"], ["GET", "/deployments/a/envs/x"],
]) assert.equal(isWindowIntent(m, p), false, `${m} ${p} pencere DIŞI`);

const win = await grantAccountWindow(userId, "jti-1");
assert.ok(win.expiresInSeconds <= 300 && win.expiresInSeconds > 0);
assert.ok(await getAccountWindow(userId, "jti-1"), "aynı kullanıcı+jeton pencereyi kullanır");
assert.equal(await getAccountWindow(userId, "jti-2"), null, "başka oturum/jeton kullanamaz");
assert.equal(await getAccountWindow(crypto.randomUUID(), "jti-1"), null, "başka kullanıcı kullanamaz");
assert.equal(await getAccountWindow(userId, undefined), null);
const first = (await getAccountWindow(userId, "jti-1")).expiresAt;
assert.equal((await getAccountWindow(userId, "jti-1")).expiresAt, first, "kullanım pencereyi uzatmaz");
await redisClient.set(`account:reauth-window:${userId}`, `jti-1:${Date.now() - 1}`, { EX: 60 });
assert.equal(await getAccountWindow(userId, "jti-1"), null, "süre dolan pencere kapalı");
await grantAccountWindow(userId, "jti-1");
await revokeReauth(userId);
assert.equal(await getAccountWindow(userId, "jti-1"), null, "çıkışta pencere kapanır");

await revokeReauth(userId);
await redisClient.quit();
console.log("reauth smoke: ok");
