// Askıdaki hesaplar: 23. günde uyarı, 30. günde veri silme (db/193). Faturalar ve hesap satırı kalır; hesap
// askıda kalır, böylece aynı e-postayla yeniden kayıt olunamaz. Silme, panelin "hizmeti sil" akışıyla aynı
// adımları izler (veritabanları -> dağıtımlar (yasal log arşivi dahil) -> Coolify projesi -> TERMINATED).
// SUSPENDED_PURGE_MODE: enforce (varsayılan) | dry-run (yalnız raporlar) | off.
import sql from "../config/db.js";
import { isRecipientSuppressed, sendAdminSuspendedPurgeMail, sendSuspendedPurgeWarningMail } from "./mailer.js";

export function purgeMode(env = process.env) {
  const v = String(env.SUSPENDED_PURGE_MODE ?? "enforce").trim().toLowerCase();
  return ["enforce", "dry-run", "off"].includes(v) ? v : "enforce";
}

async function defaultDeps() {
  const [services, managed, deployments, coolify, cleanup, serviceCancel] = await Promise.all([
    import("./services.js"), import("./managed-databases.js"), import("./deployments.js"),
    import("./coolify.js"), import("./service-project-cleanup.js"), import("./service-cancel.js"),
  ]);
  return {
    // Paddle aboneliği açık kalırsa silinen hesabın kartı çekilmeye devam eder; önce Paddle'da iptal edilir (hata → silme ertelenir).
    cancelService: async (userId, serviceId) => {
      const current = await services.findService(userId, serviceId);
      if (current) await serviceCancel.cancelPaddleSubscriptionForService({ ...current, status: "SUSPENDED" });
      return services.cancelService(userId, serviceId);
    },
    terminateService: services.terminateService,
    listDeployments: services.listDeployments,
    removeAllManagedDatabasesForService: managed.removeAllManagedDatabasesForService,
    removeDeployment: deployments.removeDeployment,
    removeServiceProject: (uuid) => cleanup.removeServiceProject(uuid, coolify.deleteProject),
  };
}

/** Tek hizmetin tüm kaynaklarını siler ve TERMINATED yapar. */
export async function purgeService(userId, service, deps) {
  if (service.status !== "CANCELLED") {
    const cancelled = await deps.cancelService(userId, service.service_id);
    if (!cancelled) throw new Error(`hizmet iptal edilemedi (${service.status})`);
  }
  await deps.removeAllManagedDatabasesForService(userId, service.service_id);
  const deployments = await deps.listDeployments(userId, service.service_id);
  for (const deployment of deployments) await deps.removeDeployment(userId, deployment.id, { detachAdopted: true });
  if (service.coolify_project_uuid) await deps.removeServiceProject(service.coolify_project_uuid);
  const terminated = await deps.terminateService(userId, service.service_id);
  if (!terminated) throw new Error("hizmet sonlandırılamadı");
  return deployments.length;
}

export async function runSuspendedAccountPurge({
  db = sql,
  env = process.env,
  deps = null,
  sendWarning = sendSuspendedPurgeWarningMail,
  sendAdmin = sendAdminSuspendedPurgeMail,
  isSuppressed = isRecipientSuppressed,
  logger = console,
} = {}) {
  const mode = purgeMode(env);
  if (mode === "off") return { mode, warned: 0, purged: [], failed: [] };

  // 1) 23. gün uyarıları
  let warned = 0;
  for (const r of await db`SELECT * FROM claim_suspended_purge_warnings(20)`) {
    let ok = false;
    try {
      if (await isSuppressed(r.recipient_email)) ok = true; // ulaşılamayan adres: tekrar denenmez, süre işler
      else ok = (await sendWarning({ userId: r.user_id, to: r.recipient_email, name: r.recipient_name, lang: r.recipient_language || "en", purgeAfter: r.purge_after }))?.delivered === true;
    } catch (error) {
      logger.warn(`[suspended-purge] uyarı gönderilemedi (${r.user_id}): ${error.message}`);
    }
    if (ok) warned += 1;
    else await db`SELECT release_suspended_purge_warning(${r.user_id}::uuid)`.catch(() => {});
  }

  // 2) 30. gün silme
  const purged = [];
  const failed = [];
  const due = await db`SELECT * FROM suspended_accounts_due_for_purge(5)`;
  if (due.length && mode === "enforce" && !deps) deps = await defaultDeps();
  for (const account of due) {
    const userId = account.user_id;
    try {
      const [allowed] = await db`SELECT suspended_account_purge_allowed(${userId}::uuid) AS ok`;
      if (!allowed?.ok) continue; // arada askıdan çıkarıldı
      const services = await db`SELECT * FROM suspended_account_open_services(${userId}::uuid)`;
      if (mode === "dry-run") {
        purged.push({ userId, services: services.length, dryRun: true });
        continue;
      }
      for (const service of services) await purgeService(userId, service, deps);
      const [marked] = await db`SELECT mark_suspended_account_purged(${userId}::uuid) AS ok`;
      if (!marked?.ok) throw new Error("açık hizmet kaldı; sonraki turda yeniden denenecek");
      purged.push({ userId, services: services.length });
    } catch (error) {
      logger.warn(`[suspended-purge] ${userId} silinemedi: ${error.message}`);
      failed.push({ userId, services: 0, error: String(error.message).slice(0, 200) });
    }
  }
  if (purged.length || failed.length) {
    await Promise.resolve(sendAdmin({ purged, failed, mode })).catch((error) => logger.warn(`[suspended-purge] yönetici özeti gönderilemedi: ${error.message}`));
  }
  return { mode, warned, purged, failed };
}

export function scheduleSuspendedAccountPurge({ intervalMs = Number(process.env.SUSPENDED_PURGE_INTERVAL_MS || 6 * 60 * 60_000), logger = console, runExclusive = null } = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const task = async () => {
        const result = await runSuspendedAccountPurge({ logger });
        if (result.warned || result.purged.length || result.failed.length) {
          logger.log(`[suspended-purge] ${result.mode}: uyarı ${result.warned}, silinen ${result.purged.length}, hata ${result.failed.length}`);
        }
      };
      if (runExclusive) await runExclusive(task); else await task();
    } catch (error) {
      logger.warn(`[suspended-purge] tur başarısız: ${error.message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 5 * 60_000).unref?.();
  return setInterval(() => void run(), Math.max(15 * 60_000, intervalMs)).unref?.();
}
