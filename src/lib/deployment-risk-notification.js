import { sendAdminDeploymentRiskMail } from "./mailer.js";

const ALERT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** At most one admin email per deployment and rule in a 7-day window. */
  const deploymentId = String(deployment?.id || "");
  const commit = String(sha || "unknown");
  const rule = String(finding?.code || "DEPLOYMENT_RISK");
  if (!deploymentId || !rule) return { sent: false, reason: "missing-identity" };
  const key = `deployment-risk-alert:${deploymentId}:${rule}`;
  let accepted;
    logger.warn(`[deployment-risk] admin e-posta tekilleştirme kilidi alınamadı: ${error.message}`);
    return { sent: false, reason: "dedupe-unavailable" };
  }
  if (accepted !== "OK") return { sent: false, reason: "already-alerted" };
  try {
    if (!result?.delivered) {
      return { sent: false, reason: "mail-not-delivered" };
    }
    return { sent: true };
  } catch (error) {
    logger.warn(`[deployment-risk] admin e-postası gönderilemedi: ${error.message}`);
    return { sent: false, reason: "mail-error" };
  }
}
