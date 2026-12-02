/**
 * Örnek Workspace "Erişim haritası": saf yardımcılar (veritabanısız, ağsız). Köprülerin topladığı Traefik erişim kovaları ve
 * bağlantı örnekleri burada ağ bölgesine, projeye ve olası kullanıcıya bağlanır; özet JSON'u üretilir.
 * Yönetici kapısı, veritabanı ve geo arayıcı index.js / access-map-service.js'te bağlanır.
 */
import net from "node:net";

export const ACCESS_RANGES = Object.freeze({
  "24h": { ms: 24 * 3_600_000, bucket: "hour" },
  "7d": { ms: 7 * 24 * 3_600_000, bucket: "hour" },
  "30d": { ms: 30 * 24 * 3_600_000, bucket: "day" },
});
export const OTHER_PROJECT = Object.freeze({ id: null, name: "Diğer" });
const CONNECTED_WITHIN_MS = 3 * 60_000;

export function rangeWindow(range, now = Date.now()) {
  const spec = ACCESS_RANGES[range] ?? ACCESS_RANGES["24h"];
  return { range: ACCESS_RANGES[range] ? range : "24h", since: new Date(now - spec.ms), bucket: spec.bucket };
}

export function retentionDays(env = process.env) {
  const n = Number(env.ACCESS_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 1 && n <= 365 ? Math.floor(n) : 30;
}

// ------------------------------------------------------------- ağ bölgeleri ---

function parseIpToBigInt(ip) {
  if (net.isIPv4(ip)) return { v: 4, n: ip.split(".").reduce((acc, part) => (acc << 8n) | BigInt(part), 0n) };
  if (!net.isIPv6(ip)) return null;
  let text = ip.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail[1].split(".").map(Number);
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest === undefined ? [] : rest ? rest.split(":") : [];
  const groups = rest === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  return { v: 6, n: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

export function parseCidr(cidr) {
  const [addr, bitsText, extra] = String(cidr ?? "").trim().split("/");
  if (extra !== undefined) return null;
  const parsed = parseIpToBigInt(addr);
  if (!parsed) return null;
  const max = parsed.v === 4 ? 32 : 128;
  const bits = bitsText === undefined ? max : Number(bitsText);
  if (!/^\d{1,3}$/.test(bitsText ?? String(max)) || bits < 0 || bits > max) return null;
  const shift = BigInt(max - bits);
  return { v: parsed.v, prefix: parsed.n >> shift, shift };
}

const inCidr = (parsedIp, rule) => parsedIp.v === rule.v && (parsedIp.n >> rule.shift) === rule.prefix;

const zoneKeyFor = (label) => `custom:${String(label).toLowerCase().replace(/[^a-z0-9ğüşıöç]+/gi, "-").replace(/^-|-$/g, "")}`;

export const DEFAULT_NETWORKS = Object.freeze([
  { cidr: "192.168.10.0/24", label: "Şirket LAN", zone: "lan" },
  { cidr: "192.168.51.0/24", label: "VPN", zone: "vpn" },
]);
const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "fc00::/7", "fe80::/10", "::1/128"];

/** ACCESS_NETWORKS = JSON [{cidr,label}]. Boş/geçersizse varsayılanlar. Geçersiz girdiler atlanır. */
export function loadNetworks(env = process.env) {
  let list = null;
  const raw = String(env.ACCESS_NETWORKS || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch { /* varsayılanlar */ }
  }
  const entries = (list ?? DEFAULT_NETWORKS).flatMap((item) => {
    const rule = parseCidr(item?.cidr);
    const label = String(item?.label ?? "").trim().slice(0, 40);
    if (!rule || !label) return [];
    const known = DEFAULT_NETWORKS.find((d) => d.label === label);
    return [{ ...rule, label, zone: known?.zone ?? zoneKeyFor(label) }];
  });
  const finalEntries = entries.length ? entries : DEFAULT_NETWORKS.map((d) => ({ ...parseCidr(d.cidr), label: d.label, zone: d.zone }));
  return {
    rules: finalEntries,
    privateRules: PRIVATE_RANGES.map(parseCidr).filter(Boolean),
  };
}

/** IP -> { zone: "lan"|"vpn"|"internal"|"internet"|"custom:…", label, internal }. Eşleşme sırası: yapılandırılmış ağlar, özel aralıklar, internet. */
export function classifyIp(ip, networks = loadNetworks()) {
  const parsed = parseIpToBigInt(String(ip ?? "").trim().replace(/^::ffff:/i, ""));
  if (!parsed) return { zone: "internet", label: "İnternet", internal: false };
  for (const rule of networks.rules) if (inCidr(parsed, rule)) return { zone: rule.zone, label: rule.label, internal: true };
  if (networks.privateRules.some((rule) => inCidr(parsed, rule))) return { zone: "internal", label: "İç ağ", internal: true };
  return { zone: "internet", label: "İnternet", internal: false };
}

// ------------------------------------------------------------- istek adı -> proje ---

/** "https://App.Example.com:8443/x" -> "app.example.com" ("" geçersizse). */
export function normalizeHostName(value) {
  let text = String(value ?? "").trim().toLowerCase();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  return /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(text) ? text : "";
}

const splitAddresses = (value) => String(value ?? "").split(/[,\s]+/).map(normalizeHostName).filter(Boolean);

/** deployments satırlarından { byHost: Map, projects: Map<id, {…, hosts[]}> }. İç alan adı, özel alan ve genel alan adı eşleşir. */
export function buildHostIndex(rows) {
  const byHost = new Map();
  const projects = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.id) continue;
    const hosts = [...new Set([row.domain, row.custom_domain, row.public_domain].flatMap(splitAddresses))];
    if (!hosts.length) continue;
    const project = {
      id: String(row.id), name: String(row.name ?? ""), kind: row.kind ?? null, status: row.status ?? null,
      adopted: Boolean(row.adopted), ownerEmail: row.owner_email ?? null, hosts,
    };
    projects.set(project.id, project);
    for (const host of hosts) if (!byHost.has(host)) byHost.set(host, project);
  }
  return { byHost, projects };
}

export const projectForHost = (index, host) => index.byHost.get(normalizeHostName(host)) ?? null;

// ------------------------------------------------------------- özet ---

const pct = (part, total) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);
const iso = (value) => (value instanceof Date ? value.toISOString() : value ? new Date(value).toISOString() : null);
const num = (value) => Number(value) || 0;

function emptyAgg() { return { requests: 0, ips: new Set(), durMs: 0, lastSeen: null }; }
function bump(map, key, row, ipKey) {
  let agg = map.get(key);
  if (!agg) { agg = emptyAgg(); map.set(key, agg); }
  agg.requests += num(row.requests);
  agg.durMs += num(row.dur_ms_sum);
  agg.ips.add(ipKey);
  const seen = row.last_seen ? new Date(row.last_seen).getTime() : 0;
  if (!agg.lastSeen || seen > agg.lastSeen) agg.lastSeen = seen;
  return agg;
}

/**
 * Yuvarlanmış satırlardan ({bucket, request_host, client_ip, status_class, ua_family, requests, dur_ms_sum, last_seen}) özet.
 * options: { index, networks, country(ip), usersByIp: Map<ip, [{email,name,lastSeenAt}]>, topIps = 25, topProjects = 50, flowProjects = 10, restrictProject }
 */
export function buildSummary(rows, options = {}) {
  const { index = { byHost: new Map(), projects: new Map() }, networks = loadNetworks(), country = () => null, usersByIp = new Map() } = options;
  const topIps = options.topIps ?? 25;
  const list = Array.isArray(rows) ? rows : [];
  const zones = new Map(); const countries = new Map(); const projects = new Map(); const ips = new Map();
  const statuses = new Map(); const agents = new Map(); const series = new Map(); const flows = new Map();
  const zoneInfo = new Map();
  let requests = 0; let internal = 0; let durMs = 0;
  const allIps = new Set();
  const classCache = new Map();
  const classify = (ip) => { if (!classCache.has(ip)) classCache.set(ip, classifyIp(ip, networks)); return classCache.get(ip); };

  for (const row of list) {
    const count = num(row.requests);
    if (count <= 0) continue;
    const ip = String(row.client_ip);
    const cls = classify(ip);
    const code = cls.internal ? null : country(ip);
    const project = projectForHost(index, row.request_host) ?? OTHER_PROJECT;
    if (options.restrictProject && project.id !== options.restrictProject) continue;
    requests += count; durMs += num(row.dur_ms_sum); allIps.add(ip);
    if (cls.internal) internal += count;
    zoneInfo.set(cls.zone, cls.label);
    bump(zones, cls.zone, row, ip);
    if (code) bump(countries, code, row, ip);
    const projectAgg = bump(projects, project.id ?? "other", row, ip);
    projectAgg.project = project;
    const ipAgg = bump(ips, ip, row, ip);
    ipAgg.cls = cls; ipAgg.country = code;
    bump(statuses, row.status_class, row, ip);
    bump(agents, row.ua_family, row, ip);
    const t = iso(row.bucket);
    const point = series.get(t) ?? { ts: t, requests: 0, internal: 0, external: 0 };
    point.requests += count; if (cls.internal) point.internal += count; else point.external += count;
    series.set(t, point);
    const src = cls.internal ? cls.zone : `internet:${code ?? "??"}`;
    const flowKey = `${src}\n${project.id ?? "other"}`;
    const flow = flows.get(flowKey) ?? { source: src, zone: cls.zone, label: cls.label, country: code, projectId: project.id, projectName: project.name, requests: 0 };
    flow.requests += count; flows.set(flowKey, flow);
  }

  const sortDesc = (a, b) => b.requests - a.requests;
  const finish = (map, make) => [...map.entries()].map(([key, agg]) => make(key, agg)).sort(sortDesc);
  const projectList = finish(projects, (key, agg) => ({
    id: agg.project.id, name: agg.project.name, kind: agg.project.kind ?? null, hosts: agg.project.hosts ?? [],
    requests: agg.requests, uniqueIps: agg.ips.size, lastSeen: iso(agg.lastSeen),
  }));
  const topProjectIds = new Set(projectList.slice(0, options.flowProjects ?? 10).map((p) => p.id));
  const flowList = [...flows.values()].filter((f) => topProjectIds.has(f.projectId)).sort(sortDesc);
  const ipList = finish(ips, (ip, agg) => ({
    ip, zone: agg.cls.zone, label: agg.cls.label, internal: agg.cls.internal, country: agg.country,
    requests: agg.requests, lastSeen: iso(agg.lastSeen), users: usersByIp.get(ip) ?? [],
  })).slice(0, topIps);

  return {
    empty: requests === 0,
    totals: {
      requests, uniqueIps: allIps.size, internalRequests: internal, externalRequests: requests - internal,
      internalPct: pct(internal, requests), externalPct: requests ? Math.round((100 - pct(internal, requests)) * 10) / 10 : 0,
      avgDurationMs: requests ? Math.round(durMs / requests) : 0,
    },
    zones: finish(zones, (zone, agg) => ({ zone, label: zoneInfo.get(zone), requests: agg.requests, uniqueIps: agg.ips.size })),
    countries: finish(countries, (code, agg) => ({ code, requests: agg.requests, uniqueIps: agg.ips.size })),
    projects: projectList.slice(0, options.topProjects ?? 50),
    ips: ipList,
    statusClasses: finish(statuses, (key, agg) => ({ key, requests: agg.requests })),
    uaFamilies: finish(agents, (key, agg) => ({ key, requests: agg.requests })),
    series: [...series.values()].sort((a, b) => a.ts.localeCompare(b.ts)),
    flows: flowList,
  };
}

/** İlk N IP: olası kullanıcı aramasına gidecek benzersiz adresler (yalnız iç/dış fark etmeksizin istek sayısına göre). */
export function topIpList(rows, limit = 25) {
  const totals = new Map();
  for (const row of Array.isArray(rows) ? rows : []) totals.set(String(row.client_ip), (totals.get(String(row.client_ip)) ?? 0) + num(row.requests));
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([ip]) => ip);
}

/** access_probable_users satırları -> Map<ip, [{email, name, lastSeenAt}]> ("olası kullanıcı": son giriş/oturum IP'si eşleşmesi). */
export function usersByIpMap(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const list = map.get(row.ip) ?? [];
    list.push({ email: row.email ?? null, name: row.name ?? null, lastSeenAt: iso(row.last_seen_at) });
    map.set(row.ip, list);
  }
  return map;
}

/** Bağlantı örneklerinin özeti -> köprü > servis > benzersiz uzak IP. */
export function buildConnections(rows, { hostNames = new Map(), networks = loadNetworks(), country = () => null, usersByIp = new Map(), now = Date.now() } = {}) {
  const hosts = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const host = hosts.get(row.host_id) ?? { id: row.host_id, name: hostNames.get(row.host_id) ?? row.host_id, services: new Map() };
    hosts.set(row.host_id, host);
    const key = `${row.kind}:${row.name}`;
    const service = host.services.get(key) ?? { name: row.name, kind: row.kind, remotes: new Map() };
    host.services.set(key, service);
    const cls = classifyIp(row.remote_ip, networks);
    const remote = service.remotes.get(row.remote_ip) ?? {
      ip: row.remote_ip, zone: cls.zone, label: cls.label, internal: cls.internal, country: cls.internal ? null : country(row.remote_ip),
      users: usersByIp.get(row.remote_ip) ?? [], samples: 0, ports: new Set(), firstSeen: null, lastSeen: null,
    };
    service.remotes.set(row.remote_ip, remote);
    remote.samples += num(row.samples);
    remote.ports.add(num(row.local_port));
    const first = new Date(row.first_seen).getTime(); const last = new Date(row.last_seen).getTime();
    if (!remote.firstSeen || first < remote.firstSeen) remote.firstSeen = first;
    if (!remote.lastSeen || last > remote.lastSeen) remote.lastSeen = last;
  }
  return [...hosts.values()].map((host) => ({
    id: host.id, name: host.name,
    services: [...host.services.values()].map((service) => {
      const remotes = [...service.remotes.values()].map((r) => ({
        ip: r.ip, zone: r.zone, label: r.label, internal: r.internal, country: r.country, users: r.users, samples: r.samples,
        ports: [...r.ports].sort((a, b) => a - b), firstSeen: iso(r.firstSeen), lastSeen: iso(r.lastSeen),
        connectedNow: now - r.lastSeen <= CONNECTED_WITHIN_MS,
      })).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
      return { name: service.name, kind: service.kind, uniqueIps: remotes.length, connectedNow: remotes.filter((r) => r.connectedNow).length, remotes };
    }).sort((a, b) => a.name.localeCompare(b.name)),
  })).sort((a, b) => a.id.localeCompare(b.id));
}
