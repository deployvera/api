import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createCloneCache } from "./gitea-clone-cache.js";
import { retryIdempotent, isTransientError, isTransientStatus } from "./gitea-upstream.js";

// --- Önbellek: 60 sn içinde yeniden kullanılır, süre dolunca yenilenir -------------------------------------
let clock = 1_000_000;
const epochs = new Map();
const epochStore = { get: async (u) => epochs.get(u), set: async (u, at) => epochs.set(u, at) };
const cache = createCloneCache({ now: () => clock, epochStore });
let loads = 0;
const loader = async () => ({ token: `t${++loads}` });
assert.equal((await cache.remember("u1", "token", loader)).token, "t1");
clock += 59_000;
assert.equal((await cache.remember("u1", "token", loader)).token, "t1", "TTL içinde önbellekten");
assert.equal(loads, 1);
clock += 2_000;
assert.equal((await cache.remember("u1", "token", loader)).token, "t2", "TTL sonunda yenilenir");

// --- Yetki geri alma: TTL içinde bile engeller --------------------------------------------------------------
let connected = true;
const guarded = async () => { if (!connected) { const e = new Error("not connected"); e.code = "GITEA_NOT_CONNECTED"; throw e; } return { token: "live" }; };
assert.equal((await cache.remember("u2", "token", guarded)).token, "live");
connected = false; // bağlantı kesildi / ajan kimlik bilgisi iptal edildi
assert.equal((await cache.remember("u2", "token", guarded)).token, "live", "iptal bildirilmeden önbellekte kalır (TTL ile sınırlı)");
clock += 1_000; // TTL dolmadan
await cache.invalidateUser("u2");
await assert.rejects(cache.remember("u2", "token", guarded), { code: "GITEA_NOT_CONNECTED" }, "iptalden sonra TTL içinde engellenir");
// Başka süreçte yapılan iptal (yalnız ortak epoch deposu): bu sürecin yerel girişi de kullanılmaz.
connected = true;
assert.equal((await cache.remember("u3", "token", guarded)).token, "live");
clock += 1_000;
epochs.set("u3", clock); // başka süreç iptal etti
connected = false;
await assert.rejects(cache.remember("u3", "token", guarded), { code: "GITEA_NOT_CONNECTED" });
// Başka kullanıcının önbelleği etkilenmez.
connected = true;
assert.equal((await cache.remember("u4", "repo:1", async () => "a/b")), "a/b");
await cache.invalidateUser("u5");
assert.equal(await cache.remember("u4", "repo:1", async () => "changed"), "a/b");
// İptalle yarışan yükleme: başlangıç anı epoch'tan eskiyse sonucu önbellekte kalmaz.
const racing = createCloneCache({ now: () => clock, epochStore });
await racing.remember("u6", "token", async () => { clock += 1; epochs.set("u6", clock); clock += 1; return { token: "stale" }; });
assert.equal((await racing.remember("u6", "token", async () => ({ token: "fresh" }))).token, "fresh");
// Epoch deposu okunamazsa önbelleğe güvenilmez.
const broken = createCloneCache({ now: () => clock, epochStore: { get: async () => { throw new Error("redis down"); }, set: async () => {} } });
await broken.remember("u7", "token", async () => 1);
assert.equal(await broken.remember("u7", "token", async () => 2), 2);
// Süreye bağlı kısaltma (token yenileme eşiği yakın).
const short = createCloneCache({ now: () => clock });
await short.remember("u8", "token", async () => "a", { ttlFor: () => 5_000 });
clock += 6_000;
assert.equal(await short.remember("u8", "token", async () => "b"), "b");

// --- Yeniden deneme: yalnız geçici hata, en çok 2 kez, 300-1000 ms bekleme --------------------------------
const waits = [];
const sleep = async (ms) => { waits.push(ms); };
let calls = 0;
const ok = await retryIdempotent(async () => { calls += 1; if (calls < 3) throw Object.assign(new Error("x"), { code: "GITEA_UNAVAILABLE", status: 504 }); return "ok"; }, { sleep });
assert.equal(ok, "ok"); assert.equal(calls, 3); assert.equal(waits.length, 2);
assert.ok(waits.every((ms) => ms >= 300 && ms <= 1000), `bekleme aralığı: ${waits}`);
calls = 0;
await assert.rejects(retryIdempotent(async () => { calls += 1; throw Object.assign(new Error("x"), { code: "GITEA_UNAVAILABLE" }); }, { sleep }), { code: "GITEA_UNAVAILABLE" });
assert.equal(calls, 3, "ilk deneme + 2 yeniden deneme");
for (const permanent of [{ code: "GITEA_REPO_FORBIDDEN", status: 403 }, { code: "GITEA_RECONNECT_REQUIRED", status: 401 }, { code: "GITEA_UNAVAILABLE", status: 500 }]) {
  calls = 0;
  await assert.rejects(retryIdempotent(async () => { calls += 1; throw Object.assign(new Error("x"), permanent); }, { sleep }));
  assert.equal(calls, 1, `${permanent.code}/${permanent.status} yeniden denenmez`);
}
// Yanıt durumu: 502/503/504 yeniden denenir, 401/403/404 denenmez; tükenince son yanıt döner.
calls = 0;
const statuses = [504, 502, 503];
const last = await retryIdempotent(async () => { calls += 1; return new Response(null, { status: statuses.shift() }); }, { sleep });
assert.equal(calls, 3); assert.equal(last.status, 503);
calls = 0;
assert.equal((await retryIdempotent(async () => { calls += 1; return new Response(null, { status: 401 }); }, { sleep })).status, 401);
assert.equal(calls, 1);
// İstemci iptali yeniden denenmez.
const controller = new AbortController(); controller.abort();
calls = 0;
await assert.rejects(retryIdempotent(async () => { calls += 1; throw Object.assign(new Error("x"), { code: "GITEA_UNAVAILABLE" }); }, { sleep, signal: controller.signal }));
assert.equal(calls, 1);
assert.equal(isTransientError(Object.assign(new Error("a"), { name: "AbortError" })), false);
assert.equal(isTransientError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), true);
assert.equal(isTransientError(new TypeError("kod hatası")), false);
assert.equal(isTransientError(Object.assign(new Error("t"), { name: "TimeoutError" })), true);
assert.deepEqual([502, 503, 504, 500, 401].map(isTransientStatus), [true, true, true, false, false]);

// --- Kaynak sözleşmeleri: POST yeniden denenmez, 503 + Retry-After, kayıtta kimlik yok ---------------------
const oauth = await readFile(new URL("./gitea-oauth.js", import.meta.url), "utf8");
const routes = appSource;
assert.match(oauth, /method === "GET" \? await retryIdempotent\(send, \{ signal \}\) : await send\(\)/, "git-upload-pack POST yeniden denenmez");
assert.match(oauth, /request\(`\/repositories\/\$\{repositoryId\}`, token, \{ retry: true/);
// Tarama yolundaki GET'ler (depo, commit listesi, içerik, repositoryPath) geçici hatada yeniden denenir; yazma çağrıları denenmez.
assert.match(oauth, /request\(`\/repos\/\$\{parts\.map\(encodeURIComponent\)\.join\("\/"\)\}`, token, \{ retry: true, timeoutMs: 10_000 \}\)/);
assert.match(oauth, /request\(`\/repos\/\$\{path\}\/commits\?\$\{query\}`, token, \{ retry: true, timeoutMs: 10_000 \}\)/);
assert.match(oauth, /request\(`\/repos\/\$\{path\}\/git\/\$\{suffix\}`, token, \{ retry: true, timeoutMs: 10_000 \}\)/, "readRepositoryRoot git/trees + git/blobs kullanır");
assert.doesNotMatch(oauth.slice(oauth.indexOf("export async function readRepositoryRoot"), oauth.indexOf("export async function", oauth.indexOf("export async function readRepositoryRoot") + 10)), /\/contents/, "yavaş contents API kullanılmaz");
assert.match(oauth, /request\(`\/repositories\/\$\{encodeURIComponent\(repositoryId\)\}`, token, \{ retry: true, timeoutMs: 10_000 \}\)/);
assert.doesNotMatch(oauth, /method: "(?:POST|PATCH|DELETE)"[^}]*retry: true/);
assert.match(oauth, /cloneCache\.remember\(userId, "token"/);
assert.match(oauth, /invalidateGiteaCloneAccess\(userId\)/g);
assert.equal((oauth.match(/await invalidateGiteaCloneAccess\(userId\)/g) || []).length, 2, "yeniden bağlama ve bağlantı kesme");
const revocation = await readFile(new URL("./agent-credentials-revocation.js", import.meta.url), "utf8");
assert.match(revocation, /invalidateGiteaCloneAccess\(userId\)/);
const route = routes.slice(routes.indexOf('app.all("/api/gitea/git/'), routes.indexOf("// SNS uses text/plain"));
assert.match(route, /\[502, 503, 504\]\.includes\(upstream\.status\)/);
assert.match(route, /set\("Retry-After", "30"\)\.status\(503\)/);
assert.match(route, /isTransientGiteaError\(error\)/);
const logLine = route.match(/console\.log\(JSON\.stringify\(\{ evt: "gitea_clone"[^\n]*/)[0];
assert.match(logLine, /phase.*status.*ms/);
assert.doesNotMatch(logLine, /userId|repositoryId|token|Authorization/i);
console.log("✓ Gitea clone cache (60 s + revocation), idempotent retry and 503/Retry-After mapping");
process.exit(0);
