/**
 * Ücretli müşteride güvenlik kuralı eşleşmesi (db/189):
 *   - hesap ve hizmet askıya ALINMAZ; yeni derleme engellenir (çağıran 422 döner),
 *   - sahibe 5 dilde "24 saat içinde düzeltilmezse bu dağıtım durdurulacak" e-postası gider (uyarı başına bir kez),
 *   - süre dolunca depo yeniden taranır: eşleşme sürüyorsa YALNIZ o dağıtım durdurulup karantinaya alınır,
 *     temizse uyarı kapanır.
 * Ücretsiz/deneme hesapları bu akışa girmez (deployment-risk-containment hesabı askıya alır).
 * Bağımlılıklar enjekte edilebilir; testler DB/Coolify/SMTP'siz çalışır.
 */

export const PAID_GRACE_HOURS = Math.min(168, Math.max(1, Number(process.env.PAID_RISK_GRACE_HOURS) || 24));

async function defaultDeps() {
  const [{ default: sql }, { withUser }, coolify, mailer, risk, notice, policy, runtime] = await Promise.all([
    import("../config/db.js"), import("./db-context.js"), import("./coolify.js"), import("./mailer.js"),
    import("./deployment-risk-notification.js"), import("./abuse-signals/notice.js"), import("./repository-risk-policy.js"),
    import("./runtime.js"),
  ]);
  return {
    isPaying: async (deploymentId) => {
      const [row] = await sql`SELECT deployment_owner_is_paying(${deploymentId}::uuid) AS paying`;
      return row?.paying === true;
    },
    openWarning: async (deploymentId, rule, hours) => (await sql`SELECT * FROM risk_warning_open(${deploymentId}::uuid, ${rule}, ${hours})`)[0] ?? null,
    listDue: () => sql`SELECT * FROM risk_warnings_due()`,
    closeWarning: (deploymentId, resolution) => sql`SELECT risk_warning_close(${deploymentId}::uuid, ${resolution})`,
    inspect: policy.inspectRepositoryRisk,
    stopResource: runtime.stopResource,
    setAutoDeploy: coolify.setApplicationAutoDeploy,
    setAccess: coolify.setApplicationAccess,
    markQuarantined: (userId, deploymentId, reason) => withUser(userId, (tx) => tx`
      UPDATE deployments SET auto_deploy = FALSE, exposure = 'PRIVATE', status = 'STOPPED', last_error = ${reason},
             quarantined_at = COALESCE(quarantined_at, NOW()), quarantine_reason = 'RISK_GRACE_EXPIRED', updated_at = NOW()
      WHERE id = ${deploymentId}`),
    sendOwnerMail: mailer.sendOwnerSecurityNoticeMail,
    buildNotice: notice.buildPaidGraceNotice,
    notifyAdmin: risk.notifyAdminDeploymentRiskOnce,
    supportEmail: process.env.SUPPORT_EMAIL || "support@deployvera.com",
    panelUrl: `${(process.env.PANEL_URL || "https://deployvera.com").replace(/\/+$/, "")}/clientarea`,
    logger: console,
  };
}

const safeRule = (code) => (/^[A-Z0-9_]{1,80}$/.test(String(code || "")) ? String(code) : "SECURITY_POLICY");

/** Dağıtımın hizmeti ücretli mi (fiyatı > 0, deneme değil, ACTIVE). Hata olursa false: güvenli taraf eski akış. */
export async function isPayingDeployment(deploymentId, injected = null) {
  if (!deploymentId) return false;
  const deps = injected ?? (await defaultDeps());
  try { return await deps.isPaying(deploymentId); }
  catch (error) {
    (deps.logger ?? console).warn(`[risk-grace] ücretli müşteri durumu okunamadı (${String(deploymentId).slice(0, 8)}): ${error?.message ?? error}`);
    return false;
  }
}

/**
 * Uyarıyı aç (ya da açık olanı döndür) ve ilk açılışta sahibe e-posta gönder.
 * Dönüş (admin e-postası özeti için): { paidGrace: true, deadline, noticeSent, overdue }.
 */
export async function openPaidGrace({ deployment, finding }, injected = null) {
  const deps = injected ?? (await defaultDeps());
  const logger = deps.logger ?? console;
  const rule = safeRule(finding?.code);
  const row = await deps.openWarning(deployment.id, rule, PAID_GRACE_HOURS);
  const out = { paidGrace: true, deadline: row?.deadline_at ?? null, noticeSent: false, overdue: Boolean(row?.overdue) };
  if (row?.needs_notice && row.owner_email) {
    try {
      const content = deps.buildNotice({
        lang: row.owner_language, name: row.owner_name, projectName: row.project_name || deployment.name,
        ruleCode: rule, deadline: row.deadline_at, supportEmail: deps.supportEmail, panelUrl: deps.panelUrl,
      });
      const res = await deps.sendOwnerMail({ to: row.owner_email, content });
      out.noticeSent = Boolean(res?.delivered);
    } catch (error) {
      logger.warn(`[risk-grace] sahip uyarısı gönderilemedi (${String(deployment.id).slice(0, 8)}): ${error?.message ?? error}`);
    }
  }
  logger.warn(`[risk-grace] ücretli müşteri uyarısı: deployment=${String(deployment.id).slice(0, 8)} rule=${rule} deadline=${out.deadline ? new Date(out.deadline).toISOString() : "-"} notice=${out.noticeSent}`);
  return out;
}

/** warn seviyesindeki abuse bulgusu yaptırım gerektirmez. */
function actionable(finding) {
  return Boolean(finding) && !(finding.abuse && finding.level === "warn");
}

/**
 * Süresi dolan uyarılar: depo yeniden taranır. Eşleşme sürüyorsa yalnız dağıtım durdurulur (hesap/hizmet değil).
 * Tarama yapılamazsa uyarı açık kalır, sonraki turda yeniden denenir.
 */
export async function enforceDueRiskWarnings(injected = null) {
  const deps = injected ?? (await defaultDeps());
  const logger = deps.logger ?? console;
  const result = { due: 0, enforced: 0, fixed: 0, unavailable: 0, failed: 0 };
  for (const w of await deps.listDue()) {
    result.due += 1;
    let scan;
    try {
      scan = await deps.inspect({ userId: w.user_id, sourceProvider: w.source_provider, repoUrl: w.repo_url, branch: w.branch });
    } catch (error) {
      result.unavailable += 1;
      logger.warn(`[risk-grace] süre doldu ama depo taranamadı (${String(w.deployment_id).slice(0, 8)}): ${error?.code ?? error?.message ?? error}`);
      continue;
    }
    if (!actionable(scan?.finding)) {
      await deps.closeWarning(w.deployment_id, "FIXED");
      result.fixed += 1;
      logger.warn(`[risk-grace] düzeltildi, uyarı kapandı: deployment=${String(w.deployment_id).slice(0, 8)} rule=${w.rule_code}`);
      continue;
    }
    const kind = String(w.coolify_resource_kind || "APPLICATION").toUpperCase();
    let stopped = false;
    try {
      if (w.coolify_app_uuid) {
        if (kind === "APPLICATION") {
          await deps.setAutoDeploy(w.coolify_app_uuid, false).catch(() => {});
          await deps.setAccess(w.coolify_app_uuid, [], "PRIVATE").catch(() => {});
        }
        await deps.stopResource(kind, w.coolify_app_uuid);
      }
      stopped = true;
    } catch (error) {
      result.failed += 1;
      logger.error(`[risk-grace] OPS UYARISI süresi dolan dağıtım durdurulamadı (${String(w.deployment_id).slice(0, 8)}): ${error?.message ?? error}`);
    }
    const reason = `${safeRule(scan.finding.code)}: 24 saatlik düzeltme süresi doldu; dağıtım durduruldu.`;
    await deps.markQuarantined(w.user_id, w.deployment_id, reason).catch((error) => logger.warn(`[risk-grace] dağıtım kaydı güncellenemedi: ${error?.message ?? error}`));
    if (stopped) {
      await deps.closeWarning(w.deployment_id, "ENFORCED");
      result.enforced += 1;
    }
    if (deps.notifyAdmin) {
      await deps.notifyAdmin({
        deployment: { id: w.deployment_id, name: w.deployment_name },
        // Ayrı kod: açılıştaki admin e-postasıyla aynı 7 günlük tekilleştirme anahtarına düşmesin.
        finding: { code: "RISK_GRACE_EXPIRED", message: `${safeRule(scan.finding.code)}: ${scan.finding.message || ""}` },
        sha: scan.sha, source: "periodic",
        containment: { paidGrace: true, graceExpired: true, deploymentStopped: stopped },
      }).catch(() => {});
    }
  }
  return result;
}
