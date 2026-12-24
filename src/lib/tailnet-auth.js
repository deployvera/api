import crypto from "crypto";

/**
 * Tailnet girişi: kurucunun kendi cihazlarından, Tailscale üzerinden parolasız
 * ve TOTP'siz yönetim/müşteri paneli.
 *
 * Güven zinciri (hepsi gerekli):
 *   1. İstek AYRI dinleyiciden gelir (TAILNET_PORT). Genel Traefik yönlendiricileri
 *      yalnız ana porta gider; bu porta yalnız sunucudaki özel vekil bağlanır.
 *      İşaret bir Symbol'dür: başlıkla taklit edilemez.
 *   2. Özel vekil her isteğe paylaşılan sırrı (X-DeployVera-Tailnet-Secret) koyar.
 *      Aynı Docker ağındaki müşteri kapsayıcısı porta ulaşsa da sırrı bilmez.
 *   3. `Tailscale-User-Login` başlığını tailscaled (tailscale serve) yazar; istemcinin
 *      gönderdiği kopyayı siler. Değer yalnız TAILSCALE_ADMIN_LOGINS listesinde
 *      eşlenmişse bir kullanıcıya karşılık gelir.
 * Genel dinleyicide bu başlıklar hiç okunmaz (istekten silinir).
 */

export const TAILNET_REQUEST = Symbol("deployvera.tailnet");
export const TAILNET_SECRET_HEADER = "x-deployvera-tailnet-secret";
export const TAILSCALE_LOGIN_HEADER = "tailscale-user-login";
export const TAILNET_AUTH_METHOD = "tailscale";
export const TAILNET_SESSION_TTL_SECONDS = 12 * 60 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `login=userUuid` çiftleri, virgülle ayrılmış. Bozuk çift yok sayılmaz: tüm özellik kapanır. */
function parseLogins(raw) {
  const logins = new Map();
  for (const pair of String(raw || "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const index = pair.lastIndexOf("=");
    const login = pair.slice(0, index).trim().toLowerCase();
    const userId = pair.slice(index + 1).trim();
    if (index <= 0 || !login.includes("@") || !UUID.test(userId)) return null;
    logins.set(login, userId.toLowerCase());
  }
  return logins.size ? logins : null;
}

/**
 * Tek anahtar: TAILNET_LOGIN_ENABLED=true değilse dinleyici hiç açılmaz.
 * Eksik/bozuk ayarda da kapalı kalır ve nedeni `reason` alanında döner.
 */
export function parseTailnetConfig(env = process.env) {
  const off = (reason) => ({ enabled: false, reason });
  if (env.TAILNET_LOGIN_ENABLED !== "true") return off("TAILNET_LOGIN_ENABLED kapalı");
  const port = Number(env.TAILNET_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === Number(env.PORT || 8000)) {
    return off("TAILNET_PORT geçersiz ya da ana portla aynı");
  }
  const secret = String(env.TAILNET_PROXY_SECRET || "");
  if (secret.length < 32) return off("TAILNET_PROXY_SECRET en az 32 karakter olmalı");
  let origin;
  try {
    const url = new URL(String(env.TAILNET_ORIGIN || ""));
    if (url.protocol !== "https:" || !url.hostname.endsWith(".ts.net") || url.origin !== env.TAILNET_ORIGIN) throw new Error();
    origin = url.origin;
  } catch {
    return off("TAILNET_ORIGIN https://<makine>.<tailnet>.ts.net biçiminde olmalı");
  }
  const logins = parseLogins(env.TAILSCALE_ADMIN_LOGINS);
  if (!logins) return off("TAILSCALE_ADMIN_LOGINS login=kullanıcı-uuid listesi olmalı");
  return { enabled: true, port, secret, origin, logins };
}

function secretMatches(given, secret) {
  const a = crypto.createHash("sha256").update(String(given ?? "")).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Her isteğin başında çalışır.
 * Genel dinleyici: tailnet başlıkları silinir, `req.tailnet` hiç kurulmaz.
 * Tailnet dinleyicisi: sır yanlışsa 404 (vekil dışından gelen istek); sır doğruysa
 * eşlenen kimlik `req.tailnet = { login, userId }` olur, eşlenmeyen kimlik normal ziyaretçidir.
 */
export function tailnetGate(config) {
  return (req, res, next) => {
    const login = req.headers[TAILSCALE_LOGIN_HEADER];
    const secret = req.headers[TAILNET_SECRET_HEADER];
    delete req.headers[TAILSCALE_LOGIN_HEADER];
    delete req.headers[TAILNET_SECRET_HEADER];
    req.tailnet = null;
    if (req[TAILNET_REQUEST] !== true) return next();
    if (!config.enabled || !secretMatches(secret, config.secret)) {
      return res.status(404).json({ status: "Not found" });
    }
    const normalized = typeof login === "string" ? login.trim().toLowerCase() : "";
    const userId = config.logins.get(normalized);
    if (userId) req.tailnet = { login: normalized, userId };
    return next();
  };
}

/** Tailnet dinleyicisi: her isteği uygulamaya işaretleyerek verir. */
export function tailnetRequestListener(app) {
  return (req, res) => {
    req[TAILNET_REQUEST] = true;
    app(req, res);
  };
}

/**
 * Tailnet jetonu yalnız tailnet dinleyicisinde, aynı kimlik hâlâ aynı kullanıcıya
 * eşlenirken ve oturum 12 saati aşmamışken geçerlidir. Diğer jetonlar etkilenmez.
 */
export function tailnetTokenRejection(payload, req, now = Date.now()) {
  if (payload?.amr !== TAILNET_AUTH_METHOD) return null;
  if (req[TAILNET_REQUEST] !== true) return "TAILNET_ONLY";
  if (!req.tailnet || req.tailnet.userId !== String(payload.sub).toLowerCase()) return "TAILNET_IDENTITY_CHANGED";
  const started = Number(payload.tsStart);
  if (!Number.isFinite(started) || now - started > TAILNET_SESSION_TTL_SECONDS * 1000) return "TAILNET_SESSION_EXPIRED";
  return null;
}

/**
 * Yönetim uçları yalnız VPN'den (kurucu kararı, 2026-12-24): tailnet girişi açıkken genel adresten gelen
 * `/admin/*` ve `/mobile/admin/*` isteği yokmuş gibi 404 alır; geçerli yönetici jetonu, kilit ya da cihaz jetonu bunu aşamaz.
 * Tailscale'e erişilemezse kurtarma yolu: TAILNET_LOGIN_ENABLED=false ile yeniden yayın (parola + TOTP'ye döner).
 */
export const adminTailnetOnly = (config) => (req, res, next) =>
  config.enabled && !req.tailnet ? res.status(404).json({ status: "Not found" }) : next();

/** Yönetim ekranı bağlantılarının kökü: tailnet açıksa VPN adresi, değilse genel panel. */
export function adminPanelOrigin(panel, env = process.env) {
  const config = parseTailnetConfig(env);
  return config.enabled ? config.origin : panel;
}

export const isTailnetSession = (req) => req?.authMethod === TAILNET_AUTH_METHOD;
