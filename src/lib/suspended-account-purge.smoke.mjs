import assert from "node:assert/strict";
import { runSuspendedAccountPurge, purgeService, purgeMode } from "./suspended-account-purge.js";
import { purgeWarningCopy, PURGE_LANGS } from "./suspended-purge-copy.js";
import { suspendedPurgeWarningTemplate } from "./mailer.js";

const quiet = { warn() {}, log() {} };
function fakeDb({ warn = [], due = [], allowed = true, services = [], markOk = true } = {}) {
  const calls = [];
  const db = (s, ...v) => {
    const q = s.join("?"); calls.push({ q, v });
    if (q.includes("claim_suspended_purge_warnings")) return Promise.resolve(warn);
    if (q.includes("release_suspended_purge_warning")) return Promise.resolve([]);
    if (q.includes("suspended_accounts_due_for_purge")) return Promise.resolve(due);
    if (q.includes("suspended_account_purge_allowed")) return Promise.resolve([{ ok: allowed }]);
    if (q.includes("suspended_account_open_services")) return Promise.resolve(services);
    if (q.includes("mark_suspended_account_purged")) return Promise.resolve([{ ok: markOk }]);
    return Promise.resolve([]);
  };
  db.calls = calls; return db;
}
function fakeDeps() {
  const log = [];
  return { log, deps: {
    cancelService: async (u, id) => { log.push(`cancel:${id}`); return { id }; },
    removeAllManagedDatabasesForService: async (u, id) => { log.push(`dbs:${id}`); },
    listDeployments: async () => [{ id: "d1" }, { id: "d2" }],
    removeDeployment: async (u, id) => { log.push(`dep:${id}`); },
    removeServiceProject: async (uuid) => { log.push(`proj:${uuid}`); },
    terminateService: async (u, id) => { log.push(`term:${id}`); return { id }; },
  } };
}

assert.equal(purgeMode({}), "enforce"); assert.equal(purgeMode({ SUSPENDED_PURGE_MODE: "dry-run" }), "dry-run"); assert.equal(purgeMode({ SUSPENDED_PURGE_MODE: "x" }), "enforce");

// Uyarı: gönderilemezse işaret geri alınır.
let db = fakeDb({ warn: [{ user_id: "u1", recipient_email: "a@x.test", recipient_language: "tr", purge_after: "2026-12-30T00:00:00Z" }, { user_id: "u2", recipient_email: "b@x.test" }] });
let sent = [];
let res = await runSuspendedAccountPurge({ db, env: {}, isSuppressed: async () => false, sendWarning: async (m) => { sent.push(m); return { delivered: m.userId === "u1" }; }, sendAdmin: async () => {}, logger: quiet });
assert.equal(res.warned, 1); assert.equal(sent.length, 2);
assert.deepEqual(db.calls.filter((c) => c.q.includes("release_suspended_purge_warning")).map((c) => c.v[0]), ["u2"]);

// Silme: panel akışıyla aynı sıra; askıdaki hizmet önce iptal edilir, iptal edilmiş olan doğrudan silinir.
const { log, deps } = fakeDeps();
db = fakeDb({ due: [{ user_id: "u9" }], services: [{ service_id: "s1", status: "SUSPENDED", coolify_project_uuid: "p1" }, { service_id: "s2", status: "CANCELLED", coolify_project_uuid: null }] });
let admin = [];
res = await runSuspendedAccountPurge({ db, env: {}, deps, sendWarning: async () => ({ delivered: true }), sendAdmin: async (m) => admin.push(m), logger: quiet });
assert.deepEqual(log, ["cancel:s1", "dbs:s1", "dep:d1", "dep:d2", "proj:p1", "term:s1", "dbs:s2", "dep:d1", "dep:d2", "term:s2"]);
assert.deepEqual(res.purged, [{ userId: "u9", services: 2 }]);
assert.equal(admin[0].mode, "enforce");

// Arada askıdan çıkarıldıysa hiçbir şey silinmez.
const b = fakeDeps();
db = fakeDb({ due: [{ user_id: "u9" }], allowed: false, services: [{ service_id: "s1", status: "SUSPENDED" }] });
res = await runSuspendedAccountPurge({ db, env: {}, deps: b.deps, sendAdmin: async () => {}, logger: quiet });
assert.equal(b.log.length, 0); assert.equal(res.purged.length, 0);

// dry-run: rapor eder, silmez.
const c = fakeDeps();
db = fakeDb({ due: [{ user_id: "u9" }], services: [{ service_id: "s1", status: "SUSPENDED" }] });
res = await runSuspendedAccountPurge({ db, env: { SUSPENDED_PURGE_MODE: "dry-run" }, deps: c.deps, sendAdmin: async () => {}, logger: quiet });
assert.equal(c.log.length, 0); assert.deepEqual(res.purged, [{ userId: "u9", services: 1, dryRun: true }]);

// off: hiçbir sorgu yok.
db = fakeDb(); res = await runSuspendedAccountPurge({ db, env: { SUSPENDED_PURGE_MODE: "off" }, logger: quiet });
assert.equal(db.calls.length, 0);

// Bir adım hata verirse hesap "silindi" işaretlenmez, hata raporlanır.
const e = fakeDeps(); e.deps.removeDeployment = async () => { throw new Error("coolify down"); };
db = fakeDb({ due: [{ user_id: "u9" }], services: [{ service_id: "s1", status: "CANCELLED" }] });
admin = [];
res = await runSuspendedAccountPurge({ db, env: {}, deps: e.deps, sendAdmin: async (m) => admin.push(m), logger: quiet });
assert.equal(res.failed.length, 1); assert.ok(!db.calls.some((x) => x.q.includes("mark_suspended_account_purged")));
assert.match(admin[0].failed[0].error, /coolify down/);

for (const lang of PURGE_LANGS) {
  const cp = purgeWarningCopy({ lang, firstName: "Ada", purgeAfter: "2026-12-30T10:00:00Z" });
  for (const k of ["subject", "greeting", "lead", "body", "action", "sign"]) assert.ok(cp[k] && !/undefined|Invalid/.test(cp[k]), `${lang}/${k}`);
}
assert.match(purgeWarningCopy({ lang: "tr", purgeAfter: "2026-12-30T10:00:00Z" }).body, /30 Aralık 2026.*kalıcı olarak silinecek.*Faturalarınız/);
assert.match(suspendedPurgeWarningTemplate({ name: "Ada", lang: "en", purgeAfter: "2026-12-30T10:00:00Z" }).text, /December 30, 2026/);
console.log("✓ suspended purge: day-23 warning (released on failure), day-30 purge in panel order, re-check, dry-run/off, failures not marked; 5 languages");
