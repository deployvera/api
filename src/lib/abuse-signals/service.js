/**
 * Bulguyu eyleme çevirir: allowlist -> denetim kaydı -> proje karantinası -> sahip bildirimi.
 * Tüm bağımlılıklar enjekte edilebilir (testler DB/Coolify/SMTP'siz çalışır).
 * Ödeme/fiyat mantığına dokunmaz.
 */
import { LEVELS } from "./rules.js";
import { classifyIncident, containmentPlan, CLASSIFICATION } from "./runtime.js";
import { buildCompromiseNotice } from "./notice.js";

const safeCode = (v) => String(v || "").replace(/[^A-Z0-9_]/g, "").slice(0, 80);

async function defaultDeps() {
  const [{ default: sql }, { withUser }, coolify, mailer, risk, runtime] = await Promise.all([
    import("../../config/db.js"), import("../db-context.js"), import("../coolify.js"),
    import("../mailer.js"), import("../deployment-risk-notification.js"), import("../runtime.js"),
  ]);
  return {
    allowedRules: async (userId, deploymentId) => {
      const rows = await sql`SELECT rule_code FROM abuse_signal_allowed_rules(${userId}::uuid, ${deploymentId ?? null}::uuid)`;
      return new Set(rows.map((r) => r.rule_code));
    },
    record: async (e) => {
      const [row] = await sql`SELECT * FROM abuse_signal_record(${e.kind}, ${e.ruleCode}, ${e.level}, ${e.weight}, ${e.classification},
        ${e.action}, ${e.userId ?? null}::uuid, ${e.deploymentId ?? null}::uuid, ${JSON.stringify(e.evidence || {})}::text::jsonb)`;
      return { id: row?.event_id ?? null, inserted: Boolean(row?.inserted) };
    },
    quarantineProject: async ({ userId, deployment }) => {
      const uuid = deployment?.coolify_app_uuid;
      if (uuid) {
        await coolify.setApplicationAutoDeploy(uuid, false).catch(() => {});
        await coolify.setApplicationAccess(uuid, [], "PRIVATE").catch(() => {});
        await runtime.stopResource(String(deployment.coolify_resource_kind || "APPLICATION").toUpperCase(), uuid).catch(() => {});
      }
      if (deployment?.id) {
        await withUser(userId, (tx) => tx`
          UPDATE deployments SET auto_deploy = FALSE, exposure = 'PRIVATE', status = 'STOPPED',
                 quarantined_at = COALESCE(quarantined_at, NOW()), quarantine_reason = 'ABUSE_SIGNAL', updated_at = NOW()
          WHERE id = ${deployment.id}`);
      }
      return { quarantined: true };
    },
    suspendAccount: async (args) => (await import("../deployment-risk-containment.js")).containDeploymentRisk(args),
    isPayingDeployment: async (deploymentId) => (await import("../paid-risk-grace.js")).isPayingDeployment(deploymentId),
    openPaidGrace: async (args) => (await import("../paid-risk-grace.js")).openPaidGrace(args),
    claimNotice: async (eventId) => (await sql`SELECT * FROM abuse_signal_claim_notice(${eventId}::uuid)`)[0] ?? null,
    setNoticeResult: (eventId, result) => sql`SELECT abuse_signal_set_notice_result(${eventId}::uuid, ${result})`,
    sendOwnerMail: mailer.sendOwnerSecurityNoticeMail,
    notifyAdmin: risk.notifyAdminDeploymentRiskOnce,
    supportEmail: process.env.SUPPORT_EMAIL || "support@deployvera.com",
    panelUrl: `${(process.env.PANEL_URL || "https://deployvera.com").replace(/\/+$/, "")}/clientarea`,
    // 2026-11-23: varsayılan AÇIK. Kötü niyet şüphesi + block seviyesi hesabı, hizmetleri ve dış erişimi kapatır
    // (deployment-risk-containment). Yalnız ABUSE_SIGNALS_SUSPEND_ACCOUNT=false ile kapatılır.
    allowSuspend: process.env.ABUSE_SIGNALS_SUSPEND_ACCOUNT !== "false",
    logger: console,
  };
}

/**
 * Admin e-postasındaki "Otomatik müdahale" satırı için özet (mailer.describeRiskContainment biçimi).
 * Eskiden yalnız {quarantined:true} gidiyor, e-posta "Hesap askıya alınamadı · 0 hizmet" diyordu.
 */
export function adminContainmentSummary(containment, plan) {
  if (!containment) return null;
  if (containment.paidGrace) return containment;
  if (containment.error) return { ...(containment.account || {}), error: containment.error };
  if (containment.account) return { ...containment.account, projectQuarantined: Boolean(containment.quarantined) };
  if (plan?.quarantineProject) {
    return containment.quarantined
      ? { projectOnly: true, projectQuarantined: true }
      : { error: "PROJECT_QUARANTINE_FAILED" };
  }
  return null;
}

/** Sahibe nötr bildirim (tek sefer: claim) + sonucu olay kaydına yaz. */
async function noticeOwner(eventId, deps) {
  if (!eventId) return { sent: false, reason: "no-event" };
  try {
    const claim = await deps.claimNotice(eventId);
    if (!claim) return { sent: false, reason: "already-sent-or-no-owner" };
    const content = buildCompromiseNotice({
      lang: claim.user_language, name: claim.user_name, projectName: claim.project_name,
      supportEmail: deps.supportEmail, panelUrl: deps.panelUrl,
    });
    const res = await deps.sendOwnerMail({ to: claim.user_email, content });
    await deps.setNoticeResult(eventId, res?.delivered ? "SENT" : "NOT_DELIVERED").catch(() => {});
    return { sent: Boolean(res?.delivered) };
  } catch (error) {
    await deps.setNoticeResult(eventId, "ERROR").catch(() => {});
    deps.logger.warn(`[abuse-signals] sahip bildirimi gönderilemedi: ${error?.message ?? error}`);
    return { sent: false, reason: "error" };
  }
}

/**
 * finding: rules.js / runtime.js çıktısı (abuse:true). ctx: classifyIncident bağlamı.
 * Dönüş: { allowlisted, block, level, classification, eventId, containment }.
 */
export async function handleAbuseFinding({ finding, userId, deployment, source = "deploy", sha = null, ctx = {} }, injected = null) {
  const deps = injected ?? (await defaultDeps());
  const logger = deps.logger ?? console;
  const code = safeCode(finding?.code);
  const level = finding?.level;
  const out = { allowlisted: false, block: false, level, classification: null, eventId: null, containment: null };
  if (!code || !Object.values(LEVELS).includes(level)) return out;

  try {
    const allowed = await deps.allowedRules(userId, deployment?.id);
    if (allowed?.has(code)) return { ...out, allowlisted: true };
  } catch (error) {
    logger.warn(`[abuse-signals] allowlist okunamadı (kural uygulanmaya devam): ${error?.message ?? error}`);
  }

  const classification = classifyIncident({
    source: finding.source || (source === "runtime" ? "runtime" : "repo"),
    staticRepoFinding: finding.source !== "runtime",
    ...ctx,
  });
  out.classification = classification;
  let plan = containmentPlan({ level, classification, allowSuspend: Boolean(deps.allowSuspend) });
  // Ücretli müşteri: proje karantinası/hesap askıya alma yerine 24 saatlik düzeltme süresi; derleme yine engellenir.
  const paying = level !== LEVELS.WARN && deployment?.id && deps.isPayingDeployment
    ? await deps.isPayingDeployment(deployment.id).catch(() => false) : false;
  if (paying) plan = { quarantineProject: false, suspendAccount: false, blockDeploy: source === "deploy", notifyOwner: false, paidGrace: true };
  out.block = plan.blockDeploy;

  let action = plan.paidGrace ? "PAID_GRACE_WARNING" : plan.quarantineProject ? "PROJECT_QUARANTINED" : "WARN_ONLY";
  try {
    const rec = await deps.record({
      kind: source === "runtime" ? "RUNTIME" : "REPO", ruleCode: code, level, weight: Number(finding.weight) || 0,
      classification, action, userId, deploymentId: deployment?.id ?? null,
      evidence: { ...(finding.evidence || {}), sha: sha ? String(sha).slice(0, 12) : undefined },
    });
    out.eventId = rec.id;
    out.firstSeen = rec.inserted;
  } catch (error) {
    logger.error(`[abuse-signals] denetim kaydı yazılamadı: ${error?.message ?? error}`);
  }

  if (plan.paidGrace) {
    try { out.containment = await deps.openPaidGrace({ deployment, finding: { ...finding, code } }); }
    catch (error) {
      out.containment = { paidGrace: true, error: `PAID_GRACE_FAILED: ${String(error?.message ?? error).slice(0, 60)}` };
      logger.error(`[abuse-signals] OPS UYARISI ücretli müşteri uyarısı açılamadı: ${error?.message ?? error}`);
    }
  }
  if (plan.quarantineProject) {
    try { out.containment = await deps.quarantineProject({ userId, deployment }); }
    catch (error) { logger.error(`[abuse-signals] proje karantinası başarısız: ${error?.message ?? error}`); out.containment = { quarantined: false }; }
  }
  if (plan.suspendAccount) {
    try {
      const account = await deps.suspendAccount({ userId, deployment, finding, sha, source });
      out.containment = { ...out.containment, account };
      if (!account?.userSuspended || (account?.failedStops?.length ?? 0) > 0) {
        out.containment.error = account?.skippedReason === "admin-owner" ? null
          : `ACCOUNT_CONTAINMENT_INCOMPLETE user=${Boolean(account?.userSuspended)} failedStops=${account?.failedStops?.length ?? 0}`;
      }
    } catch (error) {
      logger.error(`[abuse-signals] hesap karantinası başarısız: ${error?.message ?? error}`);
      out.containment = { ...out.containment, error: `ACCOUNT_SUSPEND_FAILED: ${String(error?.message ?? error).slice(0, 60)}` };
    }
    if (out.containment?.error) logger.error(`[abuse-signals] OPS UYARISI otomatik müdahale eksik: rule=${code} ${out.containment.error}`);
  }
  if (deps.notifyAdmin && deployment?.id) {
    await deps.notifyAdmin({ deployment, finding: { code, message: `${classification}: ${finding.message || code}` }, sha, source, containment: adminContainmentSummary(out.containment, plan) })
      .catch((e) => logger.warn(`[abuse-signals] admin uyarısı gönderilemedi: ${e?.message ?? e}`));
  }
  if (plan.notifyOwner && out.firstSeen !== false) out.notice = await noticeOwner(out.eventId, deps);
  logger.error(`[abuse-signals] rule=${code} level=${level} class=${classification} action=${action} source=${source}`);
  return out;
}

/** Çalışma zamanı kancası (runtime-process-guard vb. çağırır): snapshot -> bulgu -> eylem. */
export async function handleRuntimeSnapshot({ snapshot, baseline, userId, deployment, ctx = {} }, injected = null) {
  const { evaluateRuntimeSnapshot } = await import("./runtime.js");
  const { finding } = evaluateRuntimeSnapshot(snapshot, baseline);
  if (!finding) return { finding: null };
  const result = await handleAbuseFinding({ finding, userId, deployment, source: "runtime", ctx: { ...ctx, source: "runtime" } }, injected);
  return { finding, ...result };
}

export { CLASSIFICATION };
