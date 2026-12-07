import sql from "../config/db.js";
import { UPGRADE_PLAN_ID } from "./upgrade-discount.js";
import { currencyForLang } from "./upgrade-upsell-copy.js";
import { checkEmailDomain } from "./email-domain.js";
import {
  isMarketingRecipientBlocked,
  recordFailedAttempt,
  recordSuppressedSkip,
  sendFirstDeployReviewMail,
  sendFreemiumUpsellMail,
  sendReferralInvitePromptMail,
  sendResourceLimitMail,
} from "./mailer.js";

const INTERVAL_MS = 15 * 60 * 1000;
// Tur başına en çok 5 e-posta: birikmiş uygun hesaplar bir anda değil, saatler içinde yayılarak gönderilir (db/217).
const UPSELL_CLAIM_PER_RUN = 5;
let timer = null;
let inFlight = false;

export function freemiumUpsellConfig(env = process.env) {
  return {
    // Örnek Workspace'de yükseltme/davet e-postası yoktur: hiçbir şey ücretli değildir.
    enabled: String(env.FREEMIUM_UPSELL_ENABLED ?? "true").toLowerCase() !== "false" && env.INTERNAL_MODE !== "true",
  };
}

/** Kişiselleştirme için proje adı ve Starter aylık fiyatı (plans tablosundan; uydurma değer yok). Hata e-postayı engellemez. */
export async function loadUpsellContext(db, userId, lang) {
  const out = { project: "", monthlyPrice: null };
  try {
    const [row] = await db`SELECT project_name FROM freemium_upsell_context(${userId})`;
    out.project = row?.project_name ? String(row.project_name) : "";
  } catch { /* bağlam yoksa genel metin kullanılır */ }
  out.monthlyPrice = await loadStarterMonthlyPrice(db, currencyForLang(lang));
  return out;
}

/** Starter (container-basic) aylık fiyatı, plans tablosundan, verilen para biriminde (TRY/USD/EUR). Okunamazsa null: fiyat satırı yazılmaz. */
export async function loadStarterMonthlyPrice(db, currency) {
  try {
    const col = currency === "TRY" ? "monthly_price" : currency === "EUR" ? "monthly_price_eur" : "monthly_price_usd";
    const [row] = await db`SELECT ${db(col)} AS price FROM plans WHERE id = ${UPGRADE_PLAN_ID}`;
    return row?.price != null ? Number(row.price) : null;
  } catch { return null; }
}

/**
 * RAM sınırına dayanan ücretsiz uygulama için tek seferlik uyarı (db/187). Host bekçisi
 * (scripts/ops/memory-pressure-guard.sh) 10 dk süren baskıda scripts/ops/memory-pressure-ingest.mjs ile çağırır.
 * Mevcut upsell e-postasının `limit_pressure` aşamasını kullanır (5 dil, Starter önerisi). Yeniden başlatma yok.
 */
export async function deliverMemoryLimitPressure({
  serviceId,
  appUuid,
  db = sql,
  send = sendFreemiumUpsellMail,
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
  logger = console,
} = {}) {
  const [recipient] = await db`SELECT * FROM claim_memory_limit_pressure(${serviceId}::uuid, ${appUuid})`;
  if (!recipient) return { claimed: false, outcome: "SKIPPED" };
  let outcome = "FAILED";
  try {
    const domain = await checkDomain(recipient.recipient_email);
    if (!domain.ok) {
      recordFailedAttempt("freemium_upsell", recipient.recipient_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: recipient.recipient_id });
    } else if (await isSuppressed(recipient.recipient_email)) {
      recordSuppressedSkip("freemium_upsell", recipient.recipient_email, { userId: recipient.recipient_id });
      outcome = "SKIPPED_SUPPRESSED";
    } else {
      const lang = recipient.recipient_language || "en";
      const context = await loadUpsellContext(db, recipient.recipient_id, lang);
      const res = await send({
        ...context,
        project: recipient.deployment_name || context.project,
        userId: recipient.recipient_id,
        to: recipient.recipient_email,
        name: recipient.recipient_name,
        lang,
        stage: "limit_pressure",
        limit: "resource",
      });
      if (res?.delivered) outcome = "SENT";
    }
  } catch (error) {
    logger.warn(`[memory-limit-pressure] gönderilemedi: ${error.message}`);
  }
  await db`SELECT record_freemium_upsell_result(${recipient.recipient_id}, ${"limit_pressure"}, ${outcome})`
    .catch((error) => logger.warn(`[memory-limit-pressure] sonuç kaydedilemedi: ${error.message}`));
  return { claimed: true, outcome };
}

/**
 * Kaynak sınırı uyarısının tek girişi (host bekçisi -> memory-pressure-ingest.mjs). Ücretsiz planda Starter
 * önerisi (deliverMemoryLimitPressure), ücretli planda bir üst paket ya da en üst paketteyse özel paket
 * teklifi (db/189). Aynı kullanıcıya her tür için en erken 7 günde bir.
 */
export async function deliverResourceLimitNotice({
  serviceId,
  appUuid,
  reason = "ram",
  db = sql,
  send = sendFreemiumUpsellMail,
  sendPaid = sendResourceLimitMail,
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
  logger = console,
} = {}) {
  const free = await deliverMemoryLimitPressure({ serviceId, appUuid, db, send, checkDomain, isSuppressed, logger });
  if (free.claimed) return { ...free, plan: "free" };

  const [r] = await db`SELECT * FROM claim_paid_resource_limit_notice(${serviceId}::uuid, ${appUuid})`;
  if (!r) return { claimed: false, outcome: "SKIPPED" };
  let outcome = "FAILED";
  try {
    const domain = await checkDomain(r.recipient_email);
    if (!domain.ok) {
      recordFailedAttempt("resource_limit", r.recipient_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: r.recipient_id });
    } else if (await isSuppressed(r.recipient_email)) {
      recordSuppressedSkip("resource_limit", r.recipient_email, { userId: r.recipient_id });
      outcome = "SKIPPED_SUPPRESSED";
    } else {
      const next = r.next_plan_id ? {
        id: r.next_plan_id,
        name: r.next_plan_name,
        cpu: Number(r.next_cpu),
        memoryMb: Number(r.next_memory_mb),
        prices: { TRY: r.next_price_try != null ? Number(r.next_price_try) : null, USD: r.next_price_usd != null ? Number(r.next_price_usd) : null, EUR: r.next_price_eur != null ? Number(r.next_price_eur) : null },
      } : null;
      const res = await sendPaid({
        userId: r.recipient_id,
        to: r.recipient_email,
        name: r.recipient_name,
        lang: r.recipient_language || "en",
        project: r.deployment_name || "",
        reason,
        current: { id: r.current_plan_id, name: r.current_plan_name },
        next,
      });
      if (res?.delivered) outcome = "SENT";
    }
  } catch (error) {
    logger.warn(`[resource-limit] gönderilemedi: ${error.message}`);
  }
  await db`SELECT record_freemium_upsell_result(${r.recipient_id}, ${"paid_limit_pressure"}, ${outcome})`
    .catch((error) => logger.warn(`[resource-limit] sonuç kaydedilemedi: ${error.message}`));
  return { claimed: true, outcome, plan: r.next_plan_id ? "upgrade" : "custom" };
}

export async function deliverFreemiumUpsells({
  db = sql,
  send = sendFreemiumUpsellMail,
  config = freemiumUpsellConfig(),
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
  sendFirstDeployReview = sendFirstDeployReviewMail,
  sendReferralInvitePrompt = sendReferralInvitePromptMail,
  logger = console,
} = {}) {
  if (!config.enabled) return { claimed: 0, sent: 0 };
  const recipients = await db`SELECT * FROM claim_freemium_upsells(${UPSELL_CLAIM_PER_RUN})`;
  let sent = 0;

  for (const recipient of recipients) {
    let outcome = "FAILED";
    try {
      const domain = await checkDomain(recipient.recipient_email);
      if (!domain.ok) {
        logger.warn(`[freemium-upsell] alan adı posta almıyor (${domain.code})`);
        recordFailedAttempt("freemium_upsell", recipient.recipient_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: recipient.recipient_id });
      } else if (await isSuppressed(recipient.recipient_email)) {
        // SES bounce/complaint (email_suppressions) SQL talebinde görülmez; gönderimden önce burada kontrol edilir.
        recordSuppressedSkip("freemium_upsell", recipient.recipient_email, { userId: recipient.recipient_id });
        outcome = "SKIPPED_SUPPRESSED";
      } else {
        const lang = recipient.recipient_language || "en";
        const context = await loadUpsellContext(db, recipient.recipient_id, lang);
        const res = await send({
          ...context,
          userId: recipient.recipient_id,
          to: recipient.recipient_email,
          name: recipient.recipient_name,
          lang,
          stage: recipient.stage,
        });
        if (res?.delivered) {
          outcome = "SENT";
          sent += 1;
        }
      }
    } catch (error) {
      logger.warn(`[freemium-upsell] gönderilemedi: ${error.message}`);
    }

    try {
      await db`SELECT record_freemium_upsell_result(${recipient.recipient_id}, ${recipient.stage}, ${outcome})`;
    } catch (error) {
      logger.warn(`[freemium-upsell] sonuç kaydedilemedi: ${error.message}`);
    }
  }

  const claimedMailJobs = [
    {
      kind: "first_deploy_review",
      claim: () => db`SELECT * FROM claim_first_deploy_review_mails(20)`,
      release: (id) => db`SELECT release_first_deploy_review_mail(${id})`,
      send: (r) => sendFirstDeployReview({
        userId: r.recipient_id,
        to: r.recipient_email,
        name: r.recipient_name,
        lang: r.recipient_language || "en",
        deploymentName: r.deployment_name,
      }),
    },
    {
      kind: "referral_invite_prompt",
      claim: () => db`SELECT * FROM claim_referral_invite_prompts(20)`,
      release: (id) => db`SELECT release_referral_invite_prompt(${id})`,
      send: (r) => sendReferralInvitePrompt({
        userId: r.recipient_id,
        to: r.recipient_email,
        name: r.recipient_name,
        lang: r.recipient_language || "en",
        referralCode: r.referral_code,
      }),
    },
  ];

  for (const job of claimedMailJobs) {
    try {
      const targets = await job.claim();
      for (const r of targets) {
        // Talep anında işaretlenen "gönderildi" damgası SONUCA göre düzeltilir: başarısızsa
        // geri alınır (en çok 3 başarısız denemeye kadar, bkz. db/170) ve sonraki turda yeniden denenir.
        let delivered = false;
        let release = true;
        try {
          const domain = await checkDomain(r.recipient_email);
          if (!domain.ok) {
            recordFailedAttempt(job.kind, r.recipient_email, "EMAIL_DOMAIN_UNREACHABLE", { userId: r.recipient_id });
          } else if (await isSuppressed(r.recipient_email)) {
            recordSuppressedSkip(job.kind, r.recipient_email, { userId: r.recipient_id });
            release = false;
          } else {
            const res = await job.send(r);
            delivered = res?.delivered === true;
          }
        } catch (err) {
          logger.warn(`[${job.kind}] gönderilemedi: ${err.message}`);
        }
        if (delivered) {
          sent += 1;
        } else if (release) {
          try {
            await job.release(r.recipient_id);
          } catch (err) {
            logger.warn(`[${job.kind}] işaret geri alınamadı: ${err.message}`);
          }
        }
      }
    } catch (err) {
      logger.warn(`[${job.kind}] sorgu hatası: ${err.message}`);
    }
  }

  return { claimed: recipients.length, sent };
}

export function scheduleFreemiumUpsells({ logger = console } = {}) {
  const config = freemiumUpsellConfig();
  if (!config.enabled) return null;
  if (timer) return timer;

  const run = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await deliverFreemiumUpsells({ config, logger });
    } catch (error) {
      logger.warn(`[freemium-upsell] döngü başarısız: ${error.message}`);
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  return timer;
}
