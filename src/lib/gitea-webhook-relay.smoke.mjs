import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createGiteaRelayHandler, parseRelayTargets, forwardHeaders } from "./gitea-webhook-relay.js";

const mkRes = () => ({ code: 0, body: null, headers: {},
  status(c) { this.code = c; return this; }, set(k, v) { this.headers[k] = v; return this; },
  json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } });
const mkReq = (target, body = Buffer.from('{"a":1}\n ')) => ({ params: { target }, body,
  headers: { "x-gitea-event": "push", "x-gitea-signature": "sig", "content-type": "application/json", cookie: "secret", authorization: "x" },
  get(k) { return this.headers[k.toLowerCase()]; } });
const targets = () => ({ workspace: "https://t.example/api/webhooks/gitea/deploy" });
const logs = [];
const log = (l) => logs.push(l);

assert.deepEqual(parseRelayTargets(undefined), {});
assert.deepEqual(parseRelayTargets("{bad"), {});
assert.deepEqual(parseRelayTargets('{"workspace":"http://x","ok":"https://y"}'), { ok: "https://y" });
assert.deepEqual(Object.keys(forwardHeaders(mkReq("a").headers)).sort(), ["content-type", "x-gitea-event", "x-gitea-signature"]);

// raw bytes + headers forwarded, status returned
let seen;
const ok = createGiteaRelayHandler({ getTargets: targets, log, fetchImpl: async (u, o) => { seen = { u, o };
  return new Response("{}", { status: 202, headers: { "content-type": "application/json" } }); } });
let res = mkRes(); const req = mkReq("workspace"); await ok(req, res);
assert.equal(res.code, 202);
assert.equal(seen.u, targets().workspace);
assert.ok(Buffer.compare(seen.o.body, req.body) === 0, "ham gövde değişmeden iletilir");
assert.equal(seen.o.headers.cookie, undefined);
assert.equal(seen.o.headers.authorization, undefined);
assert.match(logs.at(-1), /^\[gitea-relay\] workspace push 202 \d+ms$/);

// hızlı ack: yavaş hedef yanıtı geciktirmez, iletim arka planda biter
{
  let release; const gate = new Promise((r) => { release = r; });
  const slow = createGiteaRelayHandler({ getTargets: targets, log, fetchImpl: async () => { await gate; return new Response("", { status: 202 }); } });
  const r = mkRes(); const pending = slow(mkReq("workspace"), r);
  assert.equal(r.code, 202, "hedef bitmeden 202 döner");
  release(); await pending;
  assert.match(logs.at(-1), /workspace push 202 \d+ms$/);
}

// unknown target and env unset -> 404, no fetch
let called = false;
const f = async () => { called = true; return new Response("x"); };
res = mkRes(); await createGiteaRelayHandler({ getTargets: targets, fetchImpl: f, log })(mkReq("nope"), res); assert.equal(res.code, 404);
res = mkRes(); await createGiteaRelayHandler({ getTargets: () => parseRelayTargets(""), fetchImpl: f, log })(mkReq("workspace"), res); assert.equal(res.code, 404);
assert.equal(called, false);

// timeout -> 504, failure -> 502
res = mkRes(); await createGiteaRelayHandler({ getTargets: targets, log, timeoutMs: 20,
  fetchImpl: (u, o) => new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(o.signal.reason))) })(mkReq("workspace"), res);
assert.equal(res.code, 202); assert.match(logs.at(-1), /timeout \d+ms$/);
res = mkRes(); await createGiteaRelayHandler({ getTargets: targets, log, fetchImpl: async () => { throw new Error("x"); } })(mkReq("workspace"), res);
assert.equal(res.code, 202); assert.match(logs.at(-1), /error \d+ms$/);

// size cap and raw parser wiring
const src = appSource;
assert.match(src, /app\.use\("\/api\/webhooks\/gitea\/relay", express\.raw\(\{ type: "\*\/\*", limit: "1mb" \}\)\)/);
assert.match(src, /router\.post\("\/webhooks\/gitea\/relay\/:target", giteaRelayLimiter/);
console.log("gitea-webhook-relay smoke ok");
