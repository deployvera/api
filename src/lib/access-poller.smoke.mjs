// Erişim yoklayıcısı: yapılandırma yokken etkisiz, bir köprü düşünce diğerleri sürer, hata bir kez günlüğe yazılır, veriler doğrulanır. Ağsız/DB'siz.
import assert from "node:assert/strict";
import { makeAccessPoller, sanitizeAccessBuckets, sanitizeConnections, scheduleAccessPoller } from "./access-poller.js";
import { listPm2Hosts, bridgeKinds } from "./pm2-proxy.js";

const ok = (name) => console.log(`✓ ${name}`);
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

const store = () => {
  const calls = { ingest: [], connections: [] };
  return {
    calls,
    lastTs: async () => new Date("2026-12-02T10:00:00Z"),
    ingest: async (host, buckets) => { calls.ingest.push([host, buckets]); return buckets.length; },
    ingestConnections: async (host, ts, rows) => { calls.connections.push([host, rows]); return rows.length; },
  };
};
const logger = () => { const lines = []; return { lines, warn: (m) => lines.push(`W ${m}`), info: (m) => lines.push(`I ${m}`) }; };
const bucket = { ts: "2026-12-02T10:01:00.000Z", rows: [{ host: "erp.workspace.local", ip: "192.168.10.5", statusClass: "2xx", ua: "browser", count: 3, durMsSum: 30 }], paths: [{ host: "erp.workspace.local", path: "/x", count: 3 }] };

// yapılandırma yok -> hiçbir istek, hiçbir yazma
{
  const s = store(); let fetched = 0;
  const poller = makeAccessPoller({ env: {}, store: s, fetchImpl: async () => { fetched += 1; return json({}); }, log: logger() });
  assert.deepEqual(await poller.tick(), { hosts: 0, access: 0, connections: 0, failed: 0 });
  assert.equal(fetched, 0); assert.equal(s.calls.ingest.length, 0);
  assert.equal(scheduleAccessPoller({ enabled: false, store: s, runExclusive: async () => {} }), null);
  ok("no PM2_BRIDGES / not internal: nothing is requested or written");
}

// iki köprü: biri access (+since), biri pm2 (connections); üçüncüsü ulaşılamaz
const env = { PM2_BRIDGES: JSON.stringify([
  { id: "h47", url: "http://b47:9615", token: "t47" },
  { id: "h43", url: "http://b43:9615", token: "t43" },
  { id: "h171", url: "http://b171:9615", token: "t171" },
]) };
{
  const s = store(); const log = logger(); const requested = [];
  let h171Up = false;
  const fetchImpl = async (url, init) => {
    requested.push(url); assert.match(init.headers.Authorization, /^Bearer t/);
    const u = new URL(url);
    if (u.host === "b171:9615" && !h171Up) throw new Error("ECONNREFUSED");
    if (u.pathname === "/info") return json({ kinds: u.host === "b43:9615" ? ["pm2"] : ["access"] });
    if (u.pathname === "/access") return json({ buckets: [bucket, { ts: "bozuk", rows: [] }] });
    if (u.pathname === "/connections") return json([{ name: "mqtt-db", kind: "pm2", localPort: 1883, remoteIp: "192.168.10.50", remotePort: 5000 }, { name: "x", kind: "pm2", localPort: 1883, remoteIp: "192.168.10.50", remotePort: 5001 }]);
    return json({}, 404);
  };
  const poller = makeAccessPoller({ env, store: s, fetchImpl, log });
  const first = await poller.tick();
  assert.deepEqual(first, { hosts: 3, access: 1, connections: 2, failed: 1 });
  assert.ok(requested.some((u) => u === `http://b47:9615/access?since=${encodeURIComponent("2026-12-02T10:00:00.000Z")}`), "since son ts");
  assert.equal(s.calls.ingest.length, 1); assert.equal(s.calls.ingest[0][0], "h47"); assert.equal(s.calls.ingest[0][1].length, 1, "bozuk kova atılır");
  assert.equal(s.calls.connections[0][0], "h43");
  assert.equal(requested.filter((u) => u.includes("b43") && u.includes("/access")).length, 0, "pm2 köprüsünden /access istenmez");
  assert.equal(requested.filter((u) => u.includes("b47") && u.includes("/connections")).length, 0, "access-only köprüden /connections istenmez");
  await poller.tick(); await poller.tick();
  assert.equal(log.lines.filter((l) => l.startsWith("W")).length, 1, "aynı hata her dakika değil, bir kez yazılır");
  assert.ok(!log.lines.join("\n").match(/t171|b171:9615|Bearer/), "adres/jeton günlüğe girmez");
  h171Up = true;
  await poller.tick();
  assert.equal(log.lines.filter((l) => l.startsWith("I")).length, 1, "düzelme bir kez bildirilir");
  ok("one dead bridge does not stop the others; failure logged once; since = last ts; kinds respected");
}

// depo hatası da diğer köprüyü bozmaz, tick fırlatmaz
{
  const s = store(); s.ingest = async () => { throw new Error("db down"); };
  const fetchImpl = async (url) => { const u = new URL(url); return u.pathname === "/info" ? json({ kinds: ["access", "pm2"] }) : u.pathname === "/access" ? json({ buckets: [bucket] }) : json([]); };
  const result = await makeAccessPoller({ env: { PM2_BRIDGES: JSON.stringify([{ id: "a", url: "http://a:1", token: "t" }, { id: "b", url: "http://b:1", token: "t" }]) }, store: s, fetchImpl, log: logger() }).tick();
  assert.equal(result.failed, 2);
  ok("store failure is contained");
}

// eski köprü (/info yok -> 404) ve 403 SOURCE_NOT_ALLOWED
{
  const host = { id: "old", url: "http://old:1", token: "t" };
  assert.deepEqual(await bridgeKinds(host, { fetchImpl: async () => json({}, 404) }), ["pm2"]);
  assert.deepEqual(await bridgeKinds(host, { fetchImpl: async () => json({ kinds: ["pm2", "access", "evil"] }) }), ["pm2", "access"]);
  await assert.rejects(bridgeKinds(host, { fetchImpl: async () => json({}, 403) }), (e) => e.code === "PM2_BRIDGE_UNAVAILABLE");
  // süreç yönetimi ekranı yalnız-erişim köprüsünü göstermez, access türünü sızdırmaz
  const hosts = await listPm2Hosts({
    env: { PM2_BRIDGES: JSON.stringify([{ id: "acc", url: "http://acc:1", token: "t" }, { id: "mix", url: "http://mix:1", token: "t" }]) },
    fetchImpl: async (url) => json({ kinds: url.includes("acc") ? ["access"] : ["pm2", "access"] }),
  });
  assert.deepEqual(hosts, [{ id: "mix", name: "mix", kinds: ["pm2"], reachable: true }]);
  ok("bridgeKinds / pm2 host list hide access-only bridges");
}

// doğrulama
{
  assert.deepEqual(sanitizeAccessBuckets(null), []); assert.deepEqual(sanitizeAccessBuckets({ buckets: "x" }), []);
  const dirty = sanitizeAccessBuckets({ buckets: [{ ts: "2026-12-02T10:01:30Z", rows: [bucket.rows[0]] }, // dakika sınırında değil
    { ts: bucket.ts, rows: [bucket.rows[0], { ...bucket.rows[0], ip: "no" }, { ...bucket.rows[0], statusClass: "9xx" }, { ...bucket.rows[0], count: -1 }, { ...bucket.rows[0], host: "a b" }, { ...bucket.rows[0], ua: "x" }],
      paths: [{ host: "a.b", path: "/ok?token=1", count: 2 }, { host: "a.b", path: "nope", count: 1 }] }] });
  assert.equal(dirty.length, 1); assert.equal(dirty[0].rows.length, 1); assert.deepEqual(dirty[0].paths, [{ host: "a.b", path: "/ok", count: 2 }]);
  const conns = sanitizeConnections([{ name: "a", kind: "pm2", localPort: 1, remoteIp: "1.2.3.4" }, { name: "a", kind: "pm2", localPort: 1, remoteIp: "1.2.3.4" },
    { name: "a", kind: "evil", localPort: 1, remoteIp: "1.2.3.4" }, { name: "a", kind: "pm2", localPort: 70000, remoteIp: "1.2.3.4" }, { name: "a", kind: "winsvc", localPort: 1, remoteIp: "zz" }, { name: "", kind: "pm2", localPort: 1, remoteIp: "1.2.3.4" }]);
  assert.equal(conns.length, 1);
  assert.deepEqual(sanitizeConnections("x"), []);
  ok("untrusted bridge data is validated before it reaches SQL");
}
