// GitHub API kullanım testi: sahte fetch GitHub çağrılarını sayar. Senaryo, üretimdeki
// "GITHUB_RATE_LIMITED" nedenini (her yetki kontrolünde tüm kurulum/depo sayfalarının
// yeniden listelenmesi) ve düzeltmeyi (kullanıcı başına önbellek, kendi bütçemiz,
// soğuma, ETag) kanıtlar. Eski kodda aynı senaryo bütçe doğrulamalarında başarısız olur.
import assert from "node:assert/strict";
import { createFakeGitHub, createFakeRedis, loadGitHub, clock, advance } from "./github-fixtures.mjs";
import * as api from "./github-api.js";

const warnings = [];
console.warn = (line) => warnings.push(String(line));

const world = createFakeGitHub({ installations: 2, reposPerInstallation: 20 });
const redis = createFakeRedis();
const { github } = await loadGitHub({ world, redis });
const baseFetch = world.fetch;
const configure = (config = {}, options = {}) => api.configureGitHubRuntime?.({ redis: options.redis === undefined ? redis : options.redis, config });
const forget = (...users) => users.forEach((user) => github.invalidateRepositories?.(user));
const background = (fn) => (github.runInBackground ? github.runInBackground(fn) : fn());
const repoUrl = (index) => {
  const installation = index < 20 ? 1 : 2;
  return `https://github.com/acme${installation}/app-${installation}-${(index % 20) + 1}`;
};
const listingCalls = () => world.count(/\/user\/installations/);
const reset = (config, options) => { world.reset(); world.failWith = null; world.latencyMs = 0; globalThis.fetch = baseFetch; configure(config, options); };
const outcome = async (promise) => { try { await promise; return null; } catch (error) { return error; } };

// Panelin commit-durumu akışı: yetki kontrolü + listRepositoryCommits (kendi içinde bir yetki kontrolü daha).
const commitStatus = (user, url) => background(async () => {
  await github.assertRepositoryAccess(user, url);
  return github.listRepositoryCommits(user, url, "main", 50);
});

// ---------------------------------------------------------------- 1) Ana senaryo
// 30 dağıtım, 40 depo, 2 kurulum; pano 3 dk içinde 3 kez okunur (+ sihirbaz incelemesi).
reset({});
forget("u1");
for (let round = 0; round < 3; round += 1) {
  await Promise.all(Array.from({ length: 30 }, (_, i) => commitStatus("u1", repoUrl(i))));
  if (round === 1) {
    await github.readPackageManifest("u1", repoUrl(3), "main");
    await github.readRepositoryRoot("u1", repoUrl(4), "main");
    await github.listRepositoryBranches("u1", repoUrl(5));
  }
  advance(61_000); // 3 tur ≈ 3 dk
}
const summary = {
  total: world.calls.length, billable: world.billable, listing: listingCalls(),
  commits: world.count(/\/commits/), notModified: world.notModified,
};
console.log(`[usage] 30 dağıtım x 3 tur: toplam=${summary.total} kotadan düşen=${summary.billable} listeleme=${summary.listing} commit=${summary.commits} 304=${summary.notModified}`);
assert.ok(summary.listing <= 12, `listeleme çağrısı ${summary.listing} > 12 (TTL başına tek tarama beklenir)`);
assert.ok(summary.total <= 140, `3 dakikada toplam ${summary.total} çağrı > 140`);
assert.ok(summary.billable <= 100, `kotadan düşen ${summary.billable} > 100`);
assert.ok(world.maxInFlight <= 4, `eşzamanlı istek ${world.maxInFlight} > 4`);

// ---------------------------------------------------------------- 2) Birleştirme + önbellek
reset({});
forget("u1");
const repos = await Promise.all(Array.from({ length: 20 }, () => github.listRepositories("u1")));
assert.equal(repos[0].length, 40);
assert.equal(listingCalls(), 3, "20 eşzamanlı çağrı: 1 kurulum listesi + 2 kurulumun depo listesi");
const calmBefore = world.calls.length;
await github.assertRepositoryAccess("u1", repoUrl(7));
assert.equal(world.calls.length, calmBefore, "TTL içinde GitHub'a gidilmez");
repos[0][0].fullName = "mutated/by-caller";
assert.notEqual((await github.listRepositories("u1"))[0].fullName, "mutated/by-caller", "çağıran önbelleği bozamaz");
advance(121_000);
await github.assertRepositoryAccess("u1", repoUrl(7));
assert.ok(world.calls.length > calmBefore, "TTL dolunca yeniden listelenir");

// ---------------------------------------------------------------- 3) Kullanıcı yalıtımı ve iptal
reset({});
forget("u1", "u2");
let revoked = false;
const filtered = async (url, init = {}) => {
  const auth = init.headers?.Authorization;
  if (/\/user\/installations\/\d+\/repositories/.test(String(url)) && (auth === "Bearer tok-u2" || (revoked && auth === "Bearer tok-u1"))) {
    world.calls.push({ url: String(url), auth, at: clock.now });
    return new Response(JSON.stringify({ repositories: [] }), { status: 200 });
  }
  return baseFetch(url, init);
};
globalThis.fetch = filtered;
assert.ok((await github.assertRepositoryAccess("u1", repoUrl(1))).fullName);
assert.equal((await outcome(github.assertRepositoryAccess("u2", repoUrl(1))))?.code, "GITHUB_REPO_FORBIDDEN", "u2, u1'in önbelleğinden yararlanamaz");
revoked = true;
assert.ok((await github.assertRepositoryAccess("u1", repoUrl(1))).fullName, "TTL içinde eski yetki sürer (belgelenmiş gecikme)");
github.invalidateRepositories("u1"); // bağlantı kesme/yeniden bağlanma
assert.equal((await outcome(github.assertRepositoryAccess("u1", repoUrl(1))))?.code, "GITHUB_REPO_FORBIDDEN", "iptal sonrası önbellek hemen silinir");
reset({});
forget("u1");
globalThis.fetch = filtered;
revoked = false;
await github.assertRepositoryAccess("u1", repoUrl(2));
revoked = true;
advance(121_000);
assert.equal((await outcome(github.assertRepositoryAccess("u1", repoUrl(2))))?.code, "GITHUB_REPO_FORBIDDEN", "iptal en geç TTL sonunda etkili olur");
globalThis.fetch = baseFetch;

// ---------------------------------------------------------------- 4) Yeni eklenen depo: sınırlı tazeleme
reset({});
forget("u3");
await github.listRepositories("u3");
world.repos.push({ installation: 11, owner: "acme1", name: "brand-new" });
const fresh = "https://github.com/acme1/brand-new";
assert.equal((await outcome(github.assertRepositoryAccess("u3", fresh)))?.code, "GITHUB_REPO_FORBIDDEN", "önbellek <15 sn: tazeleme yok");
const beforeRefresh = listingCalls();
advance(20_000);
assert.ok((await github.assertRepositoryAccess("u3", fresh)).fullName, "15 sn sonra eksik depo için bir kez tazelenir");
const afterRefresh = listingCalls();
const spam = await Promise.all(Array.from({ length: 10 }, (_, i) => outcome(github.assertRepositoryAccess("u3", `https://github.com/acme1/nope-${i}`))));
assert.ok(spam.every((error) => error?.code === "GITHUB_REPO_FORBIDDEN"));
assert.ok(listingCalls() - afterRefresh <= 3, "olmayan depo sorgusu sıkça listeleme tetikleyemez");
assert.ok(afterRefresh > beforeRefresh);
// Eşzamanlı "eksik depo" sorguları (önbellek >15 sn eski) tek taramayı paylaşır.
advance(20_000);
const stormBefore = listingCalls();
const storm = await Promise.all(Array.from({ length: 10 }, (_, i) => outcome(github.assertRepositoryAccess("u3", `https://github.com/acme2/missing-${i}`))));
assert.ok(storm.every((error) => error?.code === "GITHUB_REPO_FORBIDDEN"));
assert.ok(listingCalls() - stormBefore <= 3, `eşzamanlı eksik depo sorgusu ${listingCalls() - stormBefore} listeleme çağrısı yaptı`);
world.repos.pop();

// ---------------------------------------------------------------- 5) Kendi bütçemiz aşılınca GitHub'a gidilmez
reset({ userPerHour: 10, anonPerHour: 5, backgroundShare: 0.4, userMaxConcurrent: 4 });
const probe = (user, i, bg = false) => (bg ? background : (fn) => fn())(() => api.githubRequest(`/repos/acme1/app-1-${i}/commits`, `tok-${user}`, { scope: `user:${user}` }));
for (let i = 1; i <= 10; i += 1) await probe("b1", i);
assert.equal(world.calls.length, 10);
let blocked = await outcome(probe("b1", 11));
assert.equal(blocked?.code, "GITHUB_RATE_LIMITED");
assert.equal(blocked.reason, "own_budget");
assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 3600);
assert.equal(world.calls.length, 10, "bütçe aşılınca GitHub çağrılmaz");
assert.ok((await outcome(probe("b2", 1))) === null, "başka kullanıcı etkilenmez (kullanıcı yalıtımı)");
advance(3_600_000);
assert.ok((await outcome(probe("b1", 12))) === null, "pencere dolunca bütçe yenilenir");

// ---------------------------------------------------------------- 6) Arka plan payı
reset({ userPerHour: 20, anonPerHour: 5, backgroundShare: 0.4, userMaxConcurrent: 4 });
const bgResults = [];
for (let i = 1; i <= 12; i += 1) bgResults.push(await outcome(probe("c1", i, true)));
assert.equal(bgResults.filter((error) => error === null).length, 8, "arka plan toplamın %40'ıyla (8/20) sınırlı");
assert.ok(bgResults.slice(8).every((error) => error?.reason === "own_budget"));
const interactive = [];
for (let i = 1; i <= 13; i += 1) interactive.push(await outcome(probe("c1", 100 + i)));
assert.equal(interactive.filter((error) => error === null).length, 12, "etkileşimli işlere kalan 12 istek açık kalır");
assert.equal(interactive[12]?.reason, "own_budget", "toplam bütçe (20) aşılınca etkileşimli de durur");

// ---------------------------------------------------------------- 7) Redis yokken / yavaşken
const downRedis = createFakeRedis();
downRedis.down = true;
reset({ userPerHour: 5, anonPerHour: 5, backgroundShare: 0.4, userMaxConcurrent: 4 }, { redis: downRedis });
const fallback = [];
for (let i = 1; i <= 8; i += 1) fallback.push(await outcome(probe("d1", i)));
assert.equal(fallback.filter((error) => error === null).length, 5, "Redis yokken süreç içi sayaç aynı sınırı uygular");
assert.equal(world.calls.length, 5);
const hangRedis = createFakeRedis();
hangRedis.hang = true;
reset({ userPerHour: 5, anonPerHour: 5, backgroundShare: 0.4, userMaxConcurrent: 4 }, { redis: hangRedis });
const started = performance.now();
assert.equal(await outcome(probe("d2", 1)), null, "Redis yanıt vermese de istek kör bloklanmaz");
assert.ok(performance.now() - started < 2000);
const noRedis = reset({ userPerHour: 3, anonPerHour: 5, backgroundShare: 0.4, userMaxConcurrent: 4 }, { redis: null });
for (let i = 1; i <= 3; i += 1) await probe("d3", i);
assert.equal((await outcome(probe("d3", 4)))?.reason, "own_budget", "Redis hiç yapılandırılmasa da sınır geçerli");
assert.ok(noRedis === undefined || noRedis.userPerHour === 3);

// ---------------------------------------------------------------- 8) Kullanıcı başına eşzamanlılık
reset({ userPerHour: 500, anonPerHour: 40, backgroundShare: 0.4, userMaxConcurrent: 4 });
world.latencyMs = 15;
await Promise.all(Array.from({ length: 16 }, (_, i) => probe("e1", i + 1)));
assert.ok(world.maxInFlight <= 4, `kullanıcı başına eşzamanlı istek ${world.maxInFlight} > 4`);
assert.equal(world.calls.length, 16);
world.latencyMs = 0;

// ---------------------------------------------------------------- 9) GitHub başlıklarına saygı: soğuma
reset({ userPerHour: 500, anonPerHour: 40, backgroundShare: 0.4, userMaxConcurrent: 4 });
world.failWith = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
  status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(clock.now / 1000) + 600) },
});
const first = await outcome(probe("f1", 1));
assert.equal(first?.code, "GITHUB_RATE_LIMITED");
assert.equal(first.reason, "github");
assert.ok(first.retryAfterSeconds >= 595 && first.retryAfterSeconds <= 601, `retryAfterSeconds=${first.retryAfterSeconds}`);
const callsAtLimit = world.calls.length;
const cooled = await outcome(probe("f1", 2));
assert.equal(cooled?.reason, "github");
assert.ok(cooled.retryAfterSeconds < first.retryAfterSeconds + 1);
assert.equal(world.calls.length, callsAtLimit, "soğuma sürerken GitHub çağrılmaz");
await outcome(probe("f2", 1)); // aynı hata yanıtı döner ama istek GitHub'a gider
assert.equal(world.calls.length, callsAtLimit + 1, "soğuma kullanıcıya özeldir");
world.failWith = null;
advance(601_000);
assert.equal(await outcome(probe("f1", 3)), null, "soğuma bitince çağrı yeniden yapılır");
world.failWith = () => new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), { status: 403, headers: { "retry-after": "30" } });
const secondary = await outcome(probe("f3", 1));
assert.equal(secondary?.retryAfterSeconds, 30);

// ---------------------------------------------------------------- 10) Anonim genel bütçe + herkese açık önbellek
reset({ userPerHour: 500, anonPerHour: 40, backgroundShare: 0.4, userMaxConcurrent: 4 });
const publicUrl = (i) => `https://github.com/pubowner/repo-${i}`;
const anonResults = [];
for (let i = 0; i < 30; i += 1) anonResults.push(await outcome(api.publicRepositoryCommits(publicUrl(i), "main", 50, null)));
assert.equal(world.calls.length, 40, "anonim çağrılar genel bütçede (40/saat) durur");
assert.equal(anonResults.filter((error) => error === null).length, 20);
assert.ok(anonResults.slice(20).every((error) => error?.code === "GITHUB_RATE_LIMITED" && error.reason === "own_budget" && error.retryAfterSeconds > 0));
assert.ok(world.calls.every((call) => call.auth === "anon"));
const publicBefore = world.calls.length;
await Promise.all(Array.from({ length: 10 }, () => api.publicRepositoryCommits(publicUrl(0), "main", 50, null)));
assert.equal(world.calls.length, publicBefore, "herkese açık sonuç önbellekten gelir (bütçe harcanmaz)");

// ---------------------------------------------------------------- 11) Günlükte sır/kimlik yok
const logged = warnings.join("\n");
assert.ok(!/tok-|Bearer|u1|u2|u3|acme|app-1/.test(logged), `günlükte gizli/kimlik bilgisi var: ${logged.slice(0, 300)}`);
assert.ok(warnings.every((line) => /^\[github\] /.test(line)));

console.log("✓ GitHub kullanımı: önbellek, kendi bütçe, arka plan payı, Redis yedeği, eşzamanlılık, soğuma, anonim bütçe ve yalıtım doğrulandı");
