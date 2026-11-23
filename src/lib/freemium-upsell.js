import sql from "../config/db.js";
import { UPGRADE_PLAN_ID } from "./upgrade-discount.js";
import { currencyForLang } from "./upgrade-upsell-copy.js";
import { checkEmailDomain } from "./email-domain.js";
import {
  recordFailedAttempt,
  recordSuppressedSkip,
  sendFirstDeployReviewMail,
  sendFreemiumUpsellMail,
  sendReferralInvitePromptMail,
} from "./mailer.js";

const INTERVAL_MS = 15 * 60 * 1000;
let timer = null;
let inFlight = false;

export function freemiumUpsellConfig(env = process.env) {
  return {
  };
}

/** Kişiselleştirme için proje adı ve Starter aylık fiyatı (plans tablosundan; uydurma değer yok). Hata e-postayı engellemez. */
export async function loadUpsellContext(db, userId, lang) {
  const out = { project: "", monthlyPrice: null };
  try {
    const [row] = await db`SELECT project_name FROM freemium_upsell_context(${userId})`;
    out.project = row?.project_name ? String(row.project_name) : "";
  } catch { /* bağlam yoksa genel metin kullanılır */ }
  try {
    const [row] = await db`SELECT ${db(col)} AS price FROM plans WHERE id = ${UPGRADE_PLAN_ID}`;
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

export async function deliverFreemiumUpsells({
  db = sql,
  send = sendFreemiumUpsellMail,
  config = freemiumUpsellConfig(),
  checkDomain = checkEmailDomain,
  sendFirstDeployReview = sendFirstDeployReviewMail,
  sendReferralInvitePrompt = sendReferralInvitePromptMail,
  logger = console,
} = {}) {
  if (!config.enabled) return { claimed: 0, sent: 0 };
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
