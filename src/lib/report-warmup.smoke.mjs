import assert from "node:assert/strict";
import { createReportCache } from "./report-cache.js";
import { LAST_REPORT_ADMIN_KEY, createReportWarmup } from "./report-warmup.js";

const ADMIN = "3f2b6c1e-8a4d-4c9b-9e1f-2d7a5b6c8e90";
const OTHER = "9a1c4e7b-2d3f-4a5b-8c6d-1e2f3a4b5c6d";
const quiet = { warn() {} };

function fakeStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data, writes,
    async get(key) { return data.get(key) ?? null; },
    async set(key, value, options) { writes.push({ key, value, options }); data.set(key, value); },
  };
}

// Kayıtlı yönetici yoksa hiçbir rapor hesaplanmaz.
{
  let calls = 0;
  const warmup = createReportWarmup({
    store: fakeStore(), cache: createReportCache({ logger: quiet }), logger: quiet,
    reports: [{ key: "audience:30", load: async () => { calls += 1; return {}; } }],
  });
  assert.deepEqual(await warmup.warm(), []);
  assert.equal(calls, 0);
}

// Geçersiz kimlik (bozuk Redis değeri) sorguya ulaşmaz.
{
  let calls = 0;
  const warmup = createReportWarmup({
    store: fakeStore({ [LAST_REPORT_ADMIN_KEY]: "'; DROP TABLE users; --" }),
    cache: createReportCache({ logger: quiet }), logger: quiet,
    reports: [{ key: "audience:30", load: async () => { calls += 1; return {}; } }],
  });
  assert.deepEqual(await warmup.warm(), []);
  assert.equal(calls, 0);
}

// Kayıtlı yönetici varsa raporlar sırayla hesaplanır ve önbelleğe girer.
{
  const order = [];
  const cache = createReportCache({ logger: quiet });
  const warmup = createReportWarmup({
    store: fakeStore({ [LAST_REPORT_ADMIN_KEY]: ADMIN }), cache, logger: quiet,
    reports: [
      { key: "audience:30", load: async (adminId) => { order.push(`a:${adminId}`); return { kind: "audience" }; } },
      { key: "growth:30", load: async (adminId) => { order.push(`g:${adminId}`); return { kind: "growth" }; } },
    ],
  });
  assert.deepEqual(await warmup.warm(), ["audience:30", "growth:30"]);
  assert.deepEqual(order, [`a:${ADMIN}`, `g:${ADMIN}`]);
  // Sonraki istek sorgu çalıştırmadan önbellekten döner.
  const hit = await cache.get("audience:30", async () => { throw new Error("yeniden hesaplanmamalı"); });
  assert.equal(hit.cached, true);
  assert.deepEqual(hit.value, { kind: "audience" });
}

// Bir rapor hata verirse diğeri yine ısıtılır; hata dışarı sızmaz.
{
  const warned = [];
  const warmup = createReportWarmup({
    store: fakeStore({ [LAST_REPORT_ADMIN_KEY]: ADMIN }),
    cache: createReportCache({ logger: quiet }),
    logger: { warn: (message) => warned.push(message) },
    reports: [
      { key: "audience:30", load: async () => { throw new Error("active administrator required"); } },
      { key: "growth:30", load: async () => ({ ok: true }) },
    ],
  });
  assert.deepEqual(await warmup.warm(), ["growth:30"]);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /audience:30/);
}

// Depo okunamazsa ısıtma sessizce atlanır.
{
  const warmup = createReportWarmup({
    store: { async get() { throw new Error("redis kapalı"); }, async set() {} },
    cache: createReportCache({ logger: quiet }), logger: quiet,
    reports: [{ key: "audience:30", load: async () => ({}) }],
  });
  assert.deepEqual(await warmup.warm(), []);
}

// remember: geçerli kimliği süreli yazar; aynı kimliği gün içinde yeniden yazmaz; değişen kimliği yazar.
{
  let t = 0;
  const store = fakeStore();
  const warmup = createReportWarmup({ store, cache: createReportCache({ logger: quiet }), reports: [], logger: quiet, now: () => t });
  await warmup.remember(ADMIN);
  await warmup.remember(ADMIN);
  assert.equal(store.writes.length, 1);
  assert.equal(store.writes[0].key, LAST_REPORT_ADMIN_KEY);
  assert.equal(store.writes[0].value, ADMIN);
  assert.ok(store.writes[0].options.EX > 24 * 60 * 60);
  await warmup.remember(OTHER);
  assert.equal(store.writes.length, 2);
  t = 25 * 60 * 60 * 1000;
  await warmup.remember(OTHER);
  assert.equal(store.writes.length, 3);
  await warmup.remember("not-a-uuid");
  await warmup.remember(undefined);
  assert.equal(store.writes.length, 3);
}

// remember: depo yazılamazsa istek akışını bozmaz.
{
  const warmup = createReportWarmup({
    store: { async get() { return null; }, async set() { throw new Error("redis kapalı"); } },
    cache: createReportCache({ logger: quiet }), reports: [], logger: quiet,
  });
  await warmup.remember(ADMIN);
}

// Önbellek, bayat değer dönerken arka planda yenilendiğini bildirir.
{
  let t = 0; let calls = 0;
  const cache = createReportCache({ ttlMs: 100, staleMs: 1000, now: () => t, logger: quiet });
  const load = async () => { calls += 1; return calls; };
  assert.equal((await cache.get("k", load)).refreshing, false);
  t = 50; assert.equal((await cache.get("k", load)).refreshing, false);
  t = 200; const stale = await cache.get("k", load);
  assert.equal(stale.value, 1); assert.equal(stale.refreshing, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const after = await cache.get("k", load);
  assert.equal(after.value, 2); assert.equal(after.refreshing, false);
}

// Bayat kaydın yenilemesi hata verirse: değer korunur, ttl dolana dek yeniden denenmez, sonra yeniden denenir.
{
  let t = 0; let calls = 0; let fail = false;
  const cache = createReportCache({ ttlMs: 100, staleMs: 10_000, now: () => t, logger: quiet });
  const load = async () => { calls += 1; if (fail) throw new Error("db"); return calls; };
  await cache.get("k", load);
  fail = true; t = 200;
  assert.equal((await cache.get("k", load)).refreshing, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 2);
  t = 250; const held = await cache.get("k", load);
  assert.equal(held.value, 1); assert.equal(held.refreshing, false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 2);
  fail = false; t = 320; assert.equal((await cache.get("k", load)).refreshing, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const healed = await cache.get("k", load);
  assert.equal(healed.value, 3); assert.equal(healed.refreshing, false);
}

console.log("✓ report warmup: no admin → no query, sequential warm, isolated failures, remember throttled, refreshing flag");
