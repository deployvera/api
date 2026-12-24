import assert from "node:assert/strict";
import { createAuthEventReporter, coarseIp, uaFamily, hashAccount, deriveSalt, AUTH_FAILURE_KINDS } from "./auth-events.js";
import { scrubEvent } from "./scrub.js";

const env = { GLITCHTIP_HASH_SALT: "test-salt-value" };
let t = 1_000_000;
const events = [];
const make = (opts = {}) => createAuthEventReporter({ capture: (e) => events.push(e), now: () => t, env, enabled: () => true, ...opts });

// Kaba IP
assert.equal(coarseIp("203.0.113.77"), "203.0.113.0/24");
assert.equal(coarseIp("::ffff:198.51.100.9"), "198.51.100.0/24");
assert.equal(coarseIp("2001:db8:abcd:12:ffff::1"), "2001:db8:abcd::/48");
assert.equal(coarseIp("2001:0db8::1"), "2001:db8:0::/48");
assert.equal(coarseIp("unknown"), "unknown");
assert.equal(coarseIp("999.1.1.1"), "unknown");
assert.equal(uaFamily("Mozilla/5.0 (Macintosh) AppleWebKit Chrome/120 Safari/537"), "chrome");
assert.equal(uaFamily("curl/8.4.0"), "curl");
assert.equal(uaFamily(""), "none");

// Tuz: aynı girdi aynı özet, farklı tuz farklı özet, e-posta büyük/küçük harf duyarsız
assert.equal(hashAccount("A@b.co", "s1"), hashAccount("a@B.co", "s1"));
assert.notEqual(hashAccount("a@b.co", "s1"), hashAccount("a@b.co", "s2"));
assert.notEqual(deriveSalt({ SESSION_SECRET: "x" }), "x");
assert.equal(deriveSalt({ GLITCHTIP_HASH_SALT: "abc" }), "abc");
assert.equal(deriveSalt({}).length, 64);

// Olay şekli + sızıntı yok
const r = make();
const email = "victim.person@example.com";
const password = "Sup3rSecretPassw0rd!";
const otp = "834261";
assert.equal(r.report({ kind: "wrong_password", outcome: "INVALID_CREDENTIALS", account: email, ip: "203.0.113.77", userAgent: "Mozilla/5.0 Chrome/120 Safari/537" }), "sent");
const ev = events[0];
assert.equal(ev.level, "warning");
assert.deepEqual(ev.fingerprint, ["wrong_password"]);
assert.equal(ev.extra.ip_prefix, "203.0.113.0/24");
assert.equal(ev.extra.ua_family, "chrome");
assert.equal(ev.extra.account_hash, hashAccount(email, "test-salt-value"));
const raw = JSON.stringify(scrubEvent(ev)) + JSON.stringify(ev);
for (const secret of [email, "victim.person", password, otp, "203.0.113.77"]) assert.equal(raw.includes(secret), false, `sızdı: ${secret}`);

// report() parola/OTP gibi bilinmeyen alanları taşımaz (yalnız izinli alanlar)
events.length = 0;
make().report({ kind: "otp_failed", outcome: "OTP_INVALID", account: email, ip: "1.2.3.4", userAgent: "x", password, otp, token: "t0k3n" });
assert.equal(JSON.stringify(events[0]).includes(password), false);
assert.equal(JSON.stringify(events[0]).includes(otp), false);
assert.equal(JSON.stringify(events[0]).includes("t0k3n"), false);

// Bilinmeyen tür / kapalı
events.length = 0;
assert.equal(make().report({ kind: "nope" }), "invalid");
assert.equal(make({ enabled: () => false }).report({ kind: "mfa_failed" }), "disabled");
assert.equal(events.length, 0);
for (const kind of ["wrong_password", "unknown_user", "locked", "mfa_failed", "otp_failed", "turnstile_failed", "token_invalid", "rate_limited"]) assert.ok(AUTH_FAILURE_KINDS.includes(kind));

// Sel: aynı (tür, hesap) için dakikada 1
{
  events.length = 0; t = 5_000_000;
  const f = make();
  assert.equal(f.report({ kind: "wrong_password", account: email }), "sent");
  assert.equal(f.report({ kind: "wrong_password", account: email }), "suppressed");
  assert.equal(f.report({ kind: "wrong_password", account: email }), "suppressed");
  assert.equal(f.report({ kind: "unknown_user", account: email }), "sent"); // başka tür
  assert.equal(f.report({ kind: "wrong_password", account: "other@x.co" }), "sent"); // başka hesap
  t += 60_001;
  assert.equal(f.report({ kind: "wrong_password", account: email }), "sent");
  const last = events.at(-1);
  assert.equal(last.extra.suppressed_count, 2); // kısılan olaylar sayaçla taşınır
  assert.equal(events.length, 4);
}

// Sel: küresel dakikada 60
{
  events.length = 0; t = 9_000_000;
  const f = make();
  let sent = 0, dropped = 0;
  for (let i = 0; i < 100; i += 1) {
    const out = f.report({ kind: "unknown_user", account: `user${i}@x.co` });
    if (out === "sent") sent += 1; else if (out === "global_suppressed") dropped += 1;
  }
  assert.equal(sent, 60);
  assert.equal(dropped, 40);
  t += 60_001;
  assert.equal(f.report({ kind: "unknown_user", account: "fresh@x.co" }), "sent");
  assert.equal(events.at(-1).extra.global_suppressed_count, 40);
}

// capture hata fırlatırsa dışarı sızmaz
{
  const f = createAuthEventReporter({ capture: () => { throw new Error("boom"); }, enabled: () => true, env });
  assert.doesNotThrow(() => f.report({ kind: "locked", account: "a" }));
}

console.log("glitchtip auth-events smoke ok");
