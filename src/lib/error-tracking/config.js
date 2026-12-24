/**
 * Hata takibi (GlitchTip, arka planda) ayarları ve plan sabitleri: tek yer.
 * Müşteri GlitchTip'e giriş yapmaz; API bir bot kullanıcıyla GlitchTip'i yönetir.
 * Bu modül kendi hata olaylarımızı gönderen src/lib/glitchtip/ (GLITCHTIP_DSN) ile KARIŞTIRILMAZ.
 */

/** Saatte kabul edilen en çok olay (proje anahtarı hız sınırı). Deneme dönemi (is_trial) her zaman basic ile aynıdır. */
export const PLAN_INGEST_LIMITS = Object.freeze({
  trial: 1000,
  "container-basic": 1000,
  "container-standard": 5000,
  "container-pro": 20000,
});
export const DEFAULT_INGEST_LIMIT = 1000;
export const INGEST_WINDOW_SECONDS = 3600;
/** GlitchTip sunucu ayarı (bilgi amaçlı sabit; panelde gösterilir). */
export const RETENTION_DAYS = 30;
/** Uygun olmayan (askıdaki) hata takibi organizasyonu bu süre sonra silinir. */
export const SUSPENDED_DELETE_AFTER_DAYS = 30;
export const GLITCHTIP_TIMEOUT_MS = 8000;
export const DEFAULT_PUBLIC_HOST = "glitchtip.deployvera.com";
export const DEFAULT_ALERT_WEBHOOK_BASE = "https://api.deployvera.com";

export function ingestLimitFor(service) {
  const key = service?.is_trial ? "trial" : String(service?.plan_id ?? "");
  const count = PLAN_INGEST_LIMITS[key] ?? DEFAULT_INGEST_LIMIT;
  return { count, windowSeconds: INGEST_WINDOW_SECONDS };
}

const isLoopback = (host) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);

/**
 * GLITCHTIP_ADMIN_URL, GLITCHTIP_BOT_TOKEN ve GLITCHTIP_ALERT_WEBHOOK_TOKEN'ın üçü de yoksa özellik KAPALIDIR
 * (uçlar 503 ERROR_TRACKING_UNAVAILABLE döner, başka hiçbir davranış değişmez).
 * Yönetim adresi https olmalı (yalnız loopback'te http, testler için). Token bu nesne dışına çıkmamalı / loglanmamalı.
 */
export function errorTrackingConfig(env = process.env) {
  const adminUrl = String(env.GLITCHTIP_ADMIN_URL ?? "").trim().replace(/\/+$/, "");
  const botToken = String(env.GLITCHTIP_BOT_TOKEN ?? "").trim();
  const webhookToken = String(env.GLITCHTIP_ALERT_WEBHOOK_TOKEN ?? "").trim();
  const off = { enabled: false };
  if (!adminUrl || !botToken || webhookToken.length < 16) return off;
  let url;
  try { url = new URL(adminUrl); } catch { return off; }
  if (!(url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname)))) return off;
  if (url.username || url.password) return off;
  const publicHost = String(env.GLITCHTIP_PUBLIC_HOST ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "") || DEFAULT_PUBLIC_HOST;
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(publicHost)) return off;
  const webhookBase = String(env.GLITCHTIP_ALERT_WEBHOOK_BASE_URL ?? "").trim().replace(/\/+$/, "") || DEFAULT_ALERT_WEBHOOK_BASE;
  return { enabled: true, adminUrl, botToken, webhookToken, publicHost, webhookBase };
}

export function buildDsn(config, keyPublic, projectId) {
  return `https://${keyPublic}@${config.publicHost}/${projectId}`;
}

export function shortServiceId(serviceId) {
  return String(serviceId).replace(/-/g, "").slice(0, 8).toLowerCase();
}
