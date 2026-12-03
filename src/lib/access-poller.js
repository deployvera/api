/**
 * Örnek Workspace erişim yoklayıcısı (yalnız INTERNAL_MODE): her 60 sn köprülerden
 *   - `access` türü olanlardan GET /access?since=<son ts>  -> access_minutes/access_paths,
 *   - pm2/winsvc türü olanlardan GET /connections -> connection_samples.
 * Yapılandırma yoksa (PM2_BRIDGES boş) hiçbir şey yapmaz; bir makine ulaşılamazsa diğerleri sürer; hata ilk seferde ve düzelince bir kez günlüğe yazılır.
 */
import net from "node:net";
import { pm2Hosts, bridgeGet, bridgeKinds } from "./pm2-proxy.js";
import { retentionDays } from "./access-map.js";

export const ACCESS_POLL_INTERVAL_MS = 60_000;
const STATUS_CLASSES = new Set(["1xx", "2xx", "3xx", "4xx", "5xx", "other"]);
const UA_FAMILIES = new Set(["browser", "curl", "bot", "mobile", "other"]);
const HOSTNAME = /^[a-z0-9._-]{1,253}$/;
const MAX_BUCKETS = 130;
const MAX_ROWS_PER_BUCKET = 5000;
const MAX_CONNECTIONS = 2000;
const intIn = (value, max) => (Number.isInteger(value) && value >= 0 && value <= max ? value : null);

/** Köprüden gelen kovaları doğrular/temizler (ağdan gelen veriye güvenilmez; geçersiz öğeler atılır). */
export function sanitizeAccessBuckets(body) {
  const buckets = Array.isArray(body?.buckets) ? body.buckets.slice(0, MAX_BUCKETS) : [];
  const out = [];
  for (const bucket of buckets) {
    const ts = Date.parse(bucket?.ts);
    if (!Number.isFinite(ts) || ts % 60_000 !== 0) continue;
    const rows = (Array.isArray(bucket.rows) ? bucket.rows.slice(0, MAX_ROWS_PER_BUCKET) : []).flatMap((row) => {
      const count = intIn(row?.count, 1e9); const dur = intIn(row?.durMsSum, 1e13);
      if (count === null || dur === null || !HOSTNAME.test(String(row?.host)) || !net.isIP(String(row?.ip))
        || !STATUS_CLASSES.has(row?.statusClass) || !UA_FAMILIES.has(row?.ua)) return [];
      return [{ host: row.host, ip: row.ip, statusClass: row.statusClass, ua: row.ua, count, durMsSum: dur }];
    });
    const paths = (Array.isArray(bucket.paths) ? bucket.paths.slice(0, 2000) : []).flatMap((item) => {
      const count = intIn(item?.count, 1e9);
      const path = typeof item?.path === "string" ? item.path.split("?")[0].slice(0, 200) : "";
      return count === null || !HOSTNAME.test(String(item?.host)) || !path.startsWith("/") ? [] : [{ host: item.host, path, count }];
    });
    if (rows.length || paths.length) out.push({ ts: new Date(ts).toISOString(), rows, paths });
  }
  return out;
}

export function sanitizeConnections(body) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(body) ? body : []) {
    const port = intIn(item?.localPort, 65535);
    if (port === null || !["pm2", "winsvc"].includes(item?.kind) || !net.isIP(String(item?.remoteIp))) continue;
    const name = String(item?.name ?? "").slice(0, 256);
    if (!name) continue;
    const key = `${item.kind}|${name}|${item.remoteIp}|${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, kind: item.kind, remoteIp: item.remoteIp, localPort: port });
    if (out.length >= MAX_CONNECTIONS) break;
  }
  return out;
}

/**
 * deps: { env, fetchImpl, store: { lastTs(hostId) -> Date|null, ingest(hostId, buckets), ingestConnections(hostId, ts, rows) }, now, log }
 * tick() asla fırlatmaz; { hosts, access, connections, failed } özeti döner.
 */
export function makeAccessPoller({ env = process.env, fetchImpl = fetch, store, now = Date.now, log = console } = {}) {
  const failing = new Map(); // hostId -> sebep (yalnız ilk hata ve düzelme günlüğe yazılır)

  const noteFailure = (host, stage, error) => {
    const reason = `${stage}:${error?.code || error?.message || "error"}`;
    if (failing.get(host.id) !== reason) {
      failing.set(host.id, reason);
      log.warn?.(`[access] ${host.id} yoklaması başarısız (${reason}); düzelene kadar tekrar yazılmayacak`);
    }
  };
  const noteSuccess = (host) => {
    if (failing.delete(host.id)) log.info?.(`[access] ${host.id} yoklaması düzeldi`);
  };

  async function pollHost(host) {
    const result = { access: 0, connections: 0 };
    const kinds = await bridgeKinds(host, { fetchImpl });
    if (kinds.includes("access")) {
      const last = await store.lastTs(host.id);
      const since = last ? new Date(last).toISOString() : new Date(now() - 2 * 3_600_000).toISOString();
      const body = await bridgeGet(host, `/access?since=${encodeURIComponent(since)}`, { fetchImpl });
      const buckets = sanitizeAccessBuckets(body);
      if (buckets.length) result.access = Number(await store.ingest(host.id, buckets)) || buckets.length;
    }
    if (kinds.some((kind) => kind === "pm2" || kind === "winsvc")) {
      const rows = sanitizeConnections(await bridgeGet(host, "/connections", { fetchImpl }));
      if (rows.length) result.connections = Number(await store.ingestConnections(host.id, new Date(now()), rows)) || rows.length;
    }
    return result;
  }

  async function tick() {
    const hosts = pm2Hosts(env);
    const summary = { hosts: hosts.length, access: 0, connections: 0, failed: 0 };
    await Promise.all(hosts.map(async (host) => {
      try {
        const result = await pollHost(host);
        summary.access += result.access; summary.connections += result.connections;
        noteSuccess(host);
      } catch (error) {
        summary.failed += 1;
        noteFailure(host, error?.name === "Pm2ProxyError" ? "bridge" : "store", error);
      }
    }));
    return summary;
  }

  return { tick };
}

/** Veritabanı (db/214) deposu. JSON, ::text::jsonb ile geçilir: postgres.js düz JSON metnini jsonb parametresinde bir kez daha kodlar. */
export function sqlAccessStore(sql) {
  return {
    lastTs: async (hostId) => (await sql`SELECT access_last_ts(${hostId}) AS ts`)[0]?.ts ?? null,
    ingest: async (hostId, buckets) => (await sql`SELECT access_ingest(${hostId}, ${JSON.stringify(buckets)}::text::jsonb) AS n`)[0]?.n ?? 0,
    ingestConnections: async (hostId, ts, rows) =>
      (await sql`SELECT access_connections_ingest(${hostId}, ${ts}, ${JSON.stringify(rows)}::text::jsonb) AS n`)[0]?.n ?? 0,
    prune: async (days) => (await sql`SELECT access_prune(${days}) AS n`)[0]?.n ?? 0,
  };
}

/** index.js açılışında çağrılır. INTERNAL_MODE değilse ya da köprü yoksa hiçbir zamanlayıcı kurmaz. */
export function scheduleAccessPoller({ enabled, store, runExclusive, env = process.env, log = console }) {
  if (!enabled) return null;
  const poller = makeAccessPoller({ env, store, log });
  let running = false;
  const run = async () => {
    if (running || !pm2Hosts(env).length) return;
    running = true;
    try {
      await runExclusive(ACCESS_POLL_INTERVAL_MS - 5000, () => poller.tick());
    } catch (error) {
      log.warn?.(`[access] yoklama turu başarısız: ${error?.message}`);
    } finally { running = false; }
  };
  setTimeout(() => void run(), 20_000).unref();
  setInterval(() => void run(), ACCESS_POLL_INTERVAL_MS).unref();

  const prune = async () => {
    try {
      const deleted = await store.prune(retentionDays(env));
      if (deleted > 0) log.info?.(`[access] saklama süresi dolan ${deleted} kayıt silindi`);
    } catch (error) { log.warn?.(`[access] saklama temizliği başarısız: ${error?.message}`); }
  };
  setTimeout(() => void prune(), 15 * 60_000).unref();
  setInterval(() => void prune(), 24 * 60 * 60_000).unref();
  return poller;
}
