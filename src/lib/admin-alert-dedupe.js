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

export const alertDedupeKey = (code, serviceId) =>

const local = new Map();

/**
 * true: gönder (ilk görülme); false: pencere içinde zaten gönderildi.
 * Redis kullanılamazsa süreç içi Map'e düşer (yine de e-posta fırtınasını keser).
 */
export async function shouldSendAdminAlert(redis, code, serviceId, { now = Date.now } = {}) {
  const key = alertDedupeKey(code, serviceId);
  try {
  } catch {
    const at = now();
    const last = local.get(key);
    local.set(key, at);
    return true;
  }
}
