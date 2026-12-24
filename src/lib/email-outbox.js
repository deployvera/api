import { createHash } from "node:crypto";
import sql from "../config/db.js";

/*
 * Giden e-posta kayıt defteri (db/170_email_outbox.sql).
 *
 * Her gönderim denemesinin SONUCU yazılır: tür, durum, deneme sayısı, hata kodu.
 * Adres, konu, gövde, OTP, bağlantı ve SMTP tanılama metni asla yazılmaz; yalnız
 * normalize adresin SHA-256 özeti (email_suppressions ile aynı) ve alan adı tutulur.
 * Yazma "ateşle ve unut"tur: kayıt başarısızlığı e-posta akışını ASLA bozmaz veya yavaşlatmaz.
 */

export const OUTBOX_STATUS = Object.freeze({
  QUEUED: "QUEUED",
  SENT: "SENT",
  FAILED: "FAILED",
  SKIPPED_SUPPRESSED: "SKIPPED_SUPPRESSED",
});

export const MAX_ATTEMPTS = 3;
/** İlk deneme başarısız olunca 5 dk, ikincide 20 dk bekle (üstel, çarpan 4). */
export const RETRY_BASE_MS = 5 * 60 * 1000;
export const RETRY_FACTOR = 4;

/** Yapılandırma/izin listesi kaynaklı "gönderilmedi" kayıtları yeniden denenmez ve hata oranına girmez. */
export const NON_DELIVERY_CODES = Object.freeze(["MAIL_NOT_CONFIGURED", "MAIL_DOMAIN_NOT_ALLOWED"]);

/** Süresi dolan kod/bağlantı içeren türler ASLA yeniden denenmez (yeni kod zaten istenir). */
export const NEVER_RETRY_KINDS = Object.freeze(["otp", "password_reset", "newsletter_confirm"]);

export function backoffMs(attempts) {
  return RETRY_BASE_MS * RETRY_FACTOR ** Math.max(0, attempts - 1);
}

function normalize(address) {
  return String(address ?? "").trim().toLowerCase();
}

export function recipientHash(address) {
  return createHash("sha256").update(normalize(address)).digest("hex");
}

export function recipientDomain(address) {
  const domain = normalize(address).split("@")[1] || "unknown";
  return domain.replace(/[^a-z0-9.-]/g, "").slice(0, 253) || "unknown";
}

/** Konsol günlüğü için adres yerine kısa özet. */
export function maskRecipient(address) {
  return `h:${recipientHash(address).slice(0, 12)}`;
}

/**
 * Hata nesnesinden SABİT bir kod üretir. Hata MESAJI hiç kullanılmaz: SMTP yanıtları
 * alıcı adresini veya sunucu ayrıntısını içerebilir.
 */
export function errorCodeFor(error) {
  if (!error) return "UNKNOWN";
  const code = String(error.code ?? "").toUpperCase();
  if (/^[A-Z0-9_]{2,40}$/.test(code)) return code;
  const response = Number(error.responseCode);
  if (Number.isInteger(response) && response >= 400 && response <= 599) return `SMTP_${response}`;
  return "UNKNOWN";
}

function cleanContext(context) {
  if (!context || typeof context !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(context)) {
    if (/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key) && (typeof value === "string" || typeof value === "number") && String(value).length <= 64) {
      out[key] = value;
    }
  }
  return out;
}

function uuidOrNull(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value ?? "")) ? String(value) : null;
}

/** Bir gönderim denemesinin sonucunu kalıcılaştırır. Hata fırlatmaz. */
export function createEmailOutbox({ db = sql, now = () => new Date(), warn = console.warn } = {}) {
  async function recordResult({ kind, to, userId = null, context = null, retryOf = null, messageId = null, error = null, code = null }) {
    try {
      const ok = !error && !code;
      const errorCode = ok ? null : (code || errorCodeFor(error));
      const status = ok ? OUTBOX_STATUS.SENT
        : errorCode === "MAIL_RECIPIENT_SUPPRESSED" ? OUTBOX_STATUS.SKIPPED_SUPPRESSED
        : OUTBOX_STATUS.FAILED;
      const id = uuidOrNull(retryOf);
      if (id) {
        // Yeniden deneme aynı satırı günceller; sayaç artar, bekleme üstel uzar.
        await db`
          UPDATE email_outbox SET
            attempts = attempts + 1,
            status = ${status},
            error_code = ${errorCode},
            provider_message_id = ${ok ? String(messageId ?? "").slice(0, 256) || null : null},
            last_attempt_at = now(),
            sent_at = CASE WHEN ${ok}::boolean THEN now() ELSE sent_at END,
            next_retry_at = CASE
              WHEN ${status === OUTBOX_STATUS.FAILED && !NON_DELIVERY_CODES.includes(errorCode)}::boolean AND attempts + 1 < ${MAX_ATTEMPTS}::int
                THEN now() + (${RETRY_BASE_MS}::float8 * power(${RETRY_FACTOR}::float8, attempts::float8)) * interval '1 millisecond'
              ELSE NULL END
          WHERE id = ${id}`;
        return;
      }
      const retryable = status === OUTBOX_STATUS.FAILED && !NON_DELIVERY_CODES.includes(errorCode)
        && !NEVER_RETRY_KINDS.includes(kind);
      await db`
        INSERT INTO email_outbox
          (kind, user_id, recipient_hash, recipient_domain, status, attempts, error_code,
           provider_message_id, context, next_retry_at, sent_at)
        VALUES (${kind}, ${uuidOrNull(userId)}, ${recipientHash(to)}, ${recipientDomain(to)}, ${status}, 1,
                ${errorCode}, ${ok ? String(messageId ?? "").slice(0, 256) || null : null},
                ${db.json ? db.json(cleanContext(context)) : JSON.stringify(cleanContext(context))},
                ${retryable ? new Date(now().getTime() + backoffMs(1)) : null},
                ${ok ? now() : null})`;
    } catch (writeError) {
      // Kayıt defteri yazılamasa da e-posta akışı etkilenmez; yalnız sabit metin günlüğe gider.
      warn(`[mail-outbox] kayıt yazılamadı (${errorCodeFor(writeError)})`);
    }
  }

  /** İstek yolunu bekletmeden kaydeder. */
  function record(entry) {
    void recordResult(entry);
  }

  /**
   * Alıcı bastırma listesinde mi? SES geri bildirimi (email_suppressions) ve operatör listesi
   * (auth_mail_suppressions) birlikte sorgulanır. MAIL_SUPPRESSION_ENABLED'dan BAĞIMSIZDIR;
   * sorgu başarısız olursa false (gönderimi engellemez) ve uyarı yazılır.
   */
  async function isSuppressed(address) {
    const hash = recipientHash(address);
    try {
      const rows = await db`
        SELECT 1 FROM email_suppressions WHERE recipient_hash = ${hash}
        UNION ALL
        SELECT 1 FROM auth_mail_suppressions WHERE email_hash = ${hash}
        LIMIT 1`;
      return rows.length > 0;
    } catch (error) {
      warn(`[mail-outbox] bastırma sorgusu başarısız (${errorCodeFor(error)})`);
      return false;
    }
  }

  /** Yönetici özeti: tür ve durum başına sayılar (son 24 saat ve 7 gün). */
  async function summary() {
    const rows = await db`
      SELECT kind, status,
             count(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS last_24h,
             count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS last_7d
        FROM email_outbox
       WHERE created_at >= now() - interval '7 days'
       GROUP BY kind, status
       ORDER BY kind, status`;
    const totals = { last_24h: {}, last_7d: {} };
    for (const row of rows) {
      totals.last_24h[row.status] = (totals.last_24h[row.status] || 0) + Number(row.last_24h);
      totals.last_7d[row.status] = (totals.last_7d[row.status] || 0) + Number(row.last_7d);
    }
    return {
      by_kind: rows.map((row) => ({ kind: row.kind, status: row.status, last_24h: Number(row.last_24h), last_7d: Number(row.last_7d) })),
      totals,
    };
  }

  /** Başarısız gönderimler: hash'in kısa hali, alan adı, tür, hata kodu, deneme. Adres YOK. */
  async function listFailed({ limit = 50, offset = 0 } = {}) {
    const rows = await db`
      SELECT id, kind, recipient_hash, recipient_domain, error_code, attempts, created_at, last_attempt_at, next_retry_at
        FROM email_outbox
       WHERE status = 'FAILED'
       ORDER BY last_attempt_at DESC
       LIMIT ${Math.min(Math.max(Number(limit) || 50, 1), 200)} OFFSET ${Math.max(Number(offset) || 0, 0)}`;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      recipientHash: String(row.recipient_hash).slice(0, 12),
      recipientDomain: row.recipient_domain,
      errorCode: row.error_code,
      attempts: row.attempts,
      createdAt: row.created_at,
      lastAttemptAt: row.last_attempt_at,
      nextRetryAt: row.next_retry_at,
      retryable: isRetryable(row.kind, row.error_code),
    }));
  }

  /** Son `windowMinutes` dakikada hata oranı (yönetici bildirimleri ve yapılandırma kayıtları hariç). */
  async function failureRate({ windowMinutes = 60 } = {}) {
    const [row] = await db`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE status = 'FAILED')::int AS failed
        FROM email_outbox
       WHERE last_attempt_at >= now() - ${Math.max(1, Math.trunc(windowMinutes))} * interval '1 minute'
         AND kind NOT LIKE 'admin\\_%'
         AND (error_code IS NULL OR error_code NOT IN ('MAIL_NOT_CONFIGURED', 'MAIL_DOMAIN_NOT_ALLOWED'))
         AND status <> 'SKIPPED_SUPPRESSED'`;
    return { total: Number(row?.total ?? 0), failed: Number(row?.failed ?? 0) };
  }

  return { recordResult, record, isSuppressed, summary, listFailed, failureRate };
}

export const RETRYABLE_KINDS = Object.freeze(["invoice_overdue", "invoice_suspended", "billing_recovery"]);

export function isRetryable(kind, errorCode) {
  return RETRYABLE_KINDS.includes(kind) && !NEVER_RETRY_KINDS.includes(kind) && !NON_DELIVERY_CODES.includes(errorCode);
}

/** Hata oranı uyarı eşiği: örneklem yeterliyse (>= 5 deneme), en az 3 hata varsa ve oran >= %20. Tek geçici SMTP zaman aşımı uyarmaz. */
export const SPIKE_MIN_TOTAL = 5;
export const SPIKE_MIN_FAILED = 3;
export const SPIKE_RATE = 0.2;
export function isFailureSpike({ total, failed }) {
  return total >= SPIKE_MIN_TOTAL && failed >= SPIKE_MIN_FAILED && failed / total >= SPIKE_RATE;
}

export default createEmailOutbox();
