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
  releaseToRawBuild, rawBuildsFrom, hostsFromUrls, memoryMb, engineClientIpMode, enginePoolSpec, strategyFor, edgeForHosts, coolifyShapeOf, relPath,
} from "./engine-runtime.js";
import { engineGitSource } from "./git-read-token.js";

let client = null; // yalnız testin verdiği; holder() bayrağı kapalı bir istemciyi devralmasın diye varsayılan burada saklanmaz
export const engine = () => client ?? createEngineClient();
/** Testler için: sahte fetch'li istemci enjekte eder (null = varsayılana dön). */
export const __setEngineClient = (value) => { client = value; };
let gitSource = engineGitSource;
export const __setGitSource = (value) => { gitSource = value ?? engineGitSource; };

// Coolify yolunda triggerDeploy'un içindeki kapılar (hesap sınırı, depo risk taraması, ön kontrol, tetikleyici kaydı):
// motor derlemesi triggerDeploy'dan geçmediği için burada ayrıca çağrılır; yoksa taranmamış kod derlenirdi.
const defaultGates = {
  admit: async (userId, create) => (await import("./manual-build-admission.js")).admitManualBuild(userId, create),
  risk: coolify.repositoryRiskGate,
  preflight: coolify.buildPreflightGate,
  record: async (...args) => (await import("./build-trigger-store.js")).recordBuildTrigger(...args),
};
let gates = defaultGates;
export const __setDeployGates = (value) => { gates = value ? { ...defaultGates, ...value } : defaultGates; };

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
  const { source = "MANUAL", branch, actorUserId, ref } = options;
  if (source === "PUSH" && branch !== deployment.branch) return { deployments: [], ignored: true, reason: "BRANCH_MISMATCH" };
  if (source === "MANUAL" && actorUserId) return deployAdmitted(deployment, { source, ref }, actorUserId);
  const uuid = deployment.coolify_app_uuid;
  const application = await applicationView(deployment);
  const risk = await gates.risk(uuid, application);
  await gates.preflight(uuid, application, source, risk?.sha ?? null, { loadDeps: () => preflightDeps(deployment) });
  const { token } = await gitSource(deployment);
  const result = pad(await engine().deploy(wid(deployment), { ...(ref ? { ref } : {}), ...(token ? { git_token: token } : {}) }));
  // Kayıt yazılamazsa derleme yine kuyruktadır; hata dönmek ikinci bir derlemeye yol açardı.
  await gates.record(uuid, result, source).catch((error) => console.warn(`[runtime] tetikleyici kaydedilemedi: ${error?.code ?? error?.name}`));
  return result;
}

/** Hesap başına elle derleme sınırındaki kayıt: motor sürümü ancak iş yükü kimliğiyle birlikte sorgulanabilir. */
export const manualBuildRef = (deployment, buildId) => (isEngine(deployment) ? `${wid(deployment)}/${buildId}` : buildId);

async function deployAdmitted(deployment, options, actorUserId) {
  let result;
  try {
    await gates.admit(actorUserId, async () => {
      result = await deploy(deployment, options);
      return { deployments: result.deployments.map((build) => ({ deployment_uuid: manualBuildRef(deployment, build.deployment_uuid) })) };
    });
  } catch (error) {
    if (!["BUILD_IN_PROGRESS", "BUILD_GUARD_UNAVAILABLE"].includes(error?.code)) throw error;
    // triggerDeploy ile aynı hata: index.js bunu 409/503 olarak döndürür.
    throw Object.assign(new coolify.CoolifyError(error.code === "BUILD_IN_PROGRESS" ? 409 : 503, error.code), { code: error.code });
  }
  return result;
}

/** Ön kontrol motor verisiyle çalışır; motorun taşıyamadığı düzeltmeler uygulanmaz, müşteriye uyarı olarak kalır. */
async function preflightDeps(deployment) {
  const { defaultDeps } = await import("./build-preflight-gate.js");
  const unsupported = async () => { throw new EngineRuntimeError("ENGINE_SETTING_UNSUPPORTED"); };
  return {
    ...(await defaultDeps()),
    latestBuild: null, // değerler okunamadığı için "ayar değişmedi, aynı hata tekrar eder" kararı verilemez
    // Değer bilinmiyor; boş sanılıp "PORT boş" gibi yanlış bulgu üretmesin.
    listEnvs: async () => (await listEnvEntries(deployment)).map((env) => ({ ...env, value: "(gizli)" })),
    setBuildEnv: unsupported,
    setRuntimeEnv: unsupported,
    patchApplication: async (_uuid, body) => {
      if (Object.keys(body).join() !== "ports_exposes") return unsupported();
      return engine().patchWorkload(wid(deployment), { port: Number(body.ports_exposes) });
    },
  };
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
export const holder = () => client ?? createEngineClient({ env: { ...process.env, ENGINE_RUNTIME_ENABLED: "true" } });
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

/** Yalnız Coolify kimliğini bilen okuma yolları için: satır ENGINE ise {user_id, deployment_id, runtime, engine_workload_id}, değilse null. */
export async function engineRowByCoolifyUuid(uuid, { lookup = lookupByCoolifyUuid } = {}) {
  if (!engineRuntimeEnabled()) return null; // bayrak kapalıyken ek sorgu yok
  const row = await lookup(uuid);
  return isEngine(row) ? row : null;
}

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

/** COOLIFY: uygulama kaydı; ENGINE: iş yükünün aynı alan adlarıyla görünümü (ayar ekranları tek biçim okur). */
export async function applicationView(deployment) {
  if (!isEngine(deployment)) return coolify.getApplication(deployment.coolify_app_uuid);
  return coolifyShapeOf(await engine().getWorkload(wid(deployment)), deployment);
}

/**
 * ENGINE: geri dönülebilecek sürümler, imaj başına bir kayıt (yeniden başlatma ve geri dönüş aynı imajla yeni sürüm açar), en yeni önce.
 * Commit, o imajı üreten ilk derlemeden okunur; budanmış imaj listelenmez.
 */
export async function rollbackTargets(deployment) {
  const [workload, releases] = await Promise.all([engine().getWorkload(wid(deployment)), engine().listReleases(wid(deployment), 50)]);
  const ran = (Array.isArray(releases) ? releases : []).filter((r) => ["live", "superseded"].includes(r.status));
  const imageOf = (release) => release?.image || `release:${release?.id}`;
  const live = imageOf(ran.find((r) => String(r.id) === String(workload?.current_release)));
  const byImage = new Map();
  for (const release of ran) byImage.set(imageOf(release), [...(byImage.get(imageOf(release)) ?? []), release]);
  return [...byImage].flatMap(([image, same]) => {
    const target = same.find((r) => !r.image_purged_at);
    if (!target) return [];
    const commit = same.map((r) => releaseToRawBuild(r).commit).findLast(Boolean) ?? null;
    return [{ buildId: buildIdOf(target.id), commit, createdAt: target.created_at ?? null, isCurrent: image === live }];
  });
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

/** ENGINE değişkenleri Coolify satırı biçiminde. Motor değer döndürmez: `value` null, `value_hidden` true; kimlik değişkenin adıdır. */
export async function listEnvEntries(deployment) {
  const result = await engine().listEnv(wid(deployment));
  return (Array.isArray(result?.vars) ? result.vars : []).map(({ key, scope }) => ({
    uuid: key, key, value: null, value_hidden: true, is_preview: false, is_literal: true, is_multiline: false,
    is_buildtime: scope === "build" || scope === "both",
  }));
}

/** ENGINE'de değişken ekler/siler; adı geçmeyenlere dokunulmaz. set: {KEY: {value, scope}}, unset: [KEY]. */
export const changeEnv = (deployment, { set = {}, unset = [] }) => engine().patchEnv(wid(deployment), { set, unset });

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
  return writeHosts(deployment, workload, urls);
}

// noindex_hosts hosts'un alt kümesi olmak zorunda (motor 400 döner) ve müşterinin kendi alan adı noindex kalmamalı: ikisi birlikte yazılır.
const writeHosts = (deployment, workload, urls) => {
  const hosts = hostsFromUrls(urls);
  return engine().patchWorkload(wid(deployment), { hosts, spec: { ...(workload?.spec ?? {}), edge: edgeForHosts(hosts, workload?.spec?.edge) } });
};

/**
 * ENGINE erişim modu: PRIVATE adresleri kaldırır, PUBLIC yazar; konteyner çalışmaya devam eder (rota ön proxy'dedir).
 * Motorda adres yokken PRIVATE false döner: trafik henüz Coolify'daki kopyadadır ve motor onu kapatamaz.
 */
export async function applyExposure(deployment, urls, exposure) {
  const workload = await engine().getWorkload(wid(deployment));
  if (exposure === "PRIVATE" && !workload?.hosts?.length) return false;
  await writeHosts(deployment, workload, exposure === "PRIVATE" ? [] : urls);
  return true;
}

/** Önizleme parolası. settings: preview-auth.js previewCredentials çıktısı. ENGINE'e yalnız bcrypt özeti gider, yeniden başlatma gerekmez. */
export async function applyPreviewAuth(deployment, settings) {
  if (!isEngine(deployment)) return coolify.setApplicationPreviewAuth(deployment.coolify_app_uuid, settings);
  const workload = await engine().getWorkload(wid(deployment));
  // Trafik henüz motorda değilse parola hiçbir ziyaretçiyi durdurmaz; "korunuyor" demektense reddedilir.
  if (!workload?.hosts?.length) throw new EngineRuntimeError("ENGINE_NO_TRAFFIC_YET");
  let basicAuth = null;
  if (settings.is_http_basic_auth_enabled) {
    const { default: bcrypt } = await import("bcryptjs");
    basicAuth = { username: settings.http_basic_auth_username, password_hash: await bcrypt.hash(settings.http_basic_auth_password, 10) };
  }
  return engine().patchWorkload(wid(deployment), { spec: { ...workload.spec, edge: { ...workload.spec?.edge, basic_auth: basicAuth } } });
}

/** ENGINE git kaynağı (depo adresi ve/veya dal); kök dizin ve Dockerfile yolu korunur. */
export async function applySource(deployment, { repoUrl, branch }) {
  const { source } = await engine().getWorkload(wid(deployment));
  return engine().patchWorkload(wid(deployment), { source: { ...source, ...(repoUrl ? { url: repoUrl } : {}), ref: branch } });
}

/** ENGINE derleme ayarları. settings: deployments.js normalizeBuildSettings çıktısı (gönderilmeyen yol alanı eskisi gibi kalır). */
export async function applyBuildSettings(deployment, settings) {
  const { source, spec } = await engine().getWorkload(wid(deployment));
  const strategy = strategyFor(settings.buildPack);
  const { publish_directory: _publish, spa: _spa, ...rest } = spec ?? {};
  const { base_directory: base, dockerfile, ...git } = source;
  const nextBase = settings.baseDirectory === undefined ? base : relPath(settings.baseDirectory);
  const nextDockerfile = settings.dockerfileLocation === undefined ? dockerfile : relPath(settings.dockerfileLocation);
  return engine().patchWorkload(wid(deployment), {
    port: settings.port,
    source: { ...git, ...(nextBase ? { base_directory: nextBase } : {}), ...(strategy === "dockerfile" && nextDockerfile ? { dockerfile: nextDockerfile } : {}) },
    spec: { ...rest, strategy, ...(settings.isStatic ? { publish_directory: settings.publishDirectory, spa: true } : {}) },
  });
}

/** ENGINE kalıcı depolaması: spec.volumes, Coolify kaydı biçiminde. Kaldırmak yalnız bağı koparır; motor dosyaları iş yükü silinene dek tutar. */
export async function listStorages(deployment) {
  const { spec } = await engine().getWorkload(wid(deployment));
  return (spec?.volumes ?? []).map(({ name, path }) => ({ uuid: name, name, mount_path: path }));
}
export async function replaceEngineStorage(deployment, name, mountPath) {
  const { spec } = await engine().getWorkload(wid(deployment));
  const kept = (spec?.volumes ?? []).filter((volume) => volume.name !== name);
  return engine().patchWorkload(wid(deployment), { spec: { ...spec, volumes: mountPath ? [...kept, { name, path: mountPath }] : kept } });
}

/** İstemci IP kipi değişince: COOLIFY'da host uzlaştırıcısı DB'den okur (burada iş yok); ENGINE spec'i eşitlenir. */
export async function applyClientIpMode(deployment, mode) {
  if (!isEngine(deployment)) return null;
  const current = await engine().getWorkload(wid(deployment));
  return engine().patchWorkload(wid(deployment), { spec: { ...(current?.spec ?? {}), client_ip_mode: engineClientIpMode(mode) } });
}

/** Plan payı değişince: COOLIFY aynen; ENGINE spec.limits (+ derleme sınırı, ortak kaynak havuzu) eşitlenir (PATCH spec'i bütünüyle değiştirir, o yüzden mevcut spec okunur). */
export async function applyResourceLimits(deployment, share) {
  if (!isEngine(deployment)) return coolify.setApplicationResourceLimits(deployment.coolify_app_uuid, share);
  const current = await engine().getWorkload(wid(deployment));
  const { cgroup_parent: _pool, ...kept } = current?.spec ?? {};
  const spec = { ...kept, ...enginePoolSpec(share.cgroupParent), limits: { memory_mb: share.memoryMb, cpus: Number(share.cpus) } };
  const buildMemory = memoryMb(share.buildLimits?.memory);
  const buildCpus = Number(share.buildLimits?.cpus);
  if (buildMemory || buildCpus > 0) spec.build = { ...(buildMemory ? { memory_mb: buildMemory } : {}), ...(buildCpus > 0 ? { cpus: buildCpus } : {}) };
  else delete spec.build;
  return engine().patchWorkload(wid(deployment), { spec });
}
