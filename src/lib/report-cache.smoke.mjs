import assert from "node:assert/strict";
import { createReportCache } from "./report-cache.js";

let t = 0; let calls = 0;
const cache = createReportCache({ ttlMs: 100, staleMs: 1000, now: () => t, logger: { warn() {} } });
const slow = () => new Promise((r) => { calls += 1; setTimeout(() => r({ n: calls }), 5); });

// Aynı anda gelen istekler tek hesaplamayı paylaşır.
const [a, b] = await Promise.all([cache.get("k", slow), cache.get("k", slow)]);
assert.equal(calls, 1); assert.deepEqual(a.value, { n: 1 }); assert.equal(b.value.n, 1);
// Taze: hesaplama yok.
t = 50; assert.equal((await cache.get("k", slow)).cached, true); assert.equal(calls, 1);
// Bayat: eski değer anında döner, arka planda bir yenileme.
t = 200; const stale = await cache.get("k", slow);
assert.equal(stale.value.n, 1); assert.equal(stale.cached, true);
await new Promise((r) => setTimeout(r, 20)); assert.equal(calls, 2);
assert.equal((await cache.get("k", slow)).value.n, 2);
// Çok eski: bekleyerek yeniden hesaplar.
t = 5000; assert.equal((await cache.get("k", slow)).value.n, 3);
// fresh=1 her zaman hesaplar.
assert.equal((await cache.get("k", slow, { fresh: true })).value.n, 4);
// Hata önbelleğe yazılmaz; sonraki istek yeniden dener.
await assert.rejects(cache.get("e", async () => { throw new Error("db"); }));
assert.equal((await cache.get("e", async () => "ok")).value, "ok");
console.log("✓ report cache: single-flight, fresh/stale/expired, fresh bypass, errors not cached");
