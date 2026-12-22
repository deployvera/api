// Proje yedekleri (PROJECT_BACKUPS_ENABLED, varsayılan KAPALI): bir dağıtımın "her şeyi" için tek görünüm.
//
//  - Ayar anlık görüntüsü: ortam değişkenleri + derleme ayarları + çalışan commit. Şifreli olarak bizim
//    veritabanımızda (project_config_snapshots, db/252). Geri yükleme: önce PRE_RESTORE anlık görüntüsü, sonra
//    ayarlar → değişkenler (fazlalar silinir) → commit'e yeniden derleme ya da ortamı uygulama.
//    NOT: deployments.js env değerlerini bilinçli olarak yalnız Coolify'da tutar; bu özellik açılınca değerlerin
//    şifreli bir kopyası da bizde durur. Bayrak sahibin bu kararıyla açılır (docs/ops/PROJECT_BACKUPS.md).
//  - Dosya yedekleri (named volume): host'taki gece off-site yedeği her volume'ü ayrı arşivler ve
//    volume_backups'a dizin satırı yazar. Geri yükleme isteği kaydedilir; host betiği işler (canlı veri üzerine
//    yazdığı için API konteyneri Docker'a dokunmaz).
//  - Veritabanları: kendi yedek akışları vardır (database-backups.js); burada yalnız bağlantı verilir.
//
// Bütün iş mantığı enjekte edilen bağımlılıklarla yazılır; smoke testi DB/Coolify olmadan çalışır.

// Tür başına ayrı sınır: elle alınan bir patlama ya da art arda geri yüklemeler günlük yedekleri silemesin.
export const SNAPSHOT_KEEP = Object.freeze({ SCHEDULED: 14, MANUAL: 20, PRE_RESTORE: 10 });
export const MAX_RESTORE_ENVS = 200; // setEnvBulk sınırı; aşan yedek yazmaya başlamadan reddedilir
export const SCHEDULE_MAX_AGE_HOURS = 20;
const STAMP = /^[0-9]{8}T[0-9]{6}Z$/;
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{7,64}$/;

export class ProjectBackupError extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); this.code = code; this.status = status; this.extra = extra; }
}

/** Bayrak + isteğe bağlı kullanıcı listesi (ilk aşamada yalnız deneme hesapları). */
export function projectBackupsEnabled(userId, env = process.env) {
  if (String(env.PROJECT_BACKUPS_ENABLED || "").toLowerCase() !== "true") return false;
  const allow = String(env.PROJECT_BACKUPS_USER_IDS || "").split(",").map((v) => v.trim()).filter(Boolean);
  return allow.length === 0 || allow.includes(String(userId));
}

/** Şifre bağlamı dağıtıma bağlıdır: bir anlık görüntü başka bir dağıtıma taşınıp çözülemez. */
const cryptoContext = (deploymentId) => `project-config:${deploymentId}`;

/** Coolify derleme listesinden son başarılı derlemenin commit'i. */
export function lastFinishedCommit(history) {
  const builds = Array.isArray(history) ? history : Array.isArray(history?.deployments) ? history.deployments : [];
  const sha = builds.find((build) => String(build?.status).toLowerCase() === "finished")?.commit;
  return typeof sha === "string" && SHA.test(sha) ? sha : null;
}

const publicSnapshot = (row) => ({
  id: row.id, kind: row.kind, commitSha: row.commit_sha ?? null, envCount: row.env_count, createdAt: row.created_at,
});

/**
 * @param {object} deps
 *  findDeployment(userId,id), listEnv(userId,id), setEnvBulk(userId,id,vars), removeEnvVar(userId,id,envUuid),
 *  getBuildSettings(userId,id), updateBuildSettings(userId,id,input), deployCommit(userId,id,sha),
 *  applyRuntimeEnvironment(userId,id), listBuilds(coolifyUuid), encrypt(v,ctx), decrypt(v,ctx),
 *  snapshots: { insert(userId,row), list(userId,deploymentId), get(userId,deploymentId,id), prune(userId,deploymentId,keep) },
 *  volumes: { list(resourceUuid), requests(userId,deploymentId), request(userId,row) }
 */
export function makeProjectBackups(deps) {
  const enabled = deps.enabled ?? projectBackupsEnabled;

  async function owned(userId, deploymentId) {
    if (!enabled(userId)) throw new ProjectBackupError("FEATURE_DISABLED", "Proje yedekleri henüz açık değil", 404);
    if (!UUID.test(String(deploymentId))) throw new ProjectBackupError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı", 404);
    const deployment = await deps.findDeployment(userId, deploymentId);
    if (!deployment) throw new ProjectBackupError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı", 404);
    if (deployment.adopted === true) throw new ProjectBackupError("ADOPTED_RESOURCE_PROTECTED", "Bağlı kaynak korumalıdır", 403);
    return deployment;
  }

  function requireConfirmation(deployment, confirmation) {
    if (String(confirmation ?? "").trim() !== String(deployment.name ?? "")) {
      throw new ProjectBackupError("RESTORE_CONFIRMATION_REQUIRED", "Onay için proje adını aynen yazın");
    }
  }

  async function snapshot(userId, deployment, kind) {
    const envs = await deps.listEnv(userId, deployment.id);
    // Motor değer okutmaz: boş değerlerle alınan yedek geri yüklenince müşterinin sırlarını silerdi.
    if (envs.some((env) => env.value_hidden)) throw new ProjectBackupError("BACKUP_UNSUPPORTED", "Bu projenin değişken değerleri okunamadığı için ayar yedeği alınamıyor", 409);
    let buildSettings = null;
    try { buildSettings = await deps.getBuildSettings(userId, deployment.id); }
    catch { buildSettings = null; } // Compose/servis gibi ayarı panelden düzenlenemeyen kaynaklar: yalnız değişkenler.
    let commitSha = null;
    try { commitSha = lastFinishedCommit(await deps.listBuilds(deployment.coolify_app_uuid)); } catch { commitSha = null; }
    const payload = {
      v: 1,
      envs: envs.map(({ key, value, is_buildtime }) => ({ key, value: String(value ?? ""), buildTime: is_buildtime === true })),
      buildSettings,
      commitSha,
    };
    const row = await deps.snapshots.insert(userId, {
      deployment_id: deployment.id, kind, commit_sha: commitSha, env_count: payload.envs.length,
      payload_enc: deps.encrypt(JSON.stringify(payload), cryptoContext(deployment.id)),
    });
    await deps.snapshots.prune(userId, deployment.id, kind, SNAPSHOT_KEEP[kind]);
    return publicSnapshot(row);
  }

  async function list(userId, deploymentId) {
    const deployment = await owned(userId, deploymentId);
    const [snapshots, volumeRows, requests] = await Promise.all([
      deps.snapshots.list(userId, deployment.id),
      deployment.coolify_app_uuid ? deps.volumes.list(deployment.coolify_app_uuid) : [],
      deps.volumes.requests(userId, deployment.id),
    ]);
    return {
      config: snapshots.map(publicSnapshot),
      volumes: volumeRows.map((r) => ({ stamp: r.stamp, volume: r.volume, sizeBytes: Number(r.size_bytes) })),
      volumeRestores: requests.map((r) => ({ id: r.id, volume: r.volume, stamp: r.stamp, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at })),
    };
  }

  async function createSnapshot(userId, deploymentId) {
    return snapshot(userId, await owned(userId, deploymentId), "MANUAL");
  }

  async function restoreSnapshot(userId, deploymentId, snapshotId, { confirmation } = {}) {
    const deployment = await owned(userId, deploymentId);
    requireConfirmation(deployment, confirmation);
    if (!UUID.test(String(snapshotId))) throw new ProjectBackupError("SNAPSHOT_NOT_FOUND", "Yedek bulunamadı", 404);
    const row = await deps.snapshots.get(userId, deployment.id, snapshotId);
    if (!row) throw new ProjectBackupError("SNAPSHOT_NOT_FOUND", "Yedek bulunamadı", 404);
    let payload;
    try { payload = JSON.parse(deps.decrypt(row.payload_enc, cryptoContext(deployment.id))); }
    catch { throw new ProjectBackupError("SNAPSHOT_UNREADABLE", "Yedek okunamadı", 409); }
    if (!Array.isArray(payload?.envs) || payload.envs.length > MAX_RESTORE_ENVS) {
      throw new ProjectBackupError("SNAPSHOT_UNREADABLE", "Yedek bu panelden geri yüklenemiyor (çok fazla değişken)", 409);
    }

    // Geri dönülebilsin: şimdiki hâl önce kaydedilir; kaydedilemezse hiçbir şey değişmez.
    let safety;
    try { safety = await snapshot(userId, deployment, "PRE_RESTORE"); }
    catch { throw new ProjectBackupError("SNAPSHOT_FAILED", "Geri yükleme öncesi güvenlik yedeği alınamadı; hiçbir şey değiştirilmedi", 503); }

    // Güvenlik görüntüsünden sonraki bir adım bozulursa yarım kalmış olabilir: müşteriye geri dönüş noktası verilir.
    let result, redeployCommit;
    try {
      if (payload.buildSettings) {
        // Sürüm alanları değişkenlerle birlikte geri gelir; ayarlarda "keep" ikinci kez yazmayı önler.
        await deps.updateBuildSettings(userId, deployment.id, { ...payload.buildSettings, nodeVersion: "keep", phpVersion: "keep", pythonVersion: "keep" });
      }
      const wanted = new Set(payload.envs.map((env) => env.key));
      const current = await deps.listEnv(userId, deployment.id);
      result = payload.envs.length ? await deps.setEnvBulk(userId, deployment.id, payload.envs) : { saved: 0, skipped: [] };
      for (const env of current) if (!wanted.has(env.key)) await deps.removeEnvVar(userId, deployment.id, env.uuid);

      const currentCommit = lastFinishedCommit(await deps.listBuilds(deployment.coolify_app_uuid).catch(() => null));
      redeployCommit = payload.commitSha && deployment.commit_deploy_supported && payload.commitSha !== currentCommit;
      if (redeployCommit) await deps.deployCommit(userId, deployment.id, payload.commitSha);
      else await deps.applyRuntimeEnvironment(userId, deployment.id);
    } catch (error) {
      throw new ProjectBackupError("RESTORE_INCOMPLETE",
        "Geri yükleme yarıda kaldı; değişikliklerden önceki hâle güvenlik yedeğinden dönebilirsiniz", 502,
        { safetySnapshotId: safety.id, cause: String(error?.code ?? "UNKNOWN").slice(0, 64) });
    }
    return { restoredFrom: snapshotId, safetySnapshot: safety, envsRestored: result.saved, skipped: result.skipped ?? [], redeployedCommit: redeployCommit ? payload.commitSha : null };
  }

  async function requestVolumeRestore(userId, deploymentId, { volume, stamp, confirmation } = {}) {
    const deployment = await owned(userId, deploymentId);
    requireConfirmation(deployment, confirmation);
    // Yedek Coolify volume'unundur; motor kendi volume'unu bağlar, geri yükleme müşterinin görmediği yere yazardı.
    if (deployment.runtime === "ENGINE") throw new ProjectBackupError("BACKUP_UNSUPPORTED", "Yeni altyapıda çalışan projede dosya yedeği henüz geri yüklenemiyor", 409);
    if (!VOLUME.test(String(volume)) || !STAMP.test(String(stamp))) throw new ProjectBackupError("VOLUME_BACKUP_NOT_FOUND", "Dosya yedeği bulunamadı", 404);
    // Volume ve tarih yalnız bu dağıtımın kendi yedek listesinden kabul edilir.
    const rows = deployment.coolify_app_uuid ? await deps.volumes.list(deployment.coolify_app_uuid) : [];
    if (!rows.some((r) => r.volume === volume && r.stamp === stamp)) throw new ProjectBackupError("VOLUME_BACKUP_NOT_FOUND", "Dosya yedeği bulunamadı", 404);
    try {
      const row = await deps.volumes.request(userId, { deployment_id: deployment.id, volume, stamp });
      return { id: row.id, volume, stamp, status: row.status };
    } catch (error) {
      if (error?.code === "23505") throw new ProjectBackupError("RESTORE_IN_PROGRESS", "Bu depolama için bekleyen bir geri yükleme var", 409);
      throw error;
    }
  }

  /** Günlük tur: son anlık görüntüsü 20 saatten eski dağıtımlar. Hata bir dağıtımda kalır. */
  async function runScheduled({ targets, logger = console }) {
    let created = 0, failed = 0;
    for (const target of targets) {
      if (!enabled(target.user_id)) continue;
      try {
        const deployment = await deps.findDeployment(target.user_id, target.id);
        if (!deployment || deployment.adopted === true) continue;
        await snapshot(target.user_id, deployment, "SCHEDULED");
        created += 1;
      } catch (error) {
        failed += 1;
        logger.warn?.(`[project-backup] ${String(target.id).slice(0, 8)} anlık görüntü alınamadı: ${String(error?.code ?? error?.message ?? "").slice(0, 80)}`);
      }
    }
    return { created, failed };
  }

  return { list, createSnapshot, restoreSnapshot, requestVolumeRestore, runScheduled };
}
