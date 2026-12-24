import assert from "node:assert/strict";
import {
  deliverOnboardingNudges,
  enqueueOnboardingNudge,
  onboardingNudgeConfig,
} from "./onboarding-nudge.js";
import { readFileSync } from "node:fs";
import { onboardingNudgeSender, onboardingNudgeTemplate, onboardingNudgeUnsubscribe } from "./mailer.js";
import sql from "../config/db.js";

// Config: on by default and signed by the founder; one switch turns it off.
assert.deepEqual(onboardingNudgeConfig({}), { enabled: true, senderName: "Alex Founder", delayMinutes: 15 });
assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_ENABLED: "false" }).enabled, false, "explicit off switch");
assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_SENDER_NAME: "A" }).enabled, false, "an unusable sender name never sends");
assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_ENABLED: "true", ONBOARDING_NUDGE_SENDER_NAME: "Ada\r\nBcc: x@example.test" }).enabled, false, "rejects header injection");
assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_ENABLED: "true", ONBOARDING_NUDGE_SENDER_NAME: "Ada", INTERNAL_MODE: "true" }).enabled, false, "never in Internal mode");
const on = onboardingNudgeConfig({ ONBOARDING_NUDGE_ENABLED: "true", ONBOARDING_NUDGE_SENDER_NAME: " Ada " });
assert.deepEqual(on, { enabled: true, senderName: "Ada", delayMinutes: 15 });
assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_DELAY_MINUTES: "30" }).delayMinutes, 30);
for (const bad of ["0", "4", "1441", "abc", "15.5"]) {
  assert.equal(onboardingNudgeConfig({ ONBOARDING_NUDGE_DELAY_MINUTES: bad }).delayMinutes, 15, `delay ${bad} falls back`);
}

// Template: a personal note in the first person, in the user's language (fallback en), for every new
// account: 4 stages (none/free/paid/active). Plain text + unbranded HTML, English founder signature.
const SIGNATURE = (name) => `\n${name}\nFounder, DeployVera\nfounder@deployvera.com\ndeployvera.com\nDeploy from Git at a flat price.\n`;

const trNone = onboardingNudgeTemplate({ name: "Ayşe Yılmaz", lang: "tr", senderName: "Ada", stage: "none" });
assert.match(trNone.text, /^Merhaba Ayşe,\n/);
assert.match(trNone.text, /Ben Ada, DeployVera'nın kurucusuyum\./);
assert.match(trNone.text, /kalıcı ücretsiz planı \(1 uygulama\) deneyebilir/);
assert.match(trNone.text, /Hangi paketi seçeceğinizi bilmiyorsanız yardımcı olabilirim/);
assert.doesNotMatch(trNone.text, /Yanıtlar doğrudan bana gelir/);
assert.ok(trNone.text.includes(SIGNATURE("Ada")), "English signature in every language");
assert.doesNotMatch(trNone.text, /Kurucu ·|Git’ten/, "the bilingual offer signature is not used here");
assert.match(trNone.text, /\/docs\/tr\/quickstart/);
assert.match(trNone.text, /bir kez gönderildi/);

const trFree = onboardingNudgeTemplate({ name: "Ayşe", lang: "tr", senderName: "Ada Deniz Kaya", stage: "free" });
assert.match(trFree.text, /Ben Ada, DeployVera/);
assert.ok(trFree.text.includes(SIGNATURE("Ada Deniz Kaya")));
assert.match(trFree.text, /Ücretsiz planınız aktif ama üzerinde henüz yayında bir uygulama yok\./);
assert.match(trFree.text, /Deponuzun bağlantısını gönderin/);

const trPaid = onboardingNudgeTemplate({ name: "Ayşe", lang: "tr", senderName: "Ada", stage: "paid" });
assert.match(trPaid.text, /Paketiniz hazır ama üzerinde henüz yayında bir uygulama görünmüyor\./);
assert.match(trPaid.text, /Depo bağlama, ortam değişkenleri/);

// "active": the account already created a project; it is welcomed instead of being skipped.
const trActive = onboardingNudgeTemplate({ name: "Ayşe", lang: "tr", senderName: "Ada", stage: "active" });
assert.match(trActive.text, /İlk projenizi oluşturduğunuz için teşekkürler/);
assert.doesNotMatch(trActive.text, /quickstart|henüz/, "no 'you have not started' wording or beginner guide once a project exists");

const enFallback = onboardingNudgeTemplate({ name: "", lang: "es", senderName: "Ada", stage: "none" });
assert.match(enFallback.text, /^Hi,\n/);
assert.match(enFallback.text, /I'm Ada, founder of DeployVera\./);
assert.match(enFallback.text, /permanent free plan \(1 app included\)/);
assert.match(enFallback.text, /Reply with what you're building/);
assert.ok(enFallback.text.includes(SIGNATURE("Ada")));
assert.match(enFallback.text, /\/docs\/en\/quickstart/);
assert.match(enFallback.text, /sent once/);
assert.equal(onboardingNudgeTemplate({ name: "", lang: "en", senderName: "Ada", stage: "bogus" }).text, onboardingNudgeTemplate({ name: "", lang: "en", senderName: "Ada", stage: "none" }).text, "unknown stage falls back to none");

const enPaid = onboardingNudgeTemplate({ name: "Alex", lang: "en", senderName: "Ada", stage: "paid" });
assert.match(enPaid.text, /^Hi Alex,\n/);
assert.match(enPaid.text, /Your paid plan is active/);
assert.match(enPaid.text, /connecting a repository/);
const enActive = onboardingNudgeTemplate({ name: "Alex", lang: "en", senderName: "Ada", stage: "active" });
assert.match(enActive.text, /Thanks for creating your first project/);
assert.doesNotMatch(`${trActive.text}${enActive.text}`, /gördüm|I saw/, "no wording that sounds like the account is being watched");

const zh = onboardingNudgeTemplate({ name: "Wei", lang: "zh", senderName: "Ada", stage: "free" });
assert.match(zh.text, /回复你的代码仓库链接/);
const de = onboardingNudgeTemplate({ name: "Hans", lang: "de", senderName: "Ada", stage: "none" });
assert.match(de.text, /Hallo Hans,\n/);
const fr = onboardingNudgeTemplate({ name: "Claire", lang: "fr", senderName: "Ada", stage: "paid" });
assert.match(fr.text, /Bonjour Claire,\n/);
const hostile = onboardingNudgeTemplate({ name: "Eve\r\nBcc: x@example.test <b>", lang: "en", senderName: "Ada" });
assert.match(hostile.text, /^Hi Eve,\n/, "only the first word of the name is used");
assert.doesNotMatch(hostile.html, /<b>|Bcc/);

// Every language x stage: build-failure help in the first person, no promotion, unbranded HTML.
const BUILD_HELP = { tr: /Derleme hata verirse/, en: /If a build fails/, de: /Wenn ein Build fehlschlägt/, fr: /Si un build échoue/, zh: /如果构建失败/ };
const WE = { tr: /olabiliriz|edebiliriz|ekibimiz/, en: /\b(we're|we are|our team|contact us)\b/i, de: /helfen wir|unser Team|unterstützen wir/, fr: /Nous pouvons|notre équipe|Envoyez-nous/, zh: /我们很乐意|告诉我们|向我们/ };
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  for (const stage of ["none", "free", "paid", "active"]) {
    const mail = onboardingNudgeTemplate({ name: "Sam", lang, senderName: "Ada", stage });
    const tag = `${lang}/${stage}`;
    assert.ok(mail.subject.length <= 60 && !/[\r\n]/.test(mail.subject), `${tag}: subject`);
    assert.match(mail.text, BUILD_HELP[lang], `${tag}: build help`);
    assert.doesNotMatch(mail.text, WE[lang], `${tag}: first person singular`);
    assert.doesNotMatch(`${mail.subject}\n${mail.text}`, /indirim|discount|%|kampanya|offer|undefined|null/i, `${tag}: service message, no promotion`);
    assert.ok(mail.text.includes(SIGNATURE("Ada")), `${tag}: signature`);
    assert.ok(mail.html.includes(`<html lang="${lang}">`), `${tag}: html lang`);
    assert.doesNotMatch(mail.html, /<img|<h1|background:#06|nb-text|button|undefined|null/i, `${tag}: no logo, header or button`);
    assert.match(mail.html, /border-left:3px solid #C6F35C;padding:0 0 0 14px/, `${tag}: signature block`);
    assert.match(mail.html, /Founder, DeployVera/);
    assert.match(mail.html, /<a href="mailto:founder@deployvera\.com"/);
    assert.equal((mail.html.match(/<a /g) || []).length, stage === "active" ? 2 : 3, `${tag}: guide (unless active) + e-mail + site`);
  }
}

// Unsubscribe: every language carries a translated link in text and HTML; the List-Unsubscribe header matches it.
const UNSUB = "https://deployvera.com/unsubscribe?e=a%40example.test&t=tok";
const UNSUB_LABEL = { tr: "Bu tür e-postaları almak istemiyorum", en: "Unsubscribe from these e-mails", de: "Diese E-Mails abbestellen", fr: "Se désabonner de ces e-mails", zh: "取消订阅这些邮件" };
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  for (const stage of ["none", "active"]) {
    const mail = onboardingNudgeTemplate({ name: "Sam", lang, senderName: "Ada", stage, unsubscribeUrl: UNSUB });
    assert.ok(mail.text.endsWith(`${UNSUB_LABEL[lang]}: ${UNSUB}\n`), `${lang}/${stage}: text unsubscribe line is last`);
    assert.ok(mail.html.includes(`<a href="${UNSUB.replace(/&/g, "&amp;")}" style="color:#888888;">${UNSUB_LABEL[lang]}</a>`), `${lang}/${stage}: html unsubscribe link`);
    assert.equal((mail.html.match(/<a /g) || []).length, stage === "active" ? 3 : 4, `${lang}/${stage}: one extra link`);
    assert.doesNotMatch(mail.html, /<img|<h1|button/i);
  }
}
assert.doesNotMatch(onboardingNudgeTemplate({ name: "Sam", lang: "tr", senderName: "Ada" }).text, /almak istemiyorum/, "no dangling label without a URL");
const withSecret = onboardingNudgeUnsubscribe("User@Example.test", { SESSION_SECRET: "s".repeat(32) }, "https://deployvera.com");
assert.match(withSecret.url, /^https:\/\/deployvera\.com\/unsubscribe\?e=user%40example\.test&t=[A-Za-z0-9_-]+$/);
assert.deepEqual(withSecret.headers, { "List-Unsubscribe": `<${withSecret.url}>` });
assert.deepEqual(onboardingNudgeUnsubscribe("user@example.test", {}, "https://deployvera.com"), { url: null, headers: {} }, "no secret: mail still goes out, without a link that could not be verified");

// Sender: the founder's own address when it shares the verified MAIL_FROM domain; replies always reach the founder.
assert.deepEqual(onboardingNudgeSender("Ada", {}, "hello@deployvera.com"), { from: { name: "Ada", address: "founder@deployvera.com" }, replyTo: "founder@deployvera.com" });
assert.deepEqual(onboardingNudgeSender("Ada", { MANUAL_REPLY_TO_EMAIL: "founder@deployvera.com" }, "hello@example.test"), { from: { name: "Ada", address: "hello@example.test" }, replyTo: "founder@deployvera.com" }, "an unaligned domain keeps MAIL_FROM so DKIM/SPF still pass");

// Migration 204: an account that already has a deployment is claimed with stage "active", not skipped.
const migration = readFileSync(new URL("../../db/204_onboarding_nudge_every_new_user.sql", import.meta.url), "utf8");
assert.doesNotMatch(migration.replace(/^--.*$/gm, ""), /SKIPPED_ACTIVE/, "no verdict skips an account for having a deployment");
assert.match(migration, /THEN 'active'/);
assert.match(migration, /ONBOARDING_NUDGE_SERVER_ONLY/);
assert.match(migration, /GRANT EXECUTE ON FUNCTION claim_onboarding_nudges\(integer\) TO hosting_app/);

// Delivery: each claimed recipient gets exactly one send and one recorded outcome.
function fakeDb(recipients) {
  const calls = [];
  const db = (strings, ...values) => {
    const query = strings.join("?");
    calls.push({ query, values });
    return Promise.resolve(query.includes("claim_onboarding_nudges") ? recipients : []);
  };
  return { db, calls };
}
const recipients = [
  { recipient_id: "u1", recipient_email: "a@example.test", recipient_name: "Ayşe", recipient_language: "tr", recipient_stage: "free" },
  { recipient_id: "u2", recipient_email: "b@example.test", recipient_name: "Bob", recipient_language: "en", recipient_stage: "paid" },
  { recipient_id: "u3", recipient_email: "c@example.test", recipient_name: "Cem", recipient_language: "tr", recipient_stage: "active" },
];
const { db, calls } = fakeDb(recipients);
const sends = [];
const send = async (mail) => {
  sends.push(mail);
  if (mail.to === "b@example.test") throw new Error("smtp down");
  return { delivered: mail.to !== "c@example.test" };
};
const reachable = async () => ({ ok: true });
const result = await deliverOnboardingNudges({ db, send, config: on, checkDomain: reachable, isSuppressed: async () => false });
assert.deepEqual(result, { claimed: 3, sent: 1 });
assert.deepEqual(sends.map((m) => [m.to, m.lang, m.senderName, m.stage]), [["a@example.test", "tr", "Ada", "free"], ["b@example.test", "en", "Ada", "paid"], ["c@example.test", "tr", "Ada", "active"]]);
assert.deepEqual(calls[0].values, [15], "claim uses the configured delay");
assert.deepEqual(calls.slice(1).map((c) => c.values), [["u1", "SENT"], ["u2", "FAILED"], ["u3", "FAILED"]]);

// A failed outcome write must not stop the remaining recipients.
const flaky = fakeDb(recipients.slice(0, 2));
let recordCalls = 0;
const flakyDb = (strings, ...values) => {
  if (strings.join("?").includes("record_onboarding_nudge_result") && recordCalls++ === 0) return Promise.reject(new Error("db blip"));
  return flaky.db(strings, ...values);
};
const delivered = [];
assert.deepEqual(await deliverOnboardingNudges({ db: flakyDb, send: async (mail) => { delivered.push(mail.to); return { delivered: true }; }, config: on, checkDomain: reachable, isSuppressed: async () => false }), { claimed: 2, sent: 2 });
assert.deepEqual(delivered, ["a@example.test", "b@example.test"]);

// A mail domain without MX/A records is skipped without an SMTP attempt and marked FAILED.
const dead = fakeDb(recipients.slice(0, 2));
const attempted = [];
const deadResult = await deliverOnboardingNudges({
  db: dead.db,
  send: async (mail) => { attempted.push(mail.to); return { delivered: true }; },
  config: on,
  isSuppressed: async () => false,
  checkDomain: async (email) => (email === "a@example.test" ? { ok: false, reason: "EMAIL_DOMAIN_UNREACHABLE" } : { ok: true }),
});
assert.deepEqual(deadResult, { claimed: 2, sent: 1 });
assert.deepEqual(attempted, ["b@example.test"], "no SMTP attempt for an unreachable domain");
assert.deepEqual(dead.calls.slice(1).map((c) => c.values), [["u1", "FAILED"], ["u2", "SENT"]]);

// SES/operator suppression: no SMTP attempt, outcome FAILED (the SQL function only accepts SENT/FAILED).
const suppressedRun = fakeDb(recipients.slice(0, 2));
const suppressedSends = [];
const suppressedResult = await deliverOnboardingNudges({
  db: suppressedRun.db, config: on, checkDomain: reachable,
  isSuppressed: async (email) => email === "a@example.test",
  send: async (mail) => { suppressedSends.push(mail.to); return { delivered: true }; },
});
assert.deepEqual(suppressedResult, { claimed: 2, sent: 1 });
assert.deepEqual(suppressedSends, ["b@example.test"], "suppressed recipients are never mailed");
assert.deepEqual(suppressedRun.calls.slice(1).map((c) => c.values), [["u1", "FAILED"], ["u2", "SENT"]]);

// Enqueue is a no-op while the feature is off, so no row is stored without a purpose.
const off = fakeDb([]);
assert.equal(await enqueueOnboardingNudge("u1", { db: off.db, config: onboardingNudgeConfig({ ONBOARDING_NUDGE_ENABLED: "false" }) }), false);
assert.equal(off.calls.length, 0);
const live = fakeDb([]);
assert.equal(await enqueueOnboardingNudge("u1", { db: live.db, config: on }), true);
assert.match(live.calls[0].query, /onboarding_nudge_enqueue/);

console.log("✓ onboarding nudge: first-person founder note for every new account, 5 languages x 4 stages, one send and one outcome per claimed account");

// mailer.js writes to the outbox through the shared pool; close it so the process can exit.
await sql.end({ timeout: 1 });
