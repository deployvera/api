/**
 * Motora geçiş hazırlığı: Coolify kaydını motorun kabul ettiği alanlara çevirir ve çevrilemeyeni adıyla bildirir.
 * Kural: motora taşınmayan her ayar ya engel (blockers) ya uyarı (warnings) olur; sessizce düşen ayar kalmaz.
 * İletilere komut, ortam değeri ya da etiket değeri yazılmaz; yalnız ad ve kod. Motor sınırları: engine crates/contract/src/{model,cron,tasks}.rs.
 */
import { workloadIdFor, strategyFor, hostsFromUrls, RESERVED_BUILD_KEY } from "./engine-runtime.js";
import { mergeDockerRunOptions } from "./coolify.js";
import { customDomainUrls } from "./custom-domains.js";
import { BUILD_LIMIT_ENV_KEYS } from "./deployment-resources.js";

const TRANSITIONAL = new Set(["QUEUED", "BUILDING", "STARTING"]);
const MAX_VOLUMES = 8;
const MAX_TASKS = 10;
const MAX_COMMAND_BYTES = 2048;
const MAX_COMMAND_TIMEOUT = 3600;
const DEFAULT_HEALTH_TIMEOUT = 60;
const MAX_HEALTH_TIMEOUT = 600;

const finding = (code, message) => ({ code, message });
const text = (value) => String(value ?? "").trim();
/** Coolify bazı alanları (is_static, is_spa) yalnız iç içe `settings` nesnesinde döndürür. */
const setting = (app, key) => app?.[key] ?? app?.settings?.[key];
const packOf = (deployment, app) => text(app?.build_pack || deployment.build_pack).toLowerCase();
const isStaticSite = (deployment, app) => packOf(deployment, app) === "static" || setting(app, "is_static") === true;
const slug = (value, max) => String(value ?? "").toLowerCase().replaceAll("ı", "i").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, "-").slice(0, max).replace(/^-+|-+$/g, "");

/** Dağıtımın kendi adresleri (varsayılan alan adı + özel alan adı). */
export const domainUrlsOf = (deployment) => (deployment.custom_domain
  ? customDomainUrls(deployment.custom_domain, deployment.domain, { includeWww: deployment.custom_domain_www !== false })
  : [deployment.domain].filter(Boolean));

// ------------------------------------------------------------- eşleme ---

const CRON_ALIASES = {
  every_minute: "* * * * *", hourly: "0 * * * *", daily: "0 0 * * *", weekly: "0 0 * * 0", monthly: "0 0 1 * *", yearly: "0 0 1 1 *",
};
const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** Coolify sıklığı -> motorun beş alanlı cron'u; motor kabul etmiyorsa null (contract/src/cron.rs ile aynı kural). */
export function engineCron(frequency) {
  const raw = text(frequency);
  const cron = CRON_ALIASES[raw.replace(/^@/, "")] ?? raw;
  const fields = cron.split(/\s+/);
  const valid = fields.length === 5 && fields.every((field, index) => field.split(",").every((part) => {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return false;
    const [min, max] = CRON_RANGES[index];
    const [from, to, step] = match.slice(1).map((value) => (value === undefined ? null : Number(value)));
    if (step !== null && (step < 1 || step > max || (from !== null && to === null))) return false;
    return (from === null || (from >= min && from <= max)) && (to === null || (to >= from && to <= max));
  }));
  return valid ? cron : null;
}

const validCommand = (command) => command !== "" && Buffer.byteLength(command) <= MAX_COMMAND_BYTES && !command.includes("\0");

/** Coolify görevleri -> [{ label, name, body }]; body null = motor bu görevi çalıştıramaz. Ad kararlıdır: yeniden geçiş aynı görevi günceller. */
export function tasksForEngine(tasks) {
  return (Array.isArray(tasks) ? tasks : []).map((task) => {
    const cron = engineCron(task?.frequency);
    const command = text(task?.command);
    const timeout = Number(task?.timeout) || 300;
    const usable = cron && validCommand(command) && timeout >= 1 && timeout <= MAX_COMMAND_TIMEOUT && task.use_shell !== false;
    return {
      label: text(task?.name) || "adsız görev",
      name: `${slug(task?.name, 30) || "gorev"}-${slug(task?.uuid, 8) || "0"}`,
      body: usable ? { cron, command, timeout_seconds: Math.trunc(timeout), enabled: task.enabled !== false } : null,
    };
  });
}

/** Coolify kalıcı depolamaları -> motor birimleri. coolifyVolume/engineVolume: veriyi kopyalayan sunucu adımının kaynak ve hedef Docker birimi. */
export function volumesForEngine(deployment, storages) {
  const prefix = `${deployment.coolify_app_uuid}-`;
  return (Array.isArray(storages) ? storages : storages?.persistent_storages ?? []).map((item) => {
    const coolifyVolume = String(item?.name ?? "");
    const name = slug(coolifyVolume.startsWith(prefix) ? coolifyVolume.slice(prefix.length) : coolifyVolume, 32);
    return {
      name, coolifyVolume, engineVolume: `engine_${workloadIdFor(deployment.id)}_${name}`,
      mountPath: String(item?.mount_path ?? "").replace(/(.)\/+$/, "$1"), hostPath: Boolean(item?.host_path),
    };
  });
}

const RESERVED_MOUNT = /^\/(?:proc|sys|dev|etc|run|var\/run)(?:\/|$)/;
const validMount = (path) => path.length <= 255 && /^(?:\/[^/:\p{Cc}]+)+$/u.test(path) && !path.split("/").some((part) => part === "." || part === "..") && !RESERVED_MOUNT.test(path);
const inside = (path, parent) => path === parent || path.startsWith(`${parent}/`);
const volumesFit = (volumes) => volumes.length <= MAX_VOLUMES && volumes.every((volume, index) =>
  volume.name && !volume.hostPath && validMount(volume.mountPath) && volumes.slice(0, index).every((other) =>
    other.name !== volume.name && !inside(volume.mountPath, other.mountPath) && !inside(other.mountPath, volume.mountPath)));

const publishDirectoryOf = (deployment, app) => {
  if (!isStaticSite(deployment, app)) return null;
  // Coolify'ın `static` paketi yayın klasörünü okumaz: kök dizinin tamamını sunar.
  return packOf(deployment, app) === "static" ? "/" : text(app?.publish_directory) || "/";
};
const validRepoPath = (path) => path.length <= 255 && /^[\w.@+/-]*$/.test(path) &&
  !path.replace(/^\/|\/$/g, "").split("/").some((part, index, all) => (part === "" && all.length > 1) || [".", "..", ".git"].includes(part));

/** Coolify install/build/start komutları -> Railpack derleme değişkenleri. Dockerfile ve `static` paketi bu alanları kullanmaz. */
function railpackCommandVars(deployment, app) {
  const pack = packOf(deployment, app);
  if (strategyFor(pack) !== "railpack" || pack === "static") return {};
  const commands = {
    RAILPACK_INSTALL_CMD: text(app?.install_command), RAILPACK_BUILD_CMD: text(app?.build_command),
    // Statik sitede başlangıç komutu motorun web sunucusudur; Coolify da bu alanı kullanmaz.
    RAILPACK_START_CMD: isStaticSite(deployment, app) ? "" : text(app?.start_command),
  };
  return Object.fromEntries(Object.entries(commands).filter(([, value]) => value).map(([key, value]) => [key, { value, scope: "build" }]));
}

/** Coolify'ın bekleme süresi (başlangıç payı + deneme × aralık) motorun 60 sn'sinden uzunsa taşınır; yavaş açılan uygulama düşmesin. */
function healthTimeoutOf(app) {
  if (!app?.health_check_enabled) return undefined;
  const seconds = (Number(app.health_check_start_period) || 0) + (Number(app.health_check_retries) || 0) * (Number(app.health_check_interval) || 0);
  return seconds > DEFAULT_HEALTH_TIMEOUT ? Math.min(MAX_HEALTH_TIMEOUT, Math.ceil(seconds)) : undefined;
}

// Coolify satır sonlarını boşluğa çevirip çalıştırır; aynısı gider.
const postDeployOf = (app) => text(app?.post_deployment_command).replace(/\r\n|\r|\n/g, " ");

/** workloadBody bağlamı + ortam ve görev ekleri. Engel denetimi (readinessBlockers) geçilmeden kullanılmaz. */
export const engineExtras = ({ deployment, app, storages, tasks }) => ({
  body: {
    publishDirectory: publishDirectoryOf(deployment, app), isSpa: setting(app, "is_spa") === true,
    healthTimeoutSeconds: healthTimeoutOf(app), postDeploy: postDeployOf(app),
    volumes: volumesForEngine(deployment, storages).map(({ name, mountPath }) => ({ name, path: mountPath })),
  },
  vars: railpackCommandVars(deployment, app),
  tasks: tasksForEngine(tasks),
});

const MAX_ENV_VALUE = 16 * 1024;

/** Coolify ortam listesi -> motor PUT gövdesi. Önizleme ve derleme sınırı anahtarları atlanır; döner { vars, skipped (yalnız adlar) }. */
export function envForEngine(list) {
  const vars = {};
  const skipped = [];
  for (const env of Array.isArray(list) ? list : []) {
    const key = String(env?.key ?? "");
    if (env?.is_preview || !key || BUILD_LIMIT_ENV_KEYS.includes(key.toUpperCase())) continue;
    const value = typeof env.value === "string" ? env.value : String(env.value ?? "");
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key) || key.toUpperCase() === "PORT" || value.length > MAX_ENV_VALUE) { skipped.push(key); continue; }
    const build = env.is_buildtime === true;
    const runtime = env.is_runtime !== false;
    if (build && RESERVED_BUILD_KEY.test(key)) {
      if (!runtime) { skipped.push(key); continue; }
      vars[key] = { value, scope: "runtime" };
      continue;
    }
    vars[key] = { value, scope: build ? (runtime ? "both" : "build") : "runtime" };
  }
  return { vars, skipped };
}

// ------------------------------------------------------------- engeller ---

/** Noktasız uzun ad: Coolify kaynak kimliği ya da `dv-<uuid>` iç ağ adı; motorun ağından çözülmez. */
const INTERNAL_ADDRESS = /(?:(?:@|\/\/)(?:dv-)?|^dv-)([a-z0-9]{20,})(?=[:/?]|$)/;
/** Değişkenin gösterdiği iç kaynağın kimliği ya da null. Yalnız eşleştirmede kullanılır, iletiye girmez. */
const internalTarget = ({ key, value }) => INTERNAL_ADDRESS.exec(String(value ?? ""))?.[1]
  ?? (/HOST/i.test(key) && /^[a-z0-9]{24}$/.test(String(value ?? "")) ? String(value) : null);
const liveEnvs = (envs) => (Array.isArray(envs) ? envs : []).filter((env) => env?.key && !env.is_preview);

function sourceBlockers(deployment, app) {
  const out = [];
  const pack = packOf(deployment, app);
  const provider = String(deployment.source_provider || "PUBLIC").toUpperCase();
  const isStatic = isStaticSite(deployment, app);
  if (!deployment.coolify_app_uuid) out.push(finding("COOLIFY_RESOURCE_MISSING", "Projenin Coolify kaydı yok; ayarları okunamadan taşınamaz"));
  if (deployment.adopted === true) out.push(finding("ADOPTED_RESOURCE", "Bağlı (adopted) kaynak taşınamaz"));
  if (deployment.coolify_resource_kind === "SERVICE" || pack === "dockercompose" || pack === "compose") {
    out.push(finding("COMPOSE_BUILD_PACK", "Compose projeleri bu geçişte henüz desteklenmiyor"));
  } else if (!strategyFor(pack)) {
    out.push(finding("UNSUPPORTED_BUILD_PACK", `Build pack motorda desteklenmiyor: ${pack || "bilinmiyor"}`));
  } else if (isStatic && strategyFor(pack) !== "railpack") {
    out.push(finding("STATIC_BUILD_PACK", "Dockerfile ile derlenen statik site motorda karşılıksız; statik modu kapatın ya da Railpack'e geçirin"));
  } else if (isStatic && !validRepoPath(publishDirectoryOf(deployment, app))) {
    out.push(finding("STATIC_PUBLISH_DIRECTORY", "Yayın klasörü motorun kabul ettiği biçimde değil (depo içinde, boşluksuz ve .. içermeyen bir yol olmalı)"));
  }
  if (provider === "ZIP") out.push(finding("ZIP_SOURCE", "ZIP kaynaklı projeler motorda henüz desteklenmiyor"));
  else if (!["PUBLIC", "GITHUB", "GITLAB", "GITEA"].includes(provider)) out.push(finding("UNSUPPORTED_SOURCE", `Kaynak türü desteklenmiyor: ${provider}`));
  try {
    const url = new URL(String(deployment.repo_url || ""));
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("scheme");
  } catch {
    if (provider !== "ZIP") out.push(finding("NON_HTTPS_SOURCE", "Yalnız https git kaynağı desteklenir (ssh/kimlik bilgili adres değil)"));
  }
  if (text(app?.dockerfile)) out.push(finding("INLINE_DOCKERFILE", "Dockerfile içeriği Coolify'a elle yazılmış; motor yalnız depodaki dosyayı derler"));
  if (strategyFor(pack) === "dockerfile" && text(app?.dockerfile_target_build)) {
    out.push(finding("DOCKERFILE_TARGET", "Dockerfile'da hedef aşama (target) seçili; motorda bu ayar yok"));
  }
  return out;
}

function storageBlockers(deployment, storages, volumesCopied) {
  const out = [];
  const volumes = volumesForEngine(deployment, storages);
  if (volumes.length && !volumesFit(volumes)) {
    out.push(finding("VOLUME_UNSUPPORTED", `Kalıcı depolama motora çevrilemiyor: sunucu dizini bağlı, yol uygun değil, yollar iç içe ya da ${MAX_VOLUMES} birimden fazla`));
  } else if (volumes.length && volumesCopied !== true) {
    out.push(finding("PERSISTENT_VOLUMES", "Önce veri kopyalanmalı: Coolify'daki uygulamayı durdurun, volumes listesindeki her birimi sunucuda motorun birimine kopyalayın, sonra isteği volumesCopied: true ile yineleyin. Kopyadan sonra Coolify'da yazılan veri taşınmaz"));
  }
  if (storages?.file_storages?.length) out.push(finding("FILE_MOUNTS", "Coolify'dan bağlanan dosya ya da dizin var; motorda karşılığı yok, depoya ya da ortam değişkenine taşınmalı"));
  return out;
}

function settingBlockers(deployment, app, tasks) {
  const out = [];
  // Yetkisiz belirteçle Coolify komut alanlarını yanıttan çıkarır; "komut yok" sanıp düşürmemek için geçiş durur.
  const hidden = (app?.uuid && !("post_deployment_command" in app)) || (Array.isArray(tasks) && tasks.some((task) => !("command" in Object(task))));
  if (hidden) out.push(finding("SETTINGS_UNREADABLE", "Coolify belirteci komut alanlarını okuyamıyor (read:sensitive yetkisi gerekir)"));
  if (text(app?.pre_deployment_command)) out.push(finding("PRE_DEPLOY_COMMAND", "Dağıtım öncesi komut tanımlı; motorda yalnız dağıtım sonrası komut var"));
  const postDeploy = postDeployOf(app);
  if (postDeploy && !validCommand(postDeploy)) out.push(finding("POST_DEPLOY_COMMAND", `Dağıtım sonrası komut motorun sınırını aşıyor (${MAX_COMMAND_BYTES} bayt)`));
  const mapped = tasksForEngine(tasks);
  const broken = mapped.filter((task) => !task.body).map((task) => task.label);
  if (!hidden && broken.length) out.push(finding("SCHEDULED_TASK_UNSUPPORTED", `Zamanlanmış görev motora çevrilemiyor (sıklık, süre, uzunluk ya da kabuksuz çalıştırma): ${broken.join(", ")}`));
  if (mapped.length > MAX_TASKS) out.push(finding("TOO_MANY_SCHEDULED_TASKS", `Motor bir projede en çok ${MAX_TASKS} zamanlanmış görev çalıştırır`));
  const options = mergeDockerRunOptions(app?.custom_docker_run_options, "").replace(/"[^"]*"|'[^']*'/g, "").match(/(?:^|\s)--?[a-z][\w-]*/gi) ?? [];
  if (options.length) out.push(finding("CUSTOM_DOCKER_OPTIONS", `Özel Docker seçenekleri motorda uygulanamaz: ${[...new Set(options.map((option) => option.trim()))].join(", ")}`));
  if (text(app?.ports_mappings)) out.push(finding("PORT_MAPPINGS", "Sunucuya doğrudan açılmış port var; motor yalnız alan adı üzerinden yayın yapar"));
  if (deployment.exposure === "PRIVATE") out.push(finding("PRIVATE_EXPOSURE", "Proje yalnız hizmetin iç ağından erişiliyor; motorda bu ağ yok"));
  return out;
}

/**
 * Saf hazırlık denetimi. Yalnız bu geçişin KARŞILAMADIĞI durumlar engeldir.
 * input: { deployment, app (Coolify kaydı), storages (Coolify kalıcı depolama), managed (bağlı yönetilen kaynak sayısı), tasks, envs, databases (değişkenlerin gösterdiği aynı sahibin veritabanları), volumesCopied }
 */
// Motorun kabul ettiği ana sürümler (crates/contract/src/model.rs Database::check_version).
const MOVABLE_MAJORS = { postgres: ["16", "18"], redis: ["7", "8"], valkey: ["9"] };
/** Resmi imaj adı ve etiketinden { type, major }; başka imajda (postgis, pgvector...) ya da sürümsüz etikette null. */
const imageVersion = (image) => {
  const match = /^(?:(?:docker\.io\/)?library\/)?(postgres|redis|valkey\/valkey):(\d+)(?:[.-]|$)/.exec(String(image ?? "").split("@")[0]);
  return match && { type: match[1].split("/")[0], major: match[2] };
};
/** databases: aynı sahibin veritabanları [{ coolify_uuid, name, engine, image }]. Adres ve değer yazılmaz. */
function databaseNote(env, databases) {
  const found = databases.find((database) => database.coolify_uuid === internalTarget(env));
  if (!found) return null;
  const version = imageVersion(found.image);
  const movable = ["MYSQL", "MONGODB"].includes(found.engine) ? false
    : version ? MOVABLE_MAJORS[version.type].includes(version.major) : null;
  const verdict = movable === null ? "sürümü anlaşılamadı, elle bakılmalı" : movable ? "motora taşınabilir" : "motora taşınamaz (tür ya da ana sürüm desteklenmiyor)";
  return { env: env.key, name: found.name, engine: found.engine, version: version?.major ?? null, movable, text: `${env.key}: "${found.name}" (${found.engine}${version ? ` ${version.major}` : ""}), ${verdict}` };
}

export function readinessBlockers({ deployment, app = {}, storages = [], managed = 0, tasks = [], envs = [], databases = [], volumesCopied = false }) {
  const out = sourceBlockers(deployment, app);
  if (managed > 0) out.push(finding("MANAGED_DATABASE_ATTACHED", "Bağlı yönetilen veritabanı olan projeler motorda henüz desteklenmiyor"));
  out.push(...storageBlockers(deployment, storages, volumesCopied), ...settingBlockers(deployment, app, tasks));
  const internal = liveEnvs(envs).filter(internalTarget);
  if (internal.length) {
    const notes = internal.map((env) => databaseNote(env, databases)).filter(Boolean);
    out.push({
      ...finding("INTERNAL_NETWORK_ADDRESS", `Ortam değişkeni Coolify iç ağındaki bir adresi gösteriyor, motordan erişilemez: ${internal.map((env) => env.key).join(", ")}${
        notes.length ? `. Aynı sahibin yönetilen veritabanı: ${notes.map((note) => note.text).join("; ")}` : ""}`),
      ...(notes.length ? { databases: notes.map(({ text: _text, ...note }) => note) } : {}),
    });
  }
  if (app?.is_http_basic_auth_enabled === true) out.push(finding("PREVIEW_AUTH_ENABLED", "Önizleme parolası açık: parola geri okunamaz; kapatıp motorda yeniden ayarlanmalı"));
  if (TRANSITIONAL.has(deployment.status)) out.push(finding("BUILD_IN_PROGRESS", "Derleme sürerken geçiş yapılamaz"));
  return out;
}

// ------------------------------------------------------------- uyarılar ---

const healthSimplified = (deployment, app) => Boolean(app?.health_check_enabled) && (
  text(app.health_check_type).toLowerCase() === "cmd" || Boolean(text(app.health_check_response_text)) ||
  (text(app.health_check_method) || "GET").toUpperCase() !== "GET" || (Number(app.health_check_return_code) || 200) !== 200 ||
  text(app.health_check_scheme).toLowerCase() === "https" || !["", "localhost", "127.0.0.1"].includes(text(app.health_check_host)) ||
  (text(app.health_check_port) !== "" && !isStaticSite(deployment, app) && Number(app.health_check_port) !== Number(deployment.port)));

/** Coolify'ın kendi ürettiği yönlendirme etiketleri dışındaki etiket adları. */
const customLabelNames = (app) => Buffer.from(text(app?.custom_labels), "base64").toString("utf8").split(/\r?\n/)
  .map((line) => line.split("=")[0].trim()).filter((name) => name && !/^(?:traefik\.|caddy|coolify\.)/.test(name));

function buildWarnings(deployment, app, envs) {
  const out = [];
  const pack = packOf(deployment, app);
  if (pack === "nixpacks") out.push(finding("NIXPACKS_CONVERTED", "Nixpacks yerine Railpack ile derlenir; NIXPACKS_* değişkenleri ve nixpacks.toml okunmaz"));
  if (pack === "static") out.push(finding("STATIC_MAY_BUILD", "Depoda package.json varsa motor siteyi önce derler; Coolify dosyaları olduğu gibi sunuyordu"));
  if (isStaticSite(deployment, app) && text(app?.custom_nginx_configuration)) {
    out.push(finding("STATIC_NGINX_CONFIG", "Özel nginx yapılandırması taşınmaz; motor statik siteyi kendi Caddy ayarıyla sunar"));
  }
  if (strategyFor(pack) === "dockerfile") {
    const names = liveEnvs(envs).filter((env) => env.is_buildtime === true && !/^(?:DEPLOYVERA|NIXPACKS|RAILPACK)_/.test(env.key)).map((env) => env.key);
    if (names.length) out.push(finding("DOCKERFILE_BUILD_VARS", `Coolify bu değişkenleri her RUN satırına kendisi bağlıyordu; motorda Dockerfile bunları RUN --mount=type=secret ile okumalı, yoksa derlemede boş kalır: ${names.join(", ")}`));
  }
  const { skipped } = envForEngine(envs);
  const samePort = liveEnvs(envs).every((env) => env.key.toUpperCase() !== "PORT" || Number(env.value) === Number(deployment.port));
  const lost = skipped.filter((key) => key.toUpperCase() !== "PORT" || !samePort);
  if (lost.length) out.push(finding("ENV_SKIPPED", `Motorun kabul etmediği ortam değişkenleri taşınmaz: ${lost.join(", ")}`));
  return out;
}

/** Geçişi durdurmayan ama davranışı değiştiren farklar. */
export function readinessWarnings({ deployment, app = {}, tasks = [], envs = [] }) {
  const out = buildWarnings(deployment, app, envs);
  const add = (when, code, message) => { if (when) out.push(finding(code, message)); };
  add(healthSimplified(deployment, app), "HEALTH_CHECK_SIMPLIFIED", "Sağlık denetimi sadeleşir: motor yalnız uygulamanın portundaki yola HTTP GET atar ve 500'ün altındaki her yanıtı sağlıklı sayar");
  const ports = text(app.ports_exposes).split(",").map((port) => port.trim()).filter(Boolean);
  add(ports.length > 0 && !isStaticSite(deployment, app) && (ports.length > 1 || Number(ports[0]) !== Number(deployment.port)),
    "EXPOSED_PORTS_DIFFER", `Coolify'daki port (${ports.join(", ")}) panel kaydından farklı; motor yalnız ${deployment.port ?? "varsayılan"} portunu kullanır`);
  const labels = customLabelNames(app);
  add(labels.length > 0 || setting(app, "is_container_label_readonly_enabled") === false, "CUSTOM_LABELS",
    `Özel konteyner etiketleri taşınmaz${labels.length ? `: ${labels.join(", ")}` : " (etiketler elle düzenlenebilir durumda)"}`);
  add(text(app.watch_paths), "WATCH_PATHS", "İzlenen yollar taşınmaz; motorda her gönderim derleme başlatır");
  add(!["", "both"].includes(text(app.redirect)), "WWW_REDIRECT", "www yönlendirmesi taşınmaz; motorda her alan adı doğrudan yanıt verir");
  add(!["", "HEAD"].includes(text(app.git_commit_sha)), "COMMIT_PINNED", "Coolify belirli bir commit'e sabitlenmiş; motor dalın son halini derler");
  add(text(app.custom_network_aliases), "NETWORK_ALIASES", "Özel ağ adları taşınmaz");
  const own = hostsFromUrls(domainUrlsOf(deployment));
  const extra = hostsFromUrls(text(app.fqdn).split(",").filter(Boolean)).filter((host) => !own.includes(host));
  add(extra.length, "EXTRA_DOMAINS", `Coolify'da panel kaydında olmayan alan adları var, motora yazılmaz: ${extra.join(", ")}`);
  add(postDeployOf(app), "POST_DEPLOY_STRICTER", "Dağıtım sonrası komut motorda trafik geçmeden önce çalışır, 300 saniyeyle sınırlıdır ve hata verirse sürüm yayına girmez; Coolify'da hata yayını durdurmuyordu");
  add(tasksForEngine(tasks).length, "SCHEDULED_TASKS_UTC", "Zamanlanmış görev saatleri motorda UTC okunur. Coolify'daki görev açık kalırsa trafik geçişinden sonra iki kez çalışır; orada kapatın");
  return out;
}

// ------------------------------------------------------------- okuma ve rapor ---

/** Bir dağıtımın denetim girdileri. Uygulama olmayan kaynakta (compose hizmeti vb.) Coolify uygulama uçları çağrılmaz. */
export async function readReadinessInput(ownerId, deployment, deps) {
  const uuid = deployment.coolify_app_uuid;
  const isApplication = uuid && (deployment.coolify_resource_kind || "APPLICATION") === "APPLICATION";
  const [managed, app, storages, tasks, envs] = await Promise.all([
    deps.countManaged(ownerId, deployment.id),
    ...(isApplication ? [deps.getApplication(uuid), deps.listStorages(uuid), deps.listScheduledTasks(uuid), deps.listEnvs(uuid)] : []),
  ]);
  const targets = [...new Set(liveEnvs(envs).map(internalTarget).filter(Boolean))];
  const databases = targets.length && deps.listOwnDatabases ? await deps.listOwnDatabases(ownerId, deployment, targets) : [];
  return { deployment, managed, app, storages, tasks, envs, databases };
}

/** Yanıttaki birim listesi (sır değildir): kopyalama adımının kaynak, hedef ve bağlama yolu. */
export const volumeView = ({ deployment, storages }) => volumesForEngine(deployment, storages)
  .map(({ coolifyVolume, engineVolume, mountPath }) => ({ coolifyVolume, engineVolume, mountPath }));

async function checkDeployment(row, deps) {
  const base = { id: row.id, name: row.name };
  try {
    const deployment = await deps.findDeployment(row.user_id, row.id);
    if (!deployment) throw Object.assign(new Error("gone"), { code: "DEPLOYMENT_NOT_FOUND" });
    const { runtime } = deployment;
    if (runtime === "ENGINE") return { ...base, runtime, blockers: [], warnings: [], volumes: [] };
    const input = await readReadinessInput(row.user_id, deployment, deps);
    return { ...base, runtime, blockers: readinessBlockers(input), warnings: readinessWarnings(input), volumes: volumeView(input) };
  } catch (error) {
    console.warn(`[runtime-readiness] okunamadı (${row.id}): ${error?.status || error?.code || error?.name}`);
    return { ...base, runtime: row.runtime ?? null, blockers: [finding("CHECK_FAILED", "Proje bilgisi okunamadı; raporu sonra yeniden açın")], warnings: [], volumes: [] };
  }
}

const reportView = ({ total, deployments, at }, refreshing) => {
  const count = (test) => deployments.filter(test).length;
  return {
    complete: deployments.length === total, refreshing, generatedAt: new Date(at).toISOString(),
    totals: {
      total, checked: deployments.length,
      onEngine: count((item) => item.runtime === "ENGINE"),
      ready: count((item) => item.runtime !== "ENGINE" && item.blockers.length === 0),
      blocked: count((item) => item.blockers.length > 0),
    },
    deployments,
  };
};

/**
 * Tüm dağıtımların hazırlık raporu (GET /admin/runtime-readiness); salt okunur, sonuç bellekte 10 dk tutulur.
 * Dağıtım başına 4 Coolify okuması var ve Coolify API'si belirteç başına varsayılan 200 istek/dk ile sınırlı: hepsini tek istekte okumak müşteri
 * işlemlerinin payını yer. Bu yüzden ikişer ikişer, arada beklenerek (en çok ~120 istek/dk) arka planda okunur; ilk çağrılar kısmi sonuç döndürür.
 */
export function makeReadinessReport({ list, deps, batch = 2, pauseMs = 4_000, ttlMs = 600_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now }) {
  let done = null;
  let running = null;
  const run = async (rows) => {
    for (let i = 0; i < rows.length; i += batch) {
      if (i) await sleep(pauseMs);
      const part = await Promise.all(rows.slice(i, i + batch).map((row) => checkDeployment(row, deps)));
      running = { ...running, deployments: [...running.deployments, ...part] };
    }
    done = { ...running, at: now() };
    running = null;
  };
  return async () => {
    if (!running && (!done || now() - done.at > ttlMs)) {
      running = { total: null, deployments: [], at: now() };
      try {
        const rows = await list();
        running = { ...running, total: rows.length };
        void run(rows);
      } catch (error) { running = null; throw error; }
    }
    return reportView(done ?? running, Boolean(running));
  };
}
