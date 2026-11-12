import assert from "node:assert/strict";
import { grantUnlockToken } from "./admin-unlock-grant.js";

/** node-redis'in kullandığımız alt kümesi: NX/EX destekli bellek içi sahte. */
function fakeStore() {
  const data = new Map();
  const ttl = new Map();
  return {
    data,
    ttl,
    async set(key, value, options = {}) {
      if (options.NX && data.has(key)) return null;
      data.set(key, value);
      if (options.EX) ttl.set(key, options.EX);
      return "OK";
    },
    async get(key) { return data.get(key) ?? null; },
    async expire(key, seconds) { ttl.set(key, seconds); return 1; },
    async del(key) { data.delete(key); ttl.delete(key); },
  };
}

const KEY = "admin:unlock:user-1";

// 1. İlk kilit açma yeni jeton üretir.
const store = fakeStore();
const first = await grantUnlockToken(store, KEY, 1800);
assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
assert.equal(first.expiresInSeconds, 1800);

// 2. İkinci sekmede yeniden kilit açma: jeton DEĞİŞMEZ, ömür yenilenir.
store.ttl.set(KEY, 40);
const second = await grantUnlockToken(store, KEY, 1800);
assert.equal(second.token, first.token, "canlı kilit varken jeton rotasyonu sekmeleri düşürürdü");
assert.equal(store.ttl.get(KEY), 1800, "ömür yeniden uzar");

// 3. Eşzamanlı iki açış tek jeton üzerinde birleşir.
const racing = fakeStore();
const [a, b] = await Promise.all([grantUnlockToken(racing, KEY, 1800), grantUnlockToken(racing, KEY, 1800)]);
assert.equal(a.token, b.token);
assert.equal(await racing.get(KEY), a.token);

// 4. "Şimdi kilitle"/çıkıştan sonra yeni jeton üretilir (iptal semantiği korunur).
await store.del(KEY);
const third = await grantUnlockToken(store, KEY, 1800);
assert.notEqual(third.token, first.token);

console.log("✓ admin unlock token is reused across tabs and rotated after revoke");
