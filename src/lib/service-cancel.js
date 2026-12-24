import sql from "../config/db.js";
import { cancelSubscription, isPaddleConfigured, PaddleError } from "./paddle.js";

/** Paddle zaten iptal edilmiş aboneliğe iptal isteğini bu kodla reddeder; yerelde kapatmak güvenlidir. */
const ALREADY_CANCELED = new Set(["subscription_update_when_canceled"]);

/**
 * Hizmetin Paddle aboneliğini iptal eder. Paddle'da açık kalan abonelik kartı çekmeye devam eder ve sonraki ödeme
 * yerelde iptal edilmiş hizmeti yeniden ACTIVE yapar; bu yüzden yerel iptalden ÖNCE Paddle çağrılır, hata olursa fırlatılır.
 *
 *  - ACTIVE hizmet: dönem sonunda iptal (erişim dönem sonuna kadar sürer, yenilenmez) → { scheduled: true, effectiveAt }
 *  - Diğer durum (askıda vb.): hemen iptal → { scheduled: false, canceledAtPaddle: true }, yerel iptal çağıran tarafta yapılır
 *  - Paddle aboneliği yok / sandbox / Paddle kapalı → { scheduled: false, canceledAtPaddle: false }
 */
export async function cancelPaddleSubscriptionForService(service, { env = process.env, db = sql, cancel = cancelSubscription } = {}) {
  const subscriptionId = service?.paddle_subscription_id;
  if (!subscriptionId || service.is_sandbox || !isPaddleConfigured(env)) {
    return { scheduled: false, canceledAtPaddle: false };
  }
  if (service.cancel_scheduled_at) return { scheduled: true, effectiveAt: service.cancel_scheduled_at, alreadyScheduled: true };

  const atPeriodEnd = service.status === "ACTIVE";
  let subscription;
  try {
    subscription = await cancel(subscriptionId, { env, effectiveFrom: atPeriodEnd ? "next_billing_period" : "immediately" });
  } catch (error) {
    if (error instanceof PaddleError && ALREADY_CANCELED.has(error.code)) return { scheduled: false, canceledAtPaddle: true };
    throw error;
  }
  if (!atPeriodEnd) return { scheduled: false, canceledAtPaddle: true };

  const effectiveAt = subscription?.scheduled_change?.effective_at
    ?? subscription?.current_billing_period?.ends_at
    ?? service.period_ends_at
    ?? null;
  // Webhook gelene kadar panelin "yenilenmeyecek" göstermesi için yerelde de işaretle; hata iptali bozmaz.
  await db`SELECT paddle_mark_scheduled_cancel(${subscriptionId}, ${effectiveAt}::timestamptz)`.catch(() => {});
  return { scheduled: true, effectiveAt };
}
