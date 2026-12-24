import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { verifyTurnstile, requireTurnstile, TURNSTILE_VERIFY_URL } from "./turnstile.js";
import { createOtpThrottle, ipPrefix, otpThrottleLimits, reserveNewsletterConfirmOnce, newsletterIpPrefixLimit } from "./otp-throttle.js";

const warnings = [];
const warn = (m) => warnings.push(m);
const SECRET = "0x-secret-never-logged";
const on = { TURNSTILE_SECRET_KEY: SECRET };
let calls = 0;
const reply = (body, ok = true) => async (url, init) => {
  calls++;
  assert.equal(url, TURNSTILE_VERIFY_URL);
  assert.equal(init.method, "POST");
  assert.equal(init.body.get("secret"), SECRET);
  return { ok, status: ok ? 200 : 500, json: async () => body };
};

// Anahtar yok: özellik kapalı, Cloudflare'a hiç gidilmez.
assert.deepEqual(await verifyTurnstile(undefined, "1.2.3.4", { env: {}, fetchImpl: async () => { throw new Error("must not call"); }, warn }), { ok: true, skipped: true });

// Anahtar var: eksik/geçersiz jeton reddedilir.
assert.equal((await verifyTurnstile("", "1.2.3.4", { env: on, fetchImpl: reply({ success: true }), warn })).ok, false);
assert.equal((await verifyTurnstile(undefined, "1.2.3.4", { env: on, fetchImpl: reply({ success: true }), warn })).ok, false);
assert.equal(calls, 0, "jeton yoksa Cloudflare çağrılmaz");
assert.equal((await verifyTurnstile("bad-token", "1.2.3.4", { env: on, fetchImpl: reply({ success: false, "error-codes": ["invalid-input-response"] }), warn })).ok, false);
assert.equal((await verifyTurnstile("good-token", "1.2.3.4", { env: on, fetchImpl: reply({ success: true }), warn })).ok, true);

// Cloudflare ulaşılamaz/zaman aşımı/5xx: açık geçer, uyarı yazılır, gizli bilgi sızmaz.
for (const fetchImpl of [async () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); }, reply({}, false)]) {
  const r = await verifyTurnstile("tok-123", "1.2.3.4", { env: on, fetchImpl, warn });
  assert.deepEqual(r, { ok: true, failedOpen: true });
}
assert.equal(warnings.length, 2);
assert.ok(!warnings.join().includes(SECRET) && !warnings.join().includes("tok-123"));

// Ara katman: kötü jeton 400 CAPTCHA_FAILED.
const run = async (verify, body) => {
  let out = { next: false };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  await requireTurnstile({ verify })({ body }, res, () => { out.next = true; });
  return out;
};
let out = await run(async () => ({ ok: false }), { turnstileToken: "x" });
assert.deepEqual([out.status, out.body.code, out.next], [400, "CAPTCHA_FAILED", false]);
assert.equal((await run(async (t) => ({ ok: t === "x" }), { turnstileToken: "x" })).next, true);

// OTP kısıtı: adres başına 60 sn'de 1, 24 saatte 5; adres değişince ayrı sayaç.
const store = new Map();
const redis = {
  async set(k, v, o) { if (o?.NX && store.has(k)) return null; store.set(k, v); return "OK"; },
  async ttl() { return 42; },
  async incr(k) { const n = Number(store.get(k) || 0) + 1; store.set(k, String(n)); return n; },
  async expire() { return 1; },
  async del(k) { store.delete(k); },
};
const throttle = createOtpThrottle(redis, { env: {}, warn });
const clear = () => { for (const k of [...store.keys()]) if (k.includes(":cooldown:")) store.delete(k); };
assert.equal((await throttle.reserve("A@Example.com")).allowed, true);
const second = await throttle.reserve(" a@example.com ");
assert.deepEqual([second.allowed, second.retryAfterSeconds], [false, 42]);
assert.equal((await throttle.reserve("b@example.com")).allowed, true);
for (let i = 0; i < 4; i++) { clear(); assert.equal((await throttle.reserve("a@example.com")).allowed, true, `gün içi ${i + 2}. kod`); }
clear();
assert.equal((await throttle.reserve("a@example.com")).allowed, false, "6. kod 24 saatte reddedilir");
assert.ok(![...store.keys()].some((k) => k.includes("example.com")), "anahtarlar adres içermez");
assert.deepEqual(otpThrottleLimits({ OTP_EMAIL_COOLDOWN_SECONDS: "30", OTP_EMAIL_DAILY_LIMIT: "3" }), { cooldownSeconds: 30, dailyLimit: 3 });
// Redis çökerse açık geçer.
assert.equal((await createOtpThrottle({ set: async () => { throw new Error("down"); } }, { warn }).reserve("c@example.com")).allowed, true);
assert.equal(ipPrefix("203.0.113.77"), "203.0.113.0/24");
assert.equal(ipPrefix("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");

// Bağlantı: kayıt ve yeniden gönderim Turnstile + kısıt + bastırma kontrolünü kullanır; bastırılmış adrese OTP gitmez.
const source = appSource;
for (const route of ["register", "resend-otp"]) {
  const start = source.indexOf(`router.post("/${route}"`);
  const head = source.slice(start, source.indexOf("async (req, res)", start));
  assert.match(head, /turnstileGate/, `${route} Turnstile ister`);
}
const handler = (route) => { const s = source.indexOf(`router.post("/${route}"`); return source.slice(s, source.indexOf("\nrouter.", s + 10)); };
assert.match(handler("register"), /registerIpPrefixLimiter/);
assert.ok(source.match(/router\.post\("\/register"[^\n]*registerIpPrefixLimiter/));
for (const route of ["register", "resend-otp"]) {
  const h = handler(route);
  assert.match(h, /isRecipientSuppressed\([^)]*\)[\s\S]{0,200}EMAIL_UNDELIVERABLE/, `${route} bastırılmış adresi reddeder`);
  assert.match(h, /otpThrottle\(\)\.reserve/, `${route} OTP kısıtı uygular`);
}
const issue = source.match(/const issueOtp = async \(user[\s\S]*?\n};\n/)[0];
assert.ok(issue.indexOf("isRecipientSuppressed(") > -1 && issue.indexOf("isRecipientSuppressed(") < issue.indexOf("sendOtpMail("), "issueOtp bastırılmış adrese göndermez");

// Bülten: adres başına 24 saatte tek onay postası; /24 sınırı 3; Turnstile + bastırma kontrolü bağlı.
assert.equal(await reserveNewsletterConfirmOnce(redis, "N@Example.com", { warn }), true);
assert.equal(await reserveNewsletterConfirmOnce(redis, "n@example.com", { warn }), false);
assert.equal(await reserveNewsletterConfirmOnce({ set: async () => { throw new Error("down"); } }, "x@example.com", { warn }), true);
assert.equal(newsletterIpPrefixLimit({}), 3);
assert.equal(newsletterIpPrefixLimit({ NEWSLETTER_IP24_HOURLY_LIMIT: "5" }), 5);
{
  const nHead = source.match(/router\.post\("\/newsletter"[^\n]*/)[0];
  assert.match(nHead, /newsletterIpPrefixLimiter/);
  assert.match(nHead, /turnstileGate/);
  const nh = handler("newsletter");
  assert.match(nh, /isRecipientSuppressed\(email\)[\s\S]{0,160}reserveNewsletterConfirmOnce[\s\S]{0,200}202[\s\S]*subscribe\(/, "bastırılmış/tekrar adrese onay gitmez");
}

console.log("turnstile + otp throttle smoke ok");

{
  const { freePlanIpPrefixLimit } = await import("./otp-throttle.js");
  const assert = (await import("node:assert/strict")).default;
  assert.equal(freePlanIpPrefixLimit({}), 5);
  assert.equal(freePlanIpPrefixLimit({ FREE_PLAN_IP24_DAILY_LIMIT: "2" }), 2);
  console.log("free-plan /24 limit ok");
}
