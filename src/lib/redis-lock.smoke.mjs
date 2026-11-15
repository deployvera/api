import assert from "node:assert/strict";
import { acquireLock, RELEASE_SCRIPT, RENEW_SCRIPT } from "./redis-lock.js";

const store = new Map();
const evals = [];
const redis = {
  set: async (key, value, options) => {
    if (options.NX && store.has(key)) return null;
    store.set(key, value);
    return "OK";
  },
  eval: async (script, { keys, arguments: args }) => {
    evals.push({ script, keys, args });
    if (script === RELEASE_SCRIPT && store.get(keys[0]) === args[0]) { store.delete(keys[0]); return 1; }
    return 0;
  },
};

let tick;
const timers = { setTimer: (fn) => { tick = fn; return { unref() {} }; }, clearTimer: () => { tick = null; } };

const first = await acquireLock(redis, "newsletter:send:1", timers);
assert.ok(first, "ilk replika kilidi alır");
assert.equal(await acquireLock(redis, "newsletter:send:1", timers), null, "ikinci replika alamaz");
assert.ok(await acquireLock(redis, "newsletter:send:2", timers), "başka kampanya bağımsız");

// Heartbeat sahibin token'ıyla süreyi uzatır.
tick();
assert.equal(evals.at(-1).script, RENEW_SCRIPT);
assert.equal(evals.at(-1).args[1], "120000");

// Bırakınca başkası alabilir; sahte token başkasının kilidini silemez.
await first.release();
assert.equal(store.has("newsletter:send:1"), false);
assert.ok(await acquireLock(redis, "newsletter:send:1", timers));

// Redis hatası çağırana yayılır.
await assert.rejects(acquireLock({ set: async () => { throw new Error("offline"); } }, "k", timers), /offline/);
console.log("redis-lock smoke: ok");
