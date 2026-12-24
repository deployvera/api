// Refresh çerezi: Secure bayrağı, `__Host-` ad seçimi, eski çerez geçişi ve tekrar eden çerez reddi.
import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";

process.env.NODE_ENV = "production";
process.env.COOKIE_SECURE = "auto";
process.env.COOKIE_DOMAIN = ".deployvera.com";
const { legacyTokenAcceptable, legacyCutoffMs, setRefreshCookie, clearRefreshCookie, readRefreshCookie, refreshCookieName } = await import("./cookies.js");

const NEW = "__Host-deployvera_refresh";
const OLD = "deployvera_refresh";

const make = (secure) => {
  const out = { sets: [], clears: [] };
  return {
    req: { secure },
    cookie: (n, v, o) => out.sets.push({ n, v, o }),
    clearCookie: (n, o) => out.clears.push({ n, o }),
    out,
  };
};
const reqWith = (cookie, secure = true) => ({ secure, headers: { cookie } });

// 1) Ad seçimi Secure moduna bağlı (auto: isteğin şeması).
assert.equal(refreshCookieName(true), NEW);
assert.equal(refreshCookieName(false), OLD);
{
  const res = make(true);
  setRefreshCookie(res, "tok", { remembered: false, ttlSeconds: 60 });
  const set = res.out.sets[0];
  assert.equal(set.n, NEW);
  assert.equal(set.o.secure, true);
  assert.equal(set.o.httpOnly, true);
  assert.equal(set.o.domain, undefined, "__Host- çerezi Domain taşımaz");
  assert.equal(set.o.path, "/", "__Host- Path=/ ister");
  assert.ok(res.out.clears.some((c) => c.n === OLD && !c.o.domain), "eski host-only çerez silinir");
  assert.ok(res.out.clears.some((c) => c.n === OLD && c.o.domain === ".deployvera.com"), "eski geniş alan çerezi silinir");
}
{
  const res = make(false); // iç http: Secure yok => eski ad
  setRefreshCookie(res, "tok", { remembered: true, ttlSeconds: 60 });
  const set = res.out.sets[0];
  assert.equal(set.n, OLD);
  assert.equal(set.o.secure, false);
  assert.equal(set.o.httpOnly, true);
  assert.ok(!res.out.clears.some((c) => c.n === OLD && !c.o.domain), "aktif eski ad kendi set'inden sonra silinmez");
}
process.env.COOKIE_SECURE = "false"; // __Host- Secure'suz yazılırsa tarayıcı reddeder
{
  const res = make(true);
  setRefreshCookie(res, "tok", { remembered: false, ttlSeconds: 60 });
  assert.equal(res.out.sets[0].n, OLD);
  assert.equal(res.out.sets[0].o.secure, false);
}
process.env.COOKIE_SECURE = "true";
{
  const res = make(false);
  setRefreshCookie(res, "tok", { remembered: false, ttlSeconds: 60 });
  assert.equal(res.out.sets[0].n, NEW);
  assert.equal(res.out.sets[0].o.secure, true);
}

// 2) Okuma kuralları (Secure mod).
const secureRead = (c) => readRefreshCookie(reqWith(c));
assert.deepEqual(secureRead(`${NEW}=a`), { token: "a", legacy: false, rejected: false });
assert.deepEqual(secureRead(`${OLD}=b`), { token: "b", legacy: true, rejected: false }, "yalnız eski: kabul + geçiş işareti");
assert.deepEqual(secureRead(`${OLD}=evil; ${NEW}=a`), { token: "a", legacy: false, rejected: false }, "ikisi varsa eski yok sayılır");
assert.deepEqual(secureRead(`${NEW}=a; ${OLD}=evil`), { token: "a", legacy: false, rejected: false });
assert.equal(secureRead(`${OLD}=x; ${OLD}=y`).rejected, true, "tekrarlı eski ad reddedilir");
assert.equal(secureRead(`${OLD}=x; ${OLD}=x`).rejected, true, "aynı değer de olsa tekrar reddedilir");
assert.equal(secureRead(`${NEW}=x; ${NEW}=y`).rejected, true);
assert.equal(secureRead(`${OLD}=x; ${OLD}=y; ${NEW}=a`).token, "a", "__Host- varken eski tekrar önemsiz");
assert.deepEqual(secureRead("other=1"), { token: null, legacy: false, rejected: false });
assert.equal(readRefreshCookie({ secure: true, headers: {} }).token, null);
// Secure'suz modda yalnız eski ad okunur, geçiş işareti yok.
process.env.COOKIE_SECURE = "false";
assert.deepEqual(readRefreshCookie(reqWith(`${OLD}=b`, false)), { token: "b", legacy: false, rejected: false });
assert.equal(readRefreshCookie(reqWith(`${NEW}=a`, false)).token, null);
assert.equal(readRefreshCookie(reqWith(`${OLD}=x; ${OLD}=y`, false)).rejected, true);

// 3) Çıkış her iki adı da temizler.
process.env.COOKIE_SECURE = "true";
{
  const res = make(true);
  clearRefreshCookie(res);
  const host = res.out.clears.find((c) => c.n === NEW);
  assert.ok(host, "__Host- temizlenir");
  assert.equal(host.o.path, "/");
  assert.equal(host.o.secure, true);
  assert.ok(res.out.clears.some((c) => c.n === OLD && !c.o.domain));
  assert.ok(res.out.clears.some((c) => c.n === OLD && c.o.domain === ".deployvera.com"));
}

// 4) Eski çerez penceresi: cutoff öncesi oturum kabul, sonrası ret, kesin sondan sonra hep ret.
{
  const MAX = 30 * 24 * 3600;
  process.env.LEGACY_REFRESH_COOKIE_CUTOFF = "2026-12-21T12:00:00Z";
  const cutoff = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(legacyCutoffMs(), cutoff);
  const day = 24 * 3600 * 1000;
  assert.equal(legacyTokenAcceptable({ createdAtMs: cutoff - 1000, maxTtlSeconds: MAX, nowMs: cutoff + day }), true, "cutoff öncesi oturum kabul");
  assert.equal(legacyTokenAcceptable({ createdAtMs: cutoff, maxTtlSeconds: MAX, nowMs: cutoff + day }), false, "cutoff anı ve sonrası ret (saldırganın taze jetonu)");
  assert.equal(legacyTokenAcceptable({ createdAtMs: cutoff + day, maxTtlSeconds: MAX, nowMs: cutoff + 2 * day }), false);
  assert.equal(legacyTokenAcceptable({ createdAtMs: cutoff - 1000, maxTtlSeconds: MAX, nowMs: cutoff + MAX * 1000 - 1 }), true, "kesin sondan hemen önce");
  assert.equal(legacyTokenAcceptable({ createdAtMs: cutoff - 1000, maxTtlSeconds: MAX, nowMs: cutoff + MAX * 1000 }), false, "kesin sonda hep ret");
  assert.equal(legacyTokenAcceptable({ createdAtMs: NaN, maxTtlSeconds: MAX, nowMs: cutoff + day }), false);
  delete process.env.LEGACY_REFRESH_COOKIE_CUTOFF;
  assert.equal(legacyCutoffMs(), Date.parse("2026-12-21T00:00:00Z"), "env yoksa sabit varsayılan");
  process.env.LEGACY_REFRESH_COOKIE_CUTOFF = "bozuk";
  assert.equal(legacyCutoffMs(), Date.parse("2026-12-21T00:00:00Z"), "geçersiz env varsayılana düşer");
}
// Yönlendirme: refresh ve OAuth dönüşleri eski çerezi bu kapıdan geçirir; ret 401 + çerez temizliği.
{
  const { readFileSync } = await import("node:fs");
  const index = appSource;
  assert.match(index, /cookie\.legacy && !\(await legacyCookieSessionAcceptable/);
  assert.match(index, /const cookie = await refreshTokenFromCookie\(req\);\s*if \(cookie\.rejected\) \{\s*clearRefreshCookie\(res\);\s*return res\.status\(401\)/);
  assert.ok(!/activeSessionUser\(readRefreshCookie/.test(index), "OAuth dönüşleri kapıyı atlamamalı");
}
console.log("✓ cookies: ad seçimi, geçiş, tekrar reddi, çıkış");
