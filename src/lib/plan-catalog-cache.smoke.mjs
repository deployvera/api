// Paket kataloğu önbelleği: isabet, yazıda düşme, uçuştaki yüklemenin yazıdan sonra saklanmaması,
// kullanıcılar arası sızıntı olmaması (anahtar yalnız katalog parametreleri; sonuç kopyalanır).
import assert from "node:assert/strict";
import { createPlanCatalogCache } from "./plan-catalog-cache.js";

let clock = 1_000;
const cache = createPlanCatalogCache({ ttlMs: 30_000, now: () => clock });
let loads = 0;
let db = [{ id: "container-basic", monthly_price: "100.00" }];
const load = async () => { loads += 1; return db.map((row) => ({ ...row })); };

// isabet: ikinci okuma veritabanına gitmez
assert.equal((await cache.get("k", load))[0].monthly_price, "100.00");
assert.equal((await cache.get("k", load))[0].monthly_price, "100.00");
assert.equal(loads, 1, "ikinci okuma önbellekten gelmeli");

// çağıran sonucu değiştirse bile önbellek bozulmaz (çağıranlar arası paylaşım yok)
const mutated = await cache.get("k", load);
mutated[0].monthly_price = "0.01"; mutated.push({ id: "evil" });
const after = await cache.get("k", load);
assert.equal(after.length, 1);
assert.equal(after[0].monthly_price, "100.00");

// TTL
clock += 30_001;
db = [{ id: "container-basic", monthly_price: "110.00" }];
assert.equal((await cache.get("k", load))[0].monthly_price, "110.00", "TTL sonrası yeniden yüklenmeli");
assert.equal(loads, 2);

// yazıda anında düşer (TTL dolmadan)
db = [{ id: "container-basic", monthly_price: "120.00" }];
assert.equal((await cache.get("k", load))[0].monthly_price, "110.00", "invalidate öncesi önbellek");
cache.invalidate();
assert.equal(cache.size(), 0);
assert.equal((await cache.get("k", load))[0].monthly_price, "120.00", "invalidate sonrası taze veri");

// farklı anahtarlar (kategori/para birimi) birbirine karışmaz
const a = await cache.get("a", async () => [{ id: "a" }]);
const b = await cache.get("b", async () => [{ id: "b" }]);
assert.equal(a[0].id, "a"); assert.equal(b[0].id, "b");

// uçuştaki yükleme: yükleme sürerken invalidate çağrılırsa eski sonuç SAKLANMAZ
const slow = createPlanCatalogCache({ ttlMs: 30_000, now: () => clock });
let release; const gate = new Promise((resolve) => { release = resolve; });
let oldData = [{ id: "p", monthly_price: "1" }];
const inflight = slow.get("x", async () => { const snapshot = oldData; await gate; return snapshot; });
slow.invalidate();
release();
assert.equal((await inflight)[0].monthly_price, "1", "uçuştaki çağıran kendi sonucunu alır");
assert.equal(slow.size(), 0, "invalidate sırasında başlayan yükleme önbelleğe yazılmamalı");
let fresh = 0;
assert.equal((await slow.get("x", async () => { fresh += 1; return [{ id: "p", monthly_price: "2" }]; }))[0].monthly_price, "2");
assert.equal(fresh, 1);

// eşzamanlı istekler tek yüklemede birleşir
const burst = createPlanCatalogCache({ now: () => clock });
let burstLoads = 0;
const slowLoad = async () => { burstLoads += 1; await new Promise((r) => setTimeout(r, 5)); return [{ id: "z" }]; };
await Promise.all([burst.get("z", slowLoad), burst.get("z", slowLoad), burst.get("z", slowLoad)]);
assert.equal(burstLoads, 1);

// hata saklanmaz
const failing = createPlanCatalogCache({ now: () => clock });
await assert.rejects(failing.get("e", async () => { throw new Error("db down"); }), /db down/);
assert.equal(failing.size(), 0);
assert.equal((await failing.get("e", async () => [{ id: "ok" }]))[0].id, "ok");

// anahtar sayısı sınırlı
const small = createPlanCatalogCache({ now: () => clock, maxKeys: 3 });
for (const key of ["1", "2", "3", "4", "5"]) await small.get(key, async () => [{ key }]);
assert.ok(small.size() <= 3);

console.log("✓ plan-catalog-cache smoke");
