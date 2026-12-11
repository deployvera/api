import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { runExclusiveTick } from "./tick-lock.js";
import emailOutbox, {
  createEmailOutbox, MAX_ATTEMPTS, NON_DELIVERY_CODES, RETRYABLE_KINDS, isFailureSpike, isRetryable,
} from "./email-outbox.js";
import {
  isRecipientSuppressed, sendAdminOperationalErrorMail, sendOverdueMail, sendSuspendedMail,
} from "./mailer.js";

/*
 * Başarısız e-postaların yeniden denemesi ve hata artışı uyarısı.
 *
 * Gövde saklanmadığı için yalnız içeriği durumdan yeniden üretilebilen türler denenir
 * (şimdilik vadesi geçmiş / askıya alma fatura bildirimleri). OTP, şifre sıfırlama ve
 * bülten onayı gibi süresi dolan kod/bağlantı içeren türlerde YENİDEN DENEME YOKTUR.
 * Bekleme üstel (5 dk, 20 dk); en çok MAX_ATTEMPTS deneme. Mevcut tick-lock mimarisi
 * çok replikada turu tek örneğe verir.
 */

export const RETRY_INTERVAL_MS = 5 * 60 * 1000;
const LEASE_MINUTES = 15;
const SPIKE_ALERT_TTL_SECONDS = 3600;

const FAILURE_SENDERS = {
  invoice_overdue: sendOverdueMail,
  invoice_suspended: sendSuspendedMail,
  // Ödeme kurtarma e-postası (db/238): aşama satır bağlamından gelir; fatura ödendi/iptal edildiyse yukarıdaki UNPAID kapısı durdurur.
  billing_recovery: async (args) => (await import("./billing-notices.js")).resendRecoveryMail(args),
};

/** Yeniden denenebilir bir satırı sunucudaki güncel veriden yeniden üretip gönderir. */
export async function retryRow(row, {
  db = sql,
  // Fatura ve Redis modülleri tembel yüklenir: içe aktarma yan etkisiz kalır (testler, MCP).
  getInvoice = async (userId, invoiceId) => (await import("./invoices.js")).findInvoice(userId, invoiceId),
  isSuppressed = isRecipientSuppressed,
  senders = FAILURE_SENDERS,
  // Yalnız billing_recovery: gönderim anındaki uygunluk (hizmet askıda mı, vade geçti mi, bastırma, sandbox, Internal...) ana seçimle aynı kurallardır.
  recoveryEligible = async (invoiceId, notice) => (await import("./billing-notices.js")).recoveryStillEligible(invoiceId, notice, { db }),
  userEmail = async (userId) => (await withUser(userId, (tx) => tx`SELECT email FROM users`))[0]?.email,
} = {}) {
  const send = senders[row.kind];
  const context = row.context && typeof row.context === "object" ? row.context : {};
  const retire = (code) => db`
    UPDATE email_outbox SET attempts = GREATEST(attempts, ${MAX_ATTEMPTS}::int), next_retry_at = NULL,
           error_code = ${code}, last_attempt_at = now() WHERE id = ${row.id}`;

  if (!send || !row.user_id || !context.invoiceId) {
    await retire("RETRY_NOT_APPLICABLE");
    return { id: row.id, outcome: "NOT_APPLICABLE" };
  }
  const email = await userEmail(row.user_id);
  const invoice = email ? await getInvoice(row.user_id, context.invoiceId) : null;
  // Fatura bu arada ödendi/iptal edildiyse "ödenmedi" bildirimi artık yanlış olur.
  if (!email || !invoice || invoice.status !== "UNPAID") {
    await retire("RETRY_NOT_APPLICABLE");
    return { id: row.id, outcome: "NOT_APPLICABLE" };
  }
  // Askıya alma faturayı UNPAID bırakır; bu yüzden "UNPAID" tek başına yetmez: kurtarma e-postası askıdaki/süresi geçmiş siparişe gitmez.
  if (row.kind === "billing_recovery" && !(await recoveryEligible(context.invoiceId, String(context.stage ?? "")))) {
    await retire("RETRY_NOT_APPLICABLE");
    return { id: row.id, outcome: "NOT_APPLICABLE" };
  }
  if (await isSuppressed(email)) {
    // Aynı satır SKIPPED_SUPPRESSED olarak kapanır.
    await createEmailOutbox({ db }).recordResult({ kind: row.kind, to: email, retryOf: row.id, code: "MAIL_RECIPIENT_SUPPRESSED" });
    return { id: row.id, outcome: "SKIPPED_SUPPRESSED" };
  }
  try {
    const result = await send({ to: email, invoice, context, outbox: { retryOf: row.id, userId: row.user_id } });
    return { id: row.id, outcome: result?.delivered === true ? "SENT" : "FAILED" };
  } catch {
    // sendTracked sonucu zaten aynı satıra yazdı; hata metni dışarı taşınmaz.
    return { id: row.id, outcome: "FAILED" };
  }
}

/** Zamanı gelen satırları kilitleyip (SKIP LOCKED + kira) sırayla yeniden dener. */
export async function retryDueEmails({ db = sql, limit = 20, ...deps } = {}) {
  const rows = await db.begin(async (tx) => {
    const due = await tx`
      SELECT id, kind, user_id, context FROM email_outbox
       WHERE status = 'FAILED' AND attempts < ${MAX_ATTEMPTS}::int
         AND kind IN ${tx(RETRYABLE_KINDS)}
         AND (error_code IS NULL OR error_code NOT IN ${tx(NON_DELIVERY_CODES)})
         AND next_retry_at IS NOT NULL AND next_retry_at <= now()
       ORDER BY next_retry_at
       LIMIT ${limit}
       FOR UPDATE SKIP LOCKED`;
    if (due.length) {
      // Kira: süreç çökerse satır 15 dk sonra yeniden uygun olur; çifte gönderim olmaz.
      await tx`UPDATE email_outbox SET next_retry_at = now() + ${LEASE_MINUTES}::int * interval '1 minute'
                WHERE id IN ${tx(due.map((row) => row.id))}`;
    }
    return due;
  });
  const summary = { due: rows.length, sent: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    const { outcome } = await retryRow(row, { db, ...deps });
    if (outcome === "SENT") summary.sent += 1;
    else if (outcome === "FAILED") summary.failed += 1;
    else summary.skipped += 1;
  }
  return summary;
}

/** Yönetici "yeniden dene" düğmesi: tek satır, bekleme ve deneme sınırından bağımsız. */
export async function retryOne(id, { db = sql, ...deps } = {}) {
  const [row] = await db`SELECT id, kind, user_id, context, status, error_code FROM email_outbox WHERE id = ${id}`;
  if (!row) return { found: false };
  if (row.status !== "FAILED" || !isRetryable(row.kind, row.error_code)) return { found: true, retryable: false };
  return { found: true, retryable: true, ...(await retryRow(row, { db, ...deps })) };
}

/**
 * Son 60 dakikada hata oranı eşiği aştıysa (>= 5 deneme ve >= %20) tek yönetici uyarısı
 * (saatte en çok bir). Uyarı kaydı yeniden uyarıyı tetiklemesin diye admin_* türleri oranda sayılmaz.
 */
export async function checkFailureSpike({
  outbox = emailOutbox,
  alert = sendAdminOperationalErrorMail,
  redisClient = null,
  windowMinutes = 60,
} = {}) {
  const rate = await outbox.failureRate({ windowMinutes });
  if (!isFailureSpike(rate)) return { spike: false, ...rate, alerted: false };
  let first = true;
  try {
    const client = redisClient ?? (await import("../config/redis.js")).default;
    first = (await client.set("email-outbox:failure-spike", "1", { NX: true, EX: SPIKE_ALERT_TTL_SECONDS })) === "OK";
  } catch {
    first = true;
  }
  if (first) {
    const percent = Math.round((rate.failed / rate.total) * 100);
    await alert({
      code: "EMAIL_FAILURE_SPIKE",
      customerEmail: "platform",
      serviceId: "",
      poolState: "WARNING",
      poolError: `Son ${windowMinutes} dakikada ${rate.failed}/${rate.total} e-posta gonderimi basarisiz (%${percent}).`,
      action: "tiramisu/emails",
    }).catch((error) => console.warn(`[mail-outbox] hata artışı uyarısı gönderilemedi (${error.code || "UNKNOWN"})`));
  }
  return { spike: true, ...rate, alerted: first };
}

let timer = null;
export function scheduleEmailOutboxRetry() {
  if (timer) return timer;
  const run = async () => {
    try {
      const { default: redis } = await import("../config/redis.js");
      await runExclusiveTick(redis, "email-outbox-retry", RETRY_INTERVAL_MS, async () => {
        const retried = await retryDueEmails();
        const spike = await checkFailureSpike();
        if (retried.due || spike.spike) console.log(`[mail-outbox] tur: ${JSON.stringify({ retried, spike: spike.spike, alerted: spike.alerted })}`);
      });
    } catch (error) {
      console.warn(`[mail-outbox] tur başarısız (${error.code || "UNKNOWN"})`);
    }
  };
  timer = setInterval(run, RETRY_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
