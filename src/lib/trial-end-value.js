import sql from "../config/db.js";
import { checkEmailDomain } from "./email-domain.js";
import { loadStarterMonthlyPrice } from "./freemium-upsell.js";
import {
  isMarketingRecipientBlocked,
  recordFailedAttempt,
  recordSuppressedSkip,
  sendTrialEndValueMail,
} from "./mailer.js";

/**
 * Deneme bitmeden önce değer özeti e-postaları (db/219): bitişe ~4 gün ve ~1 gün kala, hizmet başına aşama başına en çok bir
 * kez. İçerik: uygulamalar, canlı adresler, başarılı dağıtım sayısı, Starter fiyatı (plans tablosu), tek ödeme bağlantısı ve
 * "hiçbir şey yapmazsan ne olur". Askıya alma davranışı DEĞİŞMEZ (billing-cron.js suspendExpiredTrials).
 * TRIAL_END_VALUE_MAIL_ENABLED=false kapatır; Örnek Workspace'de hiç çalışmaz (hiçbir şey ücretli değildir).
 */
const INTERVAL_MS = 15 * 60 * 1000;
const CLAIM_PER_RUN = 10;
let timer = null;
let inFlight = false;

export function trialEndValueConfig(env = process.env) {
  return {
    enabled: String(env.TRIAL_END_VALUE_MAIL_ENABLED ?? "true").toLowerCase() !== "false" && env.INTERNAL_MODE !== "true",
  };
}

/** Uygulama satırlarını mail verisine çevirir: yalnız PUBLIC ve adresi olan uygulamaya canlı adres yazılır. */
export function summarizeTrialApps(rows) {
  const apps = [];
  let deploys = 0;
  for (const r of rows) {
    deploys += Number(r.app_deploys ?? 0);
    const host = String(r.app_exposure || "PUBLIC").toUpperCase() === "PUBLIC" ? (r.app_custom_domain || r.app_domain) : null;
    apps.push({ name: r.app_name, url: host ? (/^https?:\/\//i.test(host) ? host : `https://${host}`) : null });
  }
  return { apps, deploys, totalApps: rows.length ? Number(rows[0].total_apps ?? rows.length) : 0 };
}

export async function deliverTrialEndValueMails({
  db = sql,
  send = sendTrialEndValueMail,
  config = trialEndValueConfig(),
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
  logger = console,
} = {}) {
  if (!config.enabled) return { claimed: 0, sent: 0 };
  const recipients = await db`SELECT * FROM claim_trial_end_value_mails(${CLAIM_PER_RUN})`;
  let sent = 0;

  for (const r of recipients) {
    let outcome = "FAILED";
    try {
      const domain = await checkDomain(r.out_email);
      if (!domain.ok) {
        logger.warn(`[trial-end-value] alan adı posta almıyor (${domain.code})`);
        recordFailedAttempt("trial_end_value", r.out_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: r.out_user_id });
      } else if (await isSuppressed(r.out_email)) {
        recordSuppressedSkip("trial_end_value", r.out_email, { userId: r.out_user_id });
        outcome = "SKIPPED_SUPPRESSED";
      } else {
        const rows = await db`SELECT * FROM trial_end_value_summary(${r.out_service_id}::uuid)`;
        const value = summarizeTrialApps(rows);
        const monthlyPrice = await loadStarterMonthlyPrice(db, r.out_currency);
        const res = await send({
          userId: r.out_user_id,
          to: r.out_email,
          name: r.out_name,
          lang: r.out_language || "en",
          stage: r.out_stage,
          endsAt: r.out_period_ends_at instanceof Date ? r.out_period_ends_at.toISOString() : r.out_period_ends_at,
          currency: r.out_currency,
          monthlyPrice,
          invoiceId: r.out_invoice_id,
          ...value,
        });
        if (res?.delivered) {
          outcome = "SENT";
          sent += 1;
        } else if (res?.suppressed) {
          outcome = "SKIPPED_SUPPRESSED";
        }
      }
    } catch (error) {
      logger.warn(`[trial-end-value] gönderilemedi: ${error.message}`);
    }
    try {
      await db`SELECT record_trial_end_value_result(${r.out_service_id}::uuid, ${r.out_stage}, ${outcome})`;
    } catch (error) {
      logger.warn(`[trial-end-value] sonuç kaydedilemedi: ${error.message}`);
    }
  }
  return { claimed: recipients.length, sent };
}

export function scheduleTrialEndValueMails({ logger = console } = {}) {
  const config = trialEndValueConfig();
  if (!config.enabled) return null;
  if (timer) return timer;

  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await deliverTrialEndValueMails({ config, logger });
    } catch (error) {
      logger.warn(`[trial-end-value] döngü başarısız: ${error.message}`);
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  return timer;
}
