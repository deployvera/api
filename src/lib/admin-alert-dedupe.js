/**
 * Yönetici "API hata kodu oluştu" e-postası tekilleştirme: aynı hata kodu aynı
 * hizmet için 15 dakikada en çok bir kez gönderilir. Sağlayıcı geneli arızalar
 * (Coolify yavaşlığı) tüm hizmetleri etkilediği için yalnız kod başına tek anahtar
 * kullanır; aksi hâlde her müşteri sayfası ayrı e-posta üretiyordu.
 */
export const ALERT_DEDUPE_SECONDS = 15 * 60;
const PLATFORM_WIDE_CODES = new Set([
  "DEPLOY_ENGINE_UNAVAILABLE", "COOLIFY_UNAVAILABLE", "DATABASE_BACKEND_UNAVAILABLE",
]);
const WINDOW_SECONDS_BY_CODE = new Map([
  ["RESOURCE_MONITOR_UNAVAILABLE", 6 * 60 * 60],
]);
export const alertWindowSeconds = (code) => WINDOW_SECONDS_BY_CODE.get(code) ?? ALERT_DEDUPE_SECONDS;

export const alertDedupeKey = (code, serviceId) =>

const local = new Map();

/**
 * true: gönder (ilk görülme); false: pencere içinde zaten gönderildi.
 * Redis kullanılamazsa süreç içi Map'e düşer (yine de e-posta fırtınasını keser).
 */
export async function shouldSendAdminAlert(redis, code, serviceId, { now = Date.now } = {}) {
  const key = alertDedupeKey(code, serviceId);
  const windowSeconds = alertWindowSeconds(code);
  try {
    const result = await redis.set(key, "1", { NX: true, EX: windowSeconds });
  } catch {
    const at = now();
    const last = local.get(key);
    if (last !== undefined && at - last < windowSeconds * 1000) return false;
    local.set(key, at);
    if (local.size > 500) for (const [k, v] of local) if (at - v >= 6 * 60 * 60 * 1000) local.delete(k);
    return true;
  }
}
