import { requiresFullSuspension } from "./risk-severity.js";

const ACTIVE_BUILD_STATUSES = new Set(["queued", "in_progress", "running", "pending"]);

function safeRuleCode(code) {
  return /^[A-Z0-9_]{1,80}$/.test(String(code || "")) ? String(code) : "DEPLOYMENT_POLICY_BLOCKED";
}

function formatContainmentError(finding) {
  const code = String(finding?.code || "DEPLOYMENT_POLICY_BLOCKED").replace(/[^A-Z0-9_]/g, "").slice(0, 80);
  const message = String(finding?.message || "Güvenlik politikası ihlali nedeniyle durduruldu.")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 300);
  return `${code}: ${message}`;
}

async function loadDefaultDeps() {
  const [
    { default: sql },
    { withUser },
    admin,
    { listActiveOwnedServices },
    { stopAllForService, stopAllForAccount },
    { stopAllManagedDatabasesForService },
    coolify,
    { revokeAllSessions },
    { revokeAllAccessTokensForUser },
    mfa,
    { revokeAllAgentCredentials },
    runtime,
  ] = await Promise.all([
    import("../config/db.js"),
    import("./db-context.js"),
    import("./admin.js"),
    import("./user-suspension.js"),
    import("./deployments.js"),
    import("./managed-databases.js"),
    import("./coolify.js"),
    import("./refresh-tokens.js"),
    import("./access-token-revocation.js"),
    import("./mfa.js"),
    import("./agent-credentials-revocation.js"),
    import("./runtime.js"),
  ]);

  return {
    getUserRole: async (userId) => {
      const [row] = await sql`SELECT auth_user_role(${userId}) AS role`;
      return row?.role ?? null;
    },
    setUserStatus: admin.setUserStatus,
    listServices: (userId) => listActiveOwnedServices(withUser, userId),
    setServiceStatus: admin.setServiceStatus,
    stopDeployments: stopAllForService,
    stopAccountDeployments: stopAllForAccount,
    stopDatabases: stopAllManagedDatabasesForService,
    sweepAccount: async (userId) => (await import("./suspended-resource-sweeper.js")).sweepSuspendedAccountResources({ userId }),
    isTrustedAccount: async (userId) => (await import("./account-trust.js")).isTrustedAccount(userId),
    softPriorCount: async (userId) => {
      const [row] = await sql`SELECT soft_containment_prior_count(${userId}::uuid, 30) AS n`;
      return Number(row?.n ?? 0);
    },
    recordSoftContainment: async (userId, deploymentId, rule) => {
      await sql`SELECT soft_containment_record(${userId}::uuid, ${deploymentId}::uuid, ${rule})`;
    },
    isPayingDeployment: async (deploymentId) => (await import("./paid-risk-grace.js")).isPayingDeployment(deploymentId),
    openPaidGrace: async (args) => (await import("./paid-risk-grace.js")).openPaidGrace(args),
    listAccountDeployments: (userId) => sql`SELECT id, user_id, service_id FROM admin_list_account_deployments(${userId}::uuid)`,
    getDeploymentMetadata: async (userId, deploymentId) => {
      const [row] = await withUser(userId, (tx) => tx`
        SELECT id, user_id, coolify_app_uuid, coolify_resource_kind
        FROM deployments
        WHERE id = ${deploymentId}
      `);
      return row ?? null;
    },
    disableUserAutoDeploy: (userId) => withUser(userId, (tx) => tx`
      UPDATE deployments
      SET auto_deploy = FALSE, updated_at = NOW()
      WHERE user_id = ${userId} AND auto_deploy = TRUE
    `),
    releasePublicPort: (userId, deploymentId) => withUser(userId, (tx) => tx`
      SELECT public_port_release(${deploymentId}::uuid) AS released
    `),
    markDeploymentQuarantined: (userId, deploymentId, { reasonMessage, stopped }) => withUser(userId, (tx) => (
      stopped
        ? tx`
          UPDATE deployments
          SET auto_deploy = FALSE, exposure = 'PRIVATE', status = 'STOPPED',
              last_error = COALESCE(${reasonMessage}, last_error), updated_at = NOW()
          WHERE id = ${deploymentId}
        `
        : tx`
          UPDATE deployments
          SET auto_deploy = FALSE, exposure = 'PRIVATE',
              last_error = COALESCE(${reasonMessage}, last_error), updated_at = NOW()
          WHERE id = ${deploymentId}
        `
    )),
    listApplicationDeployments: coolify.listApplicationDeployments,
    cancelDeployment: coolify.cancelDeployment,
    setApplicationAutoDeploy: coolify.setApplicationAutoDeploy,
    setApplicationAccess: coolify.setApplicationAccess,
    stopResource: runtime.stopResource,
    revokeAllSessions,
    revokeAllAccessTokensForUser,
    revokeUnlock: mfa.revokeUnlock,
    revokeReauth: mfa.revokeReauth,
    revokeAllAgentCredentials,
    logger: console,
  };
}

/**
 * Güvenlik kuralı eşleştiğinde hesabı, hizmetleri ve konteynerleri acilen karantinaya alır:
 * - Admin hesapları kilitlenmez (yalnız çağran yol deploy'u durdurur ve uyarı gönderir).
 * - Hesap SUSPENDED yapılır ve tüm oturum/JWT/PAT/OAuth/MFA jetonları iptal edilir.
 * - Aktif Coolify build'leri iptal edilir, auto_deploy kapatılır, genel alan adı/port/erişim
 *   PRIVATE yapılarak kaldırılır ve konteyner/kaynak durdurulur (kendi kendine başlamaz).
 * - Sahip olunan aktif hizmetler SUSPENDED yapılır; diğer dağıtım ve veritabanları durdurulur.
 * Kademeli askı: PHISHING/OBFUSCATED/MINING/ATTACK/REMOTE_AGENT ve diğer her kod (bilinmeyen dahil) hep tam askı.
 * Yalnız izinli üç kod (proxy/tünel, kumar; risk-severity.js) güvenilir hesapta (account-trust.js) ve 30 günde ilk bulguysa YALNIZ
 * tetikleyen dağıtımı durdurur; hesap ACTIVE kalır, oturumlar korunur, sahibe bildirim düşer. Güven kontrolü
 * hata verirse, ikinci bulguda ya da dağıtım durdurulamazsa tam askıya düşülür (fail closed).
 */
export function createDeploymentRiskContainment(overrides = {}) {
  let resolved = null;
  const getDeps = async () => {
    if (!resolved) {
      const defaults = Object.keys(overrides).length > 0 && overrides._skipDefaultLoad ? {} : await loadDefaultDeps();
      resolved = { ...defaults, ...overrides };
    }
    return resolved;
  };

  async function quarantineTarget(target, reasonMessage, deps) {
    const logger = deps.logger ?? console;
    let uuid = target?.coolify_app_uuid || null;
    let kind = String(target?.coolify_resource_kind || "APPLICATION").toUpperCase();
    const ownerId = target?.user_id || null;
    const deploymentId = target?.id || null;

    if ((!uuid || !target?.coolify_resource_kind) && deploymentId && ownerId) {
      try {
        const meta = await deps.getDeploymentMetadata(ownerId, deploymentId);
        if (meta) {
          uuid ||= meta.coolify_app_uuid;
          kind = String(meta.coolify_resource_kind || kind).toUpperCase();
        }
      } catch (error) {
        logger.warn(`[deployment-risk] dağıtım meta verisi okunamadı (${deploymentId}): ${error?.message ?? error}`);
      }
    }

    let stopSucceeded = false;
    if (uuid) {
      if (kind === "APPLICATION") {
        try {
          const history = await deps.listApplicationDeployments(uuid);
          const jobs = Array.isArray(history) ? history : history?.deployments || [];
          const activeJobs = jobs.filter((job) => ACTIVE_BUILD_STATUSES.has(String(job?.status || "").toLowerCase()));
          if (activeJobs.length > 0) {
            await Promise.allSettled(
              activeJobs
                .map((job) => job?.deployment_uuid || job?.uuid)
                .filter(Boolean)
                .map((jobUuid) => deps.cancelDeployment(jobUuid)),
            );
          }
        } catch (error) {
          logger.warn(`[deployment-risk] aktif derlemeler iptal edilemedi (${uuid}): ${error?.message ?? error}`);
        }

        await deps.setApplicationAutoDeploy(uuid, false).catch((error) => {
          logger.warn(`[deployment-risk] Coolify auto_deploy kapatılamadı (${uuid}): ${error?.message ?? error}`);
        });
        await deps.setApplicationAccess(uuid, [], "PRIVATE").catch((error) => {
          logger.warn(`[deployment-risk] Coolify dış erişim kapatılamadı (${uuid}): ${error?.message ?? error}`);
        });
      }

      try {
        await deps.stopResource(kind, uuid);
        stopSucceeded = true;
      } catch (error) {
        if (error?.status === 404) {
          stopSucceeded = true;
        } else {
          logger.error(`[deployment-risk] konteyner durdurulamadı (${kind}:${uuid}): ${error?.message ?? error}`);
        }
      }
    }

    if (deploymentId && ownerId) {
      await deps.releasePublicPort(ownerId, deploymentId).catch((error) => {
        logger.warn(`[deployment-risk] genel port serbest bırakılamadı (${deploymentId}): ${error?.message ?? error}`);
      });
      await deps.markDeploymentQuarantined(ownerId, deploymentId, {
        reasonMessage,
        stopped: stopSucceeded,
      }).catch((error) => {
        logger.warn(`[deployment-risk] dağıtım kaydı karantinaya güncellenemedi (${deploymentId}): ${error?.message ?? error}`);
      });
    }

    return {
      targetId: deploymentId || uuid || "unknown",
      uuid,
      stopSucceeded,
    };
  }

  async function trySoftContainment({ userId, deployment, finding, reasonMessage, deps, summary, logger, source }) {
    let eligible = false;
    try {
      eligible = Boolean(deps.isTrustedAccount) && (await deps.isTrustedAccount(userId)) === true
        && Number(await deps.softPriorCount(userId)) === 0;
    } catch (error) {
      logger.warn(`[deployment-risk] güven kontrolü başarısız, tam askıya geçiliyor (${String(userId).slice(0, 8)}): ${error?.message ?? error}`);
      return null;
    }
    if (!eligible) return null;

    const target = {
      id: deployment.id,
      user_id: deployment.user_id || userId,
      coolify_app_uuid: deployment.coolify_app_uuid || null,
      coolify_resource_kind: deployment.coolify_resource_kind || "APPLICATION",
    };
    const outcome = await quarantineTarget(target, reasonMessage, deps);
    if (!outcome.uuid || !outcome.stopSucceeded) {
      logger.error(`[deployment-risk] güvenilir hesapta proje durdurulamadı, tam askıya geçiliyor (${String(deployment.id).slice(0, 8)})`);
      return null;
    }
    summary.stoppedDeployments.push(outcome.targetId);
    summary.contained = true;
    summary.softStop = true;
    try { await deps.recordSoftContainment(userId, deployment.id, safeRuleCode(finding?.code)); }
    catch (error) {
      summary.noticeError = String(error?.message ?? error).slice(0, 80);
      logger.error(`[deployment-risk] OPS UYARISI proje durduruldu ama sahip bildirimi yazılamadı (${String(deployment.id).slice(0, 8)}): ${error?.message ?? error}`);
    }
    logger.error(`[deployment-risk] kademeli müdahale (yalnız proje) source=${source} user=${String(userId).slice(0, 8)} rule=${finding?.code || "UNKNOWN"}`);
    return summary;
  }

  return async function containDeploymentRisk({ userId, deployment, finding, source = "periodic" } = {}) {
    const deps = await getDeps();
    const logger = deps.logger ?? console;
    const summary = {
      contained: false,
      skippedReason: null,
      userSuspended: false,
      suspendedServiceIds: [],
      stoppedDeployments: [],
      failedStops: [],
    };

    if (!userId) {
      summary.skippedReason = "missing-user";
      return summary;
    }

    try {
      const role = await deps.getUserRole(userId);
      if (role === "admin") {
        summary.skippedReason = "admin-owner";
        return summary;
      }
    } catch (error) {
      logger.warn(`[deployment-risk] kullanıcı rolü doğrulanamadı (${userId}): ${error?.message ?? error}`);
    }

    // Ücretli müşteri: hesap/hizmet askıya alınmaz; 24 saatlik düzeltme süresi + sahibe uyarı (paid-risk-grace.js).
    if (deployment?.id && deps.isPayingDeployment && await deps.isPayingDeployment(deployment.id)) {
      summary.skippedReason = "paid-grace";
      try { summary.paidGrace = await deps.openPaidGrace({ deployment, finding }); }
      catch (error) {
        summary.paidGrace = { paidGrace: true, error: String(error?.message ?? error).slice(0, 80) };
        logger.error(`[deployment-risk] OPS UYARISI ücretli müşteri uyarısı açılamadı (${String(deployment.id).slice(0, 8)}): ${error?.message ?? error}`);
      }
      return summary;
    }

    const reasonMessage = formatContainmentError(finding);

    if (!requiresFullSuspension(finding?.code) && deployment?.id) {
      const soft = await trySoftContainment({ userId, deployment, finding, reasonMessage, deps, summary, logger, source });
      if (soft) return soft;
    }

    let accountDeployments = [];
    try {
      accountDeployments = await deps.listAccountDeployments(userId);
    } catch (error) {
      logger.warn(`[deployment-risk] hesap dağıtımları listelenemedi (${userId}): ${error?.message ?? error}`);
    }

    // Tetikleyen dağıtım (status FAILED/STOPPED olsa bile) ve aktif hesap dağıtımlarını tekilleştir.
    const targetsByKey = new Map();
    const addTarget = (entry) => {
      if (!entry) return;
      const key = entry.id ? `id:${entry.id}` : entry.coolify_app_uuid ? `uuid:${entry.coolify_app_uuid}` : null;
      if (!key) return;
      const existing = targetsByKey.get(key) || {};
      targetsByKey.set(key, {
        id: existing.id || entry.id || null,
        user_id: existing.user_id || entry.user_id || userId,
        coolify_app_uuid: existing.coolify_app_uuid || entry.coolify_app_uuid || null,
        coolify_resource_kind: existing.coolify_resource_kind || entry.coolify_resource_kind || "APPLICATION",
      });
    };
    addTarget(deployment);
    for (const row of accountDeployments) addTarget(row);

    for (const target of targetsByKey.values()) {
      const outcome = await quarantineTarget(target, reasonMessage, deps);
      if (outcome.uuid) {
        if (outcome.stopSucceeded) summary.stoppedDeployments.push(outcome.targetId);
        else summary.failedStops.push(outcome.targetId);
      }
    }

    try {
      const ok = await deps.setUserStatus(userId, "SUSPENDED");
      summary.userSuspended = Boolean(ok);
    } catch (error) {
      logger.error(`[deployment-risk] kullanıcı askıya alınamadı (${userId}): ${error?.message ?? error}`);
    }

    await Promise.allSettled([
      deps.revokeAllSessions(userId),
      deps.revokeAllAccessTokensForUser(userId),
      deps.revokeUnlock(userId),
      deps.revokeReauth(userId),
      deps.revokeAllAgentCredentials(userId),
      deps.disableUserAutoDeploy(userId),
    ]);

    try {
      const { suspendServicesForUser } = await import("./user-suspension.js");
      summary.suspendedServiceIds = await suspendServicesForUser(userId, "SUSPENDED", {
        listServices: deps.listServices,
        setServiceStatus: deps.setServiceStatus,
        stopDeployments: deps.stopDeployments,
        stopAccountDeployments: deps.stopAccountDeployments,
        stopDatabases: deps.stopDatabases,
        sweepAccount: deps.sweepAccount && (async (id) => {
          const sweep = await deps.sweepAccount(id);
          summary.sweptResources = sweep?.stopped ?? 0;
          for (const failure of sweep?.failed ?? []) summary.failedStops.push(`${failure.kind}:${failure.id}`);
          return sweep;
        }),
        logger,
      });
    } catch (error) {
      logger.error(`[deployment-risk] hizmetler askıya alınamadı (${userId}): ${error?.message ?? error}`);
    }

    summary.contained = summary.userSuspended || summary.stoppedDeployments.length > 0 || summary.suspendedServiceIds.length > 0;
    logger.error(
      `[deployment-risk] otomatik karantina source=${source} user=${String(userId).slice(0, 8)} rule=${finding?.code || "UNKNOWN"} `
      + `suspended=${summary.userSuspended} services=${summary.suspendedServiceIds.length} stopped=${summary.stoppedDeployments.length} failed=${summary.failedStops.length}`,
    );
    return summary;
  };
}

export const containDeploymentRisk = createDeploymentRiskContainment();
