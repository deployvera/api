/**
 * Motor (engine) çalışma zamanı istemcisi + dağıtım satırından motor iş yükü şemasına eşleme.
 *
 * Coolify yerine kendi motorumuza taşınan projeler için yaşam döngüsü çağrıları buradan geçer (src/lib/runtime.js cephesi).
 * Şu an elle, proje proje ve yalnız yönetici tarafından açılır; hiçbir şey kendiliğinden geçmez.
 *
 * Güvenlik: Authorization belirteci, motor adresi, ortam değişkeni değerleri ve git okuma belirteci ASLA log/hata iletisine girmez
 * (hata yalnız durum kodu taşır). Yönlendirme izlenmez (`redirect: "error"`). Belirteç kalıcı yazılmaz.
 * Ortam: ENGINE_RUNTIME_ENABLED=true + ENGINE_RUNTIME_URL (özel dinleyici, ör. http://10.20.0.1:18080) + ENGINE_RUNTIME_TOKEN (read+deploy+write).
 */
import { appsNoindexDomains } from "./apps-noindex.js";

/** Çağrı türüne göre zaman aşımı (ms): durum hızlı, yazma/derleme tetikleme biraz uzun. */
export const TIMEOUT_MS = Object.freeze({ status: 3000, read: 5000, write: 10000, logs: 8000 });

export class EngineRuntimeError extends Error {
  constructor(code, status = 0) {
    super(`Motor çağrısı başarısız (${code})`);
    this.name = "EngineRuntimeError";
    this.code = code;
    this.status = status;
  }
}

export function engineRuntimeConfig(env = process.env) {
  const url = String(env.ENGINE_RUNTIME_URL || "").replace(/\/+$/, "");
  const token = env.ENGINE_RUNTIME_TOKEN || "";
  return { enabled: env.ENGINE_RUNTIME_ENABLED === "true" && Boolean(url) && Boolean(token), url, token };
}

/** Özellik bayrağı: kapalıyken cephe her zaman COOLIFY kullanır ve yönetici geçişi reddedilir. */
export const engineRuntimeEnabled = (env = process.env) => engineRuntimeConfig(env).enabled;

/**
 * Motor spec'ine hizmetin ortak kaynak havuzu. Alanı tanımayan motor sürümü isteği reddeder, o yüzden varsayılan kapalı:
 * önce motorun BÜTÜN parçaları güncellenir, sonra ENGINE_RESOURCE_POOLS_ENABLED=true yapılır.
 */
export const engineResourcePoolsEnabled = (env = process.env) => env.ENGINE_RESOURCE_POOLS_ENABLED === "true";
export const enginePoolSpec = (slice, env = process.env) => (slice && engineResourcePoolsEnabled(env) ? { cgroup_parent: slice } : {});

const BUILD_ID_PREFIX = "engine-";
/** Panelin derleme kimliği (>=6 karakter, COOLIFY_BUILD_ID biçimiyle uyumlu): `engine-<release>`. */
export const buildIdOf = (release) => `${BUILD_ID_PREFIX}${release}`;
export const releaseIdOf = (buildId) => {
  const match = /^engine-([1-9][0-9]{0,15})$/.exec(String(buildId || ""));
  return match ? Number(match[1]) : null;
};
export const isEngineBuildId = (buildId) => releaseIdOf(buildId) !== null;

/** Motor iş yükü kimliği (a-z0-9-, <=40): dağıtım kimliğinin ilk 12 hanesi; kararlı olduğu için oluşturma idempotent. */
export const workloadIdFor = (deploymentId) => `dv-${String(deploymentId).replace(/-/g, "").slice(0, 12).toLowerCase()}`;

export function createEngineClient({ env = process.env, fetchImpl = fetch } = {}) {
  const config = () => {
    const current = engineRuntimeConfig(env);
    if (!current.enabled) throw new EngineRuntimeError("ENGINE_RUNTIME_DISABLED");
    return current;
  };

  async function call(kind, method, path, { body, text = false } = {}) {
    const { url, token } = config();
    let response;
    try {
      response = await fetchImpl(`${url}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS[kind]),
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      // İleti yazılmaz: URL/belirteç sızdırabilir; yalnız tür.
      throw new EngineRuntimeError(error?.name === "TimeoutError" ? "ENGINE_TIMEOUT" : "ENGINE_UNREACHABLE");
    }
    if (!response.ok) throw new EngineRuntimeError(`ENGINE_HTTP_${response.status}`, response.status);
    const raw = await response.text();
    if (text) return raw;
    try { return raw ? JSON.parse(raw) : null; } catch { throw new EngineRuntimeError("ENGINE_BAD_RESPONSE", response.status); }
  }

  const path = (id, tail = "") => `/v1/workloads/${encodeURIComponent(id)}${tail}`;
  return {
    call,
    getWorkload: (id) => call("status", "GET", path(id)),
    createWorkload: (body) => call("write", "POST", "/v1/workloads", { body }),
    patchWorkload: (id, body) => call("write", "PATCH", path(id), { body }),
    // purge: compose projesinin adlı volume'ları da gider (Coolify'daki delete_volumes karşılığı).
    remove: (id) => call("write", "DELETE", path(id, "?purge=true")),
    deploy: (id, body) => call("write", "POST", path(id, "/deploy"), { body: body ?? {} }),
    restart: (id) => call("write", "POST", path(id, "/restart"), { body: {} }),
    stop: (id) => call("write", "POST", path(id, "/stop"), { body: {} }),
    start: (id) => call("write", "POST", path(id, "/start"), { body: {} }),
    rollback: (id, release) => call("write", "POST", path(id, "/rollback"), { body: release ? { release } : {} }),
    // engine crates/api/src/lib.rs: POST /v1/workloads/{id}/releases/{release}/cancel
    cancel: (id, release) => call("write", "POST", path(id, `/releases/${release}/cancel`), { body: {} }),
    listReleases: (id, limit = 20) => call("read", "GET", path(id, `/releases?limit=${Math.max(1, Math.min(100, limit))}`)),
    getRelease: (id, release) => call("read", "GET", path(id, `/releases/${release}`)),
    listEnv: (id) => call("read", "GET", path(id, "/env")),
    putTask: (id, name, body) => call("write", "PUT", path(id, `/tasks/${encodeURIComponent(name)}`), { body }),
    patchEnv: (id, change) => call("write", "PATCH", path(id, "/env"), { body: change }),
    putEnv: (id, vars) => call("write", "PUT", path(id, "/env"), { body: { vars } }),
    // Yönetilen veritabanı yedekleri (engine crates/api/src/backups.rs); geri yükleme hep yeni bir iş yükü açar.
    databaseBackups: (id) => call("read", "GET", path(id, "/backups")),
    runDatabaseBackup: (id) => call("write", "POST", path(id, "/backups"), { body: {} }),
    putDatabaseBackupSchedule: (id, schedule) => call("write", "PUT", path(id, "/backups/schedule"), { body: schedule }),
    restoreDatabaseBackup: (id, backup, targetId) => call("write", "POST", path(id, `/backups/${backup}/restore`), { body: { id: targetId } }),
    logs: (id, tail) => call("logs", "GET", path(id, `/logs?tail=${Math.max(1, Math.min(2000, Math.trunc(Number(tail) || 200)))}`), { text: true }),
  };
}

// ----------------------------------------------------------- şema eşleme ---

// static: motorda ayrı strateji yok; Railpack + spec.publish_directory (crates/builder/src/static_site.rs).
const STRATEGY = { dockerfile: "dockerfile", nixpacks: "railpack", railpack: "railpack", static: "railpack" };
/** Coolify build pack -> motor stratejisi; null = motorda desteklenmiyor. */
export const strategyFor = (buildPack) => STRATEGY[String(buildPack || "").toLowerCase()] ?? null;

const hostOf = (value) => {
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(value)) ? String(value).trim() : `https://${String(value).trim()}`).hostname.toLowerCase(); }
  catch { return null; }
};
/** URL listesinden benzersiz, küçük harfli ana bilgisayar adları. */
export const hostsFromUrls = (urls) => [...new Set((urls || []).map(hostOf).filter(Boolean))];

/** Coolify kök/Dockerfile yolu ("/" ya da "/api") -> motor göreli yolu; kök için undefined. */
export const relPath = (value) => {
  const clean = String(value || "").trim().replace(/^\/+|\/+$/g, "");
  return clean || undefined;
};

/** Yazılacak hosts için spec.edge: yalnız *.apps adları noindex (workloadBody ile aynı kural), parola ve diğer alanlar korunur. */
export const edgeForHosts = (hosts, edge = {}) => {
  const noindexHosts = hostsFromUrls(appsNoindexDomains(hosts));
  return { ...edge, noindex: hosts.length > 0 && noindexHosts.length === hosts.length, noindex_hosts: noindexHosts };
};

/** Motor iş yükü -> panelin okuduğu Coolify uygulama alanları. Saf. */
export function coolifyShapeOf(workload, deployment) {
  const { spec = {}, source = {}, hosts = [], port } = workload ?? {};
  const auth = spec.edge?.basic_auth;
  return {
    name: deployment.name,
    git_branch: deployment.branch,
    build_pack: spec.strategy === "compose" ? "dockercompose" : (spec.strategy || deployment.build_pack),
    fqdn: hosts.map((host) => `https://${host}`).join(","),
    ports_exposes: port ? String(port) : "",
    base_directory: `/${source?.base_directory ?? ""}`,
    dockerfile_location: `/${source?.dockerfile ?? "Dockerfile"}`,
    is_static: Boolean(spec.publish_directory),
    is_spa: spec.spa === true,
    publish_directory: spec.publish_directory,
    is_http_basic_auth_enabled: Boolean(auth),
    http_basic_auth_username: auth?.username,
    settings: {},
  };
}

/**
 * Motorun kabul edeceği tek değişken: { value, scope } ya da { refused: neden }. PORT'u motor yazar; derleme aracını etkileyen adlar
 * derlemeye verilemez, yalnız çalışma zamanına gider (runtime-readiness.js envForEngine ile aynı kural).
 */
// Motorun valid_build_key listesinin aynısı (crates/contract/src/model.rs).
export const RESERVED_BUILD_KEY = /^(PATH|HOME|USER|SHELL|TMPDIR|PWD|LD_PRELOAD|LD_LIBRARY_PATH|IFS|DOCKER_.*|BUILDKIT_.*|BUILDX_.*|ENGINE_.*|GIT_.*)$/i;
export const MAX_ENV_VALUE_BYTES = 16 * 1024;
export function engineEnvValue(key, value, buildTime) {
  if (key.toUpperCase() === "PORT") return { refused: "RESERVED_KEY" };
  if (Buffer.byteLength(value) > MAX_ENV_VALUE_BYTES) return { refused: "VALUE_TOO_LONG" };
  return { value, scope: buildTime && !RESERVED_BUILD_KEY.test(key) ? "both" : "runtime" };
}

/** "2g"/"512m" -> MB (derleme sınırı değişkeni biçimi). */
export const memoryMb = (value) => {
  const match = /^([1-9][0-9]*)([mg])$/i.exec(String(value ?? "").trim());
  return match ? Number(match[1]) * (match[2].toLowerCase() === "g" ? 1024 : 1) : null;
};

/**
 * deployments.client_ip_mode -> motor spec.client_ip_mode. Motor "transparent"ı sunucu adımı yoksa 503 ile kapalı tutar ve önde Traefik varken
 * gerçek IP'yi zaten göremez; bu yüzden ENGINE_TRANSPARENT_IP_ENABLED=true olana dek "header" gider.
 */
export const engineClientIpMode = (mode, env = process.env) =>
  (env.ENGINE_TRANSPARENT_IP_ENABLED === "true" && String(mode || "").toUpperCase() === "TRANSPARENT" ? "transparent" : "header");

/**
 * Dağıtım satırı + bağlam -> POST /v1/workloads gövdesi (id dahil). Saf; ağ/DB yok.
 * ctx: { baseDirectory, dockerfileLocation, healthPath, healthTimeoutSeconds, publishDirectory (statik site; "/" kök), isSpa, volumes [{name, path}],
 *   postDeploy (komut), cgroupParent (hizmetin ortak kaynak havuzu), domainUrls, withHosts, previewAuth {username, passwordHash}, buildLimits {memory, cpus}, gitUrl }
 * Trafik ayrı adımdır: withHosts=false ise hosts boş ve replicas 0 gider (geçiş trafik taşımaz).
 */
export function workloadBody(deployment, ctx = {}) {
  const buildPack = ctx.buildPack ?? deployment.build_pack;
  const strategy = strategyFor(buildPack);
  if (!strategy) throw new EngineRuntimeError("UNSUPPORTED_BUILD_PACK");
  const publishDirectory = ctx.publishDirectory || (String(buildPack).toLowerCase() === "static" ? "/" : null);
  const intended = hostsFromUrls(ctx.domainUrls ?? [deployment.domain]);
  const noindexHosts = hostsFromUrls(appsNoindexDomains(intended));
  const buildMemory = memoryMb(ctx.buildLimits?.memory);
  const buildCpus = Number(ctx.buildLimits?.cpus);
  const git = {
    kind: "git",
    url: String(ctx.gitUrl || deployment.repo_url),
    ref: String(deployment.branch || "main"),
    ...(relPath(ctx.baseDirectory) ? { base_directory: relPath(ctx.baseDirectory) } : {}),
    ...(strategy === "dockerfile" && relPath(ctx.dockerfileLocation) && relPath(ctx.dockerfileLocation) !== "Dockerfile"
      ? { dockerfile: relPath(ctx.dockerfileLocation) } : {}),
  };
  const memory = Number(deployment.assigned_memory_mb);
  const cpus = Number(deployment.assigned_cpu);
  return {
    id: workloadIdFor(deployment.id),
    replicas: ctx.withHosts ? 1 : 0,
    ...(Number.isInteger(Number(deployment.port)) && Number(deployment.port) > 0 ? { port: Number(deployment.port) } : {}),
    hosts: ctx.withHosts ? intended : [],
    source: git,
    spec: {
      strategy,
      ...(publishDirectory ? { publish_directory: publishDirectory, ...(ctx.isSpa ? { spa: true } : {}) } : {}),
      health: { path: String(ctx.healthPath || "/"), ...(ctx.healthTimeoutSeconds ? { timeout_seconds: ctx.healthTimeoutSeconds } : {}) },
      ...(ctx.volumes?.length ? { volumes: ctx.volumes } : {}),
      ...(ctx.postDeploy ? { post_deploy: { command: ctx.postDeploy } } : {}),
      client_ip_mode: engineClientIpMode(deployment.client_ip_mode),
      ...enginePoolSpec(ctx.cgroupParent),
      limits: {
        ...(Number.isFinite(memory) && memory > 0 ? { memory_mb: memory } : {}),
        ...(Number.isFinite(cpus) && cpus > 0 ? { cpus } : {}),
      },
      ...(buildMemory || (Number.isFinite(buildCpus) && buildCpus > 0)
        ? { build: { ...(buildMemory ? { memory_mb: buildMemory } : {}), ...(Number.isFinite(buildCpus) && buildCpus > 0 ? { cpus: buildCpus } : {}) } }
        : {}),
      edge: {
        // Yalnız *.apps alt alanları noindex; müşterinin kendi alan adı asla (apps-noindex.js). Motor, hosts'ta olmayan adı
        // noindex_hosts'ta 400 ile reddeder: hosts'suz taslakta tek yol, bütün adlar *.apps ise genel bayraktır.
        noindex: intended.length > 0 && noindexHosts.length === intended.length,
        noindex_hosts: ctx.withHosts ? noindexHosts : [],
        ...(ctx.previewAuth?.passwordHash && /^\$2[aby]\$/.test(ctx.previewAuth.passwordHash)
          ? { basic_auth: { username: String(ctx.previewAuth.username), password_hash: ctx.previewAuth.passwordHash } } : {}),
      },
    },
  };
}

/** PATCH gövdesi: id/replicas olmadan (spec bütünüyle değişir; kaynak ve port da eşitlenir). */
export const patchBodyFrom = (create) => { const { id: _id, replicas: _replicas, ...rest } = create; return rest; };

// ------------------------------------------------------- durum / derleme ---

const ACTIVE = new Set(["queued", "building", "built", "deploying"]);

/**
 * Motorun (iş yükü + son sürümler) durumunu panel durumlarına çevirir. Saf.
 * releases: en yeniden eskiye (kaydı `kind: normal`). Coolify'a hiç dokunmaz.
 * Dönüş: { status, lastError?, published?, deployedAt?, buildDurationMs? } ya da null (karar verecek veri yok).
 */
export function mapEngineStatus({ workload, releases }) {
  const list = Array.isArray(releases) ? releases : [];
  const latest = list[0];
  const state = String(latest?.status || "").toLowerCase();
  if (state === "queued") return { status: "QUEUED" };
  if (state === "building" || state === "built") return { status: "BUILDING" };
  if (state === "deploying") return { status: "STARTING" };
  if (!workload) return null;
  const replicas = Number(workload.replicas ?? 0);
  const instances = Array.isArray(workload.instances) ? workload.instances : [];
  // İsteğe bağlı örnek sağlığı (sözleşme varsayımı): yoksa health-gated "live" sürüme güvenilir.
  const unhealthy = instances.some((i) => ["unhealthy", "exited", "dead", "crashed"].includes(String(i?.health ?? i?.state ?? "").toLowerCase()));
  const starting = instances.some((i) => ["starting", "created", "restarting"].includes(String(i?.health ?? i?.state ?? "").toLowerCase()));
  if (replicas === 0) return { status: "STOPPED" };
  if (workload.current_release != null) {
    if (unhealthy) return { status: "FAILED", lastError: "runtime_unhealthy" };
    if (starting || Number(workload.observed_generation) < Number(workload.generation)) return { status: "STARTING" };
    const live = list.find((r) => String(r.id) === String(workload.current_release)) ?? list.find((r) => String(r.status).toLowerCase() === "live");
    const ms = live?.created_at && live?.finished_at ? Date.parse(live.finished_at) - Date.parse(live.created_at) : NaN;
    return {
      status: "LIVE", published: true,
      deployedAt: live?.finished_at ? new Date(live.finished_at) : new Date(),
      ...(Number.isFinite(ms) && ms >= 0 ? { buildDurationMs: ms } : {}),
    };
  }
  if (state === "failed") return { status: "FAILED", lastError: "build_failed" };
  if (state === "cancelled") return { status: "STOPPED" };
  return null;
}

const BUILD_STATUS = { queued: "queued", building: "in_progress", built: "in_progress", deploying: "in_progress", live: "finished", superseded: "finished", failed: "failed", cancelled: "cancelled-by-user" };

/** Motor sürümü -> Coolify biçimli ham derleme (deployments.js toBuild bunu okur). Günlük satırları `output` nesnesine sarılır. */
export function releaseToRawBuild(release, { withLog = false } = {}) {
  const status = BUILD_STATUS[String(release?.status || "").toLowerCase()] ?? "failed";
  const created = release?.created_at ?? null;
  return {
    deployment_uuid: buildIdOf(release.id),
    status,
    commit: release?.source_ref && /^[0-9a-f]{7,64}$/i.test(release.source_ref) ? release.source_ref : null,
    commit_message: release?.error ? String(release.error).slice(0, 300) : null,
    created_at: created,
    started_at: status === "queued" ? null : created,
    finished_at: release?.finished_at ?? null,
    is_webhook: false,
    force_rebuild: false,
    ...(release?.image_purged_at ? { image_purged: true } : {}),
    logs: JSON.stringify(withLog && release?.log
      ? String(release.log).split("\n").map((output) => ({ output, type: "stdout", hidden: false }))
      : []),
  };
}

export const rawBuildsFrom = (releases) => (Array.isArray(releases) ? releases : []).map((r) => releaseToRawBuild(r));
