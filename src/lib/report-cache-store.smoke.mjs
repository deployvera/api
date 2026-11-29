import assert from "node:assert/strict";
import { createReportCache } from "./report-cache.js";
import { REPORT_CACHE_MAX_BYTES, createReportCacheStore } from "./report-cache-store.js";

const quiet = { warn() {} };
// Sahte şifreleme: bağlamı (AAD) değere bağlar; yanlış bağlamla açmak hata verir.
const seal = (plain, context) => `v1:sealed:${context}:${Buffer.from(plain).toString("base64")}`;
const open = (sealed, context) => {
  const prefix = `v1:sealed:${context}:`;
  if (!String(sealed).startsWith(prefix)) throw new Error("bad auth tag");
  return Buffer.from(String(sealed).slice(prefix.length), "base64").toString();
};
function fakeRedis() {
  const data = new Map(); const writes = [];
  return { data, writes, async get(key) { return data.get(key) ?? null; }, async set(key, value, options) { writes.push({ key, options }); data.set(key, value); return "OK"; } };
}

// Yazılan kayıt şifreli saklanır (düz metin Redis'e gitmez), süreli yazılır ve aynen geri okunur.
{
  const redis = fakeRedis();
  const store = createReportCacheStore({ redis, seal, open, ttlSeconds: 600, logger: quiet });
  await store.write("audience:30", { at: 1000, value: { byCountry: [{ code: "TR", ip: "203.0.113.7" }] } });
  assert.deepEqual(redis.writes, [{ key: "report-cache:v1:audience:30", options: { EX: 600 } }]);
  const raw = redis.data.get("report-cache:v1:audience:30");
  assert.doesNotMatch(raw, /203\.0\.113\.7|byCountry/, "no plaintext report content in Redis");
  assert.deepEqual(await store.read("audience:30"), { at: 1000, value: { byCountry: [{ code: "TR", ip: "203.0.113.7" }] } });
  // Kayıt başka anahtara taşınırsa açılmaz (bağlam = anahtar).
  redis.data.set("report-cache:v1:growth:30", raw);
  assert.equal(await store.read("growth:30"), null);
}

// Yok / bozuk / biçimsiz kayıt ve Redis arızası: null döner, hiçbiri fırlatmaz.
{
  const redis = fakeRedis();
  const store = createReportCacheStore({ redis, seal, open, ttlSeconds: 600, logger: quiet });
  assert.equal(await store.read("missing"), null);
  redis.data.set("report-cache:v1:garbage", "not sealed");
  assert.equal(await store.read("garbage"), null);
  redis.data.set("report-cache:v1:shape", seal(JSON.stringify({ value: 1 }), "report-cache:v1:shape"));
  assert.equal(await store.read("shape"), null, "an entry without a numeric timestamp is ignored");
  redis.data.set("report-cache:v1:json", seal("{not json", "report-cache:v1:json"));
  assert.equal(await store.read("json"), null);
  const down = createReportCacheStore({ redis: { async get() { throw new Error("redis down"); }, async set() { throw new Error("redis down"); } }, seal, open, ttlSeconds: 600, logger: quiet });
  assert.equal(await down.read("k"), null);
  await down.write("k", { at: 1, value: {} });
  // Şifresiz (önek taşımayan) değer kabul edilmez: gerçek decrypt() böyle bir değeri aynen döndürür.
  const passthrough = createReportCacheStore({ redis, seal, open: (value) => value, ttlSeconds: 600, logger: quiet });
  redis.data.set("report-cache:v1:planted", JSON.stringify({ at: 1, value: { forged: true } }));
  assert.equal(await passthrough.read("planted"), null, "plaintext planted in Redis is never served");
  // İzin listesi dışındaki anahtar ne yazılır ne okunur.
  const limited = createReportCacheStore({ redis, seal, open, ttlSeconds: 600, logger: quiet, allow: (key) => /^audience:(7|14|30|90)$/.test(key) });
  await limited.write("audience:365", { at: 1, value: {} });
  assert.equal(redis.data.has("report-cache:v1:audience:365"), false);
  redis.data.set("report-cache:v1:audience:365", seal(JSON.stringify({ at: 1, value: {} }), "report-cache:v1:audience:365"));
  assert.equal(await limited.read("audience:365"), null);
  await limited.write("audience:30", { at: 2, value: { ok: true } });
  assert.deepEqual(await limited.read("audience:30"), { at: 2, value: { ok: true } });
  // Çok büyük rapor Redis'e yazılmaz.
  await store.write("huge", { at: 1, value: "x".repeat(REPORT_CACHE_MAX_BYTES + 1) });
  assert.equal(redis.data.has("report-cache:v1:huge"), false);
}

// Önbellek + kalıcı depo: yeniden başlatmadan (yeni önbellek örneği) sonra ağır sorgu beklenmez.
{
  let t = 1_000_000; let calls = 0;
  const redis = fakeRedis();
  const store = () => createReportCacheStore({ redis, seal, open, ttlSeconds: 10, logger: quiet });
  const load = async () => { calls += 1; return { n: calls }; };
  const first = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: store() });
  assert.deepEqual((await first.get("k", load)).value, { n: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(redis.writes.length, 1, "a computed report is persisted");

  // "Dağıtım": bellek boş, süre taze -> sorgu yok.
  t += 50;
  const second = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: store() });
  const warm = await second.get("k", load);
  assert.deepEqual([warm.value, warm.cached, warm.refreshing, warm.generatedAt], [{ n: 1 }, true, false, 1_000_000]);
  assert.equal(calls, 1);

  // "Dağıtım": bellek boş, kayıt bayat -> eski değer anında döner, yenisi arka planda hesaplanır ve yazılır.
  t += 500;
  const third = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: store() });
  const [x, y] = await Promise.all([third.get("k", load), third.get("k", load)]);
  assert.deepEqual([x.value, x.cached, x.refreshing], [{ n: 1 }, true, true]);
  assert.deepEqual(y.value, { n: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 2, "one background refresh for concurrent requests");
  assert.deepEqual((await third.get("k", load)).value, { n: 2 });
  assert.equal(redis.writes.length, 2);

  // Bayatlık sınırını aşan kalıcı kayıt kullanılmaz: beklenerek yeniden hesaplanır.
  t += 20_000;
  const fourth = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: store() });
  const cold = await fourth.get("k", load);
  assert.deepEqual([cold.value, cold.cached], [{ n: 3 }, false]);

  // fresh=1 kalıcı kaydı okumadan hesaplar.
  const fifth = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: store() });
  assert.deepEqual((await fifth.get("k", load, { fresh: true })).value, { n: 4 });

  // Kalıcı depo arızalıyken önbellek eskisi gibi çalışır.
  const broken = { async read() { throw new Error("boom"); }, async write() { throw new Error("boom"); } };
  const sixth = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet, persist: broken });
  assert.deepEqual((await sixth.get("k", load)).value, { n: 5 });
  assert.equal((await sixth.get("k", load)).cached, true);
}

// Kalıcı depo yanıt vermezse (Redis asılı) istek beklemez: süre dolunca hesaplamaya geçilir.
{
  let calls = 0;
  const hanging = { read: () => new Promise(() => {}), async write() {} };
  const cache = createReportCache({ ttlMs: 100, staleMs: 10_000, logger: quiet, persist: hanging, hydrateTimeoutMs: 20 });
  const started = Date.now();
  // Önbelleğin zamanlayıcısı unref'lidir (sunucuyu ayakta tutmasın); testte olay döngüsünü bu zamanlayıcı açık tutar.
  const keepAlive = setTimeout(() => {}, 5_000);
  assert.deepEqual((await cache.get("k", async () => { calls += 1; return "computed"; })).value, "computed");
  clearTimeout(keepAlive);
  assert.ok(Date.now() - started < 500, "a hanging store does not hold the request");
  assert.equal(calls, 1);
}

// Geç biten kalıcı okuma, o sırada hesaplanan yeni değerin üzerine yazmaz.
{
  let release;
  const slowStore = { read: () => new Promise((resolve) => { release = () => resolve({ at: Date.now() - 50, value: "old" }); }), async write() {} };
  const cache = createReportCache({ ttlMs: 60_000, staleMs: 600_000, logger: quiet, persist: slowStore, hydrateTimeoutMs: 5_000 });
  const pending = cache.get("k", async () => "ignored");
  assert.deepEqual((await cache.get("k", async () => "new", { fresh: true })).value, "new");
  release();
  assert.equal((await pending).value, "new");
  assert.equal((await cache.get("k", async () => "again")).value, "new");
}

// Gerçek şifreleme (config/crypto.js) ile gidiş-dönüş, yanlış bağlam ve bozulmuş kayıt.
{
  process.env.ENCRYPTION_KEY ||= "0123456789abcdef".repeat(4); // yalnız bu test süreci için sahte anahtar
  const { encrypt, decrypt } = await import("../config/crypto.js");
  const redis = fakeRedis();
  const store = createReportCacheStore({ redis, seal: encrypt, open: decrypt, ttlSeconds: 60, logger: quiet });
  const value = { byCountry: Array.from({ length: 500 }, (_, i) => ({ code: "TR", ip: `203.0.113.${i % 250}`, email: `user${i}@example.test` })) };
  await store.write("audience:30", { at: 42, value });
  const raw = redis.data.get("report-cache:v1:audience:30");
  assert.match(raw, /^v1:/); assert.doesNotMatch(raw, /example\.test|203\.0\.113/);
  assert.deepEqual(await store.read("audience:30"), { at: 42, value });
  redis.data.set("report-cache:v1:growth:30", raw);
  assert.equal(await store.read("growth:30"), null, "sealed entry is bound to its own key");
  redis.data.set("report-cache:v1:audience:30", `${raw.slice(0, -6)}AAAAAA`);
  assert.equal(await store.read("audience:30"), null, "tampered entry is rejected");
}

console.log("✓ report cache store: sealed at rest, bound to its key, survives restarts, never blocks or throws");
