import { applicationAccessSettings } from "./service-network.js";
import { internalAppScheme } from "./internal-app-host.js";
import { assertComposeDeployable, composeDeploymentsEnabled, ComposeRejectedError } from "./compose-guard.js";
import { inspectRepositoryRisk, RepositoryRiskScanError } from "./repository-risk-policy.js";
import { notifyAdminDeploymentRiskOnce } from "./deployment-risk-notification.js";
import { metadataRiskFinding } from "./abuse-signals/process-signatures.js";
import { isDisposableDomain } from "../config/disposable-domains.js";
import { appsNoindexDomains, applicationDomains, sameDomainSet } from "./apps-noindex.js";
import { dropHeldFailures } from "./migration-hold.js";
import dotenv from "dotenv";

dotenv.config();

/**
 * Coolify API istemcisi.
 *
 * Coolify dağıtım motoru: depoyu klonlar, imajı derler, konteyneri ayağa
 * kaldırır ve ters vekile (Traefik) kaydeder. DeployVera tarafı ona ne
 * yapacağını söyler ve sonucu kendi veritabanında izler.
 *
 * Coolify'ın kendi portu DIŞARI AÇILMAMALI: tam yetkili bir yönetim
 * arayüzü. Ona ulaşan tek şey bu dosya olmalı.
 *
 * Uç noktalar Coolify 4.x /api/v1 şemasına göre (openapi.json).
 */

const BASE_URL = (process.env.COOLIFY_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.COOLIFY_TOKEN || "";
/**
 * İsteğe bağlı yedek token. Birincil token 401 dönerse (ör. döndürülmüş/iptal
 * edilmiş) tek seferlik yedeğe geçilir; yedek çalışırsa süreç boyunca onda
 * kalınır. Tanımsızsa davranış değişmez.
 */
const FALLBACK_TOKEN = (process.env.COOLIFY_TOKEN_FALLBACK || "").trim();
let activeToken = TOKEN;

/** Dağıtımlara verilecek otomatik adreslerin taban alan adı. */
export const BASE_DOMAIN = process.env.DEPLOY_BASE_DOMAIN || "";

/**
 * Varsayılan sunucu (Coolify'da tanımlı): bugünkü tek sunucu. Yerleşim kaydı olmayan
 * (coolify_server_uuid NULL) eski hizmetler hep burada sayılır; bu değer değiştirilmemeli.
 */
const SERVER_UUID = process.env.COOLIFY_SERVER_UUID || "";
/** Yeni hizmetlerin yerleşebileceği sunucular (virgüllü, öncelik sırasıyla). Tanımsızsa yalnız varsayılan. */
const PLACEMENT_SERVER_UUIDS = (process.env.COOLIFY_PLACEMENT_SERVER_UUIDS || "")
  .split(",").map((uuid) => uuid.trim()).filter(Boolean);

/** Hizmetin bütün kaynaklarının (uygulama, DB, özel ağ, cgroup) bulunduğu sunucu. */
export const serviceServerUuid = (service) => service?.coolify_server_uuid || SERVER_UUID;

/**
 * Yeni bir hizmet için sunucu seçer; hizmetin sonraki kaynakları hep aynı sunucuda kalır.
 * Tek aday varsa o. Birden fazlaysa ölçümü olanlardan en çok boş RAM'li, eşitlikte daha az
 * uygulamalı olan; hiç ölçüm yoksa listenin ilki (operatör sırayla yönlendirir).
 * shortcut: usage bugün hiçbir çağıranca verilmiyor; ikinci sunucu gelince Sentinel örneklerinden (sentinel_metric_samples) beslenmeli.
 */
export function pickServer({
  servers = PLACEMENT_SERVER_UUIDS.length ? PLACEMENT_SERVER_UUIDS : [SERVER_UUID],
  usage = {},
} = {}) {
  const measured = servers.filter((uuid) => Number.isFinite(usage[uuid]?.freeMemoryMb));
  if (!measured.length) return servers[0] || SERVER_UUID;
  return measured.reduce((best, uuid) => {
    const current = usage[best];
    const next = usage[uuid];
    if (next.freeMemoryMb !== current.freeMemoryMb) return next.freeMemoryMb > current.freeMemoryMb ? uuid : best;
    return (next.apps ?? 0) < (current.apps ?? 0) ? uuid : best;
  });
}

/** Coolify projelerinde kullanılacak ortam adı. */
const ENVIRONMENT = process.env.COOLIFY_ENVIRONMENT || "production";
/** Yeni kullanıcı installation'larının türetileceği, Coolify'daki ana GitHub App kaynağı. */
const GITHUB_APP_UUID = process.env.COOLIFY_GITHUB_APP_UUID || "";
/**
 * Coolify uygulama başına kaç eski imaj saklasın. Panelde "önceki sürüme dön"
 * anında çalışsın diye bir önceki sürüm diskte kalır; daha eskileri Coolify'ın
 * gece Docker temizliği siler (varsayılan 2 idi, disk boşa gidiyordu).
 */
export const ROLLBACK_IMAGES_TO_KEEP = 1;
const githubSourcePromises = new Map();

export const isConfigured = () => Boolean(BASE_URL && TOKEN && SERVER_UUID);
export const isGitHubConfigured = () =>
  isConfigured() && Boolean(GITHUB_APP_UUID);

/** Sağlık kontrolü tanımsız adaylar çalışabilir; unhealthy/starting devralamaz. */
export function applicationIsRunning(application) {
  const status = String(application?.status || application?.application_status || "").trim().toLowerCase();
  return ["running", "running:healthy", "running:unknown", "healthy", "live"].includes(status);
}

/**
 * Coolify'nin yönettiği müşteri alan adları her zaman TLS ile başlar.
 * `http://` üretmek yalnız yönlendirmeye güvenmek değil, sertifika/vekil
 * kurulumu geciktiğinde uygulamayı şifresiz erişime açık bırakmaktı.
 */
export const managedDomainFor = (slug, baseDomain = BASE_DOMAIN) => {
  const base = String(baseDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  // Internal (şirket içi) kipinde Let's Encrypt yoktur; şemayı INTERNAL_APP_SCHEME (varsayılan http) belirler.
  const scheme = process.env.INTERNAL_MODE === "true" ? internalAppScheme() : "https";
  return base ? `${scheme}://${slug}.${base}` : null;
};

/** Geçici (yeniden denenebilir) sağlayıcı durumları: ağ/zaman aşımı (0), 429 ve 5xx kapıları. */
export const TRANSIENT_STATUSES = Object.freeze([0, 429, 502, 503, 504]);
export const isTransientCoolifyError = (error) =>
  error?.name === "CoolifyError" && TRANSIENT_STATUSES.includes(error.status);

export class CoolifyError extends Error {
  constructor(status, message, body, { retryAfterSeconds = null } = {}) {
    super(message);
    this.name = "CoolifyError";
    this.status = status;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Dayanıklılık ayarları (docs/ops/COOLIFY_LOAD_2026-11-18.md). Coolify doygunken
 * (php-fpm havuzu dolu, DB yüklü) okumalar 10 sn'yi aşıyordu; her çağrı türü kendi
 * zaman aşımını alır, idempotent GET'ler sınırlı ve jitter'lı geri çekilmeyle tekrar
 * denenir, ardışık geçici hatalardan sonra okumalar kısa süre hemen reddedilir.
 * Yazmalar ASLA tekrar oynatılmaz (sağlayıcı yanıt kaybında işlemi işlemiş olabilir).
 */
const envInt = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
export const resilience = {
  readTimeoutMs: envInt("COOLIFY_READ_TIMEOUT_MS", 10_000),
  slowReadTimeoutMs: envInt("COOLIFY_SLOW_READ_TIMEOUT_MS", 25_000),
  writeTimeoutMs: envInt("COOLIFY_WRITE_TIMEOUT_MS", 30_000),
  readAttempts: Math.max(1, envInt("COOLIFY_READ_ATTEMPTS", 3)),
  backoffBaseMs: envInt("COOLIFY_RETRY_BASE_MS", 250),
  backoffCapMs: envInt("COOLIFY_RETRY_CAP_MS", 3_000),
  breakerThreshold: Math.max(1, envInt("COOLIFY_BREAKER_THRESHOLD", 6)),
  breakerOpenMs: envInt("COOLIFY_BREAKER_OPEN_MS", 10_000),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  now: () => Date.now(),
};

/** Jitter: [exp/2, exp] aralığında; Retry-After varsa ondan küçük olmaz (en çok 5 sn). */
export function backoffDelayMs(attempt, retryAfterSeconds = null) {
  const exp = Math.min(resilience.backoffCapMs, resilience.backoffBaseMs * 2 ** attempt);
  const jittered = Math.round(exp / 2 + resilience.random() * (exp / 2));
  const hinted = Number.isFinite(retryAfterSeconds) ? Math.min(5_000, retryAfterSeconds * 1000) : 0;
  return Math.max(jittered, hinted);
}

const readCache = new Map();
// Bir yazma sonrası okumalar taze sayılmaz (sağlayıcıya gidilir) ama son iyi değer stale yedeği olarak kalır.
// Eskiden yazma önbelleği tamamen siliyordu: herhangi bir müşterinin yazması tüm stale yedekleri götürüyordu.
const expireReadCache = () => {
  for (const [key, entry] of readCache) {
    if (entry.value === undefined) readCache.delete(key);
    else if (!entry.inflight) readCache.set(key, { ...entry, expired: true });
  }
};
const breaker = { failures: 0, openUntil: 0 };
export const resetResilienceState = () => {
  breaker.failures = 0;
  breaker.openUntil = 0;
  readCache.clear();
};
const breakerNote = (error) => {
  if (!isTransientCoolifyError(error) || error.status === 429) return;
  breaker.failures += 1;
  if (breaker.failures >= resilience.breakerThreshold) {
    breaker.openUntil = resilience.now() + resilience.breakerOpenMs;
    breaker.failures = 0;
  }
};

/**
 * Salt okunur yavaş uçlar için kısa ömürlü önbellek: eşzamanlı aynı okumalar tek
 * istekte birleşir (single-flight) ve Coolify hata verirken `staleMs` süresine kadar
 * son iyi yanıt döner. Herhangi bir yazma (POST/PATCH/PUT/DELETE) önbelleği temizler.
 */
export async function cachedRead(key, { ttlMs, staleMs }, load) {
  const now = resilience.now();
  const entry = readCache.get(key);
  if (entry?.value !== undefined && !entry.expired && now - entry.at < ttlMs) return entry.value;
  if (entry?.inflight) return entry.inflight;
  const inflight = (async () => {
    try {
      const value = await load();
      readCache.set(key, { value, at: resilience.now() });
      return value;
    } catch (error) {
      const stale = readCache.get(key);
      if (stale?.value !== undefined && isTransientCoolifyError(error) && resilience.now() - stale.at < staleMs) {
        readCache.set(key, { value: stale.value, at: stale.at });
        return stale.value;
      }
      readCache.delete(key);
      throw error;
    }
  })();
  readCache.set(key, { value: entry?.value, at: entry?.at ?? 0, inflight });
  return inflight;
}

const SLOW_READ_PATH = /^\/(deployments\/applications|applications\/[^/]+\/rollback-images)/;

async function request(path, { method = "GET", body, query, timeoutMs, oneShot = false } = {}) {
  if (!isConfigured()) {
    throw new CoolifyError(0, "Coolify yapılandırılmamış (COOLIFY_URL / COOLIFY_TOKEN / COOLIFY_SERVER_UUID)");
  }

  const url = new URL(`${BASE_URL}/api/v1${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }

  const isRead = method === "GET";
  timeoutMs ??= !isRead ? resilience.writeTimeoutMs
    : SLOW_READ_PATH.test(path) ? resilience.slowReadTimeoutMs : resilience.readTimeoutMs;
  if (isRead && breaker.openUntil > resilience.now()) {
    const wait = Math.max(1, Math.ceil((breaker.openUntil - resilience.now()) / 1000));
    throw new CoolifyError(503, "Coolify geçici olarak yanıt vermiyor (devre kesici açık)", null, { retryAfterSeconds: wait });
  }

  // Reads can be repeated safely. Never replay a write after a lost response:
  // the provider may already have committed it (or queued a build).
  const attempts = isRead && !oneShot ? resilience.readAttempts : 1;
  // 401 kimlik doğrulaması reddidir; işlem yapılmadığı için yazma isteği de
  // yedek token ile güvenle bir kez daha gönderilebilir.
  let failoverTried = false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const token = activeToken;
      const result = await sendWithToken(url, { method, body, timeoutMs }, token);
      if (
        result.status === 401 &&
        !failoverTried &&
        FALLBACK_TOKEN &&
        FALLBACK_TOKEN !== token &&
        token === TOKEN
      ) {
        failoverTried = true;
        const retry = await sendWithToken(url, { method, body, timeoutMs }, FALLBACK_TOKEN);
        if (retry.ok) {
          activeToken = FALLBACK_TOKEN;
          console.warn("[coolify] Birincil token 401 döndü; COOLIFY_TOKEN_FALLBACK ile devam ediliyor");
        }
        return finish(settle(retry), isRead);
      }
      return finish(settle(result), isRead);
    } catch (error) {
      if (isRead && !oneShot) breakerNote(error);
      if (attempt + 1 >= attempts || !TRANSIENT_STATUSES.includes(error.status)) throw error;
      await resilience.sleep(backoffDelayMs(attempt, error.retryAfterSeconds));
    }
  }
}

function finish(payload, isRead) {
  if (isRead) breaker.failures = 0;
  else expireReadCache();
  return payload;
}

function settle({ ok, status, payload, retryAfterSeconds = null }) {
  if (!ok) {
    const message = (payload && (payload.message || payload.error)) || `Coolify HTTP ${status}`;
    throw new CoolifyError(status, message, payload, { retryAfterSeconds });
  }
  return payload;
}

async function sendWithToken(url, { method, body, timeoutMs }, token) {
  let response, text;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    throw new CoolifyError(0, `Coolify'a ulaşılamadı: ${error.message}`);
  }
  let payload;
  try { payload = text ? JSON.parse(text) : null; }
  catch { payload = text; }
  const retryAfter = Number(response.headers?.get?.("retry-after"));
  return {
    ok: response.ok,
    status: response.status,
    payload,
    retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
  };
}

function normalizeInstallationId(value) {
  const installationId = String(value ?? "").trim();
  const numericId = Number(installationId);
  if (
    !/^[1-9][0-9]*$/.test(installationId) ||
    !Number.isSafeInteger(numericId)
  ) {
    throw new CoolifyError(0, "Geçersiz GitHub installation kimliği");
  }
  return installationId;
}

export function findGitHubSource(apps, templateUuid, installationId) {
  const target = normalizeInstallationId(installationId);
  const list = Array.isArray(apps) ? apps : [];
  const template = list.find((app) => app?.uuid === templateUuid);
  if (!template) return { template: null, source: null };

  const source = list.find(
    (app) =>
      String(app?.app_id) === String(template.app_id) &&
      String(app?.installation_id) === target,
  );
  return { template, source: source ?? null };
}

export function buildGitHubSourcePayload(template, privateKeyUuid, installationId) {
  const target = normalizeInstallationId(installationId);
  if (
    !template?.app_id ||
    !template?.client_id ||
    !template?.client_secret ||
    !privateKeyUuid
  ) {
    throw new CoolifyError(0, "Coolify GitHub App şablon kimlik bilgileri eksik");
  }

  return {
    name: `DeployVera GitHub ${target}`,
    ...(template.organization ? { organization: template.organization } : {}),
    api_url: template.api_url || "https://api.github.com",
    html_url: template.html_url || "https://github.com",
    custom_user: template.custom_user || "git",
    custom_port: Number(template.custom_port) || 22,
    app_id: Number(template.app_id),
    installation_id: Number(target),
    client_id: template.client_id,
    client_secret: template.client_secret,
    ...(template.webhook_secret ? { webhook_secret: template.webhook_secret } : {}),
    private_key_uuid: privateKeyUuid,
    is_system_wide: Boolean(template.is_system_wide),
  };
}

async function provisionGitHubSource(installationId) {
  const apps = await request("/github-apps");
  let { template, source } = findGitHubSource(apps, GITHUB_APP_UUID, installationId);
  if (!template) {
    throw new CoolifyError(0, "COOLIFY_GITHUB_APP_UUID Coolify'da bulunamadı");
  }
  if (source?.uuid) return source.uuid;

  const keys = await request("/security/keys");
  const privateKey = (Array.isArray(keys) ? keys : []).find(
    (key) => String(key?.id) === String(template.private_key_id),
  );
  if (!privateKey?.uuid) {
    throw new CoolifyError(0, "Coolify GitHub App özel anahtar kaydı bulunamadı");
  }

  try {
    const created = await request("/github-apps", {
      method: "POST",
      body: buildGitHubSourcePayload(template, privateKey.uuid, installationId),
    });
    if (!created?.uuid) throw new CoolifyError(0, "Coolify GitHub App kaynak kimliği döndürmedi");
    return created.uuid;
  } catch (error) {
    // İki API süreci aynı installation'ı eşzamanlı oluşturursa Coolify biri
    // için çakışma döndürebilir. Kaynak artık varsa onu kullanmak güvenlidir.
    const refreshed = await request("/github-apps").catch(() => []);
    ({ source } = findGitHubSource(refreshed, GITHUB_APP_UUID, installationId));
    if (source?.uuid) return source.uuid;
    throw error;
  }
}

/** Kullanıcının GitHub installation'ına bağlı Coolify kaynağını bulur veya oluşturur. */
export async function githubAppForInstallation(installationId) {
  if (!isGitHubConfigured()) {
    throw new CoolifyError(0, "COOLIFY_GITHUB_APP_UUID yapılandırılmamış");
  }

  const target = normalizeInstallationId(installationId);
  const existing = githubSourcePromises.get(target);
  if (existing) return existing;

  const pending = provisionGitHubSource(target);
  githubSourcePromises.set(target, pending);
  try {
    return await pending;
  } finally {
    if (githubSourcePromises.get(target) === pending) githubSourcePromises.delete(target);
  }
}

/**
 * Mevcut bir uygulamanın bağlı olduğu Coolify GitHub kaynağını installation
 * kimliğine çevirir. Eski uygulamalar DB'mizde installation bilgisinden önce
 * oluşturulmuş olsa da Coolify kendi `source_id` bağını korur.
 */
export function findApplicationGitHubInstallation(application, apps) {
  const sourceId = Number(application?.source_id);
  if (!Number.isSafeInteger(sourceId) || sourceId <= 0) return null;
  const source = (Array.isArray(apps) ? apps : []).find(
    (candidate) => Number(candidate?.id) === sourceId,
  );
  if (!source) {
    throw new CoolifyError(0, "Uygulamanın bağlı olduğu Coolify GitHub kaynağı bulunamadı");
  }
  return normalizeInstallationId(source.installation_id);
}

/** GitHub kaynak listesi 5 dk önbellekte; yazma (kaynak oluşturma vb.) önbelleği zaten temizler. */
export const GITHUB_APPS_CACHE_MS = 5 * 60_000;
const listGitHubAppsCached = () =>
  cachedRead("github-apps", { ttlMs: GITHUB_APPS_CACHE_MS, staleMs: 30 * 60_000 }, () => request("/github-apps"));

/** Tüm uygulamalar tek istekte (kısa önbellek); tur başına 1 çağrı. */
export const LIST_APPLICATIONS_CACHE_MS = 60_000;
export const listApplications = () =>
  cachedRead("applications", { ttlMs: LIST_APPLICATIONS_CACHE_MS, staleMs: 10 * 60_000 }, async () => {
    const applications = await request("/applications");
    return Array.isArray(applications) ? applications : [];
  });

/** Yalnız okuma (yönetici kayma raporu): Coolify projeleri, ortamlarıyla birlikte tek proje okuması ve veritabanı listesi. */
export const listProjects = async () => {
  const projects = await request("/projects");
  return Array.isArray(projects) ? projects : [];
};
export const getProject = (uuid) => request(`/projects/${uuid}`);
export const listDatabases = async () => {
  const databases = await request("/databases");
  return Array.isArray(databases) ? databases : [];
};

/** Coolify'daki tüm Compose servisleri (n8n, GlitchTip, Uptime Kuma ...). Yalnız okuma: Internal "mevcut kaynağı bağla" listesi. */
export const listServices = async () => {
  const services = await request("/services");
  return Array.isArray(services) ? services : [];
};

/**
 * `application` verilirse (listeden gelen nesne, source_id içeren) getApplication atlanır.
 * Önbellekteki kaynak listesinde bağlı kaynak yoksa (yeni oluşturulmuş olabilir) liste
 * bir kez taze çekilip yeniden denenir.
 */
export async function applicationGitHubInstallationId(uuid, { application = null } = {}) {
  const app = application && application.source_id !== undefined ? application : await getApplication(uuid);
  try {
    return findApplicationGitHubInstallation(app, await listGitHubAppsCached());
  } catch (error) {
    if (!(error instanceof CoolifyError) || error.status !== 0) throw error;
    return findApplicationGitHubInstallation(app, await request("/github-apps"));
  }
}

// ------------------------------------------------------------- projeler ---

export function createProject(name, description = null) {
  return request("/projects", { method: "POST", body: { name, description } });
}

export function deleteProject(uuid) {
  return request(`/projects/${uuid}`, { method: "DELETE" });
}

/** Projenin üretim ortamını döndürür; eski projede yoksa oluşturur. */
export async function ensureProjectEnvironment(projectUuid) {
  const path = `/projects/${projectUuid}/environments`;
  const environments = await request(path);
  const current = Array.isArray(environments)
    ? environments.find((environment) => environment.name === ENVIRONMENT)
    : null;
  if (current?.uuid) return current;

  const created = await request(path, {
    method: "POST",
    body: { name: ENVIRONMENT },
  });
  if (created?.uuid) return { ...created, name: created.name || ENVIRONMENT };

  const refreshed = await request(path);
  const environment = Array.isArray(refreshed)
    ? refreshed.find((item) => item.name === ENVIRONMENT)
    : null;
  if (!environment?.uuid) {
    throw new CoolifyError(502, "Coolify proje ortamı oluşturulamadı");
  }
  return environment;
}

// -------------------------------------------------------- veritabanları ---

const CGROUP_PARENT = /^deployvera-dv[0-9a-f]{32}\.slice$/;

function resourcePoolDockerOption({ resourcePool = false, cgroupParent } = {}) {
  if (!resourcePool) return null;
  if (
    process.env.SERVICE_RESOURCE_POOLS_ENABLED !== "true" ||
    process.env.COOLIFY_CGROUP_PARENT_SUPPORTED !== "true"
  ) {
    throw new TypeError("Service resource pools are not verified on this host");
  }
  if (!CGROUP_PARENT.test(String(cgroupParent || ""))) {
    throw new TypeError("Invalid service cgroup parent");
  }
  return `--cgroup-parent=${cgroupParent}`;
}

const databaseLimits = ({ cpus, memoryMb, resourcePool = false, cgroupParent } = {}) => {
  const memory = memoryMb ? `${Number(memoryMb)}M` : process.env.MANAGED_DATABASE_MEMORY_LIMIT || "512M";
  const poolOption = resourcePoolDockerOption({ resourcePool, cgroupParent });
  return {
    limits_cpus: cpus ? String(Number(cpus)) : process.env.MANAGED_DATABASE_CPU_LIMIT || "0.5",
    limits_memory: memory,
    limits_memory_swap: memory,
    limits_memory_swappiness: 0,
    ...(poolOption ? { custom_docker_run_options: poolOption } : {}),
  };
};

export function buildManagedDatabasePayload({
  projectUuid, name, databaseName, username, password, rootPassword, engine,
  cpus, memoryMb, resourcePool = false, cgroupParent, serverUuid = SERVER_UUID,
}) {
  const common = {
    project_uuid: projectUuid,
    server_uuid: serverUuid,
    environment_name: ENVIRONMENT,
    name,
    is_public: false,
    // Kimlik bilgileri önce PATCH ile kesinleştirilip sonra başlatılır.
    // Özellikle MongoDB create şeması parolayı belgelemiyor.
    instant_deploy: false,
    ...databaseLimits({ cpus, memoryMb, resourcePool, cgroupParent }),
  };

  if (engine === "POSTGRESQL") {
    return {
      ...common,
      postgres_user: username,
      postgres_password: password,
      postgres_db: databaseName,
    };
  }
  if (engine === "MONGODB") {
    return {
      ...common,
      mongo_initdb_root_username: username,
    };
  }
  if (engine === "MYSQL") {
    return {
      ...common,
      mysql_root_password: rootPassword || password,
      mysql_user: username,
      mysql_password: password,
      mysql_database: databaseName,
    };
  }
  if (engine === "REDIS") {
    return {
      ...common,
      redis_password: password,
    };
  }
  throw new TypeError("Unsupported managed database engine");
}

/** Coolify'ın motor başına oluşturma uç noktası: POST /databases/<yol>. */
export function managedDatabaseApiPath(engine) {
  const path = { POSTGRESQL: "postgresql", MONGODB: "mongodb", MYSQL: "mysql", REDIS: "redis" }[String(engine || "").toUpperCase()];
  if (!path) throw new TypeError("Unsupported managed database engine");
  return path;
}

export function createManagedDatabase(input) {
  const engine = String(input.engine || "").toUpperCase();
  const path = managedDatabaseApiPath(engine);
  return request(`/databases/${path}`, {
    method: "POST",
    body: buildManagedDatabasePayload({ ...input, engine }),
    timeoutMs: 30_000,
  });
}

export const getManagedDatabase = (uuid) => request(`/databases/${uuid}`);
// Coolify'ın yerel zamanlanmış yedekleri ve yerel içe aktarması (yukarı akış önce; 4.7.10 DatabasesController).
// PATCH `backup_now` ve POST /imports için belirteç `deploy` yetkisi ister.
export const listDatabaseBackups = (uuid) => request(`/databases/${uuid}/backups`, { timeoutMs: 30_000 });
export const createDatabaseBackup = (uuid, body) =>
  request(`/databases/${uuid}/backups`, { method: "POST", body, timeoutMs: 30_000 });
export const updateDatabaseBackup = (uuid, backupUuid, body) =>
  request(`/databases/${uuid}/backups/${backupUuid}`, { method: "PATCH", body, timeoutMs: 30_000 });
export const listDatabaseBackupExecutions = (uuid, backupUuid) =>
  request(`/databases/${uuid}/backups/${backupUuid}/executions`, { timeoutMs: 30_000 });
export const startDatabaseImport = (uuid, body) =>
  request(`/databases/${uuid}/imports`, { method: "POST", body, timeoutMs: 60_000 });
export const getDatabaseImport = (uuid, activityId) =>
  request(`/databases/${uuid}/imports/${activityId}`, { timeoutMs: 30_000 });

export const listManagedDatabaseResources = () => request("/databases");
export const setManagedDatabaseResourceLimits = (
  uuid,
  { cpus, memoryMb, resourcePool = false, cgroupParent },
) => request(`/databases/${uuid}`, {
  method: "PATCH",
  body: databaseLimits({ cpus, memoryMb, resourcePool, cgroupParent }),
  timeoutMs: 30_000,
});
/** Oluşturma sonrası PATCH gövdesi: kimlik bilgileri bizim ürettiğimiz değerlere sabitlenir. */
export function managedDatabaseCredentialsPatch({ engine, databaseName, username, password, rootPassword }) {
  if (engine === "POSTGRESQL") {
    return { postgres_user: username, postgres_password: password, postgres_db: databaseName };
  }
  if (engine === "MONGODB") {
    return {
      mongo_initdb_root_username: username,
      mongo_initdb_root_password: password,
      mongo_initdb_database: databaseName,
    };
  }
  if (engine === "MYSQL") {
    return { mysql_root_password: rootPassword || password, mysql_user: username, mysql_password: password, mysql_database: databaseName };
  }
  if (engine === "REDIS") return { redis_password: password };
  throw new TypeError("Unsupported managed database engine");
}
export function updateManagedDatabaseCredentials(uuid, input) {
  return request(`/databases/${uuid}`, { method: "PATCH", body: managedDatabaseCredentialsPatch(input), timeoutMs: 30_000 });
}
export const startManagedDatabase = (uuid) =>
  request(`/databases/${uuid}/start`, { method: "POST", timeoutMs: 30_000 });
export const stopManagedDatabase = (uuid) =>
  request(`/databases/${uuid}/stop`, { method: "POST", timeoutMs: 30_000 });
export const restartManagedDatabase = (uuid) =>
  request(`/databases/${uuid}/restart`, { method: "POST", timeoutMs: 30_000 });
export const deleteManagedDatabase = (uuid) =>
  request(`/databases/${uuid}`, {
    method: "DELETE",
    query: {
      delete_configurations: true,
      delete_volumes: true,
      docker_cleanup: true,
      delete_connected_networks: true,
    },
    timeoutMs: 30_000,
  });

// ---------------------------------------------------------- uygulamalar ---

/**
 * Docker bellek limiti Coolify'a metin olarak gidiyor ("2048M").
 * CPU limiti de metin ("2" ya da "1.5").
 */
const memoryLimit = (megabytes) => (megabytes ? `${megabytes}M` : undefined);
const cpuLimit = (cpus) => (cpus ? String(Number(cpus)) : undefined);
/**
 * `no-new-privileges` izolasyon için KALIR. Coolify 4.3.x'in tireli `security-opt` değerini `no` diye
 * kesen hatası yukarı akışta düzeltildi (4.5.3 ve sonrası, canlı 4.7.5'te doğrulandı); bu yüzden eski
 * onarım yaması kaldırılmıştır. Bayrak, `COOLIFY_SECURITY_OPT_SUPPORTED=true` ile açılır.
 */
const runtimeHardening = ({ resourcePool = false, cgroupParent } = {}) => {
  const poolOption = resourcePoolDockerOption({ resourcePool, cgroupParent });
  return [
    // `--init` reaps zombies. Do not drop every Linux capability globally:
    // Nginx and some otherwise normal web runtimes need a small set while
    // starting, and a universal drop causes successful builds to crash-loop.
    // Runtime-specific profiles can follow once verified for each build pack.
    "--init",
    ...(process.env.COOLIFY_SECURITY_OPT_SUPPORTED === "true"
      ? ["--security-opt=no-new-privileges:true"]
      : []),
    ...(poolOption ? [poolOption] : []),
  ].join(" ");
};

export function buildResourceLimits(cpus, memoryMb, diskGb, pool = {}) {
  const memory = memoryLimit(memoryMb);
  return {
    ...(cpuLimit(cpus) ? { limits_cpus: cpuLimit(cpus) } : {}),
    ...(memory ? { limits_memory: memory, limits_memory_swap: memory } : {}),
    // Süreçlerin gereksiz Linux capabilities ile başlamasını engeller;
    // parser doğrulandıysa setuid/setgid ile ayrıcalık kazanımı da kapanır.
    custom_docker_run_options: runtimeHardening(pool),
    // Coolify's custom label field is a base64-encoded, proxy-managed label
    // set. Overwriting it with a quota label can remove Traefik routes, while
    // --label is not in the supported custom Docker option allowlist. Disk
    // quota remains host-reconciler-only until that integration is installed.
    // Müşteri uygulaması Coolify'ın ortak/predefined ağına bağlanmamalı.
    connect_to_docker_network: false,
    is_raw_compose_deployment_enabled: false,
    inject_build_args_to_dockerfile: false,
    use_build_secrets: true,
    docker_images_to_keep: ROLLBACK_IMAGES_TO_KEEP,
  };
}

/**
 * Coolify, Nixpacks ile derlenen frontend'i ancak statik mod açıkken
 * derleme çıktısından üretir. Yalnız publish_directory göndermek yetmez:
 * is_static kapalıysa Nixpacks'in kendi Caddy başlangıcı kaynak index.html'i
 * sunabilir ve başarılı build'e rağmen tarayıcı beyaz kalır.
 */
export function buildApplicationMode({
  buildPack = "railpack",
  port = 3000,
  isStatic = false,
  isSpa = false,
  publishDirectory,
  baseDirectory,
  dockerfileLocation,
  composeLocation,
}) {
  // Compose: yalnız doğrulanmış kök dizindeki dosya; port/statik/Dockerfile alanları anlamsız.
  if (buildPack === "dockercompose") return { docker_compose_location: composeLocation || "/docker-compose.yaml", base_directory: "/" };
  // Değerler source-location.js'te doğrulanmış olmalı; burada yalnız taşınır.
  const location = {
    ...(baseDirectory ? { base_directory: baseDirectory } : {}),
    ...(dockerfileLocation && buildPack === "dockerfile" ? { dockerfile_location: dockerfileLocation } : {}),
  };
  if (!isStatic) return { ports_exposes: String(port), ...location };

  return {
    ports_exposes: "80",
    is_static: true,
    is_spa: Boolean(isSpa),
    publish_directory: publishDirectory,
    static_image: "nginx:alpine",
    ...location,
  };
}

/**
 * Alan adı alanları. Compose'ta tek bir alan adı alanı yoktur: Coolify her
 * servis için `docker_compose_domains` ister ("https://host:IÇ_PORT").
 */
export function applicationDomainFields({ buildPack, exposure, domain, composeDomains }) {
  if (buildPack === "dockercompose") {
    return Array.isArray(composeDomains) && composeDomains.length > 0
      ? { docker_compose_domains: composeDomains.map(({ name, domain: host }) => ({ name, domain: host })) }
      : {};
  }
  return exposure === "PRIVATE"
    ? { ...applicationAccessSettings([], exposure), autogenerate_domain: false }
    : domain ? { domains: domain } : { autogenerate_domain: true };
}

/**
 * Coolify tarafında elle değiştirilebilen alanları panel kaydına güvenli
 * biçimde geri taşır. `fqdn` virgülle ayrılmış birden fazla adres olabilir;
 * panel şimdilik birincil (ilk geçerli) adresi gösteriyor.
 */
export function applicationMetadata(application) {
  const candidates = String(application?.fqdn || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  let domain;
  const domains = [];
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      if (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        candidate.length <= 500
      ) {
        const normalized = candidate.replace(/\/+$/, "");
        domains.push(normalized);
        domain ??= normalized;
      }
    } catch {
      // Geçersiz sağlayıcı verisi paneldeki son bilinen alan adını ezmesin.
    }
  }

  const autoDeploy = application?.settings?.is_auto_deploy_enabled;
  return {
    ...(domain ? { domain } : {}),
    ...(domains.length ? { domains } : {}),
    ...(typeof autoDeploy === "boolean" ? { autoDeploy } : {}),
  };
}

/**
 * Coolify'ın yerel `noindex_domains` alanı: yalnız `*.apps.deployvera.com` alt alanları noindex olur,
 * müşterinin kendi alan adı asla (src/lib/apps-noindex.js). Alan adı değiştiren her PATCH, aynı istekte
 * uygulamanın apps alt alanlarını gönderir; böylece alan adı ve noindex hiçbir zaman ayrışmaz.
 */
export const noindexFields = (domains) => ({ noindex_domains: appsNoindexDomains(domains) });

/** Coolify kaydındaki noindex durumunu hesaplanan kuralla eşitler (idempotent; değişiklik yoksa yazmaz). */
export async function ensureApplicationNoindex(uuid, application) {
  const current = application?.fqdn !== undefined ? application : await getApplication(uuid);
  const desired = appsNoindexDomains(applicationDomains(current));
  if (sameDomainSet(desired, current?.noindex_domains)) return { changed: false, desired };
  await request(`/applications/${uuid}`, { method: "PATCH", body: { noindex_domains: desired } });
  return { changed: true, desired };
}

/** Yalnız noindex_domains yazar (geri doldurma betiği; başka alana dokunmaz). */
export const setApplicationNoindex = (uuid, domains) =>
  request(`/applications/${uuid}`, { method: "PATCH", body: { noindex_domains: appsNoindexDomains(domains) } });

/**
 * Oluşturma yanıtına noindex uygular. Oluşturma uçları noindex_domains değerini normalleştirmediği için
 * (otomatik üretilen alan adı da burada bilinmez) kayıt oluşunca PATCH ile eşitlenir. Hata oluşturmayı
 * bozmaz: sahipsiz uygulama bırakmak daha kötüdür; kaçanı scripts/ops/backfill-apps-noindex.mjs yakalar.
 */
async function withNoindex(created) {
  if (created?.uuid) {
    try { await ensureApplicationNoindex(created.uuid); }
    catch (error) { console.warn(`[coolify] noindex_domains ayarlanamadı (${created.uuid}): ${error.message}`); }
  }
  return created;
}

/** Yeni bir kaynak adayı, çalışan uygulamanın derleme modunu aynen kullanır. */
export function applicationBuildSettings(application) {
  const isStatic = (application?.is_static ?? application?.settings?.is_static) === true;
  const exposedPort = Number(String(application?.ports_exposes || "").split(",")[0]);
  return {
    buildPack: String(application?.build_pack || "nixpacks"),
    isStatic,
    isSpa: (application?.is_spa ?? application?.settings?.is_spa) === true,
    publishDirectory: application?.publish_directory || undefined,
    baseDirectory: application?.base_directory || "/",
    dockerfileLocation: application?.dockerfile_location || "/Dockerfile",
    port: isStatic ? 80 : (Number.isInteger(exposedPort) && exposedPort > 0 ? exposedPort : 3000),
  };
}

/**
 * Herkese açık bir git deposundan uygulama oluşturur.
 *
 * `instant_deploy` false: kaydı önce kendi veritabanımıza yazıp sonra
 * tetikliyoruz. Aksi halde derleme başlar ama bizde karşılığı olmayabilir
 * ve ortada sahipsiz bir konteyner kalır.
 */
export async function createPublicApplication({
  projectUuid,
  name,
  repoUrl,
  branch = "main",
  buildPack = "railpack",
  port = 3000,
  isStatic = false,
  isSpa = false,
  publishDirectory,
  baseDirectory,
  dockerfileLocation,
  composeLocation,
  composeDomains,
  domain,
  exposure = "PUBLIC",
  cpus,
  memoryMb,
  diskGb,
  resourcePool = false,
  cgroupParent,
  autoDeploy = true,
  serverUuid = SERVER_UUID,
}) {
  return withNoindex(await request("/applications/public", {
    method: "POST",
    body: {
      project_uuid: projectUuid,
      server_uuid: serverUuid,
      environment_name: ENVIRONMENT,
      git_repository: repoUrl,
      git_branch: branch,
      build_pack: buildPack,
      name,
      ...buildApplicationMode({ buildPack, port, isStatic, isSpa, publishDirectory, baseDirectory, dockerfileLocation, composeLocation }),
      ...applicationDomainFields({ buildPack, exposure, domain, composeDomains }),
      // Plan limitleri gerçekten uygulanmalı; yoksa tek müşterinin kaçak
      // süreci bütün düğümü düşürür.
      ...buildResourceLimits(cpus, memoryMb, diskGb, { resourcePool, cgroupParent }),
      instant_deploy: false,
      disable_build_cache: false,
      docker_images_to_keep: ROLLBACK_IMAGES_TO_KEEP,
      is_auto_deploy_enabled: Boolean(autoDeploy),
    },
  }));
}

/** Coolify'da tanımlı GitHub App üzerinden özel ya da genel depo oluşturur. */
export async function createPrivateGitHubApplication({
  projectUuid,
  githubAppUuid,
  name,
  repoUrl,
  branch = "main",
  buildPack = "railpack",
  port = 3000,
  isStatic = false,
  isSpa = false,
  publishDirectory,
  baseDirectory,
  dockerfileLocation,
  composeLocation,
  composeDomains,
  domain,
  exposure = "PUBLIC",
  cpus,
  memoryMb,
  diskGb,
  resourcePool = false,
  cgroupParent,
  serverUuid = SERVER_UUID,
}) {
  if (!githubAppUuid) throw new CoolifyError(0, "Coolify GitHub App kaynağı seçilmedi");
  const repository = new URL(repoUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return withNoindex(await request("/applications/private-github-app", {
    method: "POST",
    body: {
      project_uuid: projectUuid,
      server_uuid: serverUuid,
      environment_name: ENVIRONMENT,
      github_app_uuid: githubAppUuid,
      git_repository: repository,
      git_branch: branch,
      build_pack: buildPack,
      name,
      ...buildApplicationMode({ buildPack, port, isStatic, isSpa, publishDirectory, baseDirectory, dockerfileLocation, composeLocation }),
      ...applicationDomainFields({ buildPack, exposure, domain, composeDomains }),
      ...buildResourceLimits(cpus, memoryMb, diskGb, { resourcePool, cgroupParent }),
      instant_deploy: false,
      disable_build_cache: false,
      docker_images_to_keep: ROLLBACK_IMAGES_TO_KEEP,
      // GitHub push yalnız DeployVera'nın kullanıcı+installation yetkisi
      // doğrulayan webhook katmanından geçer; Coolify doğrudan tetiklemez.
      is_auto_deploy_enabled: false,
    },
  }));
}

/** Sağlayıcıdan bağımsız, tek repoya özel SSH deploy key ile uygulama. */
export async function createPrivateDeployKeyApplication({
  projectUuid, privateKeyUuid, name, repoUrl, branch = "main", buildPack = "railpack",
  port = 3000, isStatic = false, isSpa = false, publishDirectory, baseDirectory, dockerfileLocation,
  composeLocation, composeDomains, domain, exposure = "PUBLIC", cpus, memoryMb, diskGb, resourcePool = false, cgroupParent,
  serverUuid = SERVER_UUID,
}) {
  return withNoindex(await request("/applications/private-deploy-key", {
    method: "POST",
    body: {
      project_uuid: projectUuid,
      server_uuid: serverUuid,
      environment_name: ENVIRONMENT,
      private_key_uuid: privateKeyUuid,
      git_repository: repoUrl,
      git_branch: branch,
      build_pack: buildPack,
      name,
      ...buildApplicationMode({ buildPack, port, isStatic, isSpa, publishDirectory, baseDirectory, dockerfileLocation, composeLocation }),
      ...applicationDomainFields({ buildPack, exposure, domain, composeDomains }),
      ...buildResourceLimits(cpus, memoryMb, diskGb, { resourcePool, cgroupParent }),
      instant_deploy: false,
      disable_build_cache: false,
      docker_images_to_keep: ROLLBACK_IMAGES_TO_KEEP,
      // GitLab webhook'u da güncel müşteri erişimini API'de doğrular.
      is_auto_deploy_enabled: false,
    },
  }));
}

export const createPrivateKey = (name, privateKey) =>
  request("/security/keys", { method: "POST", body: { name, private_key: privateKey } });
export const deletePrivateKey = (uuid) => request(`/security/keys/${uuid}`, { method: "DELETE" });

export const getApplication = (uuid) => request(`/applications/${uuid}`);
/**
 * Uygulamanın ortam uuid'sini çözer. Eski Coolify yanıtı iç içe `environment.uuid`
 * döndürür; 4.7.x yalnızca sayısal `environment_id` verir, bu durumda ortam
 * uuid'si uygulamanın projesindeki ortam listesinden eşleştirilir.
 */
export async function resolveApplicationEnvironmentUuid(application, projectUuid) {
  if (application?.environment?.uuid) return application.environment.uuid;
  const environmentId = application?.environment_id;
  if (environmentId == null || !projectUuid) return null;
  const project = await request(`/projects/${projectUuid}`);
  const environment = Array.isArray(project?.environments)
    ? project.environments.find((item) => String(item?.id) === String(environmentId))
    : null;
  return environment?.uuid || null;
}
/** Sunucuda hâlâ tutulan, geri dönülebilir uygulama imajları. */
export const listApplicationRollbackImages = (uuid) =>
  cachedRead(`rollback-images:${uuid}`, { ttlMs: 30_000, staleMs: 60 * 60_000 },
    // Coolify burada sunucudaki tüm imajlar için `docker images` çalıştırır (yükte 90+ sn). Zaman aşımında
    // tekrar denemek sunucuya yeni bir tarama bindirir; tek deneme, devre kesiciye de sayılmaz.
    () => request(`/applications/${uuid}/rollback-images`, { oneShot: true }));
/** Coolify'ın mevcut çalışma ayarlarıyla seçilen eski imajı yayına alır. */
export const rollbackApplication = (uuid, commit) =>
  request(`/applications/${uuid}/rollback`, {
    method: "POST",
    body: { commit },
    timeoutMs: 30_000,
  });
/** Bir sonraki kuyruğa alınacak build için commit'i geçici olarak sabitler. */
export const setApplicationCommit = (uuid, commit) =>
  request(`/applications/${uuid}`, {
    method: "PATCH",
    body: { git_commit_sha: commit || "HEAD" },
  });
/** Git push tetikleyicisini Coolify'da açar/kapatır. */
export async function setApplicationAutoDeploy(uuid, enabled) {
  const desired = Boolean(enabled);
  const matches = application => application?.settings?.is_auto_deploy_enabled === desired;
  const before = await getApplication(uuid);
  if (matches(before)) return before;
  try {
    return await request(`/applications/${uuid}`, {
      method: "PATCH",
      body: { is_auto_deploy_enabled: desired },
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (![0, 502, 503, 504].includes(error.status)) throw error;
    // PATCH may have succeeded despite a timeout/gateway failure. Only a fresh
    // provider read proving the requested state can turn that into success.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const observed = await getApplication(uuid);
        if (matches(observed)) return observed;
      } catch { /* Preserve the original write error if verification fails. */ }
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw error;
  }
}
/** Depo/dal ayarlarını Coolify'daki uygulamayla tek istekte eşitler. */
export const setApplicationSource = (uuid, { repoUrl, branch, githubAppUuid }) =>
  request(`/applications/${uuid}`, {
    method: "PATCH",
    body: {
      ...(repoUrl ? { git_repository: repoUrl } : {}),
      git_branch: branch,
      // `undefined` mevcut bağlantıyı korur; `null` ise GitHub App
      // bağlantısını kaldırır. Yönetici bir GitHub uygulamasını kurum içi
      // Gitea kaynağına geçirirken ikinci davranış gerekir.
      ...(githubAppUuid !== undefined ? { github_app_uuid: githubAppUuid } : {}),
      ...(repoUrl ? { is_preserve_repository_enabled: false } : {}),
    },
  });
/** Uygulamayı başka Coolify proje/ortamına taşır; çalışan konteyner etkilenmez. */
export const moveApplication = (uuid, environmentUuid) =>
  request(`/applications/${uuid}/move`, {
    method: "POST",
    body: { environment_uuid: environmentUuid },
  });

/** Same-server grouping move: volumes and running containers are preserved. */
export const moveResource = (kind, uuid, environmentUuid) =>
  request(`${resourcePath(kind, uuid)}/move`, {
    method: "POST", body: { environment_uuid: environmentUuid }, timeoutMs: 30_000,
  });

/**
 * `custom_docker_run_options` metnini tırnak farkındalıklı biçimde parçalar
 * (`--hostname "a b"` tek parça kalır). Her parça özgün metniyle döner.
 */
function dockerOptionTokens(text) {
  return String(text || "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

/**
 * Platformun sahip olduğu bayraklar: `--init`, `--cgroup-parent` ve
 * `--security-opt no-new-privileges`. Başka her şey (ör. müşteri/operatörün
 * eklediği `--security-opt seccomp=...`, `--cap-add`, `--shm-size`) korunur.
 */
function dockerOptionUnits(text) {
  const units = [];
  for (const token of dockerOptionTokens(text)) {
    const last = units.at(-1);
    // `--init` değer almaz; sonraki değer-biçimli parça ona ait sayılmaz.
    if (token.startsWith("-") || !last || last.tokens[0] === "--init") units.push({ tokens: [token] });
    else last.tokens.push(token);
  }
  return units;
}

const platformOwnedDockerUnit = ({ tokens }) => {
  const [flag, ...rest] = tokens;
  const name = flag.split("=")[0];
  if (name === "--init" || name === "--cgroup-parent") return true;
  if (name !== "--security-opt") return false;
  const value = flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : rest[0] ?? "";
  return /^no-new-privileges(?:[:=]|$)/.test(value.replace(/^["']|["']$/g, ""));
};

/**
 * Platform seçeneklerini mevcut metne birleştirir: platformun sahip olduğu
 * bayraklar yenisiyle değişir, geri kalanı aynen korunur. Bu olmadan her
 * kaynak senkronu alanı tümden ezer ve ör. Playwright için eklenen
 * `--security-opt seccomp=...` sessizce düşer.
 */
export function mergeDockerRunOptions(existing, platform) {
  const preserved = dockerOptionUnits(existing)
    .filter((unit) => !platformOwnedDockerUnit(unit))
    .flatMap((unit) => unit.tokens);
  return [...dockerOptionTokens(platform), ...preserved].join(" ");
}

/** Uygulamanın çalışma limitlerini yeni DeployVera hizmetine göre günceller. */
export async function setApplicationResourceLimits(
  uuid,
  { cpus, memoryMb, diskGb, resourcePool = false, cgroupParent, buildLimits = null },
) {
  const limits = buildResourceLimits(cpus, memoryMb, diskGb, { resourcePool, cgroupParent });
  // Alan tümden ezilmesin: mevcut değer okunamazsa yazma da yapılmaz.
  const current = await getApplication(uuid);
  const result = await request(`/applications/${uuid}`, {
    method: "PATCH",
    body: {
      ...limits,
      custom_docker_run_options: mergeDockerRunOptions(current?.custom_docker_run_options, limits.custom_docker_run_options),
    },
  });
  // Derleme sınırı plana bağlıdır: ücretsizde yazılır, yükseltmede/ücretlide silinir. Çalışma sınırları az önce
  // uygulandı; burada başarısızlık planı geri almaz, yeniden denenebilir (backfill-build-limits.mjs aynı işi yapar).
  try { await syncBuildLimitEnvs(uuid, buildLimits); }
  catch (error) { console.warn(`[coolify] derleme sınırı eşitlenemedi (${uuid}): ${error.message}`); }
  return result;
}

/**
 * Uygulamanın DEPLOYVERA_BUILD_MEMORY / DEPLOYVERA_BUILD_CPUS değişkenlerini plana göre eşitler (idempotent).
 * `buildLimits` {memory, cpus} ise yazar; null ise (ücretli) varsa siler. Değişkenler derlemeye/çalışma
 * ortamına girmez (is_buildtime=false, is_runtime=false): yalnız Coolify yamasının okuduğu bir işarettir.
 */
export async function syncBuildLimitEnvs(uuid, buildLimits, { dryRun = false } = {}) {
  const wanted = {
    DEPLOYVERA_BUILD_MEMORY: buildLimits?.memory,
    DEPLOYVERA_BUILD_CPUS: buildLimits?.cpus,
  };
  const envs = await listEnvs(uuid);
  if (!Array.isArray(envs)) throw new CoolifyError(502, "Ortam değişkenleri okunamadı");
  const changes = [];
  for (const [key, value] of Object.entries(wanted)) {
    const existing = envs.filter((env) => env.key === key);
    if (value) {
      const current = existing.find((env) => !env.is_preview);
      if (current && String(current.value) === String(value) && !current.is_buildtime && !current.is_runtime) continue;
      if (!dryRun) {
        await setResourceEnv("APPLICATION", uuid, key, String(value), {
          is_buildtime: false, is_runtime: false, is_literal: true, is_multiline: false,
        });
      }
      changes.push(key);
    } else {
      for (const env of existing) {
        if (!dryRun) await deleteResourceEnv("APPLICATION", uuid, env.uuid);
        changes.push(key);
      }
    }
  }
  return [...new Set(changes)];
}
/** Birincil ve alternatif alan adlarını Coolify/Traefik yapılandırmasına yazar. */
export const setApplicationDomains = (uuid, domains) =>
  request(`/applications/${uuid}`, {
    method: "PATCH",
    body: { domains: Array.isArray(domains) ? domains.join(",") : String(domains), ...noindexFields(domains) },
  });
/** Private apps have neither proxy domains, published host ports nor previews. */
export const setApplicationBuildSettings = (uuid, settings, domains) =>
  request(`/applications/${uuid}`, {
    method: "PATCH",
    body: {
      ...buildApplicationMode(settings),
      // Yalnız yöntem değiştirildiğinde (ya da geri alınırken) gönderilir; diğer kayıtlar eskisi gibi kalır.
      ...(settings.buildPackChanged ? { build_pack: settings.buildPack } : {}),
      is_static: settings.isStatic,
      is_spa: settings.isSpa ?? settings.isStatic,
      publish_directory: settings.publishDirectory || "/dist",
      install_command: settings.installCommand || null,
      build_command: settings.buildCommand || null,
      start_command: settings.startCommand || null,
      domains: String(domains || ""),
      ...noindexFields(domains),
      instant_deploy: false,
    },
  });

export const setApplicationAccess = (uuid, domains, exposure) =>
  request(`/applications/${uuid}`, {
    method: "PATCH", body: { ...applicationAccessSettings(domains, exposure), ...noindexFields(exposure === "PRIVATE" ? [] : domains) },
  });

export const deleteApplication = (uuid) =>
  // Coolify varsayılanında bağlı volume/ağ/yapılandırmalar kalabilir. Bir
  // müşterinin "kalıcı sil" isteği bu kaynakları da kapsamalı; aksi halde
  // görünmeyen disk kullanımı ve aynı alan adına ait ağ kayıtları kalır.
  request(`/applications/${uuid}`, {
    method: "DELETE",
    query: {
      delete_configurations: true,
      delete_volumes: true,
      docker_cleanup: true,
      delete_connected_networks: true,
    },
  });


/**
 * Compose kapısı: bir uygulama dockercompose ise Coolify'a deploy/yeniden
 * başlatma gitmeden önce depodaki dosya yeniden doğrulanır ve doğrulanan
 * commit sabitlenir. Sahip/kaynak bilgisini deployments.js kaydettiği çözücü
 * verir (coolify.js DB'ye bağımlı değildir). Bayrak açıkken çözücü yoksa veya
 * kayıt bulunamazsa deploy REDDEDİLİR (fail-closed).
 */
let composeContextResolver = null;
export function setComposeContextResolver(resolver) { composeContextResolver = resolver; }
export async function composeGate(uuid, application) {
  if (application?.build_pack !== "dockercompose") return;
  const enforce = composeDeploymentsEnabled();
  const deployment = composeContextResolver ? await composeContextResolver(uuid) : null;
  if (!deployment) {
    if (enforce) throw new ComposeRejectedError("COMPOSE_INVALID", [{ severity: "blocker", code: "compose_context_missing" }]);
    return;
  }
  return assertComposeDeployable({
    userId: deployment.user_id, deployment, application: { ...application, uuid }, enforce,
    pinCommit: (sha) => setApplicationCommit(uuid, sha),
  });
}

/** Platform altyapısı (müşteri bağlamı olmayan uygulama) ve Compose ön kontrol dışındadır. */
export async function buildPreflightGate(uuid, application, source = "MANUAL", currentSha = null, { loadDeps = null } = {}) {
  if (!composeContextResolver || application?.build_pack === "dockercompose") return null;
  let deployment = null;
  try { deployment = await composeContextResolver(uuid); }
  catch (error) { console.warn(`[build-preflight] bağlam okunamadı: ${error?.message ?? error}`); return null; }
  if (!deployment) return null;
  const { runBuildPreflight, BuildPreflightBlockedError } = await import("./build-preflight-gate.js");
  try {
    return await runBuildPreflight({ uuid, application, deployment, source, currentSha, deps: loadDeps ? await loadDeps() : null });
  } catch (error) {
    if (!(error instanceof BuildPreflightBlockedError)) throw error;
    const blocked = new CoolifyError(422, error.message);
    blocked.code = error.code;
    blocked.findings = error.findings;
    throw blocked;
  }
}

/** Ön kontrolün güvenli otomatik düzeltmeleri için dar PATCH (yalnız verilen alanlar). */
export const patchApplicationFields = (uuid, body) => request(`/applications/${uuid}`, { method: "PATCH", body });

let riskContainmentHandler = null;
export function setRiskContainmentHandler(handler) { riskContainmentHandler = handler; }

/**
 * Ad/depo adı + hesap bağlamı kapısı için çözücü (deployments.js kaydeder; db/183
 * deployment_risk_context). Yoksa veya hata verirse bu ek kapı atlanır; içerik taraması
 * (fail-closed) yine çalışmış olur.
 */
let riskContextResolver = null;
export function setRiskContextResolver(resolver) { riskContextResolver = resolver; }

/** içerik temiz görünse de ad + ücretsiz/yeni/geçici hesap -> abuse bulgusu. */
export async function deploymentMetadataRisk(uuid, { resolve = riskContextResolver } = {}) {
  if (!resolve) return { finding: null, context: null };
  let context = null;
  try { context = await resolve(uuid); }
  catch (error) {
    console.warn(`[deployment-risk] ad/hesap bağlamı okunamadı: ${error?.message ?? error}`);
    return { finding: null, context: null };
  }
  if (!context) return { finding: null, context: null };
  const email = String(context.owner_email || "");
  const finding = metadataRiskFinding({
    deploymentName: context.deployment_name,
    repoUrl: context.repo_url,
    owner: {
      freePlan: context.free_plan === true,
      disposableEmail: isDisposableDomain(email.slice(email.lastIndexOf("@") + 1)),
      accountAgeDays: context.account_age_days,
    },
  });
  return { finding, context };
}

/** Stop high-confidence open-proxy and hidden remote-command-agent projects before Coolify builds them. */
export async function repositoryRiskGate(uuid, application, validatedSha = null) {
  let deployment = null;
  try {
    deployment = composeContextResolver ? await composeContextResolver(uuid) : null;
    // Platform-owned infrastructure has no customer deployment context and is outside this gate.
    if (!deployment) return { skipped: true };
    let result = await inspectRepositoryRisk({
      userId: deployment.user_id,
      sourceProvider: deployment.source_provider,
      repoUrl: deployment.repo_url,
      branch: application?.git_branch || deployment.branch,
    });
    if (validatedSha && result.sha !== validatedSha) {
      // Compose validation and risk inspection must refer to the same immutable tree.
      throw new RepositoryRiskScanError();
    }
    let ownerContext = null;
    if (!result.finding) {
      // İçerik temizse ad/depo adı + hesap bağlamı (ücretsiz plan, geçici e-posta, yeni hesap).
      const meta = await deploymentMetadataRisk(uuid);
      ownerContext = meta.context;
      if (meta.finding) result = { ...result, finding: meta.finding };
    }
    if (result.finding?.abuse) {
      // abuse-signals/: allowlist -> denetim kaydı -> proje karantinası -> sahip bildirimi. warn seviyesi engellemez.
      const { handleAbuseFinding } = await import("./abuse-signals/service.js");
      const outcome = await handleAbuseFinding({
        finding: result.finding,
        userId: deployment.user_id,
        deployment: {
          id: deployment.id, user_id: deployment.user_id, coolify_app_uuid: uuid, coolify_resource_kind: "APPLICATION",
          name: application?.name || application?.git_repository || "Uygulama",
        },
        sha: result.sha,
        source: "deploy",
        ctx: {
          accountAgeDays: ownerContext?.account_age_days ?? deployment.account_age_days,
          deploymentAgeDays: ownerContext?.deployment_age_days ?? deployment.deployment_age_days,
          priorAbuseEvents: ownerContext?.prior_abuse_events ?? deployment.prior_abuse_events,
        },
      });
      if (outcome.allowlisted || !outcome.block) return { ...result, finding: null, abuseWarning: result.finding.code };
      const error = new CoolifyError(422, result.finding.message);
      error.code = "DEPLOYMENT_POLICY_BLOCKED";
      error.rule = result.finding.code;
      throw error;
    }
    if (result.finding) {
      let containment = null;
      if (riskContainmentHandler) {
        try {
          containment = await riskContainmentHandler({
            userId: deployment.user_id,
            deployment: {
              id: deployment.id,
              user_id: deployment.user_id,
              name: application?.name || application?.git_repository || "Uygulama",
              coolify_app_uuid: uuid,
              coolify_resource_kind: "APPLICATION",
            },
            finding: result.finding,
            sha: result.sha,
            source: "deploy",
          });
        } catch (containmentError) {
          console.error(`[deployment-risk] otomatik karantina başarısız: ${containmentError?.message ?? containmentError}`);
          containment = { contained: false, error: containmentError?.message || "CONTAINMENT_FAILED" };
        }
      }
      await notifyAdminDeploymentRiskOnce({
        deployment: { id: deployment.id, name: application?.name || application?.git_repository || "Uygulama" },
        finding: result.finding,
        sha: result.sha,
        source: "deploy",
        containment,
      });
      const error = new CoolifyError(422, result.finding.message);
      error.code = "DEPLOYMENT_POLICY_BLOCKED";
      error.rule = result.finding.code;
      throw error;
    }
    return result;
  } catch (error) {
    if (error?.code === "DEPLOYMENT_POLICY_BLOCKED") throw error;
    const providerName = String(error?.causeCode || error?.code || "UNKNOWN").replace(/[^A-Z0-9_]/g, "").slice(0, 80);
    const providerLabel = String(deployment?.source_provider || "UNKNOWN").replace(/[^A-Z0-9_]/gi, "").slice(0, 16);
    console.warn(`[deployment-risk] scan unavailable provider=${providerLabel || "UNKNOWN"} reason=${providerName || "UNKNOWN"} status=${error?.causeStatus ?? "none"} step=${error?.causeStep || "unknown"} detail=${JSON.stringify(error?.causeDetail || "")}`);
    const unavailable = new CoolifyError(
      503,
      "Depo güvenlik denetimi tamamlanamadı; doğrulama sağlanana kadar yayın durduruldu.",
    );
    unavailable.code = "DEPLOYMENT_SECURITY_SCAN_UNAVAILABLE";
    throw unavailable;
  }
}

export async function startApplication(uuid) {
  await composeGate(uuid, await getApplication(uuid));
  await repositoryRiskGate(uuid, await getApplication(uuid));
  return request(`/applications/${uuid}/start`, { method: "POST" });
}
export const stopApplication = (uuid) => request(`/applications/${uuid}/stop`, { method: "POST" });
export async function restartApplication(uuid) {
  const application = await getApplication(uuid);
  if(application?.settings?.disable_build_cache===true) await request(`/applications/${uuid}`,{method:"PATCH",body:{disable_build_cache:false}});
  // Coolify's restart-only job generates a single-app Compose file. A Compose
  // application must regenerate all of its services, including its database.
  if (application?.build_pack === "dockercompose") {
    await composeGate(uuid, application);
    const result = await request("/deploy", { method: "POST", query: { uuid, force: false }, timeoutMs: 30_000 });
    return { ...result, deployment_uuid: result?.deployment_uuid ||
      result?.deployments?.find(job => job.resource_uuid === uuid)?.deployment_uuid };
  }
  return request(`/applications/${uuid}/restart`, { method: "POST" });
}

export const resourcePath = (kind, uuid) => {
  const normalized = String(kind || "APPLICATION").toUpperCase();
  const collection = normalized === "SERVICE"
    ? "services"
    : normalized === "DATABASE"
      ? "databases"
      : "applications";
  return `/${collection}/${uuid}`;
};

/**
 * İçe aktarılan eski/müşteriye özel Coolify Compose servisleri ile normal
 * DeployVera uygulamalarını aynı sahiplik katmanından güvenle yönetir.
 */
export const getResource = (kind, uuid) => request(resourcePath(kind, uuid));
export const deleteResource = (kind, uuid) =>
  request(resourcePath(kind, uuid), { method: "DELETE" });
export const startResource = (kind, uuid) =>
  request(`${resourcePath(kind, uuid)}/start`, { method: "POST" });
export const stopResource = (kind, uuid) =>
  request(`${resourcePath(kind, uuid)}/stop`, { method: "POST" });
export const restartResource = (kind, uuid) =>
  request(`${resourcePath(kind, uuid)}/restart`, { method: "POST" });

/**
 * Konteyner günlükleri.
 *
 * Coolify günlükleri JSON'a çevirirken ANSI kaçış dizilerini yarım
 * temizliyor: ESC baytını atıyor ama parametreleri bırakıyor, geriye
 * `;5;1;48;5;16m` gibi öksüz parçalar kalıyor. Bu yüzden ESC'ye dayanan
 * standart bir ANSI regex'i BURADA İŞE YARAMAZ — yakalayacak ESC yok.
 *
 * Kalanı biçimine göre siliyoruz: en az iki noktalı virgülle ayrılmış sayı
 * grubu ve sonunda `m`. Sıradan günlük metninde böyle bir dizi pratikte
 * geçmiyor; tek bir sayı ya da kısa ifadeler kasten kapsam dışı bırakıldı
 * ki gerçek çıktıdan bir şey yenmesin.
 */
const ANSI_ORPHAN = /\[?\d*(?:;\d+){2,}m/g;

/**
 * Nginx'in Coolify şablonu satırın başına proxy IP'sini, sonuna ise
 * Traefik'in doğruladığı X-Forwarded-For değerini yazar. Tek bir IP olan
 * satırlarda gerçek ziyaretçiyi görünür etiketle; virgüllü zincirlere
 * dokunma (başlığı yorumlamak için ayrıca trusted-proxy politikası gerekir).
 */
export function annotateVisitorIp(raw) {
  return String(raw).replace(
    /^(10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}) (.*) "([0-9a-fA-F:.]+)"$/gm,
    (_line, proxyIp, body, visitorIp) =>
      `[client_ip=${visitorIp}] ${proxyIp} ${body} "${visitorIp}"`,
  );
}

function cleanContainerLog(raw) {
  const cleaned = annotateVisitorIp(raw)
    .replace(ANSI_ORPHAN, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
  return cleaned.length > 500_000
    ? `[...log truncated...]\n${cleaned.slice(-500_000)}`
    : cleaned;
}

export async function getApplicationLogs(uuid, lines = 200) {
  const result = await request(`/applications/${uuid}/logs`, { query: { lines } });
  const raw = typeof result === "string" ? result : result?.logs;
  if (typeof raw !== "string") return result;

  const clean = cleanContainerLog(raw);

  return { ...(typeof result === "object" && result ? result : {}), logs: clean };
}

export async function getResourceLogs(kind, uuid, lines = 200) {
  const normalizedKind = String(kind).toUpperCase();
  if (normalizedKind === "APPLICATION") return getApplicationLogs(uuid, lines);
  if (normalizedKind === "DATABASE") {
    const result = await request(`/databases/${uuid}/logs`, { query: { lines } });
    const raw = typeof result === "string" ? result : result?.logs;
    if (typeof raw !== "string") return result;
    return {
      ...(typeof result === "object" && result ? result : {}),
      logs: cleanContainerLog(raw),
    };
  }
  if (normalizedKind !== "SERVICE") {
    throw new TypeError("Unsupported resource kind");
  }
  // `/services/:uuid/logs` ayrıca bir alt-servis adı bekliyor. Compose
  // servisinin uygulamalarını önce sahiplikli Coolify kaydından bulup her
  // konteynerin resmî alt-kaynak log uç noktasını çağırıyoruz.
  const applications = await request(`/services/${uuid}/applications`);
  const targets = Array.isArray(applications) ? applications : [];
  // allSettled: bir alt-konteynerin log isteği başarısız olsa bile (silinmiş
  // konteyner, geçici 404) diğerlerinin günlüğünü kaybetmeyelim — Promise.all
  // tek reddedilende bütün çağrıyı düşürüp müşteriye "günlük yok" gösterirdi.
  const results = await Promise.allSettled(
    targets.map(async (application) => {
      const result = await request(`/services/${uuid}/applications/${application.uuid}/logs`, {
        query: { lines },
      });
      const raw = typeof result === "string" ? result : result?.logs;
      if (typeof raw !== "string") return "";
      const name = application.human_name || application.name || "application";
      return targets.length > 1 ? `--- ${name} ---\n${raw}` : raw;
    }),
  );
  const chunks = results.map((outcome, index) => {
    if (outcome.status === "fulfilled") return outcome.value;
    const application = targets[index];
    const name = application?.human_name || application?.name || "application";
    console.warn(`[coolify] ${name} günlüğü okunamadı: ${outcome.reason?.message ?? outcome.reason}`);
    return targets.length > 1 ? `--- ${name} ---\n(günlük okunamadı)` : "";
  });
  const raw = chunks.filter(Boolean).join("\n\n");
  return {
    logs: cleanContainerLog(raw),
  };
}

/**
 * Derlemeyi tetikler. Geçici platform politikası önbelleği zorunlu tutar; force yok sayılır.
 *
 * Coolify bu uç noktada gövde değil sorgu dizesi bekliyor.
 */
// Göç yayınları için tutma işareti (migration-hold.js); deployments.js Redis'e bağlı aramayı kaydeder.
let migrationHoldLookup = async () => new Set();
export const setMigrationHoldLookup = (lookup) => { migrationHoldLookup = lookup; };

export async function triggerDeploy(uuid, { force = false, source = "MANUAL", branch, actorUserId } = {}) {
  if (!["MANUAL", "PUSH"].includes(source)) throw new TypeError("Invalid build trigger source");
  if (source === "MANUAL" && actorUserId) {
    const { admitManualBuild } = await import("./manual-build-admission.js");
    try { return await admitManualBuild(actorUserId, () => triggerDeploy(uuid, { force, source })); }
    catch (error) {
      if (["BUILD_IN_PROGRESS", "BUILD_GUARD_UNAVAILABLE"].includes(error.code)) {
        const guarded = new CoolifyError(error.code === "BUILD_IN_PROGRESS" ? 409 : 503, error.code); guarded.code = error.code; throw guarded;
      }
      throw error;
    }
  }
  // Final fail-closed branch check also covers provider/DB drift and changes
  // made after webhook target selection. Never fold case or accept tag refs.
  let application = null;
  if (source === "PUSH") {
    application = await getApplication(uuid);
    if (typeof branch !== "string" || !branch || application.git_branch !== branch) {
      return { deployments: [], ignored: true, reason: "BRANCH_MISMATCH" };
    }
  }
  // Compose validation and risk screening run against a commit pinned before Coolify starts.
  application ??= await getApplication(uuid);
  const composeResult = await composeGate(uuid, application);
  const riskResult = await repositoryRiskGate(uuid, application, composeResult?.sha ?? null);
  // Derleme öncesi ön kontrol: kesin başarısız olacak yapılandırmayı düzeltir ya da (elle başlatılan
  // derlemede) Coolify'a göndermeden durdurur. Okunamazsa derleme engellenmez (build-preflight-gate.js).
  await buildPreflightGate(uuid, application, source, riskResult?.sha ?? null);
  // Coolify owns per-application ordering. Forward a second request so a new
  // commit can wait in its queue instead of returning a panel-side conflict.
  // Ölçüm (7 gün): 60 sn'yi aşan her kuyruk beklemesi aynı projenin eski yayınını bekliyordu.
  // Yeni push eski derlemeyi durdurur (konteyner değişimine geçmiş olan yine biter);
  // elle/diğer tetiklemeler yalnız kuyrukta bekleyen eski isteği düşürür. Restart/rollback hiç iptal edilmez.
  const cancelPrevious = source === "PUSH" ? "building" : "queued";
  // Temporary platform policy: managed builds always retain reusable layers.
  // Apply after branch authorization so an unrelated webhook cannot mutate settings.
  await request(`/applications/${uuid}`, { method: "PATCH", body: { disable_build_cache: false } });
  const result = await request("/deploy", { method: "POST", query: { uuid, force: false, cancel_previous: cancelPrevious }, timeoutMs: 30_000 });
  // Coolify may deduplicate the exact same commit. That is still a successful
  // queued outcome from the user's point of view; no duplicate image is built.
  // A queued deployment must not be reported as failed if metadata storage fails:
  // retrying could queue a duplicate. The UI falls back to the neutral API label.
  try {
    const { recordBuildTrigger } = await import("./build-trigger-store.js");
    await recordBuildTrigger(uuid, result, source);
  } catch (error) {
    console.warn(`[deploy] trigger source could not be recorded: ${error.message}`);
  }
  return result;
}

export const listApplicationDeployments = async (uuid, page = null) => {
  const raw = await cachedRead(`deployments:${uuid}:${page ? `${page.skip}:${page.take}` : "all"}`, { ttlMs: 5_000, staleMs: 60_000 },
    () => request(`/deployments/applications/${uuid}${page ? `?skip=${page.skip}&take=${page.take}` : ""}`));
  return dropHeldFailures(raw, await migrationHoldLookup(uuid));
};

/** Tek bir derleme kaydı — kayıt metni bunda geliyor. */
export const getDeployment = (uuid) => request(`/deployments/${uuid}`);

export const cancelDeployment = (uuid) => request(`/deployments/${uuid}/cancel`, { method: "POST" });

// -------------------------------------------------------- ortam değişkeni ---

export const setEnv = (uuid, key, value, options) =>
  setResourceEnv("APPLICATION", uuid, key, value, options);

export const listEnvs = (uuid) => request(`/applications/${uuid}/envs`);

export const deleteEnv = (uuid, envUuid) =>
  deleteResourceEnv("APPLICATION", uuid, envUuid);

export async function setResourceEnv(kind, uuid, key, value, options = {}) {
  const path = `${resourcePath(kind, uuid)}/envs`;
  const body = { key, value, ...options };
  try {
    return await request(path, { method: "POST", body });
  } catch (error) {
    if (error.status !== 409) throw error;
    return request(path, { method: "PATCH", body });
  }
}
export const listResourceEnvs = (kind, uuid) => request(`${resourcePath(kind, uuid)}/envs`);
export function deleteResourceEnv(kind, uuid, envUuid) {
  // Provider IDs are opaque segments, never URL syntax (including encoded syntax).
  if (typeof envUuid !== "string" || !/^[A-Za-z0-9_-]+$/.test(envUuid)) {
    throw new CoolifyError(400, "Geçersiz ortam değişkeni kimliği");
  }
  return request(`${resourcePath(kind, uuid)}/envs/${encodeURIComponent(envUuid)}`, { method: "DELETE" });
}

/** Kalıcı depolama (named volume): Coolify uygulamaya bağlanan `persistent_storages` listesi. */
export const listApplicationStorages = (uuid) => request(`/applications/${uuid}/storages`);
export const createApplicationStorage = (uuid, { name, mountPath }) =>
  request(`/applications/${uuid}/storages`, { method: "POST", body: { type: "persistent", name, mount_path: mountPath } });
export function deleteApplicationStorage(uuid, storageUuid) {
  if (typeof storageUuid !== "string" || !/^[A-Za-z0-9_-]+$/.test(storageUuid)) throw new CoolifyError(400, "Geçersiz depolama kimliği");
  return request(`/applications/${uuid}/storages/${encodeURIComponent(storageUuid)}`, { method: "DELETE" });
}

/** Uygulamanın Coolify zamanlanmış görevleri (salt okunur; `command` yalnız hassas okuma yetkisiyle döner). */
export const listApplicationScheduledTasks = (uuid) => request(`/applications/${uuid}/scheduled-tasks`);

/** Read-only: Coolify version string for the operator health check. */
export const getCoolifyVersion = () => request("/version", { timeoutMs: 5_000 });

/** Names only, for admin monitoring; never forward provider configs or secrets. */
/** Tek istekle tüm uygulamaların Coolify durumu (uuid -> "running:healthy" vb.); izleyici kapısı için. */
export async function listApplicationStatuses() {
  const applications = await request("/applications");
  if (!Array.isArray(applications)) return null;
  return new Map(applications.filter((app) => app?.uuid).map((app) => [app.uuid, String(app.status ?? "")]));
}

export async function listApplicationNames() {
  const applications = await request("/applications");
  return (Array.isArray(applications) ? applications : []).map(app => ({uuid:app.uuid,name:app.name}));
}

/** Native reverse-proxy Basic Auth; credentials are never returned by DeployVera. */
export const setApplicationPreviewAuth=(uuid,settings)=>request(`/applications/${uuid}`,{method:"PATCH",body:settings});
