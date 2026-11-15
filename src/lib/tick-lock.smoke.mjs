import assert from "node:assert/strict";
import { acquireTickLock, runExclusiveTick } from "./tick-lock.js";

// Paylaşılan sahte Redis: NX gerçekten ikinci çağıranı reddetmeli.
const store = new Map();
const calls = [];
const redis = {
  set: async (key, value, options) => {
    calls.push({ key, options });
    if (options.NX && store.has(key)) return null;
    store.set(key, value);
    return "OK";
  },
};

assert.equal(await acquireTickLock(redis, "monitor", 30_000), true);
assert.equal(await acquireTickLock(redis, "monitor", 30_000), false, "ikinci replika turu alamaz");
assert.equal(await acquireTickLock(redis, "reconcile", 30_000), true, "farklı iş ayrı kilit");
assert.equal(calls[0].key, "tick-lock:monitor");
assert.deepEqual(calls[0].options, { NX: true, PX: 27_000 });

let ran = 0;
assert.equal(await runExclusiveTick(redis, "monitor", 30_000, async () => { ran += 1; }), false);
assert.equal(ran, 0);
store.clear();
assert.equal(await runExclusiveTick(redis, "monitor", 30_000, async () => { ran += 1; }), true);
assert.equal(ran, 1);

// Redis çökükse iş yine çalışır (fail-open) ve uyarı düşer.
const warnings = [];
const broken = { set: async () => { throw new Error("offline"); } };
assert.equal(await acquireTickLock(broken, "x", 30_000, { warn: (m) => warnings.push(m) }), true);
assert.equal(warnings.length, 1);

// Çok kısa aralıkta bile TTL en az 1 sn.
await acquireTickLock(redis, "tiny", 100);
assert.equal(calls.at(-1).options.PX, 1000);
console.log("tick-lock smoke: ok");
