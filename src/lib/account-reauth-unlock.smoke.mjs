import assert from "node:assert/strict";
import { unlockAfterAccountReauth } from "./account-reauth-unlock.js";

function deps({ role = "admin", internal = false } = {}) {
  const calls = [];
  return {
    calls,
    api: {
      roleOf: async (userId) => { calls.push(["role", userId]); return role; },
      internalMode: () => internal,
      grantUnlock: async (userId) => { calls.push(["unlock", userId]); return { token: "unlock-1", expiresInSeconds: 1800 }; },
      revokeUnlock: async (userId) => { calls.push(["revoke", userId]); },
      audit: async () => { calls.push(["audit"]); },
    },
  };
}

// Admin, şifre + TOTP ile doğrulandı: aynı istek 30 dk yönetim kilidini de açar.
const ok = deps();
assert.deepEqual(await unlockAfterAccountReauth("a1", { mfaVerified: true, requested: true }, ok.api), { token: "unlock-1", expiresInSeconds: 1800 });
assert.deepEqual(ok.calls, [["role", "a1"], ["unlock", "a1"], ["audit"]]);

// TOTP doğrulanmadıysa (yalnız şifre) kilit açılmaz: /admin/unlock da TOTP ister.
const noMfa = deps();
assert.equal(await unlockAfterAccountReauth("a1", { mfaVerified: false, requested: true }, noMfa.api), null);
assert.deepEqual(noMfa.calls, []);

// Müşteri hesabı: kilit kavramı yok, hiçbir şey verilmez.
const customer = deps({ role: "user" });
assert.equal(await unlockAfterAccountReauth("u1", { mfaVerified: true, requested: true }, customer.api), null);
assert.deepEqual(customer.calls, [["role", "u1"]]);

// Internal kipinde kilit uçları zaten parola ile çalışır; burada dokunulmaz.
const internal = deps({ internal: true });
assert.equal(await unlockAfterAccountReauth("a1", { mfaVerified: true, requested: true }, internal.api), null);
assert.deepEqual(internal.calls, []);

// Kilit verilemezse doğrulama yine başarılı sayılır; yalnız kilit eksik kalır.
const failing = deps();
failing.api.grantUnlock = async () => { throw new Error("redis down"); };
const errors = [];
assert.equal(
  await unlockAfterAccountReauth("a1", { mfaVerified: true, requested: true }, { ...failing.api, logger: { error: (m) => errors.push(m) } }),
  null,
);
assert.equal(errors.length, 1);

// İstemci kilidi istemediyse (eski istemci, mobil) hiçbir şey verilmez.
const notRequested = deps();
assert.equal(await unlockAfterAccountReauth("a1", { mfaVerified: true, requested: false }, notRequested.api), null);
assert.deepEqual(notRequested.calls, []);

// Denetim kaydı yazılamazsa kilit geri kapatılır, jeton dönmez.
const auditDown = deps();
auditDown.api.audit = async () => { throw new Error("db down"); };
assert.equal(
  await unlockAfterAccountReauth("a1", { mfaVerified: true, requested: true }, { ...auditDown.api, logger: { error: () => {} } }),
  null,
);
assert.deepEqual(auditDown.calls, [["role", "a1"], ["unlock", "a1"], ["revoke", "a1"]]);

console.log("✓ admin hesabı tek şifre + TOTP ile hem işlemi hem yönetim kilidini açar");
