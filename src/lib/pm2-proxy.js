/**
 * Örnek Workspace: birden çok makinedeki pm2 süreçlerini ve Windows servislerini yöneten köprülere
 * (scripts/ops/internal-workspace/pm2-bridge) yönetici istekleri için ince vekil.
 * Köprü adresleri ve jetonları asla yanıta/günlüğe yazılmaz.
 *
 * Yapılandırma: PM2_BRIDGES = JSON [{ id, name, url, token }, ...]. Yoksa tek köprü ortamı
 * (PM2_BRIDGE_URL + PM2_BRIDGE_TOKEN) "local" kimliğiyle kullanılır (mevcut kurulumlar bozulmaz).
 */
export const PM2_ACTIONS = Object.freeze(["restart", "reload", "stop", "start"]);
export const WINSVC_ACTIONS = Object.freeze(["start", "stop", "restart"]);
export const PM2_KINDS = Object.freeze(["pm2", "winsvc"]);
/** Köprünün sunabildiği türler; `access` (Traefik erişim günlüğü) süreç yönetimi değildir, yalnız erişim haritası kullanır. */
export const BRIDGE_KINDS = Object.freeze([...PM2_KINDS, "access"]);
export const PM2_TIMEOUT_MS = 5000;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/;
const WINSVC_NAME_PATTERN = /^[A-Za-z0-9_.\- ]{1,256}$/;
const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class Pm2ProxyError extends Error {
  constructor(code, status, message = code) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const cleanUrl = (value) => String(value || "").trim().replace(/\/+$/, "");

function validBridgeUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch { return false; }
}

/** Yapılandırılmış köprüler: [{ id, name, url, token }]. Geçersiz/yinelenen girdiler atlanır; hiçbiri yoksa boş liste. */
export function pm2Hosts(env = process.env) {
  const raw = String(env.PM2_BRIDGES || "").trim();
  if (raw) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const hosts = [];
    for (const item of parsed) {
      const id = String(item?.id ?? "").trim().toLowerCase();
      const url = cleanUrl(item?.url);
      const token = String(item?.token ?? "").trim();
      if (!HOST_ID_PATTERN.test(id) || seen.has(id) || !validBridgeUrl(url) || !token) continue;
      seen.add(id);
      hosts.push({ id, name: String(item?.name ?? "").trim().slice(0, 64) || id, url, token });
    }
    return hosts;
  }
  const url = cleanUrl(env.PM2_BRIDGE_URL);
  const token = String(env.PM2_BRIDGE_TOKEN || "").trim();
  return url && token && validBridgeUrl(url) ? [{ id: "local", name: "local", url, token }] : [];
}

/** Eski ad: tek köprü yapılandırması (ilk köprü) ya da null. */
export function pm2BridgeConfig(env = process.env) {
  const [first] = pm2Hosts(env);
  return first ? { url: first.url, token: first.token } : null;
}

/** host verilmezse ilk köprü; verilmişse yapılandırılmış kimliklerden biri olmalı. */
export function resolveHost(hostId, env = process.env) {
  const hosts = pm2Hosts(env);
  if (!hosts.length) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  if (hostId === undefined || hostId === null || hostId === "") return hosts[0];
  const found = hosts.find((host) => host.id === String(hostId).trim().toLowerCase());
  if (!found) throw new Pm2ProxyError("PM2_INVALID_HOST", 400);
  return found;
}

export function validateKind(kind) {
  if (kind === undefined || kind === null || kind === "") return "pm2";
  if (!PM2_KINDS.includes(kind)) throw new Pm2ProxyError("PM2_INVALID_KIND", 400);
  return kind;
}

export function validateProcessName(name, kind = "pm2") {
  const value = String(name ?? "");
  const pattern = kind === "winsvc" ? WINSVC_NAME_PATTERN : NAME_PATTERN;
  if (!pattern.test(value) || (kind === "winsvc" && value !== value.trim())) throw new Pm2ProxyError("PM2_INVALID_NAME", 400);
  return value;
}

export function validateAction(action, kind = "pm2") {
  if (!(kind === "winsvc" ? WINSVC_ACTIONS : PM2_ACTIONS).includes(action)) throw new Pm2ProxyError("PM2_INVALID_ACTION", 400);
  return action;
}

export function validateLines(value) {
  if (value === undefined || value === null || value === "") return 200;
  const lines = Number(value);
  if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw new Pm2ProxyError("PM2_INVALID_LINES", 400);
  return lines;
}

async function bridgeFetch(host, method, path, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${host.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${host.token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(PM2_TIMEOUT_MS),
    });
  } catch {
    throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  }
  return response;
}

async function bridgeCall(method, path, { env = process.env, fetchImpl = fetch, host: hostId } = {}) {
  const host = resolveHost(hostId, env);
  const response = await bridgeFetch(host, method, path, fetchImpl);
  if (response.status === 404) throw new Pm2ProxyError("PM2_PROCESS_NOT_FOUND", 404);
  if (response.status === 403) {
    // Kaynak IP reddi, süreç izin listesi reddinden ayrılır: köprüye ulaşılamıyor sayılır.
    const body = await response.json().catch(() => ({}));
    throw body?.error === "SOURCE_NOT_ALLOWED" ? new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503) : new Pm2ProxyError("PM2_PROCESS_NOT_ALLOWED", 403);
  }
  if (response.status === 400) throw new Pm2ProxyError("PM2_INVALID_REQUEST", 400);
  if (response.status === 502) throw new Pm2ProxyError("PM2_ACTION_FAILED", 502);
  if (!response.ok) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  try { return await response.json(); } catch { throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503); }
}

const kindQuery = (kind) => (kind === "winsvc" ? "kind=winsvc" : "");
const withQuery = (path, ...parts) => {
  const query = parts.filter(Boolean).join("&");
  return query ? `${path}?${query}` : path;
};

/** Eski köprüler `kind` döndürmez; ekrandaki tek biçim için pm2 varsayılır. */
const normalizeItems = (list) => (Array.isArray(list) ? list : []).map((item) => ({ ...item, kind: item?.kind === "winsvc" ? "winsvc" : "pm2" }));

export async function listPm2Processes(options = {}) {
  return normalizeItems(await bridgeCall("GET", "/processes", options));
}

export const controlPm2Process = async (name, action, options = {}) => {
  const kind = validateKind(options.kind);
  return bridgeCall("POST", withQuery(`/processes/${encodeURIComponent(validateProcessName(name, kind))}/${validateAction(action, kind)}`, kindQuery(kind)), options);
};

export const readPm2Logs = async (name, lines, options = {}) => {
  const kind = validateKind(options.kind);
  const safeName = encodeURIComponent(validateProcessName(name, kind));
  if (kind === "winsvc") return bridgeCall("GET", withQuery(`/processes/${safeName}/logs`, kindQuery(kind)), options);
  return bridgeCall("GET", `/processes/${safeName}/logs?lines=${validateLines(lines)}`, options);
};

/** Erişim haritası: köprüden JSON GET. Hata → Pm2ProxyError (adres/jeton sızmaz). */
export async function bridgeGet(host, path, { fetchImpl = fetch } = {}) {
  const response = await bridgeFetch(host, "GET", path, fetchImpl);
  if (response.status === 400) throw new Pm2ProxyError("PM2_INVALID_REQUEST", 400);
  if (!response.ok) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  try { return await response.json(); } catch { throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503); }
}

/** Köprünün açık türleri (BRIDGE_KINDS ile süzülür). /info öncesi köprü → ["pm2"]. Ulaşılamazsa Pm2ProxyError. */
export async function bridgeKinds(host, { fetchImpl = fetch } = {}) {
  const response = await bridgeFetch(host, "GET", "/info", fetchImpl);
  if (response.status === 404) return ["pm2"];
  if (!response.ok) throw new Pm2ProxyError("PM2_BRIDGE_UNAVAILABLE", 503);
  const body = await response.json().catch(() => null);
  return Array.isArray(body?.kinds) ? body.kinds.filter((kind) => BRIDGE_KINDS.includes(kind)) : ["pm2"];
}

/**
 * Yönetilebilen makineler: [{ id, name, kinds, reachable }]. Her köprü ayrı ve eşzamanlı sorulur (5 sn);
 * biri ulaşılamazsa diğerleri etkilenmez. Adres ve jeton döndürülmez.
 */
export async function listPm2Hosts({ env = process.env, fetchImpl = fetch } = {}) {
  const hosts = pm2Hosts(env);
  return (await Promise.all(hosts.map(async (host) => {
    const base = { id: host.id, name: host.name };
    try {
      const response = await bridgeFetch(host, "GET", "/info", fetchImpl);
      if (response.status === 404) return { ...base, kinds: ["pm2"], reachable: true }; // /info öncesi köprü: kimlik doğrulandı, yalnız pm2
      if (!response.ok) return { ...base, kinds: [], reachable: false };
      const body = await response.json().catch(() => null);
      const all = Array.isArray(body?.kinds) ? body.kinds.filter((kind) => BRIDGE_KINDS.includes(kind)) : ["pm2"];
      const kinds = all.filter((kind) => PM2_KINDS.includes(kind));
      if (all.length && !kinds.length) return null; // yalnız erişim günlüğü köprüsü: süreç yönetimi ekranında yok
      return { ...base, kinds, reachable: true };
    } catch {
      return { ...base, kinds: [], reachable: false };
    }
  }))).filter(Boolean);
}

/** Express yanıtı: köprü hatası → { status, code }. */
export function pm2ErrorResponse(res, error) {
  if (error instanceof Pm2ProxyError) return res.status(error.status).json({ status: error.code, code: error.code });
  console.error("[pm2] beklenmeyen hata:", error?.name);
  return res.status(500).json({ status: "PM2_FAILED", code: "PM2_FAILED" });
}
