/**
 * index.js için ince bağlantı katmanı: Redis/DB bağımlılıklarını tembel yükler, hata durumunda fail-open.
 * Ödeme sağlayıcısı/fiyat mantığı değişmez; yalnız mevcut akışın önüne koruma konur.
 */
import { paymentAttemptGuard, recordPaymentFailure, recordSignup, shouldBlockOutbound } from "./limiters.js";

const lazy = async () => ({
  redis: (await import("../../config/redis.js")).default,
  sql: (await import("../../config/db.js")).default,
  rate: await import("../rate-limit.js"),
});

/** /invoices/:id/pay ve /payments/paddle/checkout önüne: geçici blok varsa 429 (genel mesaj). */
export const paymentGuard = async (req, res, next) => {
  try {
    const { redis, rate } = await lazy();
    return paymentAttemptGuard({ redis, clientIp: rate.clientIp, onBlocked: async ({ userId }) => {
      const { default: sql } = await import("../../config/db.js");
      await sql`SELECT * FROM abuse_signal_record('PAYMENT', 'CARD_TESTING_BLOCK', 'quarantine', 70, 'UNDETERMINED',
        'PAYMENT_TEMP_BLOCK', ${userId ?? null}::uuid, NULL, '{"signal":"payment-block-hit"}'::jsonb)`;
    } })(req, res, next);
  } catch { return next(); }
};

/** Başarısız ödeme sonucunda çağır (iyzico callback / sağlayıcı hatası). Hata yutulur. */
export async function onPaymentFailed({ userId, ip, cardRef = null }) {
  try {
    const { redis, sql } = await lazy();
    const verdict = await recordPaymentFailure({ redis, userId, ip, cardRef });
    if (verdict.block) {
      await sql`SELECT * FROM abuse_signal_record('PAYMENT', 'CARD_TESTING', 'quarantine', 80, 'UNDETERMINED', 'PAYMENT_TEMP_BLOCK',
        ${userId ?? null}::uuid, NULL, ${JSON.stringify({ reasons: verdict.reasons })}::text::jsonb)`;
    }
    return verdict;
  } catch { return null; }
}

/** Kayıt sonrası: örüntü varsa ücretsiz plan admin onayına düşer (hesap silinmez/askıya alınmaz). */
export async function onSignup({ userId, email, ip }) {
  try {
    const { redis, sql } = await lazy();
    const { isDisposableEmail } = await import("../trial.js");
    const verdict = await recordSignup({ redis, email, ip, isDisposable: isDisposableEmail });
    if (verdict.level && userId) {
      await sql`SELECT * FROM abuse_signal_record('SIGNUP', ${verdict.restrictFreePlan ? "MULTI_ACCOUNT_FREE_ABUSE" : "SIGNUP_WEAK_SIGNAL"},
        ${verdict.level}, ${verdict.restrictFreePlan ? 65 : 30}, 'UNDETERMINED',
        ${verdict.restrictFreePlan ? "FREE_PLAN_RESTRICTED" : "WARN_ONLY"}, ${userId}::uuid, NULL,
        ${JSON.stringify({ reasons: verdict.reasons })}::text::jsonb)`;
    }
    return verdict;
  } catch { return null; }
}

/** /services/free önüne: kısıtlı hesapta ücretsiz plan açılmaz, nötr mesajla admin incelemesine düşer. */
export async function freePlanGuard(req, res, next) {
  try {
    const { sql } = await lazy();
    const [row] = await sql`SELECT abuse_free_plan_restricted(${req.user.id}::uuid) AS restricted`;
    if (row?.restricted) {
      return res.status(403).json({
        status: "Ücretsiz plan talebiniz inceleniyor. Destek ekibimiz en kısa sürede dönüş yapacaktır.",
        code: "FREE_PLAN_UNDER_REVIEW",
      });
    }
  } catch { /* fail-open */ }
  return next();
}

/** SMS/OTP/e-posta gönderiminden önce: hedef/IP başına bombalama eşiği aşıldıysa true (çağıran sessizce göndermez). */
export async function outboundBlocked({ channel, ip, target }) {
  try { const { redis } = await lazy(); return await shouldBlockOutbound({ redis, channel, ip, target }); } catch { return false; }
}
