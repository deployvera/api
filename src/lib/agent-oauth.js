import crypto from "crypto";
import net from "net";
import dns from "dns";
import https from "https";

/**
 * Ajan OAuth girişi (MCP Authorization, OAuth 2.1): saf parçalar.
 * Veritabanı/Redis burada YOKTUR; bkz. agent-oauth-store.js ve agent-oauth-routes.js.
 * Jeton, kod ve doğrulayıcı değerleri asla günlüğe yazılmaz.
 */

export const OAUTH_SCOPES = ["read", "deploy", "env", "support"];
export const OAUTH_ACCESS_TTL_SECONDS = 3600;
export const OAUTH_CODE_TTL_SECONDS = 60;
export const OAUTH_GRANT_DAYS = [30, 90];
export const OAUTH_DEFAULT_GRANT_DAYS = 30;
export const OAUTH_MAX_ACTIVE_GRANTS = 25;
export const DCR_MAX_REDIRECT_URIS = 5;
export const CIMD_TIMEOUT_MS = 3000;
export const CIMD_MAX_BYTES = 64 * 1024;
export const CIMD_CACHE_SECONDS = 3600;

export const agentOAuthEnabled = (env = process.env) =>
  String(env.AGENT_OAUTH_ENABLED || "").trim().toLowerCase() === "true";

const stripSlash = (v) => String(v).replace(/\/+$/, "");
export const oauthIssuer = (env = process.env) => stripSlash(env.AGENT_OAUTH_ISSUER || "https://api.deployvera.com");
export const oauthResource = (env = process.env) => stripSlash(env.AGENT_OAUTH_RESOURCE || "https://mcp.deployvera.com/mcp");
export const panelBase = (env = process.env) =>
  stripSlash(env.PANEL_URL || String(env.CORS_ORIGIN || "").split(",")[0].trim() || "http://localhost:5173");

// --- Jeton biçimleri ---
const rand = (bytes) => crypto.randomBytes(bytes).toString("base64url");
export const generateAccessToken = () => `dvo_${rand(32)}`;
export const generateRefreshToken = () => `dvr_${rand(32)}`;
export const generateAuthCode = () => `dva_${rand(32)}`;
export const generateClientId = () => `dvc_${rand(24)}`;
export const hashSecret = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
export const isOauthAccessCandidate = (t) => typeof t === "string" && t.startsWith("dvo_");
export const parseOauthAccessToken = (t) => (typeof t === "string" && /^dvo_[A-Za-z0-9_-]{43}$/.test(t) ? t : null);
export const parseRefreshToken = (t) => (typeof t === "string" && /^dvr_[A-Za-z0-9_-]{43}$/.test(t) ? t : null);
export const parseAuthCode = (t) => (typeof t === "string" && /^dva_[A-Za-z0-9_-]{43}$/.test(t) ? t : null);

// --- Yönlendirme adresi (redirect_uri) ---
const BLOCKED_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "about", "blob", "ftp", "ws", "wss"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseUri(uri) {
  if (typeof uri !== "string" || uri.length < 3 || uri.length > 2000 || /[\u0000-\u001f\u007f\s]/.test(uri)) return null;
  try { return new URL(uri); } catch { return null; }
}

/** https, loopback http (RFC 8252) veya özel şema (cursor://, vscode://). Parça (#) yasak. */
export function validateRedirectUri(uri) {
  const url = parseUri(uri);
  if (!url || url.hash || uri.includes("#")) return false;
  if (url.username || url.password) return false;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return Boolean(url.hostname);
  if (scheme === "http") return LOOPBACK_HOSTS.has(url.hostname);
  if (BLOCKED_SCHEMES.has(scheme)) return false;
  return /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

/** Tam eşleşme; yalnız loopback http için port serbesttir (RFC 8252 §7.3). */
export function redirectUriMatches(registered, requested) {
  if (!Array.isArray(registered) || !validateRedirectUri(requested)) return false;
  const req = new URL(requested);
  return registered.some((entry) => {
    if (entry === requested) return true;
    const reg = parseUri(entry);
    if (!reg || reg.protocol !== "http:" || req.protocol !== "http:") return false;
    return LOOPBACK_HOSTS.has(reg.hostname) && reg.hostname === req.hostname
      && reg.pathname === req.pathname && reg.search === req.search;
  });
}

/** Panelde gösterilecek hedef: ana makine veya şema. */
export function redirectDisplayHost(uri) {
  const url = parseUri(uri);
  if (!url) return "";
  return url.host || `${url.protocol}//`;
}

/**
 * CIMD istemcisinin kimliği alan adıyla bağlı mı: belge https client_id adresinden okunur ve
 * yönlendirme aynı ana makineye (https) döner. Ör. claude.ai belgesi + claude.ai dönüşü -> "claude.ai".
 * DCR istemcileri adlarını kendileri yazar; asla doğrulanmış sayılmaz. -> ana makine | null
 */
export function verifiedClientDomain(client, redirectUri) {
  if (!client || client.kind !== "cimd") return null;
  const id = parseUri(client.clientId);
  const back = parseUri(redirectUri);
  if (!id || !back || id.protocol !== "https:" || back.protocol !== "https:") return null;
  if (id.username || id.password || back.username || back.password) return null;
  const host = id.hostname.toLowerCase();
  return host && host === back.hostname.toLowerCase() ? host : null;
}

// --- PKCE (yalnız S256) ---
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
export const isValidCodeChallenge = (c) => typeof c === "string" && /^[A-Za-z0-9_-]{43}$/.test(c);
export function pkceChallengeFor(verifier) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}
export function verifyPkce(verifier, challenge) {
  if (typeof verifier !== "string" || !VERIFIER_RE.test(verifier) || !isValidCodeChallenge(challenge)) return false;
  const a = Buffer.from(pkceChallengeFor(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- Kaynak (RFC 8707) ---
export function canonicalResource(value, env = process.env) {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const url = new URL(value);
    // LAN HTTP yalnız açık Internal/yerel kurulum bayrağıyla kabul edilir.
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    const allowHttp = env.INTERNAL_MODE === "true" || env.DEPLOYVERA_ALLOW_HTTP === "true";
    if (url.hash || !(url.protocol === "https:" || (url.protocol === "http:" && (loopback || allowHttp)))) return null;
    return stripSlash(`${url.protocol}//${url.host}${url.pathname}${url.search}`);
  } catch { return null; }
}
export const resourceMatches = (value, expected = oauthResource(), env = process.env) => {
  const c = canonicalResource(value, env);
  return c !== null && c === canonicalResource(expected, env);
};

// --- Kapsam ---
/** Boşlukla ayrılmış kapsam; bilinmeyen -> null. Boşsa tüm desteklenenler istenmiş sayılır. */
export function parseRequestedScopes(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [...OAUTH_SCOPES];
  const parts = String(raw).trim().split(/\s+/);
  if (parts.some((s) => !OAUTH_SCOPES.includes(s))) return null;
  return OAUTH_SCOPES.filter((s) => parts.includes(s));
}
/** Kullanıcının seçtiği kapsam istenenin alt kümesi olmalı; read zorunlu. -> dizi | null */
export function narrowScopes(requested, chosen) {
  if (!Array.isArray(requested) || !Array.isArray(chosen)) return null;
  if (chosen.some((s) => typeof s !== "string" || !requested.includes(s) || !OAUTH_SCOPES.includes(s))) return null;
  if (!chosen.includes("read")) return null;
  return OAUTH_SCOPES.filter((s) => chosen.includes(s));
}

// --- SSRF koruması (CIMD) ---
function ipv4ToInt(ip) { return ip.split(".").reduce((n, o) => (n * 256) + Number(o), 0); }
const V4_BLOCKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([base, bits]) => ({ start: ipv4ToInt(base), size: 2 ** (32 - bits) }));

/** Özel/loopback/link-local/çok noktaya yayın adresi mi (IPv4 ve IPv6). Geçersiz -> true (kapalı). */
export function isPrivateAddress(address) {
  const kind = net.isIP(address);
  if (kind === 4) {
    const n = ipv4ToInt(address);
    return V4_BLOCKS.some((b) => n >= b.start && n < b.start + b.size);
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    const mapped = lower.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16); const lo = parseInt(hexMapped[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (lower === "::" || lower === "::1") return true;
    const first = parseInt(lower.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true;      // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true;      // fe80::/10
    if ((first & 0xffc0) === 0xfec0) return true;      // fec0::/10
    if ((first & 0xff00) === 0xff00) return true;      // ff00::/8
    if (lower.startsWith("64:ff9b:")) return true;     // NAT64
    if (lower.startsWith("2001:db8:") || lower.startsWith("2001:0db8:")) return true;
    if (lower.startsWith("2002:")) return true;        // 6to4 gömülü v4
    return false;
  }
  return true;
}

/** CIMD client_id: https, yol bileşeni var, parça/kullanıcı bilgisi/IP/özel port yok. */
export function isCimdClientId(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(value)) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:" || url.hash || value.includes("#") || url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  if (url.pathname === "/" || url.pathname === "") return false;
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, ""))) return false;
  if (!url.hostname.includes(".") || url.hostname.endsWith(".local") || url.hostname.endsWith(".internal")) return false;
  return true;
}

/** Adı çöz; herhangi bir adres özelse reddet. Bağlantı anında yeniden doğrulanır (DNS rebinding). */
export async function resolvePublicAddress(hostname, resolveAll = (h) => dns.promises.lookup(h, { all: true })) {
  const records = await resolveAll(hostname);
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0 || list.some((r) => isPrivateAddress(r.address))) {
    throw Object.assign(new Error("Yönlendirme adresi özel ağa çözülüyor"), { code: "CIMD_PRIVATE_ADDRESS" });
  }
  return list[0];
}

/** https.request için lookup: adres kamusal olmalı; Node 20+ `all: true` ile adres dizisi bekler. */
export function makeGuardedLookup(resolveAll) {
  return (host, opts, cb) => {
    const wantAll = opts && typeof opts === "object" && opts.all === true;
    resolvePublicAddress(host, resolveAll).then(
      (r) => (wantAll ? cb(null, [{ address: r.address, family: r.family }]) : cb(null, r.address, r.family)),
      (e) => cb(e),
    );
  };
}

function defaultRequest(url, { resolveAll }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: "GET", headers: { Accept: "application/json", "User-Agent": "DeployVera-OAuth/1" },
      timeout: CIMD_TIMEOUT_MS,
      // Bağlantı kurulan adres burada denetlenir; sonradan değişen DNS yanıtı atlatamaz.
      lookup: makeGuardedLookup(resolveAll),
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(Object.assign(new Error("CIMD durum"), { code: "CIMD_STATUS" })); }
      let size = 0; const chunks = [];
      res.on("data", (c) => {
        size += c.length;
        if (size > CIMD_MAX_BYTES) { req.destroy(Object.assign(new Error("CIMD büyük"), { code: "CIMD_TOO_LARGE" })); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("CIMD zaman aşımı"), { code: "CIMD_TIMEOUT" })));
    req.on("error", reject);
    req.end();
  });
}

const cleanText = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** Belge doğrulaması: client_id URL ile birebir, istemci adı, geçerli yönlendirme adresleri. */
export function validateClientMetadata(doc, url) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  if (doc.client_id !== url) return null;
  const name = cleanText(doc.client_name, 100);
  if (!name) return null;
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(validateRedirectUri)) return null;
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") return null;
  if (doc.grant_types !== undefined && !(Array.isArray(doc.grant_types) && doc.grant_types.includes("authorization_code"))) return null;
  const logo = typeof doc.logo_uri === "string" && doc.logo_uri.length <= 500 && /^https:\/\//.test(doc.logo_uri) && !/[\s\u0000-\u001f]/.test(doc.logo_uri)
    ? doc.logo_uri : null;
  return { clientId: url, name, redirectUris: uris, logoUri: logo, kind: "cimd" };
}

/** CIMD belgesini getirir. Hata -> null. `request` ve `resolveAll` testte enjekte edilir. */
export async function fetchClientMetadata(url, { request = defaultRequest, resolveAll } = {}) {
  if (!isCimdClientId(url)) return null;
  try {
    const host = new URL(url).hostname;
    await resolvePublicAddress(host, resolveAll);
    const text = await request(url, { resolveAll });
    if (typeof text !== "string" || Buffer.byteLength(text) > CIMD_MAX_BYTES) return null;
    return validateClientMetadata(JSON.parse(text), url);
  } catch {
    return null;
  }
}

// --- DCR (RFC 7591) ---
export const DCR_FALLBACK_CLIENT_NAME = "MCP client";

/**
 * Yönlendirme adresinden tanınmış istemci ailesi (tam ana makine/şema eşleşmesi; benzer alan adları null).
 * Yalnız görünen ad için: güven kararı değildir, kod zaten yalnız bu adrese döner.
 */
export function knownClientFamily(redirectUri) {
  let url;
  try { url = new URL(redirectUri); } catch { return null; }
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (url.protocol === "https:") {
    if (host === "claude.ai" || host === "www.claude.ai") return "Claude";
    if (host === "chatgpt.com" || host === "chat.openai.com" || host === "platform.openai.com") return "ChatGPT";
    return null;
  }
  if (url.protocol === "cursor:") return "Cursor";
  if (url.protocol === "vscode:" || url.protocol === "vscode-insiders:") return "VS Code";
  return null;
}

/** client_name göndermeyen (ya da boş gönderen) istemciye ad: tüm adresler aynı tanınmış aileye aitse o aile, değilse genel ad. */
export function fallbackClientName(redirectUris) {
  const families = new Set((Array.isArray(redirectUris) ? redirectUris : []).map(knownClientFamily));
  return families.size === 1 && !families.has(null) ? [...families][0] : DCR_FALLBACK_CLIENT_NAME;
}

export function validateRegistration(body) {
  const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > DCR_MAX_REDIRECT_URIS || !uris.every(validateRedirectUri)) {
    return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris" };
  }
  if (input.client_name !== undefined && input.client_name !== null && typeof input.client_name !== "string") {
    return { ok: false, error: "invalid_client_metadata", description: "client_name" };
  }
  // Ad gönderilmediyse ya da boşsa "MCP client" yerine tanınmış istemcinin adı (ör. claude.ai -> Claude).
  const name = cleanText(input.client_name, 100) || fallbackClientName(uris);
  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none") {
    return { ok: false, error: "invalid_client_metadata", description: "yalnız token_endpoint_auth_method=none" };
  }
  const grants = input.grant_types;
  if (grants !== undefined && !(Array.isArray(grants) && grants.length > 0 && grants.every((g) => ["authorization_code", "refresh_token"].includes(g)))) {
    return { ok: false, error: "invalid_client_metadata", description: "grant_types" };
  }
  return { ok: true, name, redirectUris: [...new Set(uris)] };
}

// --- AS meta verisi (RFC 8414) ---
export function authorizationServerMetadata(env = process.env) {
  const issuer = oauthIssuer(env);
  return {
    issuer,
    authorization_endpoint: `${panelBase(env)}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...OAUTH_SCOPES],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** İstemciye dönüş adresi (kod veya hata); iss RFC 9207. */
export function buildRedirect(redirectUri, params, env = process.env) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  url.searchParams.set("iss", oauthIssuer(env));
  return url.toString();
}
