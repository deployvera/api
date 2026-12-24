import { isTransientCoolifyError } from "./coolify.js";

/** Müşteriye "tekrar deneyin" denecek en kısa/en uzun bekleme (sn). */
const MIN_RETRY_AFTER = 5;
const MAX_RETRY_AFTER = 60;

/**
 * Coolify hatasının HTTP karşılığı. Yavaş/ulaşılamayan Coolify (ağ, zaman aşımı,
 * 429, 502-504, devre kesici) kalıcı bir arıza değil geçici yüktür: 503 + Retry-After
 * ile dostça "birazdan tekrar deneyin" döner. Diğer sağlayıcı hataları 502 kalır.
 */
export function coolifyErrorResponse(error, { unavailableCode = "DEPLOY_ENGINE_UNAVAILABLE", unavailableStatus = "VeraCore deployment engine unavailable" } = {}) {
  if (isTransientCoolifyError(error)) {
    const hinted = Number(error.retryAfterSeconds);
    const retryAfterSeconds = Math.min(MAX_RETRY_AFTER, Math.max(MIN_RETRY_AFTER, Number.isFinite(hinted) && hinted > 0 ? Math.ceil(hinted) : 10));
    return {
      status: 503,
      headers: { "Retry-After": String(retryAfterSeconds) },
      body: {
        status: "Dağıtım motoru (VeraCore) şu an yoğun, birkaç saniye sonra tekrar deneyin",
        code: unavailableCode,
        transient: true,
        retryAfterSeconds,
      },
    };
  }
  return { status: 502, headers: {}, body: { status: unavailableStatus, code: unavailableCode } };
}
