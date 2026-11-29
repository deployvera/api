import sql from "../config/db.js";
import { isConfigured, isMarketingRecipientBlocked, recordSuppressedSkip, sendOnboardingNudgeMail } from "./mailer.js";
import { checkEmailDomain } from "./email-domain.js";

const DEFAULT_SENDER_NAME = "Alex Founder";
const DEFAULT_DELAY_MINUTES = 15;
const MIN_DELAY_MINUTES = 5;
const MAX_DELAY_MINUTES = 24 * 60;
const MAX_SENDER_NAME_LENGTH = 40;
// Bekleme süresi >= 5 dk olduğundan 5 dk'lık tur en çok 5 dk ek gecikme demektir.
const TICK_INTERVAL_MS = Math.max(60_000, Number(process.env.ONBOARDING_NUDGE_TICK_MS) || 5 * 60_000);

/**
 * Kişisel karşılama notu kurucunun adıyla gider (sahip onayı: 2026-11-11).
 * ONBOARDING_NUDGE_ENABLED=false tek başına kapatır; kullanılamaz bir ad
 * verilirse "ben yazdım" diyen bir e-posta çıkmaz.
 */
export function onboardingNudgeConfig(env = process.env) {
  const senderName = String(env.ONBOARDING_NUDGE_SENDER_NAME || DEFAULT_SENDER_NAME).trim();
  const delay = Number(env.ONBOARDING_NUDGE_DELAY_MINUTES);
  const delayMinutes = Number.isInteger(delay) && delay >= MIN_DELAY_MINUTES && delay <= MAX_DELAY_MINUTES
    ? delay
    : DEFAULT_DELAY_MINUTES;
  const senderNameUsable = senderName.length >= 2 && senderName.length <= MAX_SENDER_NAME_LENGTH
    && !/[\r\n<>"]/.test(senderName);
  const enabled = env.ONBOARDING_NUDGE_ENABLED !== "false" && env.INTERNAL_MODE !== "true" && senderNameUsable;
  return { enabled, senderName: senderNameUsable ? senderName : "", delayMinutes };
}

/** Doğrulama anında çağrılır; özellik kapalıyken satır yazılmaz. */
export async function enqueueOnboardingNudge(userId, { db = sql, config = onboardingNudgeConfig() } = {}) {
  if (!config.enabled) return false;
  await db`SELECT onboarding_nudge_enqueue(${userId})`;
  return true;
}

/**
 * Bekleme süresi dolan hesapları veritabanı atomik olarak ayırır (migration 204: proje oluşturmuş hesap da
 * `active` aşamasıyla alınır); her hesap için tek gönderim denenir ve sonucu kaydedilir.
 */
export async function deliverOnboardingNudges({
  db = sql,
  send = sendOnboardingNudgeMail,
  config = onboardingNudgeConfig(),
  checkDomain = checkEmailDomain,
  isSuppressed = isMarketingRecipientBlocked,
} = {}) {
  const recipients = await db`SELECT * FROM claim_onboarding_nudges(${config.delayMinutes})`;
  let sent = 0;
  for (const recipient of recipients) {
    let outcome = "FAILED";
    try {
      // Posta alamayan alan adına (MX/A kaydı yok) SMTP denemesi yapılmaz; geri dönen
      // posta gönderici itibarını düşürür. DNS'e ulaşılamazsa kontrol açık geçer.
      const domain = await checkDomain(recipient.recipient_email);
      if (!domain.ok) throw new Error(`alan adı posta almıyor (${domain.reason ?? "EMAIL_DOMAIN_UNREACHABLE"})`);
      // SES bounce/complaint ve operatör bastırma listesi (SQL yalnız auth_mail_suppressions'a bakar).
      if (await isSuppressed(recipient.recipient_email)) {
        recordSuppressedSkip("onboarding_nudge", recipient.recipient_email, { userId: recipient.recipient_id });
        throw new Error("alıcı bastırma listesinde");
      }
      const result = await send({
        to: recipient.recipient_email,
        name: recipient.recipient_name,
        lang: recipient.recipient_language,
        stage: recipient.recipient_stage || "none",
        senderName: config.senderName,
      });
      if (result?.delivered) outcome = "SENT";
    } catch (error) {
      console.warn(`[onboarding-nudge] gönderilemedi: ${error.message}`);
    }
    if (outcome === "SENT") sent += 1;
    try {
      await db`SELECT record_onboarding_nudge_result(${recipient.recipient_id}, ${outcome})`;
    } catch (error) {
      // Kayıt yazılamasa da satır CLAIMED kalır ve yeniden gönderilmez; sıradakiler beklemez.
      console.warn(`[onboarding-nudge] sonuç kaydedilemedi: ${error.message}`);
    }
  }
  return { claimed: recipients.length, sent };
}

export function scheduleOnboardingNudges() {
  if (!isConfigured() || !onboardingNudgeConfig().enabled) return;

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await deliverOnboardingNudges();
    } catch (error) {
      console.warn(`[onboarding-nudge] döngü başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  }

  void tick();
  setInterval(tick, TICK_INTERVAL_MS).unref();
}
