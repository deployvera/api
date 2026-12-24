import assert from "node:assert/strict";
import { ALLOWLIST_MAX_DAYS, advisoriesFrom, auditUnavailable, evaluate, validateAllowlist } from "./audit-gate-core.mjs";

const TODAY = new Date("2026-11-30T10:00:00Z");
const via = (name, severity, ghsa, extra = {}) => ({ source: 1, name, severity, title: `${name} sorunu`, url: `https://github.com/advisories/${ghsa}`, range: "<2.0.0", ...extra });
const audit = {
  metadata: { vulnerabilities: {} },
  vulnerabilities: {
    lodash: { isDirect: true, via: [via("lodash", "critical", "GHSA-aaaa-bbbb-cccc")] },
    express: { isDirect: true, via: ["qs", via("qs", "high", "GHSA-dddd-eeee-ffff")] },
    nodemon: { isDirect: false, via: [via("minimatch", "moderate", "GHSA-gggg-hhhh-iiii")] },
    dup: { isDirect: false, via: [via("lodash", "critical", "GHSA-aaaa-bbbb-cccc")] },
  },
};

// Açıklar çıkarılır; string "via" (zincir) atlanır, aynı açık iki kez sayılmaz.
assert.deepEqual(advisoriesFrom(audit).map((a) => a.id).sort(), ["ghsa-aaaa-bbbb-cccc", "ghsa-dddd-eeee-ffff", "ghsa-gggg-hhhh-iiii"]);

// İzin yokken kritik ve yüksek engeller, orta bilgi olarak kalır.
let r = evaluate(audit, { entries: [] }, TODAY);
assert.deepEqual(r.blocking.map((a) => a.severity).sort(), ["critical", "high"]);
assert.equal(r.informational.length, 1);
assert.equal(r.allowed.length, 0);

// Gerekçeli ve süresi dolmamış izin geçirir; diğeri engellemeye devam eder.
const good = { advisory: "GHSA-AAAA-BBBB-CCCC", reason: "Yalnız build sırasında çalışıyor, kullanıcı girdisi almıyor", expires: "2027-01-15" };
r = evaluate(audit, { entries: [good] }, TODAY);
assert.deepEqual(r.blocking.map((a) => a.id), ["ghsa-dddd-eeee-ffff"]);
assert.equal(r.allowed[0].id, "ghsa-aaaa-bbbb-cccc");
assert.match(r.allowed[0].reason, /build/);

// Süresi dolmuş izin koruma sağlamaz ve nedeni işaretlenir.
r = evaluate(audit, { entries: [{ ...good, expires: "2026-11-29" }] }, TODAY);
assert.equal(r.blocking.find((a) => a.id === "ghsa-aaaa-bbbb-cccc").expiredAllowance, true);

// Geçersiz kayıtlar (gerekçesiz, kötü tarih, çok uzak tarih, GHSA olmayan) hiçbir şeyi susturmaz ve bildirilir.
const bad = [
  { advisory: "GHSA-aaaa-bbbb-cccc", reason: "  ", expires: "2027-01-01" },
  { advisory: "GHSA-aaaa-bbbb-cccc", reason: "x", expires: "yarın" },
  { advisory: "GHSA-aaaa-bbbb-cccc", reason: "x", expires: "2030-01-01" },
  { advisory: "lodash", reason: "x", expires: "2027-01-01" },
];
const checked = validateAllowlist({ entries: bad }, TODAY);
assert.equal(checked.valid.length, 0);
assert.equal(checked.problems.length, 4);
assert.equal(evaluate(audit, { entries: bad }, TODAY).blocking.length, 2);
assert.ok(ALLOWLIST_MAX_DAYS <= 180, "sınırsız susturma yok");

// Boş/bozuk girdi çökmez; denetim sunucusu yanıtsızsa "ulaşılamadı" sayılır (engelleme kararı değildir).
assert.equal(evaluate({}, undefined, TODAY).blocking.length, 0);
assert.equal(auditUnavailable({ error: { code: "ENOAUDIT" } }), true);
assert.equal(auditUnavailable(null), true);
assert.equal(auditUnavailable({ vulnerabilities: {} }), true);
assert.equal(auditUnavailable(audit), false);

console.log("✓ audit gate: critical/high block, allowlist needs reason + expiry, expired allowance blocks again");
