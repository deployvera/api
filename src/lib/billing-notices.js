import sql from "../config/db.js";
import { internalMode } from "./internal-mode.js";
import { isPaddleConfigured } from "./paddle.js";
import {
  isRecipientSuppressed,
  recordSuppressedSkip,
  sendAdminBillingEventMail,
  sendBillingRecoveryMail,
} from "./mailer.js";

/**
 * Faturalama iletişimi (db/238): (1) sahibe para hareketi e-postaları, (2) müşteriye ödeme kurtarma e-postaları.
 *
 * Tasarım:
 *  - Her e-posta `billing_notices` defterinde bir `dedupe_key` taşır ("inv:<fatura>:<OLAY>"); talep (`billing_notice_claim`)
 *    atomiktir, bu yüzden webhook tekrarı, eşzamanlı döngü ya da iki örnek aynı olayı iki kez GÖNDEREMEZ.
 *  - Olaylar HER ÖDEME YOLUNDAN bağımsız olarak veritabanı durumundan bulunur (`billing_owner_events_due`): fatura PAID olduysa
 *    (Paddle, yönetici onayı, ücretsiz/%100 indirim, iyzico, gelecekteki sağlayıcı) bir sonraki faturalama turu (dakikada bir)
 *    sahibe bildirir. `notifyInvoiceEvent(invoiceId)` yalnızca gecikmeyi kısaltan isteğe bağlı bir kancadır.
 *  - Örnek Workspace'de hiçbir şey çalışmaz (para yok); sandbox faturaları sahibe "[TEST]" önekiyle gider, müşteriye hiç gitmez.
 *  - Kurtarma e-postaları email_outbox üzerinden gider (başarısızlıkta yeniden dener) ve fatura PAID/CANCELLED olunca ya da
 *    hesap askıya alınınca/silinince durur (hem aday seçiminde hem gönderim anında yeniden doğrulanır).
 *
 * Ayarlar (hepsi isteğe bağlı):
 *   BILLING_OWNER_MAILS_ENABLED=false          sahibe e-postalar kapalı
 *   BILLING_OWNER_ABANDON_MINUTES=30           ilk sipariş bu kadar dakikadır ödenmediyse "ödeme tamamlanmadı" bildirimi
 *   BILLING_RECOVERY_MAILS_ENABLED=false       müşteri kurtarma e-postaları kapalı
 *   BILLING_RECOVERY_INITIAL_MINUTES=60,1440,2400   ilk sipariş aşamaları (fatura yaşı, dakika); en çok 3 değer
 *   BILLING_RECOVERY_MIN_GAP_MINUTES=240       aynı faturaya iki kurtarma e-postası arası en az süre
 *   BILLING_RENEWAL_HELPER_MAIL_ENABLED=false  "yenileme ödemen alınamadı" yardım e-postası kapalı
 * Sahibin adresi: ADMIN_NOTIFICATION_EMAIL (mailer.js; kodda sabit adres yok).
 */

const parseMinutes = (value, fallback) => {
  const parsed = String(value ?? "").split(",").map((v) => Math.floor(Number(v.trim()))).filter((n) => Number.isFinite(n) && n > 0);
  const list = [...new Set(parsed)].sort((a, b) => a - b).slice(0, 3);
  return list.length ? list : fallback;
};

export function billingNoticeConfig(env = process.env) {
  const internal = env.INTERNAL_MODE === "true";
  const int = (v, d, min = 1) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= min ? n : d; };
  return {
    ownerEnabled: !internal && String(env.BILLING_OWNER_MAILS_ENABLED ?? "true").toLowerCase() !== "false",
    recoveryEnabled: !internal && String(env.BILLING_RECOVERY_MAILS_ENABLED ?? "true").toLowerCase() !== "false",
    renewalHelper: String(env.BILLING_RENEWAL_HELPER_MAIL_ENABLED ?? "true").toLowerCase() !== "false",
    abandonMinutes: int(env.BILLING_OWNER_ABANDON_MINUTES, 30),
    initialMinutes: parseMinutes(env.BILLING_RECOVERY_INITIAL_MINUTES, [60, 1440, 2400]),
    minGapMinutes: int(env.BILLING_RECOVERY_MIN_GAP_MINUTES, 240, 0),
    // Müşteriye "kartla öde" ancak ödeme ekranı gerçekten kart sunuyorsa söylenir: ödeme sayfasıyla aynı kaynak (Paddle yapılandırılmış:
    // /payments/paddle/config'in kullandığı koşul) ya da iyzico (IYZICO_ENABLED). PAYMENTS_ENABLED bilerek yok: panelde eski kart sayfası
    // API değil VITE_CARD_PAYMENTS_ENABLED derleme bayrağına bağlıdır, API tarafındaki bir bayrak kartın görünür olduğunu göstermez.
    cardEnabled: isPaddleConfigured(env) || env.IYZICO_ENABLED === "true",
  };
}

const OWNER_CLAIM_LIMIT = 20;
const RECOVERY_CLAIM_LIMIT = 10;

/** "Sağlayıcı" satırı: ödenmişse ödeme kaydından, değilse hizmetin sağlayıcısından. Sağlayıcı varsayılanı (MANUAL) müşteriye havale sunulduğu anlamına gelmez: ödeme henüz başlamadı. */
export function providerLabel(ctx) {
  if (ctx.is_free_discount || (ctx.status === "PAID" && Number(ctx.total) <= 0)) return "Ücretsiz / %100 indirim";
  const provider = String(ctx.pay_provider ?? "").toLowerCase();
  const method = String(ctx.pay_method ?? "").toUpperCase();
  if (ctx.status === "PAID") {
    if (provider === "paddle") return "Paddle (kart/PayPal)";
    if (provider === "iyzico") return "iyzico (kart)";
    if (provider === "admin_manual" || method === "BANK_TRANSFER") return "Havale/EFT (yönetici onayı)";
    if (provider === "auto") return "Otomatik (ücretsiz / yönetici hesabı)";
    return [ctx.pay_provider, ctx.pay_method].filter(Boolean).join(" · ") || "Manuel";
  }
  const service = String(ctx.service_provider ?? "").toUpperCase();
  return service === "PADDLE" ? "Paddle" : service === "IYZICO" ? "iyzico" : "Henüz seçilmedi (ödeme bekleniyor)";
}

const safeCall = async (fn, logger, label) => {
  try { return await fn(); } catch (error) { logger.warn(`[billing-notices] ${label}: ${error.message}`); return null; }
};

/**
 * Sahibe para hareketi e-postalarını gönderir. `invoiceId` verilirse yalnız o fatura taranır (kanca); aksi halde
 * faturalama turunun süpürmesidir. Çağrı idempotenttir: aynı (fatura, olay) için en çok bir e-posta gider.
 */
export async function deliverOwnerBillingEvents({
  db = sql, send = sendAdminBillingEventMail, config = billingNoticeConfig(), invoiceId = null,
  limit = OWNER_CLAIM_LIMIT, logger = console,
} = {}) {
  if (!config.ownerEnabled || internalMode()) return { due: 0, sent: 0 };
  const due = await db`SELECT * FROM billing_owner_events_due(${limit}, ${config.abandonMinutes}, ${invoiceId}::uuid)`;
  let sent = 0;
  for (const row of due) {
    const [{ won }] = await db`SELECT billing_notice_claim(${row.out_dedupe_key}, ${row.out_invoice_id}::uuid, 'OWNER', ${row.out_notice}) AS won`;
    if (!won) continue;
    let outcome = "FAILED";
    try {
      const [ctx] = await db`SELECT * FROM billing_notice_context(${row.out_invoice_id}::uuid)`;
      // Gönderim anında yeniden doğrula: durum bu arada değiştiyse (ör. ödendi, iptal edildi) eski olay gönderilmez. 0 tutarlı fatura hiç bildirilmez.
      const stale = !ctx || Number(ctx.total) === 0
        || (row.out_notice === "OWNER_PAID" && ctx.status !== "PAID")
        || (row.out_notice === "OWNER_FAILED" && ctx.status !== "UNPAID");
      if (stale) {
        outcome = "SKIPPED_STATE";
      } else {
        const res = await send({ event: row.out_notice, ctx: { ...ctx, provider_label: providerLabel(ctx) } });
        if (res?.delivered) { outcome = "SENT"; sent += 1; }
      }
    } catch (error) {
      logger.warn(`[billing-notices] sahip bildirimi gönderilemedi (${row.out_notice}): ${error.message}`);
    }
    await safeCall(() => db`SELECT billing_notice_finish(${row.out_dedupe_key}, ${outcome})`, logger, "sonuç kaydedilemedi");
  }
  return { due: due.length, sent };
}

/**
 * Faturası olmayan ödeme sorunları (ör. Paddle "ödeme başarısız" / past_due webhook'u) için sahibe bildirim.
 * `dedupeKey` olay kimliğini taşır (ör. "paddle:evt_01…") ve webhook tekrarını tekrar göndermez.
 */
export async function notifyOwnerPaymentProblem({
  db = sql, send = sendAdminBillingEventMail, config = billingNoticeConfig(), logger = console,
  dedupeKey, userId = null, paddleCustomerId = null, amount = null, currency = null, reason = "", sandbox = false, provider = "Paddle",
} = {}) {
  if (!config.ownerEnabled || internalMode() || !dedupeKey) return { sent: false };
  const key = `problem:${String(dedupeKey).slice(0, 120)}`;
  const [{ won }] = await db`SELECT billing_notice_claim(${key}, ${null}::uuid, 'OWNER', 'PAYMENT_FAILED') AS won`;
  if (!won) return { sent: false, duplicate: true };
  let outcome = "FAILED";
  try {
    const [user] = await db`SELECT * FROM billing_notice_user_context(${userId}::uuid, ${paddleCustomerId})`;
    const res = await send({
      event: "PAYMENT_FAILED",
      ctx: {
        user_id: user?.user_id ?? null, email: user?.email ?? "bilinmiyor", total: amount, currency: currency ?? null,
        is_sandbox: sandbox, provider_label: provider, reason,
      },
    });
    if (res?.delivered) outcome = "SENT";
  } catch (error) {
    logger.warn(`[billing-notices] ödeme sorunu bildirimi gönderilemedi: ${error.message}`);
  }
  await safeCall(() => db`SELECT billing_notice_finish(${key}, ${outcome})`, logger, "sonuç kaydedilemedi");
  return { sent: outcome === "SENT" };
}

/** Kanca: ödeme/sipariş yolu fatura durumunu değiştirdikten sonra çağırır. Hata fırlatmaz, beklenmez (fire-and-forget). */
export function notifyInvoiceEvent(invoiceId, deps = {}) {
  if (!invoiceId) return Promise.resolve({ due: 0, sent: 0 });
  return deliverOwnerBillingEvents({ ...deps, invoiceId, limit: 5 }).catch((error) => {
    (deps.logger ?? console).warn(`[billing-notices] kanca başarısız: ${error.message}`);
    return { due: 0, sent: 0 };
  });
}

/**
 * Müşteri kurtarma e-postalarını gönderir (faturalama turunda). Aşamalar ve süreler ayarlanabilir (billingNoticeConfig).
 * Sonuçlar: SENT | OUTBOX_RETRY (SMTP hatası; email_outbox yeniden dener) | SKIPPED_SUPPRESSED | SKIPPED_STATE | SKIPPED_NOT_DELIVERABLE.
 */
export async function deliverRecoveryMails({
  db = sql, send = sendBillingRecoveryMail, config = billingNoticeConfig(), isSuppressed = isRecipientSuppressed,
  logger = console,
} = {}) {
  if (!config.recoveryEnabled || internalMode()) return { claimed: 0, sent: 0 };
  const minutes = `{${config.initialMinutes.join(",")}}`;
  const picked = await db`
    SELECT * FROM billing_recovery_claim(${RECOVERY_CLAIM_LIMIT}, ${minutes}::integer[], ${config.minGapMinutes}, ${config.renewalHelper})`;
  let sent = 0;
  for (const row of picked) {
    const key = `inv:${row.out_invoice_id}:${row.out_notice}`;
    let outcome = "OUTBOX_RETRY";
    try {
      const [ctx] = await db`SELECT * FROM billing_notice_context(${row.out_invoice_id}::uuid)`;
      // Gönderim anında yeniden doğrula: ödendi/iptal edildi/hesap askıda ya da silinmişse durur.
      const stale = !ctx || ctx.status !== "UNPAID" || ctx.user_status !== "ACTIVE" || ctx.is_sandbox
        || ["SUSPENDED", "CANCELLED", "TERMINATED"].includes(ctx.service_status) || Number(ctx.total) <= 0;
      if (stale) {
        outcome = "SKIPPED_STATE";
      } else if (!(await recoveryStillEligible(ctx.invoice_id, row.out_notice, { db, config }))) {
        outcome = "SKIPPED_STATE";
      } else if (await isSuppressed(ctx.email)) {
        recordSuppressedSkip("billing_recovery", ctx.email, { userId: ctx.user_id, context: { invoiceId: ctx.invoice_id, stage: row.out_notice } });
        outcome = "SKIPPED_SUPPRESSED";
      } else {
        const res = await send({
          userId: ctx.user_id, to: ctx.email, name: ctx.name, lang: ctx.language, notice: row.out_notice,
          invoice: { ...ctx, id: ctx.invoice_id }, cardEnabled: config.cardEnabled,
        });
        if (res?.delivered) { outcome = "SENT"; sent += 1; } else outcome = "SKIPPED_NOT_DELIVERABLE";
      }
    } catch (error) {
      // sendTracked hatayı email_outbox'a FAILED yazdı; yeniden deneme oradan yürür (çifte gönderim olmaması için burada tekrar denenmez).
      logger.warn(`[billing-notices] kurtarma e-postası gönderilemedi (${row.out_notice}): ${error.code || error.message}`);
    }
    await safeCall(() => db`SELECT billing_notice_finish(${key}, ${outcome})`, logger, "sonuç kaydedilemedi");
  }
  return { claimed: picked.length, sent };
}

/**
 * Gönderim/yeniden deneme anındaki uygunluk: billing_recovery_claim ile aynı SQL kuralları (hizmet durumu, sandbox, tutar > 0,
 * vade geçmemiş, bastırma, bülten çıkışı, yenileme yardımı koşulları) + Internal ve ayar kapıları. Askıya alma faturayı UNPAID bıraktığından
 * yalnız "UNPAID ve hesap ACTIVE" denetimi eski bir yeniden denemeyi askıdaki siparişe gönderirdi.
 */
export async function recoveryStillEligible(invoiceId, notice, { db = sql, config = billingNoticeConfig() } = {}) {
  if (!config.recoveryEnabled || internalMode() || !invoiceId) return false;
  if (notice === "RENEWAL_HELPER" && !config.renewalHelper) return false;
  const [row] = await db`SELECT billing_recovery_eligible(${invoiceId}::uuid, ${notice}, ${config.renewalHelper}) AS ok`;
  return row?.ok === true;
}

/** email-outbox-retry için: bir kurtarma e-postasını güncel veriden yeniden üretip gönderir (aşama satır bağlamından gelir). */
export async function resendRecoveryMail({ to, invoice, outbox = {}, context = {}, db = sql, send = sendBillingRecoveryMail, config = billingNoticeConfig() }) {
  const notice = String(context.stage ?? "");
  if (!/^(RECOVERY_INITIAL_[1-3]|RENEWAL_HELPER)$/.test(notice)) return { delivered: false };
  if (!(await recoveryStillEligible(invoice.id, notice, { db, config }))) return { delivered: false };
  const [ctx] = await db`SELECT * FROM billing_notice_context(${invoice.id}::uuid)`;
  if (!ctx || ctx.status !== "UNPAID" || ctx.user_status !== "ACTIVE") return { delivered: false };
  return send({
    userId: ctx.user_id, to: to ?? ctx.email, name: ctx.name, lang: ctx.language, notice,
    invoice: { ...ctx, id: ctx.invoice_id }, cardEnabled: config.cardEnabled, outbox,
  });
}
