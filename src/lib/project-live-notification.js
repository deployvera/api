import sql from "../config/db.js";
import { isRecipientSuppressed, sendAdminProjectLiveMail, sendFirstLiveMail } from "./mailer.js";

/** ADMIN_NOTIFY_PROJECT_LIVE=false/0/off/no kapatır; tanımsız ya da başka değer açıktır. */
export function projectLiveNotifyEnabled(env = process.env) {
  return !/^(false|0|off|no)$/i.test(String(env.ADMIN_NOTIFY_PROJECT_LIVE ?? "").trim());
}

/** USER_NOTIFY_FIRST_LIVE=false/0/off/no kullanıcıya giden "ilk projen yayında" tebriğini kapatır. */
export function firstLiveUserMailEnabled(env = process.env) {
  return !/^(false|0|off|no)$/i.test(String(env.USER_NOTIFY_FIRST_LIVE ?? "").trim());
}

/** Kullanıcının ilk canlı projesinde kendisine tebrik (db/191). Hata yukarı fırlatılmaz. */
export async function notifyUserFirstLive(deploymentId, { db = sql, send = sendFirstLiveMail, isSuppressed = isRecipientSuppressed, logger = console } = {}) {
  try {
    const [r] = await db`SELECT * FROM project_live_recipient(${deploymentId}::uuid)`;
    if (!r) return { sent: false, reason: "no-recipient" };
    if (await isSuppressed(r.recipient_email)) return { sent: false, reason: "suppressed" };
    const res = await send({
      userId: r.user_id, to: r.recipient_email, name: r.recipient_name, lang: r.recipient_language || "en",
      project: r.project_name, domain: r.domain, customDomain: r.custom_domain, exposure: r.exposure, deploymentId: r.deployment_id,
    });
    return { sent: res?.delivered === true };
  } catch (error) {
    logger.warn(`[mail] ilk proje tebriği gönderilemedi (${deploymentId}): ${error?.message ?? error}`);
    return { sent: false, reason: "error" };
  }
}

/**
 * Proje yayına çıktığında yöneticiye en fazla bir kez haber verir (bkz. db/153).
 * Olay her zaman talep edilir; kapalıyken de kayıt düşülür ki özellik sonradan açılınca
 * eski projelerin yeniden dağıtımı "yeni proje" gibi görünmesin. Hiçbir hata yukarı
 * fırlatılmaz: dağıtım durumu e-posta yüzünden asla etkilenmez.
 */
export async function notifyProjectLive(deploymentId, { buildDurationMs: duration = null, db = sql, send = sendAdminProjectLiveMail, env = process.env, logger = console, now = () => new Date(), notifyUser = (id) => notifyUserFirstLive(id, { db, logger }) } = {}) {
  try {
    const [claim] = await db`SELECT * FROM claim_project_live_notification(${deploymentId})`;
    if (!claim) return { sent: false, reason: "not-claimed" };
    // Kullanıcı tebriği yönetici bildiriminden bağımsızdır; olay zaten kullanıcı başına bir kez talep edilir.
    if (claim.event === "FIRST_LIVE" && firstLiveUserMailEnabled(env)) await notifyUser(deploymentId);
    if (!projectLiveNotifyEnabled(env)) return { sent: false, reason: "disabled", event: claim.event };
    await send({
      event: claim.event,
      user: { email: claim.user_email, name: claim.user_name, plan: claim.plan_name },
      project: claim,
      buildDurationMs: duration,
      signedUpAt: claim.signed_up_at,
      liveAt: now(),
    });
    return { sent: true, event: claim.event };
  } catch (error) {
    logger.warn(`[mail] proje yayın bildirimi gönderilemedi (${deploymentId}): ${error?.message ?? error}`);
    return { sent: false, reason: "error" };
  }
}
