/**
 * Yönetici elle geçişi: bir dağıtımı COOLIFY <-> ENGINE arasında çevirir (POST /admin/deployments/:id/runtime).
 *
 * ENGINE'e geçiş: hazırlık denetimi (engelleyici listesi) -> motorda iş yükü oluştur/yamala (replicas 0, hosts BOŞ) ->
 * Coolify'daki ortam değişkenlerini motora tohumla (PUT, değerler yalnız bellekte, loglanmaz) -> bayrağı çevir.
 * Coolify uygulamasına DOKUNULMAZ ve trafik TAŞINMAZ; trafik geçişi (hosts + ön proxy rotası) ayrı sonraki adımdır (bkz. runtime.js).
 * COOLIFY'a dönüş yalnız bayrağı çevirir (motordaki iş yükü replicas 0 olarak kalır; yeniden geçişte yamalanır).
 * Kalıcı depolama: motor bir birimi ancak iş yükünün kendi etiketiyle (engine.workload + engine.uid) bağlar, bu yüzden veri kopyalanmadan önce
 * iş yükünün var olması gerekir. İlk istek iş yükünü hazırlar ama PERSISTENT_VOLUMES ile durur; kopyadan sonra volumesCopied: true ile yinelenir.
 * Her adımda hata olursa bayrak çevrilmez; yarım kalan iş yükü bir sonraki denemede PATCH ile eşitlenir (idempotent).
 */
import {
  createEngineClient, engineRuntimeEnabled, workloadBody, patchBodyFrom, workloadIdFor, engineClientIpMode, EngineRuntimeError,
} from "./engine-runtime.js";
import { engineGitSource } from "./git-read-token.js";
import { listApplicationScheduledTasks } from "./coolify.js";
import { buildLimitsForService, servicePoolSlice } from "./deployment-resources.js";
import { domainUrlsOf, engineExtras, envForEngine, readReadinessInput, readinessBlockers, readinessWarnings, volumeView } from "./runtime-readiness.js";

export class RuntimeSwitchError extends Error {
  constructor(code, message, { status = 409, blockers, volumes } = {}) {
    super(message);
    this.name = "RuntimeSwitchError";
    this.code = code;
    this.status = status;
    if (blockers) this.blockers = blockers;
    if (volumes?.length) this.volumes = volumes;
  }
}

/**
 * Motor iş yükünü kurar (idempotent), ortamı tohumlar ve zamanlanmış görevleri yazar (replicas 0 iken motor görev çalıştırmaz). Bayrağa dokunmaz. Dönüş: { workloadId, envSkipped }.
 * `ctx` bağlamını yöneticinin okuduğu Coolify uygulama kaydından kurar; trafik (hosts) bilerek yok.
 */
export async function provisionWorkload({ deployment, app, storages, tasks, envs, client }) {
  const source = await engineGitSource(deployment);
  const extras = engineExtras({ deployment, app, storages, tasks });
  const body = workloadBody(deployment, {
    buildPack: app?.build_pack ?? deployment.build_pack,
    baseDirectory: app?.base_directory,
    dockerfileLocation: app?.dockerfile_location,
    healthPath: app?.health_check_enabled && app?.health_check_path ? app.health_check_path : "/",
    ...extras.body,
    domainUrls: domainUrlsOf(deployment), withHosts: false, gitUrl: source.url,
    buildLimits: buildLimitsForService({ plan_id: deployment.plan_id }),
    cgroupParent: servicePoolSlice(deployment.service_id, deployment.service_resource_pool_state),
  });
  try {
    await client.createWorkload(body);
  } catch (error) {
    if (error?.status !== 409) throw error;
    // PATCH spec'i bütünüyle değiştirir; daha önce motordayken kurulmuş veritabanı bağları kopmasın.
    const databases = (await client.getWorkload(body.id))?.spec?.databases;
    await client.patchWorkload(body.id, patchBodyFrom(databases?.length ? { ...body, spec: { ...body.spec, databases } } : body));
  }
  const { vars, skipped } = envForEngine(envs);
  await client.putEnv(body.id, { ...vars, ...extras.vars });
  for (const task of extras.tasks) await client.putTask(body.id, task.name, task.body);
  return { workloadId: body.id, envSkipped: skipped };
}

/**
 * deps: { enabled, findDeployment, getApplication, listStorages, listScheduledTasks, countManaged, listOwnDatabases?, listEnvs, setRuntime, client }
 * Dönüş: { runtime, workloadId, changed, envSkipped, clientIpHeaderOnly?, warnings?, volumes? }.
 */
export async function switchRuntime({ ownerId, deploymentId, runtime, confirm, volumesCopied }, deps) {
  if (!deps.enabled()) throw new RuntimeSwitchError("RUNTIME_SWITCH_DISABLED", "Motor çalışma zamanı kapalı (ENGINE_RUNTIME_ENABLED)", { status: 409 });
  if (!["ENGINE", "COOLIFY"].includes(runtime)) throw new RuntimeSwitchError("RUNTIME_INVALID", "runtime ENGINE ya da COOLIFY olmalı", { status: 400 });
  const deployment = await deps.findDeployment(ownerId, deploymentId);
  if (!deployment) throw new RuntimeSwitchError("DEPLOYMENT_NOT_FOUND", "Dağıtım bulunamadı", { status: 404 });
  if (typeof confirm !== "string" || confirm !== deployment.name) {
    throw new RuntimeSwitchError("CONFIRM_MISMATCH", "confirm dağıtım adıyla birebir aynı olmalı", { status: 400 });
  }
  if (deployment.runtime === runtime) return { runtime, workloadId: deployment.engine_workload_id ?? null, changed: false, envSkipped: [] };
  if (runtime === "COOLIFY") {
    await deps.setRuntime(ownerId, deploymentId, "COOLIFY", null);
    return { runtime, workloadId: deployment.engine_workload_id ?? null, changed: true, envSkipped: [] };
  }
  const input = await readReadinessInput(ownerId, deployment, deps);
  const volumes = volumeView(input);
  const blockers = readinessBlockers({ ...input, volumesCopied });
  const notReady = () => new RuntimeSwitchError("RUNTIME_NOT_READY", "Dağıtım motora geçmeye hazır değil", { status: 409, blockers, volumes });
  if (blockers.some(({ code }) => code !== "PERSISTENT_VOLUMES")) throw notReady();
  // Kimlik iş yükü kurulmadan ÖNCE yazılır: kurulum yarıda kalırsa da silme yolu motordaki iş yükünü bulur.
  await deps.setRuntime(ownerId, deploymentId, "COOLIFY", workloadIdFor(deployment.id));
  const { workloadId, envSkipped } = await provisionWorkload({ ...input, client: deps.client() });
  // Yalnız veri kopyası eksik: iş yükü hazır (kopyanın hedefi belli), bayrak çevrilmez.
  if (blockers.length) throw notReady();
  await deps.setRuntime(ownerId, deploymentId, "ENGINE", workloadId);
  // Şeffaf IP isteyen proje motorda header kipine düştüyse yönetici yanıtta görür.
  const clientIpHeaderOnly = deployment.client_ip_mode === "TRANSPARENT" && engineClientIpMode(deployment.client_ip_mode) === "header";
  return { runtime, workloadId, changed: true, envSkipped, clientIpHeaderOnly, warnings: readinessWarnings(input), volumes };
}

/** Üretim bağımlılıkları (index.js ve deployments.js tarafından kullanılır). */
export const defaultDeps = ({ findDeployment, getApplication, listStorages, listEnvs, listScheduledTasks = listApplicationScheduledTasks, countManaged, listOwnDatabases, setRuntime }) => ({
  enabled: () => engineRuntimeEnabled(),
  findDeployment, getApplication, listStorages, listEnvs, listScheduledTasks, countManaged, listOwnDatabases, setRuntime,
  client: () => createEngineClient(),
});
export { workloadIdFor, EngineRuntimeError };
