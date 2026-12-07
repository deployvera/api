import sql from "../config/db.js";
import { checkEmailDomain } from "./email-domain.js";
import { loadUpsellContext } from "./freemium-upsell.js";
import { isMarketingRecipientBlocked, recordFailedAttempt, recordSuppressedSkip, sendWeeklyDigestMail } from "./mailer.js";
import { digestHasActivity, isoWeekKey } from "./weekly-digest-copy.js";

const INTERVAL_MS = 30 * 60 * 1000;
// Tur başına en çok 20 e-posta: haftalık birikim bir anda değil, saatler içinde yayılarak gönderilir.
const CLAIM_PER_RUN = 20;
let timer = null;
let inFlight = false;

/**
 * Haftalık özet ÖZELLİK BAYRAĞI: WEEKLY_APP_DIGEST_ENABLED=true olmadıkça kapalıdır (varsayılan KAPALI).
 * WEEKLY_APP_DIGEST_DAY: 0=Pazartesi..6=Pazar (UTC, varsayılan 0), WEEKLY_APP_DIGEST_HOUR: UTC saat (varsayılan 7).
 * Örnek Workspace'de hiçbir şey ücretli olmadığı için hiç çalışmaz.
 */
export function weeklyDigestConfig(env = process.env) {
  const day = Number(env.WEEKLY_APP_DIGEST_DAY ?? 0);
  const hour = Number(env.WEEKLY_APP_DIGEST_HOUR ?? 7);
  return {
    enabled: String(env.WEEKLY_APP_DIGEST_ENABLED ?? "false").toLowerCase() === "true" && env.INTERNAL_MODE !== "true",
    day: Number.isInteger(day) && day >= 0 && day <= 6 ? day : 0,
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 7,
  };
}

/** Bu ISO haftanın gönderim penceresi açıldı mı? Açıldıktan sonra hafta bitene dek eksik kalanlar tamamlanır. */
export function digestWindowOpen(now, config) {
  const dayIdx = (now.getUTCDay() + 6) % 7;
  return dayIdx > config.day || (dayIdx === config.day && now.getUTCHours() >= config.hour);
}

/**
 * Proje başına sayılar. HOOK: ziyaretçi verisi deployment_traffic_ips'ten (db/164) gelir; ölçülmüş çalışma süresi/olay
 * verisi eklenirse weekly_app_digest_data'ya sütun eklenip burada aynen taşınır (uydurma değer yazılmaz).
 */
export async function loadDigestRows(db, userId) {
  return db`SELECT * FROM weekly_app_digest_data(${userId}::uuid)`;
}

export async function deliverWeeklyDigests({
  db = sql,
  now = new Date(),
  config = weeklyDigestConfig(),
  send = sendWeeklyDigestMail,
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
  loadContext = loadUpsellContext,
  logger = console,
} = {}) {
  if (!config.enabled || !digestWindowOpen(now, config)) return { claimed: 0, sent: 0, skipped: 0 };
  const week = isoWeekKey(now);
  const recipients = await db`SELECT * FROM claim_weekly_app_digests(${week}, ${CLAIM_PER_RUN})`;
  let sent = 0;
  let skipped = 0;

  for (const r of recipients) {
    let outcome = "FAILED";
    let firstVisitorIds = [];
    try {
      const rows = await loadDigestRows(db, r.recipient_id);
      if (!digestHasActivity(rows)) {
        outcome = "SKIPPED_INACTIVE";
        skipped += 1;
      } else {
        const domain = await checkDomain(r.recipient_email);
        if (!domain.ok) {
          recordFailedAttempt("weekly_app_digest", r.recipient_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: r.recipient_id });
        } else if (await isSuppressed(r.recipient_email)) {
          recordSuppressedSkip("weekly_app_digest", r.recipient_email, { userId: r.recipient_id });
          outcome = "SKIPPED_SUPPRESSED";
        } else {
          const lang = r.recipient_language || "en";
          // Fiyat yalnız ücretsiz plan satırı için ve plans tablosundan okunur (sabit değer yok).
          const context = r.on_free_plan ? await loadContext(db, r.recipient_id, lang) : { monthlyPrice: null };
          const res = await send({
            userId: r.recipient_id, to: r.recipient_email, name: r.recipient_name, lang,
            rows, free: r.on_free_plan === true, monthlyPrice: context.monthlyPrice,
          });
          if (res?.delivered) {
            outcome = "SENT";
            sent += 1;
            firstVisitorIds = res.firstVisitorIds || [];
          }
        }
      }
    } catch (error) {
      logger.warn(`[weekly-digest] gönderilemedi: ${error.message}`);
    }
    try {
      await db`SELECT record_weekly_app_digest_result(${r.recipient_id}::uuid, ${week}, ${outcome}, ${firstVisitorIds}::uuid[])`;
    } catch (error) {
      logger.warn(`[weekly-digest] sonuç kaydedilemedi: ${error.message}`);
    }
  }
  return { claimed: recipients.length, sent, skipped };
}

export function scheduleWeeklyDigests({ logger = console } = {}) {
  const config = weeklyDigestConfig();
  if (!config.enabled) return null;
  if (timer) return timer;
  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await deliverWeeklyDigests({ config, logger });
    } catch (error) {
      logger.warn(`[weekly-digest] döngü başarısız: ${error.message}`);
    } finally {
      inFlight = false;
    }
  };
  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  return timer;
}
