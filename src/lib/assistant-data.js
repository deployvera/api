import { withUser } from "./db-context.js";
import { listBuilds, getBuild, logs, deploymentCommitStatus } from "./deployments.js";
import { listResourceEnvs } from "./coolify.js";
import { engineRowByCoolifyUuid, listEnvEntries } from "./runtime.js";
import { customerResourceUsage } from "./resource-usage.js";

/**
 * assistant-api.js'in `data` bağımlılığının gerçek uygulaması.
 *
 * Her sorgu jetonun hesabı için `withUser` (RLS) içinde çalışır ve ayrıca
 * `d.user_id = <hesap>` ister: işbirlikçi (paylaşımlı) hizmet dağıtımları
 * RLS ile okunabilir olsa da asistan yalnız hesabın KENDİ dağıtımlarını görür.
 * Mevcut kütüphane işlevleri (derleme/log/kullanım) yalnız ham veri kaynağı
 * olarak çağrılır; yanıt alanlarını assistant-api.js açıkça seçer.
 */

export async function listProjects(userId, deploymentIds) {
  return withUser(userId, (tx) => tx`
    SELECT d.id, d.name, d.status, d.build_pack, d.domain, d.custom_domain, d.repo_url, d.branch,
           d.source_provider, d.coolify_resource_kind, d.coolify_app_uuid, d.last_deployed_at, d.updated_at,
           s.plan_id, p.name AS plan_name, s.cpu_limit, s.memory_mb, s.disk_gb, s.app_quota
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    JOIN plans p ON p.id = s.plan_id
    WHERE d.user_id = ${userId} AND d.id = ANY(${deploymentIds}::uuid[])
    ORDER BY d.created_at DESC
  `);
}

export async function getProject(userId, deploymentId) {
  const [row] = await listProjects(userId, [deploymentId]);
  return row ?? null;
}

/** Son görüntü taraması (RLS + sahip filtresi); yoksa null. */
export async function latestScan(userId, deploymentId) {
  const [row] = await withUser(userId, (tx) => tx`
    SELECT scanned_at, critical_count, high_count, medium_count, low_count, unknown_count,
           fixable_count, top_findings, profile, base_kind
    FROM deployment_image_scans
    WHERE deployment_id = ${deploymentId} AND user_id = ${userId}
    ORDER BY scanned_at DESC LIMIT 1
  `);
  return row ?? null;
}

const rawEnvs = async (project) => {
  const engineRow = await engineRowByCoolifyUuid(project.coolify_app_uuid);
  return engineRow ? listEnvEntries(engineRow) : listResourceEnvs(project.coolify_resource_kind ?? "APPLICATION", project.coolify_app_uuid);
};

export const assistantData = {
  listProjects,
  getProject,
  latestScan,
  listBuilds: (userId, deploymentId, take) => listBuilds(userId, deploymentId, { skip: 0, take }),
  getBuild: (userId, deploymentId, buildId) => getBuild(userId, deploymentId, buildId),
  async runtimeLogs(userId, deploymentId, lines) {
    const result = await logs(userId, deploymentId, lines);
    return typeof result === "string" ? result : result?.logs;
  },
  // Değerler Coolify'dan yalnız boş/dolu bilgisi için okunur ve burada atılır.
  listEnv: rawEnvs,
  usage: (userId, range) => customerResourceUsage(userId, range),
  // Panelin "canlı sürüm geride" rozetiyle aynı kaynak (Redis'te 180 sn önbellekli).
  commitStatus: (userId, deploymentId) => deploymentCommitStatus(userId, deploymentId),
};

/**
 * Platform (yönetici) jetonu için salt okunur proje okuması (migration 197).
 * `adminId` jeton sahibi yöneticidir; SQL işlevi app.user_id'nin yönetici olduğunu ayrıca doğrular.
 * Dönen satırlar `user_id` (sahip) taşır: derleme/kullanım/tarama okumaları sahibin bağlamında
 * mevcut işlevlerle yapılır, böylece yeni bir veri yolu ya da yazma yolu açılmaz.
 */
export const platformData = {
  async listProjects(adminId) {
    const [row] = await withUser(adminId, (tx) => tx`SELECT assistant_platform_projects(NULL) AS projects`);
    return Array.isArray(row?.projects) ? row.projects : [];
  },
  async getProject(adminId, deploymentId) {
    const [row] = await withUser(adminId, (tx) => tx`SELECT assistant_platform_projects(${deploymentId}::uuid) AS projects`);
    return Array.isArray(row?.projects) ? (row.projects[0] ?? null) : null;
  },
};
