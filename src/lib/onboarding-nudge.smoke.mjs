import assert from "node:assert/strict";
import {
  deliverOnboardingNudges,
  enqueueOnboardingNudge,
  onboardingNudgeConfig,
} from "./onboarding-nudge.js";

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

const trNone = onboardingNudgeTemplate({ name: "Ayşe Yılmaz", lang: "tr", senderName: "Ada", stage: "none" });
assert.match(trNone.text, /^Merhaba Ayşe,\n/);
assert.match(trNone.text, /Ben Ada, DeployVera'nın kurucusuyum\./);
assert.match(trNone.text, /kalıcı ücretsiz planı \(1 uygulama\) deneyebilir/);
assert.doesNotMatch(trNone.text, /Yanıtlar doğrudan bana gelir/);
assert.match(trNone.text, /\/docs\/tr\/quickstart/);
assert.match(trNone.text, /bir kez gönderildi/);

const trFree = onboardingNudgeTemplate({ name: "Ayşe", lang: "tr", senderName: "Ada Deniz Kaya", stage: "free" });
assert.match(trFree.text, /Ben Ada, DeployVera/);

const trPaid = onboardingNudgeTemplate({ name: "Ayşe", lang: "tr", senderName: "Ada", stage: "paid" });

const enFallback = onboardingNudgeTemplate({ name: "", lang: "es", senderName: "Ada", stage: "none" });
assert.match(enFallback.text, /^Hi,\n/);
assert.match(enFallback.text, /I'm Ada, founder of DeployVera\./);
assert.match(enFallback.text, /permanent free plan \(1 app included\)/);
assert.match(enFallback.text, /\/docs\/en\/quickstart/);
assert.match(enFallback.text, /sent once/);

const enPaid = onboardingNudgeTemplate({ name: "Alex", lang: "en", senderName: "Ada", stage: "paid" });
assert.match(enPaid.text, /^Hi Alex,\n/);
assert.match(enPaid.text, /Your paid plan is active/);
assert.match(enPaid.text, /connecting a repository/);

const zh = onboardingNudgeTemplate({ name: "Wei", lang: "zh", senderName: "Ada", stage: "free" });
const de = onboardingNudgeTemplate({ name: "Hans", lang: "de", senderName: "Ada", stage: "none" });
assert.match(de.text, /Hallo Hans,\n/);
const fr = onboardingNudgeTemplate({ name: "Claire", lang: "fr", senderName: "Ada", stage: "paid" });
assert.match(fr.text, /Bonjour Claire,\n/);
const hostile = onboardingNudgeTemplate({ name: "Eve\r\nBcc: x@example.test <b>", lang: "en", senderName: "Ada" });
assert.match(hostile.text, /^Hi Eve,\n/, "only the first word of the name is used");
}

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

