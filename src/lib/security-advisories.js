import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { isConfigured, sendCriticalSecurityAdvisoryMail } from "./mailer.js";

export function validSecurityAdvisory(value) {
  if (!value || typeof value !== "object") return false;
  return typeof value.cve === "string" && /^CVE-[0-9]{4}-[0-9]{4,10}$/.test(value.cve)
    && typeof value.component === "string" && /^[A-Za-z0-9@][A-Za-z0-9 @./_+()-]{0,79}$/.test(value.component)
    && typeof value.fixedVersion === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,49}$/.test(value.fixedVersion);
}

async function deliverCriticalSecurityMail() {
  const owners = await sql`SELECT owner_id FROM claim_critical_security_mail()`;
  for (const { owner_id } of owners) {
    try {
      // Resolve the current verified address only at delivery time.
      const [recipient] = await withUser(owner_id, tx => tx`
        SELECT u.email FROM users u
        WHERE u.id = ${owner_id} AND u.status = 'ACTIVE' AND u.email_verified
          AND EXISTS (
            SELECT 1 FROM deployment_security_notices n
            JOIN deployments d ON d.id = n.deployment_id AND d.user_id = n.owner_id
            JOIN services s ON s.id = d.service_id AND s.status <> 'TERMINATED'
            WHERE n.owner_id = u.id AND n.state <> 'RESOLVED'
              AND n.advisory_reviewed_at >= n.detected_at
              AND n.advisory_reviewed_at > now() - interval '7 days'
          )
          AND NOT EXISTS (
            SELECT 1 FROM auth_mail_suppressions m
            WHERE m.email_hash = encode(sha256(convert_to(lower(btrim(u.email)), 'UTF8')), 'hex')
          )`);
      if (recipient) await sendCriticalSecurityAdvisoryMail(recipient.email);
    } catch {
      console.warn("[security-advisories] delivery failed");
    }
  }
}

export function scheduleCriticalSecurityMail() {
  if (!isConfigured() || process.env.INTERNAL_MODE === "true" ||
      process.env.SECURITY_RISK_EMAIL_ENABLED === "false") return;

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await deliverCriticalSecurityMail();
    } catch {
      console.warn("[security-advisories] delivery cycle failed");
    } finally {
      running = false;
    }
  }

  void tick();
  // Kritik güvenlik postası dakika hassasiyeti gerektirmez; 5 dk bekleme yeterli.
  const intervalMs = Math.max(60_000, Number(process.env.SECURITY_ADVISORY_INTERVAL_MS) || 5 * 60_000);
  setInterval(tick, intervalMs).unref();
}
