import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { confirmToken, confirmUrl, unsubscribeToken, verifyConfirmToken, verifyUnsubscribeToken } from "./newsletter-content.js";
import { createSubscriptionService } from "./newsletter-subscription.js";
import { createEmailDomainChecker } from "./email-domain.js";
import { createAuthMailGuard, NEWSLETTER_CONFIRM_LIMITS } from "./auth-mail-guard.js";
import { newsletterConfirmTemplate } from "./mailer.js";

const secret = "test-secret";
const T0 = Date.UTC(2026, 10, 13);

// --- Tokens: signed, expiring, purpose-separated.
const token = confirmToken("User@Example.com", secret, T0);
assert.equal(verifyConfirmToken("user@example.com", token, secret, T0 + 1000), true);
assert.equal(verifyConfirmToken("other@example.com", token, secret, T0), false, "bound to the address");
assert.equal(verifyConfirmToken("user@example.com", token, "other-secret", T0), false);
assert.equal(verifyConfirmToken("user@example.com", token, secret, T0 + 8 * 24 * 3600 * 1000), false, "expired");
const [exp, mac] = token.split(".");
assert.equal(verifyConfirmToken("user@example.com", `${Number(exp) + 99999}.${mac}`, secret, T0), false, "expiry cannot be extended");
for (const bad of ["", "garbage", "1.2.3", `.${mac}`, `abc.${mac}`, undefined, null]) assert.equal(verifyConfirmToken("user@example.com", bad, secret, T0), false);
assert.equal(verifyConfirmToken("user@example.com", unsubscribeToken("user@example.com", secret), secret, T0), false, "unsubscribe token is not a confirm token");
assert.equal(verifyUnsubscribeToken("user@example.com", token, secret), false, "confirm token is not an unsubscribe token");
assert.match(confirmUrl("https://deployvera.com/newsletter/confirm/", "a@b.co", secret, T0), /^https:\/\/deployvera\.com\/newsletter\/confirm\?e=a%40b\.co&t=\d+\./);

// --- Subscription service with an in-memory store mirroring the SQL semantics.
const makeStore = () => {
  const rows = new Map();
  return {
    rows,
    async upsertPending({ email, lang, source }) {
      const row = rows.get(email);
      if (row?.status === "ACTIVE") return "ACTIVE";
      rows.set(email, { status: "PENDING", lang, source });
      return "PENDING";
    },
    async confirm(email) {
      const row = rows.get(email);
      if (!row) return false;
      if (row.status === "PENDING") rows.set(email, { ...row, status: "ACTIVE", confirmed: true });
      return rows.get(email).status === "ACTIVE";
    },
  };
};
let sent = [];
let allowMail = true;
let clock = T0;
const failures = [];
const store = makeStore();
const service = createSubscriptionService({
  store,
  reserveMail: async () => (allowMail ? { allowed: true } : { allowed: false, reason: "COOLDOWN" }),
  sendConfirmMail: async (mail) => { sent.push(mail); },
  onMailFailure: (address, error) => failures.push([address, error.message]),
  secret,
  confirmBaseUrl: "https://deployvera.com/newsletter/confirm",
  now: () => clock,
});

await service.subscribe({ email: "Bot@Yahoo.com", lang: "de", ip: "1.1.1.1" });
assert.equal(store.rows.get("bot@yahoo.com").status, "PENDING", "footer subscription is PENDING, never ACTIVE");
assert.equal(sent.length, 1, "confirmation mail is triggered");
assert.equal(sent[0].to, "bot@yahoo.com");
assert.equal(sent[0].lang, "de");
const link = new URL(sent[0].link);
assert.equal(link.origin + link.pathname, "https://deployvera.com/newsletter/confirm");

// Guard denial: still PENDING, no mail, no error.
allowMail = false;
await service.subscribe({ email: "again@yahoo.com", lang: "tr", ip: "1.1.1.1" });
assert.equal(store.rows.get("again@yahoo.com").status, "PENDING");
assert.equal(sent.length, 1, "guard-blocked address gets no mail");
allowMail = true;

// Confirm: valid token activates; forged / expired / other-address tokens do not.
const e = link.searchParams.get("e");
const t = link.searchParams.get("t");
assert.equal((await service.confirm({ email: e, token: "1.forged" })).ok, false);
assert.equal(store.rows.get("bot@yahoo.com").status, "PENDING");
assert.equal((await service.confirm({ email: "again@yahoo.com", token: t })).ok, false, "token of another address");
clock = T0 + 8 * 24 * 3600 * 1000;
assert.equal((await service.confirm({ email: e, token: t })).ok, false, "expired token");
assert.equal(store.rows.get("bot@yahoo.com").status, "PENDING");
clock = T0 + 1000;
assert.equal((await service.confirm({ email: e, token: t })).ok, true);
assert.equal(store.rows.get("bot@yahoo.com").status, "ACTIVE");
assert.equal(store.rows.get("bot@yahoo.com").confirmed, true);

// Already ACTIVE address: re-subscribing sends no mail and does not downgrade.
sent = [];
await service.subscribe({ email: "bot@yahoo.com", lang: "tr", ip: "2.2.2.2" });
assert.equal(sent.length, 0);
assert.equal(store.rows.get("bot@yahoo.com").status, "ACTIVE");

// Mail failures are reported, never thrown to the HTTP layer.
const failing = createSubscriptionService({
  store: makeStore(), reserveMail: async () => ({ allowed: true }),
  sendConfirmMail: async () => { throw new Error("smtp down"); },
  onMailFailure: (address, error) => failures.push([address, error.message]),
  secret, confirmBaseUrl: "https://x.test/c",
});
await failing.subscribe({ email: "x@y.test", lang: "en", ip: "3.3.3.3" });
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(failures.at(-1), ["x@y.test", "smtp down"]);

// --- Domain check: MX required (A/AAAA fallback), DNS trouble fails open, cached.
const dnsError = (code) => Object.assign(new Error(code), { code });
let lookups = 0;
const resolverFor = (table) => ({
  resolveMx: async (name) => { lookups++; const r = table[name]?.mx; if (r === "timeout") return new Promise(() => {}); if (r === "servfail") throw dnsError("ESERVFAIL"); if (!r) throw dnsError("ENODATA"); return r; },
  resolve4: async (name) => { const r = table[name]?.a; if (!r) throw dnsError("ENOTFOUND"); return r; },
  resolve6: async () => { throw dnsError("ENODATA"); },
});
const table = {
  "good.test": { mx: [{ exchange: "mx.good.test", priority: 10 }] },
  "aonly.test": { a: ["192.0.2.1"] },
  "nullmx.test": { mx: [{ exchange: "", priority: 0 }] },
  "slow.test": { mx: "timeout" },
  "broken.test": { mx: "servfail" },
};
const checker = createEmailDomainChecker({ resolver: resolverFor(table), timeoutMs: 20 });
assert.equal((await checker("a@good.test")).ok, true);
assert.equal((await checker("a@aonly.test")).ok, true, "A record fallback");
const missing = await checker("a@nonexistent.test");
assert.equal(missing.ok, false);
assert.equal(missing.reason, "EMAIL_DOMAIN_UNREACHABLE");
assert.equal((await checker("a@nullmx.test")).ok, false, "null MX");
const slow = await checker("a@slow.test");
assert.equal(slow.ok, true, "timeout fails open");
assert.equal(slow.failOpen, true);
assert.equal((await checker("a@broken.test")).ok, true, "SERVFAIL fails open");
const before = lookups;
await checker("b@good.test");
await checker("b@nonexistent.test");
assert.equal(lookups, before, "definitive answers are cached");
await checker("c@slow.test");
assert.equal(lookups, before + 1, "fail-open answers are not cached");
assert.equal((await checker("no-at-sign")).ok, false);

// --- Newsletter confirmation mail uses its own guard key space and stricter budget.
const calls = [];
const redis = { eval: async (_script, options) => { calls.push(options); return "ALLOWED"; }, set: async () => {} };
await createAuthMailGuard(redis, { namespace: "newsletter-confirm", limits: NEWSLETTER_CONFIRM_LIMITS }).reserve("a@b.co", "9.9.9.9");
await createAuthMailGuard(redis).reserve("a@b.co", "9.9.9.9");
assert.ok(calls[0].keys.slice(1).every((key) => key.startsWith("newsletter-confirm:v1:")));
assert.ok(calls[1].keys.slice(1).every((key) => key.startsWith("auth-mail:v1:")));
assert.equal(calls[1].keys[0], calls[0].keys[0], "shared address suppression");
assert.deepEqual(calls[1].arguments, ["8", "3600", "20", "86400", "5", "3600", "12", "86400", "100", "3600", "500", "86400"], "auth mail budgets unchanged");
assert.equal(calls[0].arguments[0], "1");

// --- Template: five languages, escaped.
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  const mail = newsletterConfirmTemplate({ lang, link: "https://x.test/c?e=a&t=<b>" });
  assert.ok(mail.subject && mail.text.includes("https://x.test/c?e=a&t=<b>"));
  assert.ok(!mail.html.includes("t=<b>") && mail.html.includes("&lt;b&gt;"), `${lang}: link is HTML-escaped`);
}
assert.notEqual(newsletterConfirmTemplate({ lang: "tr", link: "x" }).subject, newsletterConfirmTemplate({ lang: "en", link: "x" }).subject);

// --- Wiring in the HTTP layer.
const index = appSource;
assert.ok(!/INSERT INTO newsletter_subscribers[\s\S]{0,200}status = 'ACTIVE'/.test(index), "no route writes ACTIVE subscribers directly");
assert.ok(index.includes('upsertPendingSubscriber(tx, { email, lang, source: "REGISTRATION" })'), "register consent writes PENDING");
assert.ok(index.indexOf("activateRegistrationSubscriber(sql, user.email)") > index.indexOf("auth_mark_verified"), "OTP verification activates registration consent");
assert.ok(index.includes('router.post("/newsletter/confirm"') && index.includes('router.get("/newsletter/confirm"'));
const register = index.slice(index.indexOf('router.post("/register"'), index.indexOf('router.post("/register"') + 2500);
assert.ok(register.indexOf("req.body.website") > 0 && register.indexOf("req.body.website") < register.indexOf("readLegalAcceptance"), "register honeypot runs first");
assert.ok(register.includes("checkEmailDomain(email)"));
const newsletterRoute = index.slice(index.indexOf('router.post("/newsletter", newsletterLimiter'), index.indexOf('router.get("/newsletter/confirm"'));
assert.ok(newsletterRoute.includes("checkEmailDomain(email)") && newsletterRoute.includes("status(202)"));

// --- Migration is wired to the audience.
const migration = fs.readFileSync(new URL("../../db/135_newsletter_double_opt_in.sql", import.meta.url), "utf8");
assert.ok(migration.includes("s.status = 'ACTIVE' AND s.confirmed_at IS NOT NULL"));

console.log("PASS newsletter double opt-in: PENDING sign-ups, signed expiring confirmation, MX filter with fail-open, separate mail budget, honeypot and wiring");
