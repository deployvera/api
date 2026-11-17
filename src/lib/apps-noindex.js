// Coolify'ın yerel `noindex_domains` alanı (X-Robots-Tag: noindex, nofollow) için alan adı süzgeci.
// Kural: YALNIZ `*.apps.deployvera.com` (DEPLOY_BASE_DOMAIN) alt alan adları noindex olur.
// Müşterinin kendi alan adı (apps adresine CNAME ile bağlanmış olsa bile) ASLA; deployvera.com, www, api ve
// mcp hiçbir koşulda dahil edilmez. Alan adı bir sağlayıcı yanıtından geldiği için ayrıştırma katıdır.

export const DEFAULT_APPS_BASE_DOMAIN = "apps.deployvera.com";
const NEVER_NOINDEX_HOSTS = new Set(["deployvera.com", "www.deployvera.com", "api.deployvera.com", "mcp.deployvera.com"]);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const appsBaseDomain = (env = process.env) =>
  String(env.DEPLOY_BASE_DOMAIN || DEFAULT_APPS_BASE_DOMAIN).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");

/** Tek alan adı (URL ya da ana bilgisayar) `*.<base>` altında bir uygulama alt alanı mı? */
export function isAppsHostname(value, base = appsBaseDomain()) {
  let host;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(value)) ? String(value).trim() : `https://${String(value).trim()}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    host = url.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!host || NEVER_NOINDEX_HOSTS.has(host) || host === base || !host.endsWith(`.${base}`)) return false;
  const prefix = host.slice(0, -(base.length + 1));
  return prefix.split(".").every((label) => LABEL.test(label));
}

/** Verilen alan adı listesinden (URL dizeleri) yalnız apps alt alanlarını döndürür; özgün yazım korunur, tekrarlar atılır. */
export function appsNoindexDomains(domains, base = appsBaseDomain()) {
  const list = Array.isArray(domains) ? domains : String(domains || "").split(",");
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    const value = String(entry || "").trim();
    if (!value || seen.has(value.toLowerCase()) || !isAppsHostname(value, base)) continue;
    seen.add(value.toLowerCase());
    result.push(value);
  }
  return result;
}

const comparable = (value) => String(value || "").trim().toLowerCase().replace(/\/+$/, "").replace(/^(https?:\/\/[^/:]+):\d+/, "$1");
export const sameDomainSet = (a, b) => {
  const left = new Set((a || []).map(comparable)), right = new Set((b || []).map(comparable));
  return left.size === right.size && [...left].every((entry) => right.has(entry));
};

/** Coolify uygulama kaydındaki tüm alan adları: `fqdn` (virgüllü) + Compose `docker_compose_domains`. */
export function applicationDomains(application) {
  const domains = String(application?.fqdn || "").split(",").map((v) => v.trim()).filter(Boolean);
  let compose = application?.docker_compose_domains;
  if (typeof compose === "string") { try { compose = JSON.parse(compose); } catch { compose = null; } }
  const walk = (node) => {
    if (typeof node === "string") domains.push(...node.split(",").map((v) => v.trim()).filter(Boolean));
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") walk(node.domain ?? Object.values(node));
  };
  if (compose) walk(Array.isArray(compose) ? compose.map((entry) => entry?.domain ?? entry) : Object.values(compose).map((entry) => entry?.domain ?? entry));
  return domains;
}
