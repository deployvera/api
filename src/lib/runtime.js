/**
 * Çalışma zamanı cephesi: bir dağıtımın yaşam döngüsü çağrıları COOLIFY (src/lib/coolify.js'e aynen delege) ya da ENGINE
 * (src/lib/engine-runtime.js, kendi motorumuz) üzerinden yürür. Hangisinin kullanılacağını `deployments.runtime` belirler.
 *
 * KURALLAR
 *  - ENGINE_RUNTIME_ENABLED kapalıyken (varsayılan) HER ZAMAN COOLIFY kullanılır; yönetici geçişi de reddedilir (kill switch).
 *  - COOLIFY yolu Coolify'ı eskisiyle aynı argümanlarla çağırır: davranış değişmez.
 *  - Hiçbir şey kendiliğinden ENGINE'e geçmez: geçiş yalnız POST /admin/deployments/:id/runtime ile elle (bkz. runtime-switch.js).
 *
 * TRAFİK GEÇİŞİ (cutover) BU DOSYADA YOK, ayrı sonraki adımdır:
 *  ENGINE'e geçiş yalnız iş yükünü kurar (replicas 0, hosts boş, ortam değişkenleri tohumlanır); Coolify uygulamasına dokunulmaz,
 *  müşteri trafiği Coolify'da kalır. Sonraki adım (elle, ayrı uç): motorda hosts yazmak + replicas 1 + ilk derleme sağlıklı olunca
 *  ön proxy'de alan adı rotasını motora çevirmek; geri dönüş önce rotayı Coolify'a çevirmektir. `applyDomains` bu yüzden ENGINE'de
 *  yalnız motorda zaten hosts varsa (cutover yapılmışsa) günceller; yoksa hiçbir şey yazmaz.
 */
import * as coolify from "./coolify.js";
import {
  createEngineClient, engineRuntimeEnabled, workloadIdFor, buildIdOf, releaseIdOf, EngineRuntimeError,
} from "./engine-runtime.js";
import { engineGitSource } from "./git-read-token.js";

/** Testler için: sahte fetch'li istemci enjekte eder (null = varsayılana dön). */
export const __setEngineClient = (value) => { client = value; };
let gitSource = engineGitSource;
export const __setGitSource = (value) => { gitSource = value ?? engineGitSource; };

/** 'ENGINE' yalnız bayrak açık + satır ENGINE + iş yükü kimliği varsa; aksi halde 'COOLIFY'. */
export const runtimeOf = (deployment, env = process.env) =>
  engineRuntimeEnabled(env) && deployment?.runtime === "ENGINE" && deployment?.engine_workload_id ? "ENGINE" : "COOLIFY";
export const isEngine = (deployment, env) => runtimeOf(deployment, env) === "ENGINE";

const wid = (deployment) => deployment.engine_workload_id || workloadIdFor(deployment.id);
const pad = (release) => ({ deployments: [{ deployment_uuid: buildIdOf(release.id) }], release });

// ---------------------------------------------------------------- yaşam ---

/** options COOLIFY'a aynen gider ({force, source, branch, actorUserId}); ENGINE'de {ref} commit/dal olarak okunur. */
export async function deploy(deployment, options = {}) {
  if (!isEngine(deployment)) return coolify.triggerDeploy(deployment.coolify_app_uuid, options);
  const { token } = await gitSource(deployment);
}

export async function restart(deployment) {
  if (!isEngine(deployment)) return coolify.restartApplication(deployment.coolify_app_uuid);
  return pad(await engine().restart(wid(deployment)));
}

export async function stop(deployment) {
  if (!isEngine(deployment)) return coolify.stopApplication(deployment.coolify_app_uuid);
  return engine().stop(wid(deployment));
}

/** ENGINE: yayında sürüm yoksa (hiç yayınlanmamış) başlat bir derleme olur; varsa yalnız replicas 1. */
export async function start(deployment) {
  if (!isEngine(deployment)) return coolify.startApplication(deployment.coolify_app_uuid);
  const workload = await engine().getWorkload(wid(deployment));
  if (workload?.current_release == null) return deploy(deployment);
  return engine().start(wid(deployment));
}

/** control() için tür-bazlı eylem (COOLIFY: eski ACTIONS tablosu; ENGINE: yukarıdakiler). */
export async function control(deployment, action, kind, uuid) {
  if (isEngine(deployment)) return { start, stop, restart }[action](deployment);
  return { start: coolify.startResource, stop: coolify.stopResource, restart: coolify.restartResource }[action](kind, uuid);
}

export async function rollback(deployment, target) {
  if (!isEngine(deployment)) return coolify.rollbackApplication(deployment.coolify_app_uuid, target);
  const release = Number(target);
  if (!Number.isSafeInteger(release) || release < 1) throw new EngineRuntimeError("INVALID_RELEASE");
  return pad(await engine().rollback(wid(deployment), release));
}

export async function cancelBuild(deployment, buildId) {
  if (!isEngine(deployment)) return coolify.cancelDeployment(buildId);
  const release = releaseIdOf(buildId);
  if (!release) throw new EngineRuntimeError("INVALID_RELEASE");
  return engine().cancel(wid(deployment), release);
}

// ------------------------------------------- silme / askı / arşiv ---
// Satır COOLIFY'a dönmüş ya da bayrak kapatılmış olsa da motordaki iş yükü durdurulabilmeli ve silinebilmeli,
// bu yüzden bu yol ENGINE_RUNTIME_ENABLED'a bakmaz (adres ve belirteç yine şarttır).
/** 404 = zaten yok = iş tamam. */
const gone = (error) => { if (error?.status !== 404) throw error; return null; };

export async function removeWorkload(deployment) {
  if (deployment?.engine_workload_id) await holder().remove(deployment.engine_workload_id).catch(gone);
}

/** Motorda çalışan iş yükü varsa durdurur; durdurduysa true. */
export async function stopWorkload(deployment) {
  const id = deployment?.engine_workload_id;
  if (!id) return false;
  const workload = await holder().getWorkload(id).catch(gone);
  if (!(Number(workload?.replicas) > 0)) return false;
  await holder().stop(id).catch(gone);
  return true;
}

export const engineBuilds = async (deployment, take) =>
  rawBuildsFrom(await holder().listReleases(deployment.engine_workload_id, take));

export async function engineBuildLog(deployment, buildId) {
  return releaseToRawBuild(await holder().getRelease(wid(deployment), releaseIdOf(buildId)), { withLog: true });
}

const lookupByCoolifyUuid = async (uuid) => {
  const { default: sql } = await import("../config/db.js");
  const [row] = await sql`SELECT * FROM deployment_runtime_lookup(${uuid})`;
  return row;
};

/** Yalnız Coolify kimliğini bilen yaptırım yolları (askı taraması, güvenlik karantinası) için. */
export async function stopWorkloadByCoolifyUuid(uuid, { lookup = lookupByCoolifyUuid } = {}) {
  if (!process.env.ENGINE_RUNTIME_URL) return false; // motorsuz kurulum: ek sorgu yok
  return stopWorkload(await lookup(uuid));
}

/** coolify.stopResource + aynı kaynağın motordaki iş yükü. Biri başarısızsa öteki yine denenir. */
export async function stopResource(kind, uuid) {
  const results = await Promise.allSettled([
    String(kind).toUpperCase() === "DATABASE" ? false : stopWorkloadByCoolifyUuid(uuid),
    coolify.stopResource(kind, uuid),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return results[1].value;
}

// ---------------------------------------------------------------- okuma ---

/** ENGINE: { workload, releases }; COOLIFY: Coolify kaynak kaydı (syncStatus COOLIFY yolu eski kodla çalışır, bunu kullanmaz). */
export async function status(deployment) {
  if (!isEngine(deployment)) return coolify.getResource(deployment.coolify_resource_kind, deployment.coolify_app_uuid);
  const id = wid(deployment);
  const [workload, releases] = await Promise.all([engine().getWorkload(id), engine().listReleases(id, 3)]);
  return { workload, releases };
}

/** Her iki çalışma zamanı için Coolify biçimli ham derleme listesi (en yeni önce). */
export async function listBuilds(deployment, page) {
  if (!isEngine(deployment)) {
    return page ? coolify.listApplicationDeployments(deployment.coolify_app_uuid, page) : coolify.listApplicationDeployments(deployment.coolify_app_uuid);
  }
  const { skip = 0, take = 20 } = page ?? {};
  const releases = await engine().listReleases(wid(deployment), Math.min(100, skip + take));
  return (Array.isArray(releases) ? releases : []).slice(skip, skip + take).map((r) => releaseToRawBuild(r));
}

/** Tek derlemenin ham kaydı + günlüğü (COOLIFY: tam kayıt; ENGINE: motorun sürüm kaydı Coolify biçiminde). */
export async function buildLog(deployment, buildId) {
  if (!isEngine(deployment)) return coolify.getDeployment(buildId);
  const release = releaseIdOf(buildId);
  if (!release) throw new EngineRuntimeError("INVALID_RELEASE");
  return releaseToRawBuild(await engine().getRelease(wid(deployment), release), { withLog: true });
}

export async function runtimeLogs(deployment, tail = 200) {
  if (!isEngine(deployment)) return coolify.getResourceLogs(deployment.coolify_resource_kind, deployment.coolify_app_uuid, tail);
  return { logs: String(await engine().logs(wid(deployment), tail) ?? "") };
}

// ------------------------------------------------------------ yapılandırma ---

/** ENGINE: motor PUT tüm değişkenleri DEĞİŞTİRİR; `vars` {KEY: "v" | {value, scope}} bütün küme olmalı. COOLIFY: tek tek yazılmaz (bu yol yalnız ENGINE içindir). */
export async function setEnv(deployment, vars) {
  if (!isEngine(deployment)) throw new EngineRuntimeError("COOLIFY_ENV_USES_LEGACY_PATH");
  return engine().putEnv(wid(deployment), vars);
}

/** Yalnız ad listesi (motor değerleri hiç döndürmez). */
export async function listEnvNames(deployment) {
  if (!isEngine(deployment)) {
    const all = await coolify.listResourceEnvs(deployment.coolify_resource_kind, deployment.coolify_app_uuid);
    return (Array.isArray(all) ? all : []).filter((env) => !env.is_preview).map((env) => env.key);
  }
  const result = await engine().listEnv(wid(deployment));
  return Array.isArray(result?.keys) ? result.keys.map(String) : [];
}

/** urls: https adres listesi (Coolify'a gittiği gibi). ENGINE: yalnız cutover yapılmışsa (motorda hosts doluysa) hosts'u günceller. */
export async function applyDomains(deployment, urls) {
  if (!isEngine(deployment)) return coolify.setApplicationDomains(deployment.coolify_app_uuid, urls);
  const workload = await engine().getWorkload(wid(deployment));
  if (!Array.isArray(workload?.hosts) || workload.hosts.length === 0) return { skipped: "no_traffic_yet" };
}

/** İstemci IP kipi değişince: COOLIFY'da host uzlaştırıcısı DB'den okur (burada iş yok); ENGINE spec'i eşitlenir. */
export async function applyClientIpMode(deployment, mode) {
  if (!isEngine(deployment)) return null;
  const current = await engine().getWorkload(wid(deployment));
  return engine().patchWorkload(wid(deployment), { spec: { ...(current?.spec ?? {}), client_ip_mode: engineClientIpMode(mode) } });
}

export async function applyResourceLimits(deployment, share) {
  if (!isEngine(deployment)) return coolify.setApplicationResourceLimits(deployment.coolify_app_uuid, share);
  const current = await engine().getWorkload(wid(deployment));
  const buildMemory = memoryMb(share.buildLimits?.memory);
  const buildCpus = Number(share.buildLimits?.cpus);
  if (buildMemory || buildCpus > 0) spec.build = { ...(buildMemory ? { memory_mb: buildMemory } : {}), ...(buildCpus > 0 ? { cpus: buildCpus } : {}) };
  else delete spec.build;
  return engine().patchWorkload(wid(deployment), { spec });
}
