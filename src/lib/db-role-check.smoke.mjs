import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { checkDbRoleSubjectToRls, RLS_ROLE_QUERY_TEXT } from "./db-role-check.js";
const logs = []; let alerts = 0;
const run = (rows) => checkDbRoleSubjectToRls({ query: async () => rows, log: (m) => logs.push(m), alert: async () => { alerts++; } });
assert.deepEqual(await run([{ bypasses_rls: false, role: "hosting_app" }]), { ok: true, bypassesRls: false, role: "hosting_app" });
assert.equal(logs.length, 0); assert.equal(alerts, 0);
const bad = await run([{ bypasses_rls: true, role: "postgres" }]);
assert.equal(bad.ok, false); assert.equal(bad.bypassesRls, true);
assert.match(logs[0], /CRITICAL/); assert.equal(alerts, 1);
// Sorgu hatası ya da uyarı hatası açılışı asla düşürmez.
const failed = await checkDbRoleSubjectToRls({ query: async () => { throw new Error("db down"); }, log: (m) => logs.push(m) });
assert.equal(failed.ok, false);
await checkDbRoleSubjectToRls({ query: async () => [{ bypasses_rls: true }], log: (m) => logs.push(m), alert: async () => { throw new Error("smtp"); } });
// index.js bağlantısı ve sorgu metni
const src = appSource;
assert.match(src, /checkDbRoleSubjectToRls\(\{/);
assert.match(src, /rolsuper OR rolbypassrls/);
assert.match(RLS_ROLE_QUERY_TEXT, /rolsuper OR rolbypassrls/);
console.log("PASS: süper kullanıcı/BYPASSRLS rolü KRİTİK günlük + uyarı üretir, başlatmayı engellemez");
