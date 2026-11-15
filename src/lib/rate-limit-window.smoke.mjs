import assert from "node:assert/strict";
import { hitWindow, RATE_WINDOW_SCRIPT } from "./rate-limit-window.js";

// Tek eval çağrısı: INCR ve EXPIRE ayrı gidiş-dönüş olmamalı.
const calls = [];
const redis = {
  eval: async (script, options) => { calls.push({ script, options }); return [3, 41]; },
  incr: async () => { throw new Error("ayrı INCR çağrılmamalı"); },
  expire: async () => { throw new Error("ayrı EXPIRE çağrılmamalı"); },
};
assert.deepEqual(await hitWindow(redis, "rl:login:abc", 60), { hits: 3, ttl: 41 });
assert.equal(calls.length, 1);
assert.equal(calls[0].script, RATE_WINDOW_SCRIPT);
assert.deepEqual(calls[0].options, { keys: ["rl:login:abc"], arguments: ["60"] });
assert.match(RATE_WINDOW_SCRIPT, /INCR[\s\S]*EXPIRE/);

// Geçersiz TTL pencere süresine döner; bozuk yanıt hata fırlatır (üst katman yedeğe düşer).
assert.deepEqual(await hitWindow({ eval: async () => [1, -1] }, "k", 30), { hits: 1, ttl: 30 });
await assert.rejects(hitWindow({ eval: async () => "OK" }, "k", 30));
await assert.rejects(hitWindow({ eval: async () => { throw new Error("offline"); } }, "k", 30), /offline/);

console.log("rate-limit-window smoke: ok");
