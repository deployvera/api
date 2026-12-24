// github-budget.js saf birim testleri: yapılandırma sınırları, pencere, arka plan payı, eşzamanlılık.
import assert from "node:assert/strict";
import { createBudget, createConcurrencyLimiter, readBudgetConfig, runInBackground, isBackground } from "./github-budget.js";
import { retryAfterSecondsFrom } from "./github-api.js";

// Güvenli varsayılanlar ve sınırlandırma (kötü/aşırı değer GitHub'ın kendi sınırını aşamaz).
assert.deepEqual(readBudgetConfig({}), {
  userPerHour: 2500, anonPerHour: 40, backgroundShare: 0.4, userMaxConcurrent: 4, repoCacheTtlSeconds: 120, publicCacheTtlSeconds: 300,
});
const wild = readBudgetConfig({ GITHUB_USER_HOURLY_BUDGET: "999999", GITHUB_ANON_HOURLY_BUDGET: "-4", GITHUB_BACKGROUND_SHARE: "5", GITHUB_USER_MAX_CONCURRENT: "x", GITHUB_REPO_CACHE_TTL_SECONDS: "1" });
assert.equal(wild.userPerHour, 4500);
assert.equal(wild.anonPerHour, 1);
assert.equal(wild.backgroundShare, 0.9);
assert.equal(wild.userMaxConcurrent, 4);
assert.equal(wild.repoCacheTtlSeconds, 15);

// Pencere sayacı: aşım reddedilir, retryAfter pencere sonuna kadardır, yeni pencerede sıfırlanır.
let now = 10 * 3_600_000 + 60_000;
const budget = createBudget({ config: { ...readBudgetConfig({}), userPerHour: 3, backgroundShare: 0.4 }, now: () => now });
for (let i = 0; i < 3; i += 1) assert.equal((await budget.consume("user:1")).allowed, true);
const denied = await budget.consume("user:1");
assert.equal(denied.allowed, false);
assert.equal(denied.retryAfterSeconds, 3540);
assert.equal((await budget.consume("user:2")).allowed, true, "kullanıcı başına ayrı sayaç");
now += 3_600_000;
assert.equal((await budget.consume("user:1")).allowed, true);

// 304 iadesi bütçeyi geri verir.
const refundBudget = createBudget({ config: { ...readBudgetConfig({}), userPerHour: 1 }, now: () => now });
const slot = await refundBudget.consume("user:r");
await slot.refund();
assert.equal((await refundBudget.consume("user:r")).allowed, true);

// Arka plan payı: reddedilen arka plan çağrısı toplam bütçeyi tüketmez.
const share = createBudget({ config: { ...readBudgetConfig({}), userPerHour: 10, backgroundShare: 0.3 }, now: () => now });
const bg = [];
for (let i = 0; i < 6; i += 1) bg.push((await share.consume("user:s", { background: true })).allowed);
assert.deepEqual(bg, [true, true, true, false, false, false]);
for (let i = 0; i < 7; i += 1) assert.equal((await share.consume("user:s")).allowed, true);
assert.equal((await share.consume("user:s")).allowed, false);

// Arka plan bağlamı yalnız çağrı zincirinde geçerlidir.
assert.equal(isBackground(), false);
assert.equal(await runInBackground(async () => { await Promise.resolve(); return isBackground(); }), true);

// Eşzamanlılık: en çok `max`, fazlası sıraya girer, kuyruk dolunca null döner, bellek temizlenir.
const limiter = createConcurrencyLimiter({ max: 2, maxQueue: 2 });
const a = await limiter.acquire("k");
const b = await limiter.acquire("k");
let thirdStarted = false;
const third = limiter.acquire("k").then((release) => { thirdStarted = true; return release; });
const fourth = limiter.acquire("k");
await Promise.resolve();
assert.equal(thirdStarted, false);
assert.equal(await limiter.acquire("k"), null, "kuyruk doldu");
a(); a();
(await third)();
(await fourth)();
b();
assert.equal(limiter.size(), 0);

// GitHub başlıklarından bekleme süresi.
const h = (o) => ({ get: (k) => o[k] ?? null });
assert.equal(retryAfterSecondsFrom(h({ "retry-after": "42" }), 0), 42);
assert.equal(retryAfterSecondsFrom(h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1000" }), 400_000), 600);
assert.equal(retryAfterSecondsFrom(h({}), 0), 60);
assert.equal(retryAfterSecondsFrom(h({ "retry-after": new Date(90_000).toUTCString() }), 30_000), 60);
assert.equal(retryAfterSecondsFrom(h({ "retry-after": "999999" }), 0), 3700);
console.log("✓ github-budget: yapılandırma, pencere, iade, arka plan payı, eşzamanlılık ve retry-after doğrulandı");
