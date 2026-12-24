import { sendAdminDeploymentRiskMail } from "./mailer.js";

const ALERT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** At most one admin email per deployment and rule in a 7-day window. */
export async function notifyAdminDeploymentRiskOnce({ deployment, finding, sha, source = "periodic", containment = null, send = sendAdminDeploymentRiskMail, redis = null, logger = console }) {
  const deploymentId = String(deployment?.id || "");
  const commit = String(sha || "unknown");
  const rule = String(finding?.code || "DEPLOYMENT_RISK");
  if (!deploymentId || !rule) return { sent: false, reason: "missing-identity" };
  const key = `deployment-risk-alert:${deploymentId}:${rule}`;
  let accepted;
  try {
    const client = redis ?? (await import("../config/redis.js")).default;
    accepted = await client.set(key, "sending", { NX: true, EX: ALERT_TTL_SECONDS });
  } catch (error) {
    logger.warn(`[deployment-risk] admin e-posta tekilleştirme kilidi alınamadı: ${error.message}`);
    return { sent: false, reason: "dedupe-unavailable" };
  }
  if (accepted !== "OK") return { sent: false, reason: "already-alerted" };
  try {
    const result = await send({ deployment, finding, sha, source, containment });
    if (!result?.delivered) {
      const client = redis ?? (await import("../config/redis.js")).default;
      await client.del(key).catch(() => {});
      return { sent: false, reason: "mail-not-delivered" };
    }
    return { sent: true };
  } catch (error) {
    const client = redis ?? (await import("../config/redis.js")).default;
    await client.del(key).catch(() => {});
    logger.warn(`[deployment-risk] admin e-postası gönderilemedi: ${error.message}`);
    return { sent: false, reason: "mail-error" };
  }
}
