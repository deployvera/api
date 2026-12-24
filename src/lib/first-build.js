/**
 * Yeni dağıtımın ilk derlemesini sunucuda başlatır.
 *
 * Eskiden derlemeyi paneldeki detay sayfası (`?deploy=1`) tetikliyordu; sekme
 * kapanınca ya da istemci o sayfayı hiç açmayınca dağıtım derleme kaydı olmadan
 * sonsuza dek "Sırada" görünüyordu. Başlatma başarısız olursa dağıtım silinmez;
 * `buildStarted: false` döner ve panel detay sayfasından yeniden dener.
 *
 * 2026-11-23: başlatma reddedildiğinde (güvenlik kuralı, karantina, tarama hatası,
 * plan sınırı) satır INSERT anındaki QUEUED durumunda kalıyor ve kuyrukta "#1 Sırada"
 * görünüyordu. `markNotStarted` verilirse dağıtım nedeniyle birlikte FAILED/STOPPED
 * olarak işaretlenir (bkz. deployments.markFirstBuildNotStarted).
 */
export async function startFirstBuild(userId, deployment, runDeploy, logger = console, markNotStarted = null) {
  try {
    const started = await runDeploy(userId, deployment.id);
    return { deployment: { ...deployment, ...(started ?? {}) }, buildStarted: true };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    logger.warn(`[deploy] ilk derleme başlatılamadı (${deployment.id}): ${code ?? error?.message ?? "bilinmeyen hata"}`);
    let marked = null;
    // BUILD_IN_PROGRESS: bir derleme zaten sürüyor; durum eşitleyicisi gerçek işi izler.
    if (markNotStarted && code !== "BUILD_IN_PROGRESS") {
      try { marked = await markNotStarted(userId, deployment.id, error); }
      catch (markError) { logger.warn(`[deploy] başlatılamayan ilk derleme işaretlenemedi (${deployment.id}): ${markError?.message ?? markError}`); }
    }
    return { deployment: marked ?? deployment, buildStarted: false, buildStartError: code };
  }
}

/**
 * Neden yazılmalı mı? Karantina satırı bizden önce STOPPED yapar; yalnız QUEUED'a bakılınca
 * nedeni hiç yazılmıyordu ve müşteri karantinanın sebebini göremiyordu.
 */
export function firstBuildNeedsReason(row) {
  if (!row || row.latest_build) return false;
  return row.status === "QUEUED" || (row.status === "STOPPED" && Boolean(row.quarantined_at) && !row.last_error);
}

/** Başlatılamayan ilk derlemenin last_error kodu (panel kuyruk/durum eşlemesi bu öneklere bakar). */
export function firstBuildFailureCode(error) {
  const code = typeof error?.code === "string" && /^[A-Z0-9_]{1,60}$/.test(error.code) ? error.code : null;
  const rule = typeof error?.rule === "string" && /^[A-Z0-9_]{1,80}$/.test(error.rule) ? error.rule : null;
  if (code === "DEPLOYMENT_POLICY_BLOCKED") return rule ? `DEPLOYMENT_POLICY_BLOCKED:${rule}` : "DEPLOYMENT_POLICY_BLOCKED:";
  return code ? `FIRST_BUILD_NOT_STARTED:${code}` : "FIRST_BUILD_NOT_STARTED:";
}
