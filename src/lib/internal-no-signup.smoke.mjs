// Örnek Workspace: kendi kendine kayıt hiçbir koşulda açılmaz; geçici şifre ilk girişte değiştirilmeden oturum açmaz. Veritabanısız.
import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import express from "express";

const ok = (name) => console.log(`✓ ${name}`);
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

// 1) Gerçek Express üzerinde: eski kaçış bayrağı "true" olsa bile kayıt akışının tüm uçları 403.
process.env.INTERNAL_MODE = "true";
process.env.INTERNAL_SELF_SIGNUP = "true";
const { internalSignupLock } = await import("./internal-mode.js");
const app = express();
const router = express.Router({ caseSensitive: true });
router.use(["/register", "/verify-otp", "/resend-otp", "/newsletter"], internalSignupLock);
router.use((_req, res) => res.status(200).json({ reached: true }));
app.use("/api", express.json(), router);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;
const call = (path, method = "POST") => fetch(base + path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
for (const path of ["/register", "/verify-otp", "/resend-otp", "/newsletter", "/newsletter/confirm", "/register/x"]) {
  for (const method of ["POST", "GET"]) {
    const res = await call(path, method);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal((await res.json()).code, "SIGNUP_DISABLED", `${method} ${path}`);
  }
}
assert.equal((await call("/login")).status, 200, "giriş etkilenmez");
assert.equal((await call("/forgot-password")).status, 200, "şifre sıfırlama etkilenmez");
// INTERNAL_MODE kapalıyken kapı geçer (diğer kurulumlar etkilenmez)
process.env.INTERNAL_MODE = "false";
assert.equal((await call("/register")).status, 200);
process.env.INTERNAL_MODE = "true";
await new Promise((resolve) => server.close(resolve));
ok("signup, OTP, resend and newsletter paths return 403 SIGNUP_DISABLED even with INTERNAL_SELF_SIGNUP=true");

// 2) Kaynak: kapı sınırlayıcılardan/Turnstile'dan ve kayıt rotasından önce; kaçış bayrağı yok; başka kullanıcı oluşturan yol yok.
const index = appSource;
const mode = await read("./internal-mode.js");
assert.ok(!/INTERNAL_SELF_SIGNUP|internalSelfSignupEnabled/.test(index + mode), "INTERNAL_SELF_SIGNUP kodda yok");
const lock = index.indexOf('router.use(["/register", "/verify-otp", "/resend-otp", "/newsletter"], internalSignupLock)');
assert.ok(lock > 0, "kapı bağlı");
for (const first of ['router.post("/register"', 'router.post("/verify-otp"', 'router.post("/resend-otp"', 'router.post("/newsletter"', 'router.post("/login"']) {
  assert.ok(lock < index.indexOf(first), `kapı ${first} öncesinde`);
}
assert.equal((index.match(/auth_register\(/g) ?? []).length, 1, "kullanıcı oluşturan tek giriş noktası /register");
assert.equal((index.match(/INSERT INTO users/g) ?? []).length, 0, "index.js doğrudan kullanıcı eklemez");
// Gitea/GitHub/GitLab OAuth: yalnız oturumdaki mevcut kullanıcıya bağlar, kullanıcı oluşturmaz.
assert.match(index, /router\.get\("\/gitea\/callback"[\s\S]{0,300}activeSessionUser\(\(await refreshTokenFromCookie\(req\)\)\.token\)[\s\S]{0,200}if \(!sessionUserId/);
ok("lock precedes limiters; no escape flag; OAuth callbacks only link existing sessions");

// 3) Zorunlu şifre değişimi: geçici şifre must_change_password=true, giriş oturum açmadan değişim jetonu döner,
//    değişimden sonra bayrak temizlenir; sıfırlama oturumları düşürür.
const migration209 = await read("../../db/209_internal_accounts.sql");
const migration212 = await read("../../db/212_internal_accounts_role_permanent.sql");
const migration082 = await read("../../db/082_password_recovery_authority.sql");
assert.match(migration212, /INSERT INTO users[\s\S]{0,400}must_change_password[\s\S]{0,300}true,\s*NOW\(\)/, "oluşturma: must_change_password=true");
assert.match(migration212, /admin_reset_internal_account_password[\s\S]{0,400}must_change_password = true/, "sıfırlama: must_change_password=true");
assert.match(migration082, /must_change_password = false/, "değişimden sonra bayrak temizlenir");
const loginBlock = index.slice(index.indexOf('router.post("/login", internalLoginIdentifier'), index.indexOf("// Shared across all public auth-email endpoints"));
const policyAt = loginBlock.indexOf("passwordPolicy(user.id)");
assert.ok(policyAt > 0 && policyAt < loginBlock.indexOf("completeLogin(req, res, user, remember)"), "şifre politikası oturumdan önce");
assert.match(loginBlock, /code: "PASSWORD_CHANGE_REQUIRED"[\s\S]{0,200}changeToken/);
const passwordReset = await read("./password-reset.js");
assert.match(passwordReset, /if \(row\.must_change_password\) \{\s*return \{ expired: true, mustChange: true/);
assert.match(index, /router\.post\("\/login\/change-password"[\s\S]{0,700}internalAccountGate\.blockedReason\(userId\)[\s\S]{0,300}forceSetPassword\(userId, req\.body\.password, credential\)/);
assert.match(passwordReset, /await revokePasswordSessions\(userId\)/);
const accounts = await read("./internal-accounts.js");
assert.match(accounts, /async resetPassword[\s\S]{0,800}afterAccessChange\(id, \{ revokeSessions: true \}\)/, "sıfırlama oturumları düşürür");
assert.match(index, /revokeAllSessions\(userId\),\s+revokeAllAccessTokensForUser\(userId\)/);
assert.ok(!/temporaryPassword[^\n]*console\./.test(index), "geçici şifre günlüğe yazılmaz");
assert.match(migration209 + migration212, /REVOKE ALL ON FUNCTION admin_create_internal_account/);
ok("temporary password forces change before any session; reset revokes sessions");
process.exit(0);
