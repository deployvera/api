import sql from "../config/db.js";
import { applySubscriptionDiscount, isPaddleConfigured, PaddleError } from "./paddle.js";

export class RetentionOfferError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * İptalde "kal" teklifi ayarları. Indirim Paddle'da bir kez oluşturulur (scripts/ops/create-retention-discount.mjs),
 * kimliği PADDLE_RETENTION_DISCOUNT_ID'de durur; kimlik yoksa teklif hiç sunulmaz.
 * Yüzde ve dönem yalnız gösterim içindir: gerçek tutarı Paddle'daki indirim belirler.
 */
export function retentionOfferConfig(env = process.env) {
  const discountId = String(env.PADDLE_RETENTION_DISCOUNT_ID ?? "").trim();
  const percent = Number(env.PADDLE_RETENTION_PERCENT ?? 10);
  const intervals = Number(env.PADDLE_RETENTION_INTERVALS ?? 3);
  const valid = /^dsc_[a-z0-9]+$/.test(discountId)
    && Number.isFinite(percent) && percent > 0 && percent < 100
    && Number.isInteger(intervals) && intervals >= 1;
  return valid ? { discountId, percent, intervals } : null;
}

const NOT_AVAILABLE = { available: false };

/** Teklif bu hizmet ve müşteri için sunulabilir mi? Sandbox, iptali zaten planlı, Paddle'sız ve daha önce kullanılmış durumlar elenir. */
export async function retentionOfferFor(service, userId, { env = process.env, db = sql } = {}) {
  const config = retentionOfferConfig(env);
  if (!config || !isPaddleConfigured(env)) return NOT_AVAILABLE;
  if (!service || service.status !== "ACTIVE" || service.is_sandbox) return NOT_AVAILABLE;
  if (!service.paddle_subscription_id || service.cancel_scheduled_at) return NOT_AVAILABLE;
  const [row] = await db`SELECT retention_offer_used(${userId}::uuid) AS used`;
  if (row?.used) return NOT_AVAILABLE;
  return { available: true, percent: config.percent, intervals: config.intervals };
}

/**
 * Teklifi kabul eder: hak önce ayrılır (çift tıklama güvenli), sonra Paddle'da indirim bir sonraki dönemden başlayarak
 * uygulanır; Paddle hata verirse hak geri bırakılır ve müşteri tekrar deneyebilir.
 */
export async function acceptRetentionOffer(service, userId, { env = process.env, db = sql, apply = applySubscriptionDiscount } = {}) {
  const offer = await retentionOfferFor(service, userId, { env, db });
  if (!offer.available) throw new RetentionOfferError("RETENTION_OFFER_UNAVAILABLE", "Bu teklif şu an sunulamıyor");
  const config = retentionOfferConfig(env);
  const [claim] = await db`
    SELECT retention_offer_claim(${userId}::uuid, ${service.id}::uuid, ${service.paddle_subscription_id}, ${config.discountId}, ${config.percent}, ${config.intervals}) AS claimed
  `;
  if (!claim?.claimed) throw new RetentionOfferError("RETENTION_OFFER_UNAVAILABLE", "Bu teklif şu an sunulamıyor");
  try {
    await apply(service.paddle_subscription_id, config.discountId, { env });
  } catch (error) {
    await db`SELECT retention_offer_release(${userId}::uuid)`.catch(() => {});
    if (error instanceof PaddleError) throw error;
    throw error;
  }
  await db`SELECT retention_offer_confirm(${userId}::uuid)`;
  return { applied: true, percent: config.percent, intervals: config.intervals };
}
