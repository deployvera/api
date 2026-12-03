/**
 * Şirket içi, sade kurulum anahtarı. Bu bayrak yalnızca sunucuda güvenlik
 * kararları için kullanılır; paneldeki görünürlük ayarına güvenilmez.
 */
import { pm2Hosts } from "./pm2-proxy.js";

export const internalMode = () => process.env.INTERNAL_MODE === "true";

export const internalAllowedEmailDomain = () => String(process.env.INTERNAL_ALLOWED_EMAIL_DOMAIN || "acme.example")
  .trim()
  .toLowerCase()
  .replace(/^@/, "") || "acme.example";

export function isInternalEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return normalized.endsWith(`@${internalAllowedEmailDomain()}`);
}

/** Internal kurulumunun ürün adı. Kullanıcıya görünen hiçbir metinde başka marka adı geçmez. */
export const internalBrandName = (env = process.env) =>
  String(env.INTERNAL_BRAND_NAME || "").trim() || "Örnek Workspace";

/**
 * Örnek Workspace'de kendi kendine kayıt YOKTUR; hesapları yalnız yönetici açar. Bu kapı bir ortam değişkenine
 * bağlı değildir (eski kaçış bayrağı kaldırıldı): Internal kipinde kayıt akışının tüm uçları 403 SIGNUP_DISABLED döner.
 */
export function internalSignupLock(_req, res, next) {
  return internalMode()
    ? res.status(403).json({ status: "Self sign-up is disabled", code: "SIGNUP_DISABLED" })
    : next();
}

/** pm2 köprüsü yapılandırılmış mı (panel yalnız bunu görür; adres/jeton asla dışarı çıkmaz). */
export const internalPm2Enabled = (env = process.env) => pm2Hosts(env).length > 0;

/** E-posta bağlantılarının işaret edeceği panel adresi. */
export const internalPanelOrigin = (env = process.env) =>
  String(env.PANEL_URL || String(env.CORS_ORIGIN || "").split(",")[0].trim() || "http://localhost:5173")
    .trim().replace(/\/+$/, "");

/** Yönetici açımlı hesaplarda e-posta verilmezse yazılan, yönlendirilemeyen adres. */
export const SYNTHETIC_EMAIL_DOMAIN = "users.invalid";
export const isUndeliverableAddress = (address) => /@[^@\s]+\.invalid$/i.test(String(address || "").trim());

/**
 * Giden metinlerde (e-posta konu/gövde/alt bilgi) eski marka adlarını kurulumun adıyla değiştirir.
 * Şablonlar çok dilli ve çok sayıda; son kapı olarak gönderimden hemen önce uygulanır.
 * DeployVera/Veyra/Vera adı ve deployvera.com bağlantıları Internal kurulumunda hiçbir kullanıcı metninde kalmaz.
 */
export function internalBrandText(value, { brand = internalBrandName(), origin = internalPanelOrigin() } = {}) {
  if (typeof value !== "string" || !value) return value;
  const host = origin.replace(/^https?:\/\//i, "");
  return value
    .replace(/https?:\/\/(?:[a-z0-9-]+\.)*deployvera\.com/gi, origin)
    .replace(/(?:[a-z0-9-]+\.)*deployvera\.com/gi, host)
    // Yalnız ürün adları (büyük harfli yazımları) değişir: "veyra-bot" proje adı, vera.yilmaz@… adresi ya da
    // "Vera" kişi adı gibi kullanıcı verisine dokunulmaz.
    .replace(/\bDeploy[Vv]era\b|\bDEPLOYVERA\b|\bVeyra\b|\bVEYRA\b/g, brand);
}

/** Yanıt gövdesinde yalnız bu anahtarların metinleri markalanır; kimlik/alan adı/DNS kaydı gibi işlevsel değerlere dokunulmaz. */
// "detail" ve "log" bilinçli olarak yok: denetim ayrıntısı ve derleme/çalışma günlüğü kullanıcı verisidir.
const BRANDED_RESPONSE_KEYS = new Set(["status", "message", "error", "reason", "title", "description", "hint", "lead"]);

/** Yalnız ileti anahtarlarının DOĞRUDAN metin değerleri markalanır; altlarındaki nesne/dizi içeriği markalanmaz. */
export function internalBrandResponse(body, options, depth = 0) {
  if (!body || typeof body !== "object" || depth > 6) return body;
  if (Array.isArray(body)) return body.map((item) => internalBrandResponse(item, options, depth + 1));
  if (Object.getPrototypeOf(body) !== Object.prototype) return body;
  const out = {};
  for (const [key, value] of Object.entries(body)) {
    out[key] = typeof value === "string"
      ? (BRANDED_RESPONSE_KEYS.has(key) ? internalBrandText(value, options) : value)
      : internalBrandResponse(value, options, depth + 1);
  }
  return out;
}

/** Express ara katmanı: Internal modunda JSON yanıtlarının kullanıcı metinlerini markalar. */
export function internalBrandResponseMiddleware(req, res, next) {
  if (!internalMode()) return next();
  const sendJson = res.json.bind(res);
  const options = { brand: internalBrandName(), origin: internalPanelOrigin() };
  res.json = (body) => sendJson(internalBrandResponse(body, options));
  return next();
}

/** Veyra / yapay zekâ asistanı yolları Internal kurulumunda yoktur. İstek yolu `/api` önekiyle gelir. */
const INTERNAL_VEYRA_PATH = /^\/api\/(?:assistant|veyra|admin\/veyra)(?:\/|$)/;
export const isInternalVeyraPath = (path) => INTERNAL_VEYRA_PATH.test(String(path || ""));
export function internalVeyraBlockMiddleware(req, res, next) {
  return internalMode() && isInternalVeyraPath(req.path)
    ? res.status(404).json({ status: "Not found" })
    : next();
}
