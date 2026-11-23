import assert from "node:assert/strict";
import { awardUserMilestone } from "./user-milestone.js";
import { milestoneCopy, MILESTONE_LANGS } from "./user-milestone-copy.js";
import { userMilestoneTemplate } from "./mailer.js";

const quiet = { warn() {}, log() {} };
const fake = (rows) => { const calls = []; const db = (s, ...v) => { calls.push({ q: s.join("?"), v }); return Promise.resolve(rows); }; db.calls = calls; return db; };

// Eşik altında / ödül verilmiş: e-posta yok.
let sent = [], admin = [];
let res = await awardUserMilestone("u1", { db: fake([]), sendUser: async (m) => sent.push(m), sendAdmin: async (m) => admin.push(m), logger: quiet });
assert.deepEqual(res, { awarded: false });
assert.equal(sent.length + admin.length, 0);

// Kazanan: kutlama + yönetici bildirimi.
const db = fake([{ milestone: 100, active_users: 100, recipient_email: "a@example.test", recipient_name: "Ada Lovelace", recipient_language: "tr" }]);
res = await awardUserMilestone("u1", { db, sendUser: async (m) => { sent.push(m); return { delivered: true }; }, sendAdmin: async (m) => admin.push(m), logger: quiet });
assert.deepEqual(res, { awarded: true, milestone: 100, delivered: true });
assert.equal(sent[0].lang, "tr"); assert.equal(sent[0].milestone, 100);
assert.deepEqual(admin[0], { milestone: 100, activeUsers: 100, email: "a@example.test", delivered: true });
assert.deepEqual(db.calls[0].v, ["u1", 100]);

// Kullanıcı e-postası düşerse ödül yine verilmiş sayılır, yönetici "gönderilemedi" görür.
admin = [];
res = await awardUserMilestone("u1", { db, sendUser: async () => { throw new Error("smtp"); }, sendAdmin: async (m) => admin.push(m), logger: quiet });
assert.equal(res.awarded, true); assert.equal(admin[0].delivered, false);

// Metin 5 dilde dolu; şablon sipariş bağlantısı içerir.
for (const lang of MILESTONE_LANGS) {
  const c = milestoneCopy({ lang, firstName: "Ada", milestone: 100 });
  for (const k of ["subject", "greeting", "lead", "gift", "help", "cta", "sign"]) assert.ok(c[k] && !/undefined|NaN/.test(c[k]), `${lang}/${k}`);
  assert.match(c.subject, /100/);
}
assert.match(milestoneCopy({ lang: "tr" }).gift, /ömür boyu %50/);
const m = userMilestoneTemplate({ name: "Ada", lang: "en", panel: "https://deployvera.com" });
assert.match(m.text, /https:\/\/deployvera\.com\/clientarea\/order\?category=container/);
assert.match(m.subject, /#100/);
console.log("✓ user milestone: award once, user + admin mail, never blocks verification; 5-language copy");
