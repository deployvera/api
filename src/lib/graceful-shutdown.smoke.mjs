import assert from "node:assert/strict";
import http from "node:http";
import { installGracefulShutdown } from "./graceful-shutdown.js";

let release;
const gate = new Promise((r) => { release = r; });
const server = http.createServer(async (req, res) => {
  if (req.url === "/slow") { await gate; res.end("slow-done"); } else res.end("ok");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const exits = []; let handler;
const sd = installGracefulShutdown(server, { log() {}, exit: (c) => exits.push(c), onSignal: (_s, h) => { handler ||= h; }, idleSweepMs: 20 });

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const get = (path, a = agent) => new Promise((resolve, reject) => http.get({ port, host: "127.0.0.1", path, agent: a }, (res) => {
  let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ b, conn: res.headers.connection }));
}).on("error", reject));

assert.equal((await get("/")).b, "ok"); // leaves an idle keep-alive socket
const inflight = get("/slow", new http.Agent({ keepAlive: true }));
await new Promise((r) => setTimeout(r, 50));
handler();
assert.equal(sd.closing, true);
await new Promise((r) => setTimeout(r, 100));
assert.deepEqual(exits, [], "must wait for the in-flight request");
await assert.rejects(get("/", new http.Agent({ keepAlive: false })), "new connections refused");
release();
const done = await inflight;
assert.equal(done.b, "slow-done");
assert.equal(done.conn, "close", "in-flight keep-alive response asks the client to close");
await new Promise((r) => setTimeout(r, 150));
assert.deepEqual(exits, [0], "exits once everything (incl. the idle keep-alive socket) is closed");
agent.destroy();
console.log("graceful-shutdown smoke ok");
