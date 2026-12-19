import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_ATTEMPTS, NEVER_RETRY_KINDS, RETRYABLE_KINDS, backoffMs, createEmailOutbox, errorCodeFor,
  isFailureSpike, isRetryable, maskRecipient, recipientDomain, recipientHash,
} from "./email-outbox.js";
import { checkFailureSpike, retryDueEmails, retryRow } from "./email-outbox-retry.js";
import { deliverFreemiumUpsells } from "./freemium-upsell.js";

const ADDRESS = "Person.Name@Example.TEST";
const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");

// --- Saf yardımcılar: adres hiçbir çıktıda yok.
assert.equal(recipientHash(ADDRESS), recipientHash("  person.name@example.test "), "normalize edilmiş SHA-256");
assert.match(recipientHash(ADDRESS), /^[a-f0-9]{64}$/);
assert.equal(recipientDomain(ADDRESS), "example.test");
assert.ok(!maskRecipient(ADDRESS).includes("person") && !maskRecipient(ADDRESS).includes("@"));
assert.equal(errorCodeFor({ code: "EAUTH", message: "535 user@example.test rejected" }), "EAUTH");
assert.equal(errorCodeFor({ responseCode: 454, message: "x@y.z" }), "SMTP_454");
assert.equal(errorCodeFor(new Error("secret@example.test password=hunter2")), "UNKNOWN", "mesaj asla koda girmez");
assert.deepEqual([1, 2].map(backoffMs), [5 * 60 * 1000, 20 * 60 * 1000], "üstel bekleme");
assert.equal(MAX_ATTEMPTS, 3);
for (const kind of ["otp", "password_reset", "newsletter_confirm"]) {
  assert.ok(NEVER_RETRY_KINDS.includes(kind) && !isRetryable(kind, "ETIMEDOUT"), `${kind} asla yeniden denenmez`);
}
assert.ok(RETRYABLE_KINDS.every((kind) => !NEVER_RETRY_KINDS.includes(kind)));
assert.equal(isRetryable("invoice_overdue", "ETIMEDOUT"), true);
assert.equal(isRetryable("invoice_overdue", "MAIL_NOT_CONFIGURED"), false);
assert.equal(isFailureSpike({ total: 4, failed: 4 }), false, "küçük örneklem uyarmaz");
assert.equal(isFailureSpike({ total: 10, failed: 2 }), false, "2 hata uyarmaz");
assert.equal(isFailureSpike({ total: 5, failed: 1 }), false, "tek geçici hata uyarmaz");
assert.equal(isFailureSpike({ total: 15, failed: 3 }), true, "%20 ve en az 3 hata");
assert.equal(isFailureSpike({ total: 10, failed: 1 }), false);

// --- Kayıt: sahte tagged-template db.
function fakeDb(rows = []) {
  const calls = [];
  const db = async (strings, ...values) => {
    calls.push({ query: strings.join("?"), values });
    return rows;
  };
  db.json = (value) => ({ json: value });
  return { db, calls };
}
const warnings = [];
const writes = fakeDb();
const outbox = createEmailOutbox({ db: writes.db, warn: (m) => warnings.push(m), now: () => new Date("2026-11-22T10:00:00Z") });
await outbox.recordResult({ kind: "invoice_overdue", to: ADDRESS, userId: "11111111-1111-4111-8111-111111111111", messageId: "<id@ses>", context: { invoiceId: "abc", note: { nested: true }, "bad key": "x" } });
await outbox.recordResult({ kind: "invoice_overdue", to: ADDRESS, error: Object.assign(new Error(`550 ${ADDRESS} mailbox full`), { responseCode: 550 }) });
await outbox.recordResult({ kind: "otp", to: ADDRESS, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) });
await outbox.recordResult({ kind: "freemium_upsell", to: ADDRESS, code: "MAIL_RECIPIENT_SUPPRESSED" });
await outbox.recordResult({ kind: "invoice_overdue", to: ADDRESS, code: "MAIL_NOT_CONFIGURED" });
const serialized = JSON.stringify(writes.calls);
assert.ok(!/person\.name|example\.test.*person/i.test(serialized.replace(/"example\.test"/g, "")), "düz adres yazılmaz");
assert.ok(!serialized.includes("mailbox full") && !serialized.includes("hunter2"), "hata mesajı yazılmaz");
const [sent, failed, otpFailed, suppressed, notConfigured] = writes.calls.map((c) => c.values);
// değerler: kind, user, hash, domain, status, attempts?, ...
assert.ok(sent.includes("SENT") && sent.includes("<id@ses>"));
assert.deepEqual(sent.find((v) => v && v.json).json, { invoiceId: "abc" }, "yalnız güvenli, düz bağlam");
assert.ok(failed.includes("FAILED") && failed.includes("SMTP_550"));
assert.ok(failed.some((v) => v instanceof Date), "yeniden denenebilir türde sonraki deneme zamanı var");
assert.ok(otpFailed.includes("FAILED") && !otpFailed.some((v) => v instanceof Date), "OTP için yeniden deneme zamanı yok");
assert.ok(suppressed.includes("SKIPPED_SUPPRESSED"));
assert.ok(!notConfigured.some((v) => v instanceof Date), "yapılandırma eksikliği yeniden denenmez");
assert.equal(warnings.length, 0);

// Yeniden deneme satırı günceller (INSERT yok) ve sayaç artar.
const upd = fakeDb();
await createEmailOutbox({ db: upd.db }).recordResult({ kind: "invoice_overdue", to: ADDRESS, retryOf: "22222222-2222-4222-8222-222222222222", messageId: "m" });
assert.match(upd.calls[0].query, /UPDATE email_outbox SET[\s\S]*attempts = attempts \+ 1/);
assert.ok(!/INSERT/.test(upd.calls[0].query));

// Kayıt defteri hatası e-posta akışını bozmaz (fırlatmaz, adres/mesaj yazmaz).
const broken = [];
const brokenOutbox = createEmailOutbox({ db: async () => { throw Object.assign(new Error(`boom ${ADDRESS}`), { code: "ECONNREFUSED" }); }, warn: (m) => broken.push(m) });
await brokenOutbox.recordResult({ kind: "otp", to: ADDRESS });
assert.deepEqual(broken, ["[mail-outbox] kayıt yazılamadı (ECONNREFUSED)"]);

// Bastırma: email_suppressions + auth_mail_suppressions birlikte; sorgu hatası gönderimi engellemez.
const sup = fakeDb([{ "?column?": 1 }]);
assert.equal(await createEmailOutbox({ db: sup.db }).isSuppressed(ADDRESS), true);
assert.match(sup.calls[0].query, /email_suppressions[\s\S]*auth_mail_suppressions/);
assert.equal(await createEmailOutbox({ db: async () => { throw new Error("x"); }, warn: () => {} }).isSuppressed(ADDRESS), false);

// --- Admin listesi adres döndürmez.
const list = createEmailOutbox({ db: fakeDb([{ id: "i", kind: "invoice_overdue", recipient_hash: recipientHash(ADDRESS), recipient_domain: "example.test", error_code: "ETIMEDOUT", attempts: 1, created_at: "t", last_attempt_at: "t", next_retry_at: null }]).db });
const [item] = await list.listFailed();
assert.equal(item.recipientHash.length, 12);
assert.equal(item.retryable, true);
assert.ok(!JSON.stringify(item).includes("person"));

// --- Yeniden deneme: fatura ödenmişse gönderilmez; açıksa aynı satıra yazılır.
const sends = [];
const senders = { invoice_overdue: async (opts) => { sends.push(opts); return { delivered: true }; } };
const retireDb = fakeDb();
const base = { id: "33333333-3333-4333-8333-333333333333", kind: "invoice_overdue", user_id: "u1", context: { invoiceId: "inv1" } };
const common = { db: retireDb.db, senders, userEmail: async () => ADDRESS, isSuppressed: async () => false };
assert.equal((await retryRow(base, { ...common, getInvoice: async () => ({ id: "inv1", status: "PAID" }) })).outcome, "NOT_APPLICABLE");
assert.equal(sends.length, 0, "ödenmiş faturaya 'ödenmedi' bildirimi gitmez");
assert.equal((await retryRow(base, { ...common, getInvoice: async () => ({ id: "inv1", status: "UNPAID" }) })).outcome, "SENT");
assert.deepEqual(sends[0].outbox, { retryOf: base.id, userId: "u1" });
assert.equal((await retryRow({ ...base, kind: "otp" }, { ...common, getInvoice: async () => ({}) })).outcome, "NOT_APPLICABLE", "OTP satırı asla gönderilmez");
const suppressedRetry = await retryRow(base, { ...common, isSuppressed: async () => true, getInvoice: async () => ({ id: "inv1", status: "UNPAID" }) });
assert.equal(suppressedRetry.outcome, "SKIPPED_SUPPRESSED");
assert.equal(sends.length, 1);

// Zamanı gelenleri seçen sorgu yalnız yeniden denenebilir türleri ve deneme sınırını kullanır.
const dueCalls = [];
const txMock = (strings, ...values) => {
  if (!strings?.raw) return strings; // tx(list) yardımcısı
  dueCalls.push(strings.join("?"));
  return [];
};
const dueDb = { begin: async (fn) => fn(txMock) };
assert.deepEqual(await retryDueEmails({ db: dueDb }), { due: 0, sent: 0, failed: 0, skipped: 0 });
assert.match(dueCalls[0], /status = 'FAILED' AND attempts < \?::int[\s\S]*FOR UPDATE SKIP LOCKED/);

// --- Hata artışı uyarısı: eşik aşılınca tek uyarı (Redis kilidiyle).
const alerts = [];
const spikeOutbox = { failureRate: async () => ({ total: 10, failed: 3 }) };
const redisStub = { set: async () => "OK" };
const first = await checkFailureSpike({ outbox: spikeOutbox, alert: async (a) => { alerts.push(a); }, redisClient: redisStub });
assert.deepEqual([first.spike, first.alerted], [true, true]);
assert.equal(alerts[0].code, "EMAIL_FAILURE_SPIKE");
assert.ok(!JSON.stringify(alerts[0]).includes("@"), "uyarıda adres yok");
const second = await checkFailureSpike({ outbox: spikeOutbox, alert: async () => { alerts.push("dup"); }, redisClient: { set: async () => null } });
assert.deepEqual([second.spike, second.alerted], [true, false], "saatte bir uyarı");
assert.equal((await checkFailureSpike({ outbox: { failureRate: async () => ({ total: 20, failed: 1 }) }, alert: async () => alerts.push("x"), redisClient: redisStub })).spike, false);
assert.equal(alerts.length, 1);

// --- Freemium/ilk deploy/referral: bastırma ve sonuç-doğruluğu.
function jobDb({ review = [], referral = [] } = {}) {
  const calls = [];
  const db = async (strings, ...values) => {
    const q = strings.join("?");
    calls.push({ q, values });
    if (q.includes("claim_freemium_upsells")) return [];
    if (q.includes("claim_first_deploy_review_mails")) return review;
    if (q.includes("claim_referral_invite_prompts")) return referral;
    return [];
  };
  return { db, calls };
}
const reviewTarget = { recipient_id: "u-review", recipient_email: "a@example.test", recipient_name: "A", recipient_language: "tr", deployment_name: "app" };
const referralTarget = { recipient_id: "u-ref", recipient_email: "b@example.test", recipient_name: "B", recipient_language: "en", referral_code: "DV1" };
const quiet = { warn: () => {} };
const ok = async () => ({ ok: true });

const failing = jobDb({ review: [reviewTarget], referral: [referralTarget] });
const failed1 = await deliverFreemiumUpsells({
  db: failing.db, config: { enabled: true }, checkDomain: ok, logger: quiet, isSuppressed: async () => false,
  sendFirstDeployReview: async () => { throw Object.assign(new Error("smtp down"), { code: "ETIMEDOUT" }); },
  sendReferralInvitePrompt: async () => ({ delivered: false }),
});
assert.equal(failed1.sent, 0);
const released = failing.calls.filter((c) => /release_/.test(c.q)).map((c) => [c.q.match(/release_\w+/)[0], c.values[0]]);
assert.deepEqual(released, [["release_first_deploy_review_mail", "u-review"], ["release_referral_invite_prompt", "u-ref"]], "başarısız gönderimde sent_at geri alınır (tekrar denenir)");

const happy = jobDb({ review: [reviewTarget], referral: [referralTarget] });
const delivered = await deliverFreemiumUpsells({
  db: happy.db, config: { enabled: true }, checkDomain: ok, logger: quiet, isSuppressed: async () => false,
  sendFirstDeployReview: async () => ({ delivered: true }), sendReferralInvitePrompt: async () => ({ delivered: true }),
});
assert.equal(delivered.sent, 2);
assert.equal(happy.calls.filter((c) => /release_/.test(c.q)).length, 0, "başarılı gönderimde damga kalır");

const blocked = jobDb({ review: [reviewTarget], referral: [referralTarget] });
let attempted = 0;
await deliverFreemiumUpsells({
  db: blocked.db, config: { enabled: true }, checkDomain: ok, logger: quiet, isSuppressed: async () => true,
  sendFirstDeployReview: async () => { attempted++; return { delivered: true }; }, sendReferralInvitePrompt: async () => { attempted++; return { delivered: true }; },
});
assert.equal(attempted, 0, "bastırılmış alıcıya gönderilmez");
assert.equal(blocked.calls.filter((c) => /release_/.test(c.q)).length, 0, "bastırılmış alıcı için damga geri alınmaz");

// freemium aşaması: bastırılmışsa SKIPPED_SUPPRESSED sonucu yazılır, gönderilmez.
const stage = { recipient_id: "u-up", recipient_email: "c@example.test", recipient_name: "C", recipient_language: "en", stage: "day7_custom_domain" };
const upsellDb = async (strings, ...values) => {
  const q = strings.join("?");
  upsellDb.calls.push({ q, values });
  return q.includes("claim_freemium_upsells") ? [stage] : [];
};
upsellDb.calls = [];
let upsellSent = 0;
await deliverFreemiumUpsells({ db: upsellDb, config: { enabled: true }, checkDomain: ok, logger: quiet, isSuppressed: async () => true, send: async () => { upsellSent++; return { delivered: true }; } });
assert.equal(upsellSent, 0);
assert.deepEqual(upsellDb.calls.find((c) => /record_freemium_upsell_result/.test(c.q)).values, ["u-up", "day7_custom_domain", "SKIPPED_SUPPRESSED"]);

// --- Kaynak korumaları (statik).
const mailer = read("./mailer.js");
assert.equal([...mailer.matchAll(/sendSmtpMail\(/g)].length, 1, "tek ham gönderim noktası: sendTracked");
assert.ok(!/console\.(log|warn|error)\([^)]*\$\{(to|adminTo)\}/.test(mailer), "konsol günlüğünde düz adres yok");
const billing = read("./billing-cron.js");
assert.match(billing, /const result = await sendComplimentaryExpiryMail[\s\S]*result\?\.delivered !== true[\s\S]*continue;[\s\S]*INSERT INTO complimentary_service_reminders/, "hatırlatma satırı yalnız delivered===true ise yazılır");
assert.ok(!/MAIL_SUPPRESSION_ENABLED \|\| "true"/.test(read("./mail-delivery.js")), "MAIL_SUPPRESSION_ENABLED varsayılanı değişmedi");
const migration = readFileSync(new URL("../../db/170_email_outbox.sql", import.meta.url), "utf8");
assert.match(migration, /GRANT SELECT, INSERT, UPDATE ON email_outbox TO hosting_app/);
assert.ok(!/GRANT[^;]*DELETE[^;]*email_outbox/.test(migration), "silme yetkisi yok");
assert.match(migration, /REVOKE ALL ON email_outbox FROM PUBLIC/);
for (const col of ["recipient_hash", "recipient_domain", "provider_message_id", "error_code", "sent_at"]) assert.match(migration, new RegExp(col));
assert.ok(!/\bemail\s+TEXT|recipient\s+TEXT|body\b/i.test(migration.replace(/--.*$/gm, "")), "düz adres/gövde sütunu yok");

console.log("✓ email outbox: hash-only records, no PII in errors/logs, bounded retry (no OTP), suppression checks, truthful sent flags, failure-spike alert");
process.exit(0);
