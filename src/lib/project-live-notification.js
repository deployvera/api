import sql from "../config/db.js";

/** ADMIN_NOTIFY_PROJECT_LIVE=false/0/off/no kapatır; tanımsız ya da başka değer açıktır. */
export function projectLiveNotifyEnabled(env = process.env) {
  return !/^(false|0|off|no)$/i.test(String(env.ADMIN_NOTIFY_PROJECT_LIVE ?? "").trim());
}

/**
 * Proje yayına çıktığında yöneticiye en fazla bir kez haber verir (bkz. db/153).
 * Olay her zaman talep edilir; kapalıyken de kayıt düşülür ki özellik sonradan açılınca
 * eski projelerin yeniden dağıtımı "yeni proje" gibi görünmesin. Hiçbir hata yukarı
 * fırlatılmaz: dağıtım durumu e-posta yüzünden asla etkilenmez.
 */
  try {
    const [claim] = await db`SELECT * FROM claim_project_live_notification(${deploymentId})`;
    if (!claim) return { sent: false, reason: "not-claimed" };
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
