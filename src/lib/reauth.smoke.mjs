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
} = await import("./mfa.js");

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

await revokeReauth(userId);
await redisClient.quit();
console.log("reauth smoke: ok");
