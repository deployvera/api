import { archiveLog, formatBuildLog, getArchiveEntry, listArchive, logArchiveConfig } from "./log-archive.js";
import { isEngineBuildId } from "./engine-runtime.js";
import * as coolify from "./coolify.js";

/**
 * Arşiv yakalama kancaları (db/133, lib/log-archive.js). Hepsi "ateşle ve unut"
 * kullanılır: hata kullanıcının isteğini ASLA bozmaz, yalnız sunucu loguna yazılır.
 *
 * Kapsam:
 *   - BUILD: bir derleme denemesi bittiğinde (finished/failed/cancelled) tam log.
 *   - LIFECYCLE: deploy/redeploy/stop/start/restart/delete/ayar değişikliği; hem
 *     HTTP isteği (aktör, rol, IP, user-agent) hem motor olayı (webhook push,
 *     faturalama durdurması gibi IP'siz sistem tetiklemeleri).
 *   - RUNTIME_SNAPSHOT: konteyner yeniden yaratılmadan/durdurulmadan/silinmeden
 *     önce son çalışma anı log satırları.
 */

export const TERMINAL_BUILD_STATES = new Set(["finished", "failed", "error", "cancelled", "cancelled-by-user"]);
const BUILD_REF = /^[a-z0-9_-]{6,100}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECENT_BUILDS_SCANNED = 5;
const REMOVAL_BUILDS_SCANNED = 25;
const REMOVAL_WAIT_MS = 10_000;
const RUNTIME_SNAPSHOT_LINES = 2000;
const RUNTIME_SNAPSHOT_MIN_GAP_MS = 120_000;
const FAILURE_BACKOFF_MS = 60_000;
const MEMO_LIMIT = 5000;
const STOP_SNAPSHOT_WAIT_MS = 2500;

const state = {
  archivedRefs: new Map(), // deploymentId -> Set<buildRef>, süreç başına bir kez DB'den yüklenir
  running: new Map(), // deploymentId -> Promise (eşzamanlı sync'ler tek iş paylaşır)
  failedUntil: new Map(), // `${deploymentId}:${ref}` -> epoch ms
  lastSnapshot: new Map(), // deploymentId -> epoch ms
};

export function resetLogArchiveCaptureState() {
  for (const map of Object.values(state)) map.clear();
}

const warn = (label, error) => console.warn(`[log-archive] ${label}: ${error?.message || error}`);

function bounded(map, key, value) {
  if (map.size >= MEMO_LIMIT && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

function withDeadline(job, waitMs) {
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
  return Promise.race([job, deadline]).finally(() => clearTimeout(timer));
}

const textOf = (value) => (typeof value === "string" ? value : value?.logs ?? "");
const dateOr = (...values) => {
  for (const value of values) {
    const parsed = value ? new Date(value) : null;
    if (parsed && Number.isFinite(parsed.getTime())) return parsed;
  }
  return new Date();
};

// ------------------------------------------------------------------ derleme ---

const ENGINE_SOURCE = "engine-runtime";
// runtime.js git sağlayıcılarını da yükler; bu modülü admin.js/activity.js içe aldığı için yalnız gerekince yüklenir.
const engine = () => import("./runtime.js");
const fetchAnyBuild = async (ref, deployment) => (isEngineBuildId(ref)
  ? (await engine()).engineBuildLog(deployment, ref)
  : coolify.getDeployment(ref));

function buildHeader(deployment, ref, raw) {
  const field = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").slice(0, 200);
  return [
    "# DeployVera derleme arsivi",
    `# deployment_id=${deployment.id} build_ref=${ref} status=${field(raw?.status)}`,
    `# commit=${field(raw?.commit)} force_rebuild=${Boolean(raw?.force_rebuild)}`,
    `# created=${field(raw?.created_at)} started=${field(raw?.started_at)} finished=${field(raw?.finished_at)}`,
    "",
  ].join("\n");
}

async function archivedRefsFor(deployment, deps) {
  const known = state.archivedRefs.get(deployment.id);
  if (known) return known;
  const rows = await deps.list({ deploymentId: deployment.id, kind: "BUILD", limit: 500 });
  const refs = new Set(rows.map((row) => row.buildRef).filter(Boolean));
  bounded(state.archivedRefs, deployment.id, refs);
  return refs;
}

async function archiveTerminalBuildsNow(deployment, builds, deps, config, scan = RECENT_BUILDS_SCANNED) {
  const candidates = (Array.isArray(builds) ? builds : [])
    .slice(0, scan)
    .filter((entry) => TERMINAL_BUILD_STATES.has(String(entry?.status || "").toLowerCase())
      && BUILD_REF.test(String(entry?.deployment_uuid || "")));
  if (!candidates.length) return 0;

  const refs = await archivedRefsFor(deployment, deps);
  let archived = 0;
  for (const entry of candidates) {
    const ref = String(entry.deployment_uuid);
    const failureKey = `${deployment.id}:${ref}`;
    if (refs.has(ref) || (state.failedUntil.get(failureKey) ?? 0) > Date.now()) continue;
    try {
      const raw = await deps.fetchBuild(ref, deployment);
      const text = `${buildHeader(deployment, ref, raw)}${formatBuildLog(raw?.logs)}`;
      const result = await deps.archive({
        deploymentId: deployment.id, userId: deployment.user_id ?? null, kind: "BUILD",
        source: isEngineBuildId(ref) ? ENGINE_SOURCE : "coolify", buildRef: ref,
        occurredAt: dateOr(raw?.finished_at, raw?.updated_at, entry.finished_at, raw?.started_at, entry.created_at),
        text, retentionDays: config.retentionDays,
      });
      refs.add(ref);
      if (result.inserted) archived += 1;
    } catch (error) {
      bounded(state.failedUntil, failureKey, Date.now() + FAILURE_BACKOFF_MS);
      warn(`derleme arşivlenemedi (${deployment.id}/${ref})`, error);
    }
  }
  return archived;
}

/**
 * Sync sırasında çağrılır; bitmiş denemeleri (idempotent, build ref'e göre) arşivler.
 * Beklenmez: kullanıcı/izleyici akışını geciktirmez, hata fırlatmaz.
 */
export function captureTerminalBuilds(deployment, builds, {
  config = logArchiveConfig(),
  scan = RECENT_BUILDS_SCANNED,
  deps = { list: listArchive, archive: archiveLog, fetchBuild: fetchAnyBuild },
} = {}) {
  if (!config.enabled || !deployment?.id || deployment.coolify_resource_kind === "SERVICE") return Promise.resolve(0);
  const running = state.running.get(deployment.id);
  if (running) return running;
  const job = archiveTerminalBuildsNow(deployment, builds, deps, config, scan)
    .catch((error) => { warn(`derleme yakalama başarısız (${deployment.id})`, error); return 0; })
    .finally(() => state.running.delete(deployment.id));
  state.running.set(deployment.id, job);
  return job;
}

// ------------------------------------------------- arşivden okuma (motor) ---

const ARCHIVE_HEADER = /^# DeployVera derleme arsivi\n# .* status=(\S*)\n# commit=(\S*) .*\n# created=(\S*) started=(\S*) finished=(\S*)\n/;

/** Arşiv metni -> Coolify biçimli ham derleme (deployments.js toBuild bunu okur). */
function rawFromArchive(ref, text) {
  const header = ARCHIVE_HEADER.exec(text);
  const [, status, commit, created, started, finished] = header ?? [];
  const body = header ? text.slice(header[0].length).replace(/^\n/, "") : text;
  return {
    deployment_uuid: ref, status: status || "failed", commit: commit || null, commit_message: null,
    created_at: created || null, started_at: started || null, finished_at: finished || null,
    is_webhook: false, force_rebuild: false,
    logs: JSON.stringify(body ? body.split("\n").map((output) => ({ output })) : []),
  };
}

/**
 * Motor derlemelerinin arşivdeki kopyaları (yeniden eskiye). Sahiplik denetimi ÇAĞIRANDADIR (findDeployment).
 * `skip` içindeki kimlikler atlanır. Arşiv okunamazsa boş döner: derleme sayfası bozulmaz.
 * shortcut: liste üst verisinde durum olmadığından her kayıt ayrıca okunur; en fazla `take` kadar.
 */
export async function archivedEngineBuilds(deploymentId, { buildId = null, skip = [], take = 20 } = {}, deps = { list: listArchive, get: getArchiveEntry }) {
  try {
    const entries = (await deps.list({ deploymentId, kind: "BUILD", limit: 500 }))
      .filter((row) => row.source === ENGINE_SOURCE && !skip.includes(row.buildRef) && (!buildId || row.buildRef === buildId))
      .sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt))
      .slice(0, Math.max(0, take));
    return await Promise.all(entries.map(async (row) => rawFromArchive(row.buildRef, (await deps.get(row.id)).content)));
  } catch (error) {
    warn(`arşivden derleme okunamadı (${deploymentId})`, error);
    return [];
  }
}

// ---------------------------------------------------------------- çalışma anı ---

/**
 * Konteyner yeniden yaratılmadan/durdurulmadan/silinmeden önce son satırları arşivler.
 * `waitMs` verilirse çağıran en fazla o kadar bekler (durdur/sil: konteyner hemen gider);
 * aksi hâlde beklenmez. Hata fırlatmaz.
 */
export function captureRuntimeSnapshot(deployment, reason, {
  config = logArchiveConfig(),
  waitMs = 0,
  now = Date.now(),
  deps = { archive: archiveLog, fetchLogs: coolify.getResourceLogs, fetchEngineLogs: async (...args) => (await engine()).runtimeLogs(...args) },
} = {}) {
  if (!config.enabled || !deployment?.id || !deployment.coolify_app_uuid) return Promise.resolve(false);
  if (now - (state.lastSnapshot.get(deployment.id) ?? 0) < RUNTIME_SNAPSHOT_MIN_GAP_MS) return Promise.resolve(false);
  bounded(state.lastSnapshot, deployment.id, now);

  const job = (async () => {
    const raw = (await engine()).isEngine(deployment) ? await deps.fetchEngineLogs(deployment, RUNTIME_SNAPSHOT_LINES) : await deps.fetchLogs(
      deployment.coolify_resource_kind || "APPLICATION", deployment.coolify_app_uuid, RUNTIME_SNAPSHOT_LINES,
    );
    const text = textOf(raw);
    if (!text.trim()) return false;
    const stamp = new Date(now).toISOString();
    await deps.archive({
      deploymentId: deployment.id, userId: deployment.user_id ?? null, kind: "RUNTIME_SNAPSHOT",
      source: String(reason), buildRef: `${reason}:${stamp}`, occurredAt: new Date(now),
      text: `# DeployVera calisma ani goruntusu\n# deployment_id=${deployment.id} reason=${reason} captured=${stamp}\n\n${text}`,
      retentionDays: config.retentionDays,
    });
    return true;
  })().catch((error) => { warn(`çalışma anı görüntüsü alınamadı (${deployment.id})`, error); return false; });

  if (!waitMs) return job;
  return withDeadline(job, waitMs);
}

export const STOP_SNAPSHOT_WAIT = STOP_SNAPSHOT_WAIT_MS;

/**
 * Dağıtım silinmeden önce: Coolify kaynağı silince derleme geçmişi ve konteyner
 * logu da gider. Son çalışma anı görüntüsü + geçmişteki bitmiş denemeler
 * (en fazla 25) arşivlenir; toplam bekleme sınırlıdır ve hata silmeyi engellemez.
 */
export function captureBeforeRemoval(deployment, {
  config = logArchiveConfig(),
  deps = {
    listBuilds: (uuid) => coolify.listApplicationDeployments(uuid, { skip: 0, take: REMOVAL_BUILDS_SCANNED }),
    listEngineBuilds: async (deployment) => (await engine()).engineBuilds(deployment, REMOVAL_BUILDS_SCANNED),
  },
  capture = { snapshot: captureRuntimeSnapshot, builds: captureTerminalBuilds },
  waitMs = REMOVAL_WAIT_MS,
} = {}) {
  if (!config.enabled || !deployment?.id) return Promise.resolve(false);
  const job = (async () => {
    await capture.snapshot(deployment, "pre-delete", { config, waitMs: STOP_SNAPSHOT_WAIT_MS });
    if (deployment.coolify_resource_kind === "SERVICE") return true;
    const archive = async (list) => capture.builds(deployment, Array.isArray(list) ? list : (list?.deployments ?? []), { config, scan: REMOVAL_BUILDS_SCANNED });
    // İki kaynak birbirinden bağımsız: biri okunamazsa öteki yine arşivlenir.
    const results = await Promise.allSettled([
      ...(deployment.engine_workload_id ? [deps.listEngineBuilds(deployment).then(archive)] : []),
    ]);
    await archive(await deps.listBuilds(deployment.coolify_app_uuid));
    for (const result of results) if (result.status === "rejected") warn(`silme öncesi motor arşivi başarısız (${deployment.id})`, result.reason);
    return true;
  })().catch((error) => { warn(`silme öncesi arşiv başarısız (${deployment.id})`, error); return false; });
  return withDeadline(job, waitMs);
}

// ------------------------------------------------------------- yaşam döngüsü ---

const lifecycleRulesSource = [
  ["POST", /^\/services\/([^/]+)\/deployments$/, "DEPLOYMENT_CREATE", "service"],
  ["POST", /^\/deployments\/([^/]+)\/deploy$/, "DEPLOY", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/start$/, "START", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/stop$/, "STOP", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/restart$/, "RESTART", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/repository-commits\/[^/]+\/deploy$/, "COMMIT_DEPLOY", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/builds\/[^/]+\/rollback$/, "ROLLBACK", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/builds\/[^/]+\/cancel$/, "BUILD_CANCEL", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/envs\/apply$/, "ENV_APPLY", "deployment"],
  ["DELETE", /^\/deployments\/([^/]+)$/, "DEPLOYMENT_DELETE", "deployment"],
  ["PATCH", /^\/deployments\/([^/]+)$/, "SETTINGS_CHANGE", "deployment"],
  ["PATCH", /^\/deployments\/([^/]+)\/(?:build-settings|auto-deploy|exposure|preview-auth|service)$/, "SETTINGS_CHANGE", "deployment"],
  ["PATCH", /^\/deployments\/([^/]+)\/domain$/, "SETTINGS_CHANGE", "deployment"],
  ["DELETE", /^\/deployments\/([^/]+)\/domain$/, "SETTINGS_CHANGE", "deployment"],
  ["PUT", /^\/deployments\/([^/]+)\/(?:public-port|client-ip-mode|dependency-patch)$/, "SETTINGS_CHANGE", "deployment"],
  ["DELETE", /^\/deployments\/([^/]+)\/public-port$/, "SETTINGS_CHANGE", "deployment"],
  ["POST", /^\/deployments\/([^/]+)\/envs(?:\/bulk)?$/, "ENV_CHANGE", "deployment"],
  ["DELETE", /^\/deployments\/([^/]+)\/envs\/[^/]+$/, "ENV_CHANGE", "deployment"],
  ["POST", /^\/services\/([^/]+)\/cancel$/, "SERVICE_CANCEL", "service"],
  ["DELETE", /^\/services\/([^/]+)$/, "SERVICE_DELETE", "service"],
];

const lifecycleRules = lifecycleRulesSource.map(([method, pattern, action, type]) => [method, new RegExp(pattern.source, "i"), action, type]);

/**
 * Yol + yöntemden yaşam döngüsü eylemi. Gövde/sorgu değerleri ASLA kopyalanmaz;
 * tek istisna `force` bayrağıdır (deploy -> REDEPLOY).
 */
export function lifecycleFromRequest(method, path, body = null) {
  const verb = String(method || "").toUpperCase();
  for (const [ruleMethod, pattern, action, targetType] of lifecycleRules) {
    if (ruleMethod !== verb) continue;
    // Yol büyük/küçük harf ve tekrarlı eğik çizgi varyantlarından bağımsız eşleşir.
    const match = pattern.exec(String(path).replace(/\/{2,}/g, "/"));
    if (!match) continue;
    const id = match[1];
    return {
      action: action === "DEPLOY" && body?.force === true ? "REDEPLOY" : action,
      targetType,
      targetId: id,
      deploymentId: targetType === "deployment" && UUID.test(id) ? id : null,
    };
  }
  return null;
}

/** Admin denetim kaydı hedefi dağıtım/hizmet veya hesap durumu ise arşive de yansır; okumalar yansımaz. */
export function adminActionIsLifecycle(action, targetType) {
  if (/_(?:VIEW|EMAIL)$/.test(String(action))) return false;
  return targetType === "deployment" || targetType === "service" || action === "USER_STATUS";
}

export function lifecycleText(event) {
  return JSON.stringify({
    v: 1,
    action: event.action,
    source: event.source,
    result: event.result ?? null,
    httpStatus: event.httpStatus ?? null,
    actor: event.actor ?? null,
    ip: event.ip ?? null,
    userAgent: event.userAgent ? String(event.userAgent).slice(0, 300) : null,
    target: { type: event.targetType ?? null, id: event.targetId ?? null },
    deploymentId: event.deploymentId ?? null,
    ownerUserId: event.ownerUserId ?? null,
    detail: event.detail ?? null,
  });
}

/**
 * Tek bir yaşam döngüsü kaydı. `ref` verilirse (olay kimliği gibi) aynı olay
 * ikinci kez yazılmaz; verilmezse her çağrı yeni satırdır. Hata fırlatmaz.
 */
export function captureLifecycle(event, {
  config = logArchiveConfig(),
  deps = { archive: archiveLog },
} = {}) {
  if (!config.enabled) return Promise.resolve(false);
  const occurredAt = event.occurredAt ?? new Date();
  const ref = event.ref ?? null;
  return deps.archive({
    deploymentId: event.deploymentId ?? null,
    // Yönetici işlemlerinde aktör kaynak sahibi değildir; sahip bilinmiyorsa 'global' zincir.
    userId: event.ownerUserId ?? (event.source === "admin" ? null : event.actor?.id) ?? null,
    kind: "LIFECYCLE",
    source: event.source,
    buildRef: ref,
    occurredAt,
    text: lifecycleText(event),
    retentionDays: config.retentionDays,
  }).then(() => true).catch((error) => { warn(`yaşam döngüsü kaydı yazılamadı (${event.action})`, error); return false; });
}

/** userActivityMiddleware'in finish dinleyicisinden çağrılır (aktör, rol, IP, user-agent burada). */
export function captureLifecycleFromRequest(req, statusCode, path, ip, options) {
  const parsed = lifecycleFromRequest(req.method, path, req.body);
  if (!parsed || !req.user) return Promise.resolve(false);
  // Zincir (deployment:<id>) yalnız sahiplik/paylaşım sahibi çözülmüş VE istek başarılıysa kullanılır.
  // Aksi hâlde (404/429/başarısız denemeler, rastgele UUID'ler) kayıt aktörün KENDİ kullanıcı zincirine
  // düşer; URL'deki kimlik başkasının zincirine kayıt eklemek için kullanılamaz.
  const resolved = Boolean(req.resourceOwnerId) && statusCode < 400;
  return captureLifecycle({
    ...parsed,
    deploymentId: resolved ? parsed.deploymentId : null,
    targetId: String(parsed.targetId ?? "").slice(0, 64),
    source: "http",
    result: statusCode < 400 ? "SUCCESS" : "FAILED",
    httpStatus: statusCode,
    actor: { id: req.user.id, email: req.user.email, role: req.user.role || "user" },
    ownerUserId: resolved ? req.resourceOwnerId : req.user.id,
    ip,
    userAgent: req.headers?.["user-agent"] ?? null,
    detail: parsed.action === "REDEPLOY" ? { force: true } : null,
  }, options);
}

/** Yönetici işlemi (admin_log) yaşam döngüsü kapsamındaysa arşive yansıtır. */
export function captureAdminLifecycle(req, action, { targetType, targetId, detail } = {}, ip, options) {
  if (!req.admin || !adminActionIsLifecycle(action, targetType)) return Promise.resolve(false);
  const safeDetail = detail && typeof detail === "object" ? Object.fromEntries(
    Object.entries(detail).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value) || value === null),
  ) : null;
  return captureLifecycle({
    action,
    source: "admin",
    result: "SUCCESS",
    targetType: targetType ?? null,
    targetId: targetId ?? null,
    deploymentId: targetType === "deployment" && UUID.test(String(targetId)) ? targetId : null,
    actor: { id: req.admin.id, email: req.admin.email, role: "admin" },
    ownerUserId: [safeDetail?.userId, targetType === "user" ? targetId : null]
      .find((value) => typeof value === "string" && UUID.test(value)) ?? null,
    ip,
    userAgent: req.headers?.["user-agent"] ?? null,
    detail: safeDetail,
  }, options);
}

/** deployment_events satırı yazıldığında motor olarak yansıtılır (webhook push, faturalama durdurması dahil). */
export function captureDeploymentEvent(userId, deploymentId, event, options) {
  return captureLifecycle({
    action: String(event.action),
    source: "engine",
    result: event.status ?? null,
    targetType: "deployment",
    targetId: deploymentId,
    deploymentId,
    actor: { id: userId, email: null, role: "system-or-owner" },
    ownerUserId: userId,
    detail: event.detail ? { note: String(event.detail).slice(0, 300) } : null,
    ref: event.id ? `event:${event.id}` : null,
    occurredAt: event.created_at ?? new Date(),
  }, options);
}
